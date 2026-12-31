import { normalizeMailAddress } from "./types.js";

export type MailSuppressionReason = "hard_bounce" | "complaint";

/** Addresses we must not write to again. They are added by `MailWebhookStorePort.record`. */
export interface MailSuppressionPort {
  /**
   * Locks the address, then reads from the primary whether it is suppressed. If it is, resolves to false without calling
   * `start`. If not, calls `start` once and resolves to true. Unlocks at the end.
   *
   * `start` begins the request and returns at once. Call it in the same step in which the answer of the read arrived,
   * with no `await` in between, and never after the lock was lost.
   *
   * While the address is locked, NO suppression of it may be committed: `MailWebhookStorePort.record` takes the same
   * lock. So a complaint is stored either before the read, which then stops the email, or after the request began.
   *
   * Reject when the list cannot be read, and when the lock and the read together take longer than a few seconds.
   */
  whileNotSuppressed(address: string, start: () => void): Promise<boolean>;
}

/**
 * For tests and local runs. It takes addresses in the stored form only, see `normalizeMailAddress`. It has no time
 * limit of its own: a task that never ends keeps its addresses locked.
 */
export class InMemoryMailSuppression implements MailSuppressionPort {
  private readonly entries = new Map<string, MailSuppressionReason>();
  /** The last one in the queue for each locked address. */
  private readonly queues = new Map<string, Promise<void>>();

  reasonFor(address: string): MailSuppressionReason | undefined {
    return this.entries.get(stored(address));
  }

  async isSuppressed(address: string): Promise<boolean> {
    return this.reasonFor(address) !== undefined;
  }

  whileNotSuppressed(address: string, start: () => void): Promise<boolean> {
    return this.locked([address], async () => {
      if (await this.isSuppressed(address)) return false;
      start();
      return true;
    });
  }

  /** Resolves once it is stored, which is after everything that already waits for this address. */
  suppress(address: string, reason: MailSuppressionReason): Promise<void> {
    return this.transaction([address], (add) => add(address, reason));
  }

  /**
   * Runs `task` while all of these addresses are locked, then stores what it added: everything, or nothing if it throws.
   * `add` throws for any other address, and after `task` has ended, because then nothing keeps an email from starting.
   */
  transaction<T>(
    addresses: readonly string[],
    task: (add: (address: string, reason: MailSuppressionReason) => void) => T | Promise<T>,
  ): Promise<T> {
    return this.locked(addresses, async (names) => {
      const added = new Map<string, MailSuppressionReason>();
      let open = true;
      try {
        const result = await task((address, reason) => {
          if (!open || !names.has(address)) throw new Error("This suppression transaction does not hold that address");
          added.set(address, reason);
        });
        for (const [name, reason] of added) this.entries.set(name, reason);
        return result;
      } finally {
        open = false;
      }
    });
  }

  /** Joins every queue in one step, so two callers with several addresses cannot wait for each other. */
  private async locked<T>(
    addresses: readonly string[],
    task: (names: ReadonlySet<string>) => Promise<T>,
  ): Promise<T> {
    const names = new Set(addresses.map(stored));
    const ahead = [...names].flatMap((name) => this.queues.get(name) ?? []);
    let unlock = (): void => {};
    const mine = new Promise<void>((resolve) => (unlock = resolve));
    for (const name of names) this.queues.set(name, mine);
    try {
      await Promise.all(ahead);
      return await task(names);
    } finally {
      for (const name of names) if (this.queues.get(name) === mine) this.queues.delete(name);
      unlock();
    }
  }
}

/** Throws for any other form: a complaint stored under a second spelling would stop nothing. */
function stored(address: string): string {
  const name = normalizeMailAddress(address);
  if (name === null) throw new Error("The suppression list takes addresses in the stored form only");
  return name;
}
