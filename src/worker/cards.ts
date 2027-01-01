import type { CardKeys } from "../cards/keys.js";
import type { CardLedgerPort } from "../cards/ledger.js";
import type { PostgresCardStore } from "../db/card-store.js";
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
}

/** Takes one order after the other. An order that fails does not hold up the others, and is tried again in the next run. */
async function eachOrder(
  next: (seen: readonly string[]) => Promise<string[]>,
  work: (orderId: string) => Promise<number>,
  signal: AbortSignal,
  forMs: number,
  describe: (error: unknown) => JobFacts,
): Promise<JobFacts | null> {
  const until = performance.now() + forMs;
  const seen: string[] = [];
  const failed: JobFacts[] = [];
  let orders = 0;
  let cards = 0;
  const facts = () => ({ orders, cards, ...(failed.length > 0 && { failed: failed.slice(0, IDS_IN_A_LINE), failedCount: failed.length }) });
  const goOn = () => !signal.aborted && performance.now() < until;
  while (goOn()) {
    const ids = await next(seen);
    if (ids.length === 0) break;
    for (const orderId of ids) {
      if (!goOn()) break;
      seen.push(orderId);
      try {
        const done = await work(orderId);
        if (done > 0) orders++;
        cards += done;
      } catch (error) {
        failed.push({ orderId, ...describe(error) });
      }
    }
  }
  if (failed.length > 0) throw new JobFailure({ failure: "orders_failed", ...facts() });
  return orders > 0 ? facts() : null;
}

export function cardJobs(
  store: PostgresCardStore, work: CardWork | undefined, forMs: number, describe: (error: unknown) => JobFacts,
): Job[] {
  const often = { everyMs: 5 * SECOND, overdueAfterMs: 5 * MINUTE };
  const jobs: Job[] = [{
    name: "orders-waiting", everyMs: HOUR, overdueAfterMs: 3 * HOUR,
    async run() {
      const { count, orders } = await store.waiting(WAITING_MINUTES, IDS_IN_A_LINE);
      return count === 0 ? null : { waiting: orders, waitingCount: count };
    },
  }];
  if (!work) return jobs;
  const { keys, ledger } = work;
  jobs.push({
    name: "cards-make", ...often,
    run: (signal) => eachOrder((seen) => store.ordersToMake(seen), (orderId) => store.make(orderId, keys), signal, forMs, describe),
  });
  if (!ledger) return jobs;
  jobs.push({
    name: "cards-switch-on", ...often,
    run: (signal) => eachOrder((seen) => store.ordersToSwitchOn(seen), async (orderId) => {
      const recorded: string[] = [];
      for (const grant of await store.grants(orderId)) {
        // The next run begins this order again. The ledger already knows the first grants then.
        if (signal.aborted) return 0;
        await ledger.record(grant);
        if (grant.opType === "CREDENTIAL_MAPPED") recorded.push(grant.payload.copy_id);
      }
      return store.switchOn(orderId, recorded);
    }, signal, forMs, describe),
  });
  return jobs;
}
