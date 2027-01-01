import type { CardKeys } from "../cards/keys.js";
import type { CardLedgerPort } from "../cards/ledger.js";
import type { PostgresCardStore } from "../db/card-store.js";
import { callPort } from "../stripe/failures.js";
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

/**
 * Takes one order after the other. An order that fails does not hold up the others: it stays in `failedBefore`, and the next
 * run takes it after all the rest, the one that failed longest ago first. So not even an order that uses up a whole run each
 * time can keep the others waiting.
 */
async function eachOrder(
  failedBefore: Set<string>,
  next: (seen: readonly string[]) => Promise<string[]>,
  work: (orderId: string) => Promise<number>,
  signal: AbortSignal,
  forMs: number,
  describe: (error: unknown) => JobFacts,
): Promise<JobFacts | null> {
  const until = performance.now() + forMs;
  const seen: string[] = [];
  const last = [...failedBefore];
  let again: string | undefined;
  const failed: ({ orderId: string } & JobFacts)[] = [];
  let orders = 0;
  let cards = 0;
  const facts = () => ({ orders, cards, ...(failed.length > 0 && { failed: failed.slice(0, IDS_IN_A_LINE), failedCount: failed.length }) });
  const goOn = () => !signal.aborted && performance.now() < until;
  while (goOn()) {
    const ids = await next([...seen, ...last]);
    if (again && !ids.includes(again)) failedBefore.delete(again); // no longer due
    again = undefined;
    if (ids.length === 0) {
      again = last.shift();
      if (!again) break;
      continue;
    }
    for (const orderId of ids) {
      if (!goOn()) break;
      seen.push(orderId);
      try {
        const done = await work(orderId);
        failedBefore.delete(orderId);
        if (done > 0) orders++;
        cards += done;
      } catch (error) {
        failed.push({ ...describe(error), orderId });
        // At the end, behind those that failed before it.
        failedBefore.delete(orderId);
        failedBefore.add(orderId);
      }
    }
  }
  if (failed.length > 0) throw new JobFailure({ failure: "orders_failed", ...facts() });
  return orders > 0 ? facts() : null;
}

export function cardJobs(
  store: PostgresCardStore, work: CardWork | undefined, options: { forMs: number; callTimeoutMs: number },
  describe: (error: unknown) => JobFacts,
): Job[] {
  const { forMs, callTimeoutMs } = options;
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
  const notMade = new Set<string>();
  jobs.push({
    name: "cards-make", ...often,
    run: (signal) => eachOrder(notMade, (seen) => store.ordersToMake(seen), (orderId) => store.make(orderId, keys), signal, forMs, describe),
  });
  if (!ledger) return jobs;
  const notSwitchedOn = new Set<string>();
  jobs.push({
    name: "cards-switch-on", ...often,
    run: (signal) => eachOrder(notSwitchedOn, (seen) => store.ordersToSwitchOn(seen), async (orderId) => {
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
  return jobs;
}
