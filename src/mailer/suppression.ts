import { normalizeMailAddress } from "./types.js";

export type MailSuppressionReason = "hard_bounce" | "complaint";

/** Addresses we must not write to again. They are added by `MailWebhookStorePort.record`. */
export interface MailSuppressionPort {
  /**
   * Locks the address, then reads from the primary whether it is suppressed. If it is, resolves to false without calling
   * `start`. If not, calls `start` once, waits until it resolves, and resolves to true. Unlocks at the end.
   *
   * While the address is locked, NO suppression of it may be committed: `MailWebhookStorePort.record` takes the same
   * lock. So a complaint is stored either before the read, which then stops the email, or after the request began.
   * `start` waits for a free slot under the rate limit, so the lock can last about 8 seconds.
   *
   * Reject when the list cannot be read, and also as soon as the lock is lost while `start` still runs.
   */
  whileNotSuppressed(address: string, start: () => Promise<void>): Promise<boolean>;
}

/** For tests and local runs. */
export class InMemoryMailSuppression implements MailSuppressionPort {
  private readonly entries = new Map<string, MailSuppressionReason>();
  /** The last one in the queue for each locked address. */
  private readonly queues = new Map<string, Promise<void>>();

  async isSuppressed(address: string): Promise<boolean> {
    return this.entries.has(nameOf(address));
  }

  whileNotSuppressed(address: string, start: () => Promise<void>): Promise<boolean> {
    return this.locked([address], async () => {
      if (await this.isSuppressed(address)) return false;
      await start();
      return true;
    });
  }

  /** At once when the address is not locked. Otherwise when it is free: wait for the promise. */
  suppress(address: string, reason: MailSuppressionReason): Promise<void> {
    return this.transaction([address], (add) => add(address, reason));
  }

  /** Runs `task` in one step while all of these addresses are locked. */
  transaction<T>(
    addresses: readonly string[],
    task: (add: (address: string, reason: MailSuppressionReason) => void) => T,
  ): Promise<T> {
    return this.locked(addresses, () => task((address, reason) => void this.entries.set(nameOf(address), reason)));
  }

  /** Joins every queue in one step, so two callers with several addresses cannot wait for each other. */
  private async locked<T>(addresses: readonly string[], task: () => T | Promise<T>): Promise<T> {
    const names = [...new Set(addresses.map(nameOf))];
    const ahead = names.flatMap((name) => this.queues.get(name) ?? []);
    let unlock = (): void => {};
    const mine = new Promise<void>((resolve) => (unlock = resolve));
    for (const name of names) this.queues.set(name, mine);
    try {
      if (ahead.length > 0) await Promise.all(ahead);
      return await task();
    } finally {
      for (const name of names) if (this.queues.get(name) === mine) this.queues.delete(name);
      unlock();
    }
  }
}

const nameOf = (address: string): string => normalizeMailAddress(address) ?? address;
