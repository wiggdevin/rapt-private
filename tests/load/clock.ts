/**
 * Simulated time. Events run in time order; events due at the same millisecond
 * run concurrently, which is how the workload puts two deliveries of one webhook,
 * or several workers claiming from one queue, in flight at once.
 *
 * A scheduled event keeps the async context it was scheduled from, so database
 * work deferred by a scan is still counted against the scan.
 */
import { AsyncResource } from "node:async_hooks";

export type SimulatedEvent = () => void | Promise<void>;

interface Scheduled {
  at: number;
  seq: number;
  run: SimulatedEvent;
}

export class SimulatedClock {
  private readonly heap: Scheduled[] = [];
  private seq = 0;
  private current: number;

  constructor(startMs: number) {
    this.current = startMs;
  }

  now(): number {
    return this.current;
  }

  at(timeMs: number, run: SimulatedEvent): void {
    this.push({ at: Math.max(this.current, Math.round(timeMs)), seq: this.seq++, run: AsyncResource.bind(run) });
  }

  after(delayMs: number, run: SimulatedEvent): void {
    this.at(this.current + delayMs, run);
  }

  /** Events still waiting, including any beyond the end of the last run. */
  pendingEvents(): number {
    return this.heap.length;
  }

  /** Runs every event due up to and including `untilMs`. */
  async runUntil(untilMs: number): Promise<void> {
    for (;;) {
      const head = this.heap[0];
      if (!head || head.at > untilMs) break;
      this.current = head.at;
      const due: SimulatedEvent[] = [];
      while (this.heap[0] && this.heap[0].at === this.current) due.push(this.pop().run);
      await Promise.all(due.map(async (run) => run()));
    }
    this.current = Math.max(this.current, untilMs);
  }

  private before(a: Scheduled, b: Scheduled): boolean {
    return a.at < b.at || (a.at === b.at && a.seq < b.seq);
  }

  private push(item: Scheduled): void {
    const heap = this.heap;
    let i = heap.push(item) - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      const p = heap[parent] as Scheduled;
      if (!this.before(item, p)) break;
      heap[i] = p;
      i = parent;
    }
    heap[i] = item;
  }

  private pop(): Scheduled {
    const heap = this.heap;
    const top = heap[0] as Scheduled;
    const last = heap.pop() as Scheduled;
    if (heap.length > 0) {
      let i = 0;
      for (;;) {
        let child = 2 * i + 1;
        if (child >= heap.length) break;
        if (child + 1 < heap.length && this.before(heap[child + 1] as Scheduled, heap[child] as Scheduled)) child++;
        if (!this.before(heap[child] as Scheduled, last)) break;
        heap[i] = heap[child] as Scheduled;
        i = child;
      }
      heap[i] = last;
    }
    return top;
  }
}
