import { normalizeMailAddress } from "./types.js";

export type MailSuppressionReason = "hard_bounce" | "complaint";

/** Addresses we must not write to again. Callers pass normalised (trimmed, lower-case) addresses. */
export interface MailSuppressionPort {
  isSuppressed(address: string): Promise<boolean>;
  /** Must be idempotent. */
  suppress(address: string, reason: MailSuppressionReason, nowMs: number): Promise<void>;
}

/** For tests and local runs. */
export class InMemoryMailSuppression implements MailSuppressionPort {
  private readonly entries = new Map<string, MailSuppressionReason>();

  async isSuppressed(address: string): Promise<boolean> {
    return this.entries.has(normalizeMailAddress(address) ?? address);
  }

  async suppress(address: string, reason: MailSuppressionReason): Promise<void> {
    this.entries.set(normalizeMailAddress(address) ?? address, reason);
  }
}
