import { DatabaseBusyError } from "./errors.js";

interface Waiter {
  start: () => void;
  fail: (error: DatabaseBusyError) => void;
  timer: NodeJS.Timeout;
}

/**
 * Bounded first-in, first-out admission in front of the pool. `pg` counts time spent queueing for
 * a connection against its connect timeout, so a burst would fail work that only had to wait. Here
 * at most `limit` units hold a slot, up to `maxWaiting` wait in order, and anything beyond that is
 * refused immediately with an error instead of piling up.
 */
export class AdmissionGate {
  private running = 0;
  private closed = false;
  private readonly waiters: Waiter[] = [];
  private idleListeners: Array<() => void> = [];

  constructor(
    readonly limit: number,
    private readonly maxWaiting: number,
    private readonly waitTimeoutMs: number,
  ) {}

  get active(): number {
    return this.running;
  }
  get waiting(): number {
    return this.waiters.length;
  }

  async run<T>(work: () => Promise<T>, waitTimeoutMs = this.waitTimeoutMs): Promise<T> {
    await this.enter(waitTimeoutMs);
    try {
      return await work();
    } finally {
      this.leave();
    }
  }

  private enter(waitTimeoutMs: number): Promise<void> {
    if (this.closed) return Promise.reject(new DatabaseBusyError("shutting_down"));
    if (this.running < this.limit) {
      this.running++;
      return Promise.resolve();
    }
    if (this.waiters.length >= this.maxWaiting) return Promise.reject(new DatabaseBusyError("queue_full"));
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        start: resolve,
        fail: reject,
        timer: setTimeout(() => {
          const at = this.waiters.indexOf(waiter);
          if (at >= 0) {
            this.waiters.splice(at, 1);
            reject(new DatabaseBusyError("wait_timeout"));
          }
        }, waitTimeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  private leave(): void {
    const next = this.waiters.shift();
    if (next) {
      clearTimeout(next.timer);
      next.start(); // the slot passes straight to the next waiter
      return;
    }
    this.running--;
    if (this.running === 0) for (const listener of this.idleListeners.splice(0)) listener();
  }

  /** Refuses new work. Units already running or waiting finish; resolves when none are left. */
  close(): Promise<void> {
    this.closed = true;
    if (this.running === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleListeners.push(resolve));
  }

  rejectWaiting(): void {
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.fail(new DatabaseBusyError("shutting_down"));
    }
  }
}
