import type { WhichOrders } from "../db/order-steps.js";
import { JobFailure, type JobFacts } from "./runner.js";

const IDS_IN_A_LINE = 50;

/**
 * Orders that come after the new ones: they failed in an earlier run, or `work` put them here because they wait for something.
 * The one that has waited longest first. Kept in memory: after a restart all are new.
 */
export class Retries {
  readonly ids = new Set<string>();
  first = false;
}

/**
 * `work` returns how much it did for one order, and 0 if nothing.
 *
 * Takes one order after the other. An order that fails does not hold up the others: it is tried again after all the new
 * ones, and in every second run one such order comes before them. So neither an order that uses up a whole run each time nor
 * a steady flow of new ones keeps the rest waiting.
 */
export async function eachOrder(
  retries: Retries,
  next: (which: WhichOrders) => Promise<string[]>,
  work: (orderId: string) => Promise<number>,
  signal: AbortSignal,
  forMs: number,
  describe: (error: unknown) => JobFacts,
  /** What to call the sum of what `work` returned. */
  sum: (done: number) => JobFacts = () => ({}),
): Promise<JobFacts | null> {
  const until = performance.now() + forMs;
  const seen: string[] = [];
  const waiting = [...retries.ids];
  let again = retries.first ? waiting.shift() : undefined;
  retries.first = !retries.first;
  const failed: ({ orderId: string } & JobFacts)[] = [];
  let orders = 0;
  let total = 0;
  const facts = () => ({ orders, ...sum(total), ...(failed.length > 0 && { failed: failed.slice(0, IDS_IN_A_LINE), failedCount: failed.length }) });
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
        total += done;
      } catch (error) {
        failed.push({ ...(error instanceof JobFailure ? error.facts : describe(error)), orderId });
        retries.ids.add(orderId);
      }
    }
  }
  if (failed.length > 0) throw new JobFailure({ failure: "orders_failed", ...facts() });
  return orders > 0 ? facts() : null;
}
