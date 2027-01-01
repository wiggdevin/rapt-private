import type { CardKeys } from "../cards/keys.js";
import type { CardLedgerPort } from "../cards/ledger.js";
import type { PostgresCardStore } from "../db/card-store.js";
import type { PlaneCDatabase } from "../db/client.js";
import type { WhichOrders } from "../db/order-steps.js";
import { callPort } from "../stripe/failures.js";
import { CardPrinting, type PrintWork } from "./print.js";
import { Printer } from "./printer.js";
import { JobFailure, type Job, type JobFacts } from "./runner.js";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
/** Enough for an address that Stripe reports a little later, and for a run that is tried again. */
const WAITING_MINUTES = 15;
const IDS_IN_A_LINE = 50;

export interface CardWork {
  keys: CardKeys;
  /** Without one, cards are made and stay off. */
  ledger?: CardLedgerPort;
  /** Without it, cards are switched on and never printed. It needs the ledger, because only a card that is on is printed. */
  print?: PrintWork;
}

/** Orders that failed in an earlier run, the one that has waited longest first. Kept in memory: after a restart all are new. */
class Retries {
  readonly ids = new Set<string>();
  first = false;
}

/**
 * Takes one order after the other. An order that fails does not hold up the others: it is tried again after all the new
 * ones, and in every second run one such order comes before them. So neither an order that uses up a whole run each time nor
 * a steady flow of new ones keeps the rest waiting.
 */
async function eachOrder(
  retries: Retries,
  next: (which: WhichOrders) => Promise<string[]>,
  work: (orderId: string) => Promise<number>,
  signal: AbortSignal,
  forMs: number,
  describe: (error: unknown) => JobFacts,
): Promise<JobFacts | null> {
  const until = performance.now() + forMs;
  const seen: string[] = [];
  const waiting = [...retries.ids];
  let again = retries.first ? waiting.shift() : undefined;
  retries.first = !retries.first;
  const failed: ({ orderId: string } & JobFacts)[] = [];
  let orders = 0;
  let cards = 0;
  const facts = () => ({ orders, cards, ...(failed.length > 0 && { failed: failed.slice(0, IDS_IN_A_LINE), failedCount: failed.length }) });
  const goOn = () => !signal.aborted && performance.now() < until;
  while (goOn()) {
    const ids = await next(again === undefined ? { without: [...seen, ...waiting] } : { only: again });
    if (ids.length === 0) {
      if (again !== undefined) retries.ids.delete(again); // no longer due
      else if (waiting.length === 0) break;
      again = again === undefined ? waiting.shift() : undefined;
      continue;
    }
    again = undefined;
    for (const orderId of ids) {
      if (!goOn()) break;
      seen.push(orderId);
      // It goes to the end, behind those that failed before it.
      retries.ids.delete(orderId);
      try {
        const done = await work(orderId);
        if (done > 0) orders++;
        cards += done;
      } catch (error) {
        failed.push({ ...describe(error), orderId });
        retries.ids.add(orderId);
      }
    }
  }
  if (failed.length > 0) throw new JobFailure({ failure: "orders_failed", ...facts() });
  return orders > 0 ? facts() : null;
}

export function cardJobs(
  { database, store, emailHmacKey }: { database: PlaneCDatabase; store: PostgresCardStore; emailHmacKey: Buffer }, work: CardWork | undefined, options: { forMs: number; callTimeoutMs: number },
  describe: (error: unknown) => JobFacts,
): Job[] {
  const { forMs, callTimeoutMs } = options;
  const often = { everyMs: 5 * SECOND, overdueAfterMs: 5 * MINUTE };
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
  const { keys, ledger, print } = work;
  const notMade = new Retries();
  jobs.push({
    name: "cards-make", ...often,
    run: (signal) => eachOrder(notMade, (which) => store.ordersToMake(which), (orderId) => store.make(orderId, keys), signal, forMs, describe),
  });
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
    }, signal, forMs, describe),
  });
  if (!print) return jobs;
  const printing = new CardPrinting(database, print, keys, callTimeoutMs);
  const notQueued = new Retries();
  jobs.push({
    name: "cards-print", ...often,
    run: (signal) => eachOrder(notQueued, (which) => printing.due(which), (orderId) => printing.prepare(orderId, signal), signal, forMs, describe),
  });
  if (print.printer) jobs.push(...new Printer(database, emailHmacKey, { ...print.printer, files: print.files }, (file) => printing.mayPrint(file), { forMs }, describe).jobs());
  return jobs;
}
