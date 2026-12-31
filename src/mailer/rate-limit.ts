/**
 * Resend allows 10 requests per second for a whole team, across all of its API keys
 * (https://resend.com/docs/api-reference/rate-limit). One limiter takes at most a fifth of that by default.
 */
export const DEFAULT_SENDS_PER_SECOND = 2;

export interface MailRateLimiterPort {
  /**
   * Takes the next free slot and says how many milliseconds to wait for it. Null when it is further away than
   * `maxWaitMs`; then no slot is taken. The mailer asks after everything else that takes time, and starts the request
   * when the wait is over. Share one limiter between processes if more than four of them send mail.
   */
  reserve(nowMs: number, maxWaitMs: number): Promise<number | null>;
}

/** Evenly spaced slots for everything in one process that shares this object. */
export class InProcessMailRateLimiter implements MailRateLimiterPort {
  private nextFreeMs = 0;
  private readonly spacingMs: number;

  constructor(sendsPerSecond = DEFAULT_SENDS_PER_SECOND) {
    if (!(sendsPerSecond > 0)) throw new Error("sendsPerSecond must be above zero");
    this.spacingMs = 1000 / sendsPerSecond;
  }

  async reserve(nowMs: number, maxWaitMs: number): Promise<number | null> {
    const slotMs = Math.max(nowMs, this.nextFreeMs);
    if (slotMs - nowMs > maxWaitMs) return null;
    this.nextFreeMs = slotMs + this.spacingMs;
    return slotMs - nowMs;
  }
}
