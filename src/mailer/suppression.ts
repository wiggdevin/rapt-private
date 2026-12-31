import { normalizeMailAddress } from "./types.js";

export type MailSuppressionReason = "hard_bounce" | "complaint";

/** Addresses we must not write to again. They are added by `MailWebhookStorePort.record`. */
export interface MailSuppressionPort {
  /** Read from the primary: a complaint must stop the very next attempt. */
  isSuppressed(address: string): Promise<boolean>;
}

/** For tests and local runs. */
export class InMemoryMailSuppression implements MailSuppressionPort {
  private readonly entries = new Map<string, MailSuppressionReason>();

  async isSuppressed(address: string): Promise<boolean> {
    return this.entries.has(normalizeMailAddress(address) ?? address);
  }

  suppress(address: string, reason: MailSuppressionReason): void {
    this.entries.set(normalizeMailAddress(address) ?? address, reason);
  }
}
