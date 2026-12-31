/**
 * Resend allows 10 requests per second for a whole team, across all of its API keys
 * (https://resend.com/docs/api-reference/rate-limit). One limiter takes at most a fifth of that by default.
 */
export const DEFAULT_SENDS_PER_SECOND = 2;

export interface MailRateLimiterPort {
  /**
   * Zero: a slot is free and now taken, so the request starts at once. Otherwise nothing is taken, and the answer is the
   * number of milliseconds until it is worth asking again.
   *
   * It answers without waiting, because the mailer asks while the address is locked. So it cannot ask a server. With
   * several processes, give each a limiter with its share of the limit.
   */
  take(nowMs: number): number;
}

/** Evenly spaced slots for everything in one process that shares this object. */
export class InProcessMailRateLimiter implements MailRateLimiterPort {
  private nextFreeMs = 0;
  private readonly spacingMs: number;

  constructor(sendsPerSecond = DEFAULT_SENDS_PER_SECOND) {
    if (!(sendsPerSecond > 0)) throw new Error("sendsPerSecond must be above zero");
    this.spacingMs = 1000 / sendsPerSecond;
  }

  take(nowMs: number): number {
    if (nowMs < this.nextFreeMs) return this.nextFreeMs - nowMs;
    this.nextFreeMs = nowMs + this.spacingMs;
    return 0;
  }
}
