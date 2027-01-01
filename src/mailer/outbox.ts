import { randomUUID } from "node:crypto";
import type { QueuedMail } from "./types.js";

export interface MailClaim {
  mail: QueuedMail;
  leaseToken: string;
  /** Deliveries started, this one included. */
  attempt: number;
  enqueuedAtMs: number;
  /**
   * When this claim was made, by the clock that gave the other times here. A worker's own clock can be wrong, so the
   * mailer compares none of them with that.
   */
  claimedAtMs: number;
  /**
   * When the first attempt whose outcome is still unknown began, before this claim; null if there is none. A claim
   * that was never settled counts, because the process may have died after the provider accepted the email.
   */
  uncertainSinceMs: number | null;
}

export type MailOutcome =
  | { state: "sent"; providerId: string }
  /** The uncertainty stays: an earlier attempt may have reached the old address. */
  | { state: "suppressed"; uncertainSinceMs: number | null }
  /** An earlier attempt, or this one, may still have got through. */
  | { state: "failed"; code: string; uncertainSinceMs: number | null }
  | { state: "pending"; code: string; retryAtMs: number; uncertainSinceMs: number | null };

export type MailOutboxState = Extract<MailOutcome, { state: "sent" | "suppressed" }> | { state: "failed"; code: string } | {
  state: "pending";
  code: string | null;
  retryAtMs: number;
  leased: boolean;
};

/**
 * Durable queue, one row per idempotency key. A Postgres version needs a unique key and an atomic claim
 * (`FOR UPDATE SKIP LOCKED`). Rows hold an address and a body: encrypt or restrict them, and drop both at the end.
 */
export interface MailOutboxPort {
  /**
   * Stores the mail unless the key exists. `conflict`: the key exists with another digest. The one exception is a
   * `suppressed` row whose `uncertainSinceMs` is null: another digest replaces it as a new row (`created`), so a
   * corrected address can be used. With an uncertain attempt the provider may hold the first email under this key, and
   * it refuses another one, so that is a conflict too.
   */
  enqueue(mail: QueuedMail, digest: string, nowMs: number): Promise<"created" | "exists" | "conflict">;
  /** Leases this row if it is pending, due and not leased. */
  claim(key: string, nowMs: number, leaseMs: number): Promise<MailClaim | null>;
  /** Leases the oldest pending row that is due. */
  claimNext(nowMs: number, leaseMs: number): Promise<MailClaim | null>;
  /** Ends the lease. Changes nothing and returns false if this lease is no longer the row's. Final states must erase the mail. */
  settle(key: string, leaseToken: string, outcome: MailOutcome): Promise<boolean>;
  state(key: string, nowMs: number): Promise<MailOutboxState | null>;
}

interface Row {
  digest: string;
  enqueuedAtMs: number;
  mail: QueuedMail | null;
  outcome: MailOutcome | { state: "pending"; code: null; retryAtMs: number; uncertainSinceMs: number | null };
  attempts: number;
  lease: { token: string; expiresAtMs: number } | null;
}

/** The caller may change its object later. The queue must not change with it. */
const copyMail = (mail: QueuedMail): QueuedMail => ({ ...mail, tags: mail.tags.map((tag) => ({ ...tag })) });

/** For tests and local runs. It forgets everything on restart, so it cannot prevent duplicates in production. */
export class InMemoryMailOutbox implements MailOutboxPort {
  private readonly rows = new Map<string, Row>();

  async enqueue(mail: QueuedMail, digest: string, nowMs: number): Promise<"created" | "exists" | "conflict"> {
    const row = this.rows.get(mail.idempotencyKey);
    if (row?.digest === digest) return "exists";
    if (row && !(row.outcome.state === "suppressed" && row.outcome.uncertainSinceMs === null)) return "conflict";
    this.rows.set(mail.idempotencyKey, {
      digest,
      enqueuedAtMs: nowMs,
      mail: copyMail(mail),
      outcome: { state: "pending", code: null, retryAtMs: nowMs, uncertainSinceMs: null },
      attempts: 0,
      lease: null,
    });
    return "created";
  }

  async claim(key: string, nowMs: number, leaseMs: number): Promise<MailClaim | null> {
    const row = this.rows.get(key);
    if (!row?.mail || row.outcome.state !== "pending" || row.outcome.retryAtMs > nowMs) return null;
    if (row.lease && row.lease.expiresAtMs > nowMs) return null;
    const uncertainSinceMs = row.outcome.uncertainSinceMs;
    row.outcome = { ...row.outcome, uncertainSinceMs: uncertainSinceMs ?? nowMs } as Row["outcome"];
    row.lease = { token: randomUUID(), expiresAtMs: nowMs + leaseMs };
    row.attempts += 1;
    return {
      mail: copyMail(row.mail),
      leaseToken: row.lease.token,
      attempt: row.attempts,
      enqueuedAtMs: row.enqueuedAtMs,
      claimedAtMs: nowMs,
      uncertainSinceMs,
    };
  }

  async claimNext(nowMs: number, leaseMs: number): Promise<MailClaim | null> {
    for (const key of this.rows.keys()) {
      const claim = await this.claim(key, nowMs, leaseMs);
      if (claim) return claim;
    }
    return null;
  }

  async settle(key: string, leaseToken: string, outcome: MailOutcome): Promise<boolean> {
    const row = this.rows.get(key);
    if (!row || row.lease?.token !== leaseToken) return false;
    row.outcome = outcome;
    row.lease = null;
    if (outcome.state !== "pending") row.mail = null;
    return true;
  }

  async state(key: string, nowMs: number): Promise<MailOutboxState | null> {
    const row = this.rows.get(key);
    if (!row) return null;
    if (row.outcome.state === "failed") return { state: "failed", code: row.outcome.code };
    if (row.outcome.state !== "pending") return row.outcome;
    const { code, retryAtMs } = row.outcome;
    return { state: "pending", code, retryAtMs, leased: (row.lease?.expiresAtMs ?? 0) > nowMs };
  }
}
