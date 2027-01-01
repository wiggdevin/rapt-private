import type { CardKeys } from "../cards/keys.js";
import type { AppendWithdrawCopy, CardLedgerPort } from "../cards/ledger.js";
import type { PostgresCardStore } from "../db/card-store.js";
import type { PlaneCDatabase } from "../db/client.js";
import { PostgresCardWithdrawals } from "../db/withdrawal-store.js";
import { callPort } from "../stripe/failures.js";
import { CardPrinting, type PrintWork } from "./print.js";
import { Printer } from "./printer.js";
import { eachOrder, Retries } from "./each-order.js";
import type { Job, JobFacts } from "./runner.js";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
/** Enough for an address that Stripe reports a little later, and for a run that is tried again. */
const WAITING_MINUTES = 15;
const IDS_IN_A_LINE = 50;
/** Of one order in one run, so that a large order does not hold up the others. */
const WITHDRAWALS_AT_ONCE = 50;

export interface CardWork {
  keys: CardKeys;
  /** Without one, cards are made and stay off. */
  ledger?: CardLedgerPort;
  /** Comes with the ledger: what it knows as on, it must also hear of when it is off. */
  withdrawals?: AppendWithdrawCopy;
  /** Without it, cards are switched on and never printed. It needs the ledger, because only a card that is on is printed. */
  print?: PrintWork;
}

export function cardJobs(
  { database, store, emailHmacKey }: { database: PlaneCDatabase; store: PostgresCardStore; emailHmacKey: Buffer }, work: CardWork | undefined, options: { forMs: number; callTimeoutMs: number },
  describe: (error: unknown) => JobFacts,
): Job[] {
  const { forMs, callTimeoutMs } = options;
  const often = { everyMs: 5 * SECOND, overdueAfterMs: 5 * MINUTE };
  const cardCount = (cards: number) => ({ cards });
  let named = 0; // how many of a long list were in the last lines, so that each run names the next ones
  const jobs: Job[] = [{
    name: "orders-waiting", everyMs: HOUR, overdueAfterMs: 3 * HOUR,
    async run() {
      let { count, orders } = await store.waiting(WAITING_MINUTES, IDS_IN_A_LINE, named);
      if (count === 0 && named > 0) {
        named = 0; // the list became shorter
        ({ count, orders } = await store.waiting(WAITING_MINUTES, IDS_IN_A_LINE));
      }
      named = named + orders.length < count ? named + orders.length : 0;
      return count === 0 ? null : { waiting: orders, waitingCount: count };
    },
  }];
  if (!work) return jobs;
  const { keys, ledger, withdrawals, print } = work;
  const notMade = new Retries();
  jobs.push({
    name: "cards-make", ...often,
    run: (signal) => eachOrder(notMade, (which) => store.ordersToMake(which), (orderId) => store.make(orderId, keys), signal, forMs, describe, cardCount),
  });
  if (withdrawals) {
    const withdrawn = new PostgresCardWithdrawals(database);
    const notRecorded = new Retries();
    jobs.push({
      name: "cards-withdraw", ...often,
      run: (signal) => eachOrder(notRecorded, (which) => withdrawn.due(which), async (orderId) => {
        let recorded = 0;
        for (const { copyId, round } of await withdrawn.cards(orderId, WITHDRAWALS_AT_ONCE)) {
          if (signal.aborted) break;
          await withdrawn.keep(copyId, round, await callPort(() => withdrawals(copyId, round), callTimeoutMs));
          recorded++;
        }
        return recorded;
      }, signal, forMs, describe, cardCount),
    });
  }
  if (!ledger) return jobs;
  const notSwitchedOn = new Retries();
  jobs.push({
    name: "cards-switch-on", ...often,
    run: (signal) => eachOrder(notSwitchedOn, (which) => store.ordersToSwitchOn(which), async (orderId) => {
      const recorded: string[] = [];
      for (const grant of await store.grants(orderId)) {
        // The next run begins this order again. The ledger already knows the first grants then.
        if (signal.aborted) return 0;
        await callPort(() => ledger.record(grant), callTimeoutMs);
        if (grant.opType === "CREDENTIAL_MAPPED") recorded.push(grant.payload.copy_id);
      }
      return store.switchOn(orderId, recorded);
    }, signal, forMs, describe, cardCount),
  });
  if (!print) return jobs;
  const printing = new CardPrinting(database, print, keys, callTimeoutMs);
  const notQueued = new Retries();
  jobs.push({
    name: "cards-print", ...often,
    run: (signal) => eachOrder(notQueued, (which) => printing.due(which), (orderId) => printing.prepare(orderId, signal), signal, forMs, describe, cardCount),
  });
  if (print.printer) jobs.push(...new Printer(database, emailHmacKey, { ...print.printer, files: print.files }, (file) => printing.mayPrint(file), { forMs }, describe).jobs());
  return jobs;
}
