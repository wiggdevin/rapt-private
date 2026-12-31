/** A pool of simulated workers draining one queue. */
import type { SimulatedClock } from "./clock.js";
import { SimulatedFault } from "./memory.js";
import type { Claim } from "./ports.js";

export interface WorkerPoolOptions<T> {
  count: number;
  leaseMs: number;
  serviceMs(): number;
  claim(leaseMs: number): Promise<Claim<T> | null>;
  work(claim: Claim<T>): Promise<void>;
}

export class WorkerPool<T> {
  private busy = 0;
  private woken = false;

  constructor(
    private readonly clock: SimulatedClock,
    private readonly options: WorkerPoolOptions<T>,
  ) {}

  wake = (): void => {
    if (this.woken) return;
    this.woken = true;
    this.clock.after(0, () => this.dispatch());
  };

  private async dispatch(): Promise<void> {
    this.woken = false;
    const { count, leaseMs } = this.options;
    while (this.busy < count) {
      // Two claims at once, so that claiming itself is exercised for races.
      const wanted = Math.min(count - this.busy, 2);
      this.busy += wanted;
      const claims = await Promise.all(Array.from({ length: wanted }, () => this.options.claim(leaseMs)));
      let got = 0;
      for (const claim of claims) {
        if (!claim) {
          this.busy -= 1;
          continue;
        }
        got += 1;
        const leaseEnds = this.clock.now() + leaseMs;
        const duration = this.options.serviceMs();
        // A worker that outlives its lease: another one is free to take the item over.
        if (duration >= leaseMs) this.clock.at(leaseEnds, this.wake);
        this.clock.after(duration, () => this.run(claim, leaseEnds));
      }
      if (got < wanted) break;
    }
  }

  private async run(claim: Claim<T>, leaseEnds: number): Promise<void> {
    try {
      await this.options.work(claim);
    } catch (error) {
      if (!(error instanceof SimulatedFault)) throw error;
      // The row stays claimed until the lease runs out. Look again then.
      this.clock.at(leaseEnds, this.wake);
    } finally {
      this.busy -= 1;
      this.wake();
    }
  }
}
