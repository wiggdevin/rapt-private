import { createHmac, randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { isAsyncFunction, isPromise } from "node:util/types";
import { and, eq, gt, lte, notInArray, or, sql } from "drizzle-orm";
import type { MailOutboxState } from "../mailer/outbox.js";
import type { MailSuppressionPort } from "../mailer/suppression.js";
import { MailInvalidError, normalizeMailAddress } from "../mailer/types.js";
import type { MailWebhookEvent, MailWebhookRecord, MailWebhookStorePort } from "../mailer/webhook.js";
import type { PlaneCDatabase, PlaneCTransaction } from "./client.js";
import { DatabaseUsageError, isRetryableTransactionError, safeDbError } from "./errors.js";
import { emailEvents, emailOutbox as mail, emailSuppressions as list } from "./schema.js";

function checkKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length < 32) throw new DatabaseUsageError("The mail HMAC key needs at least 32 bytes");
}

export function emailAddressHmac(address: string, key: Buffer): string {
  checkKey(key);
  const stored = normalizeMailAddress(address);
  if (stored === null) throw new MailInvalidError("to");
  return createHmac("sha256", key).update(stored).digest("hex");
}

/** All three stores use the primary and the same address key. Keep the key out of inspection and JSON. */
class MailStore {
  readonly #key: Buffer;

  constructor(protected readonly database: PlaneCDatabase, key: Buffer) {
    checkKey(key);
    this.#key = Buffer.from(key);
  }

  protected digest(address: string): string {
    return emailAddressHmac(address, this.#key);
  }
}

type MailLease = { id: string; leaseToken: string };
const held = ({ id, leaseToken }: MailLease) => and(eq(mail.id, id), eq(mail.leaseToken, leaseToken), eq(mail.status, "sending"));

/** The buyer has another address by now, and the one on the envelope may be somebody else's. */
class AddressChanged extends Error {}

export class PostgresMailSuppression extends MailStore implements MailSuppressionPort {
  whileNotSuppressed(address: string, start: () => undefined): Promise<boolean> {
    return this.startUnlessSuppressed(address, start);
  }

  /**
   * Rejects once the claim is over, because the lease ran out, or the buyer or the order was erased. False would say
   * that the address is suppressed, and that is final. And everything that the claim checked is checked again, because
   * the mailer may have waited since: the buyer still has this address, and nothing holds the order back. If that fails,
   * the row is canceled, and the answer is false. `uncertainSinceAt` is since when an earlier request may have arrived, or null.
   *
   * All of it stays locked until the request has begun. An erasure or a refund that comes at that moment tries again.
   */
  async whileClaimed({ uncertainSinceAt, ...claim }: MailLease & { uncertainSinceAt?: Date | null }, address: string, start: () => undefined): Promise<boolean> {
    let begun = false;
    const once = (): undefined => {
      begun = true;
      return start();
    };
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.startUnlessSuppressed(address, once, claim);
      } catch (error) {
        if (begun) throw error;
        const { sqlState, constraint } = safeDbError(error);
        if (error instanceof AddressChanged || (sqlState === "23514" && constraint && retryRefusals.has(constraint))) {
          await this.database.withTransaction((tx) => tx.update(mail).set({ status: "canceled", uncertainSinceAt }).where(held(claim)));
          return false;
        }
        // Somebody else has the order or the buyer, as a rule for a few milliseconds.
        if (attempt >= 4 || !isRetryableTransactionError(error)) throw error;
        await setTimeout(50 * 2 ** attempt);
      }
    }
  }

  private async startUnlessSuppressed(
    address: string, start: () => undefined, claim?: MailLease,
  ): Promise<boolean> {
    const digest = this.digest(address);
    const invalid = () => new DatabaseUsageError("Mail start must be synchronous");
    if (isAsyncFunction(start)) throw invalid();
    const deadline = performance.now() + 4_000;
    // No transaction retry after start. The caller awaits the HTTP response outside the transaction.
    return this.database.withTransaction(async (tx) => {
      // Preserve a shorter pool limit; 0 means unlimited in Postgres, so replace it with 4000.
      await tx.execute(sql`select set_config('lock_timeout', coalesce(least(nullif(setting::integer, 0), 4000), 4000)::text, true)
        from pg_settings where name = 'lock_timeout'`);
      await tx.execute(sql`select pg_advisory_xact_lock_shared(5, hashtext(${digest}))`);
      // A separate statement sees complaints committed while the lock was pending.
      const [blocked] = await tx.select({ reason: list.reason }).from(list).where(eq(list.emailHmacHex, digest));
      const claimed = !claim || (await tx.select({ id: mail.id }).from(mail).where(and(
        held(claim), gt(mail.leaseExpiresAt, sql`clock_timestamp()`),
      )).for("share")).length > 0;
      if (claim && claimed && !blocked) {
        // First the locks on the buyer and the address that an erasure needs, then what the claim checked.
        await tx.execute(sql`select public.rapt_crm_order_live(order_id, recipient_email_hmac) from ${mail} where id = ${claim.id}`);
        await tx.execute(sql`select public.rapt_email_check(m) from ${mail} m where id = ${claim.id}`);
        const { rows: [now] } = await tx.execute<{ same: boolean }>(sql`select m.recipient_email = ${address}
            and not exists (select 1 from public.orders o join public.customers c on c.id = o.customer_id
              where o.id = m.order_id and c.email is distinct from m.recipient_email) as same
          from ${mail} m where id = ${claim.id}`);
        if (!now?.same) throw new AddressChanged();
      }
      if (performance.now() >= deadline) throw new Error("Mail suppression check timed out");
      if (blocked) return false;
      if (!claimed) throw new Error("The mail claim is over");
      const result: unknown = start();
      if (typeof (result as { then?: unknown } | null)?.then === "function") {
        if (isPromise(result)) void result.catch(() => {});
        throw invalid();
      }
      return true;
    }, { maxAttempts: 1, statementTimeoutMs: 4_000 });
  }
}

export class PostgresMailWebhookStore extends MailStore implements MailWebhookStorePort {
  async record(entry: MailWebhookRecord): ReturnType<MailWebhookStorePort["record"]> {
    const { eventId, nowMs, suppress, event: { type, providerId } } = entry;
    const reason = suppress?.reason;
    const digests = [...new Set(suppress?.addresses.map((address) => this.digest(address)))].sort();
    const row = { providerEventId: eventId, providerMessageId: providerId, type, occurredAt: new Date(nowMs) };
    return this.database.withTransaction(async (tx) => {
      if (digests.length) {
        // Fetch distinct sorted hashtext keys first, then lock in a loop so lock order is guaranteed.
        const keys = await tx.execute<{ k: number }>(sql`select distinct hashtext(d) as k
          from unnest(array[${sql.join(digests.map((d) => sql`${d}`), sql`, `)}]::text[]) as d order by 1`);
        for (const { k } of keys.rows) {
          await tx.execute(sql`select pg_advisory_xact_lock(5, ${k})`);
        }
      }
      const added = await tx.insert(emailEvents).values(row).onConflictDoNothing().returning();
      const recorded = added.length !== 0;
      if (recorded && reason && digests.length) {
        await tx.insert(list).values(digests.map((emailHmacHex) => ({ emailHmacHex, reason }))).onConflictDoUpdate({
          target: list.emailHmacHex,
          set: { reason },
          setWhere: sql`${list.reason} = 'hard_bounce' and excluded.reason = 'complaint'`,
        });
      }
      const [stored] = recorded ? added : await tx.select().from(emailEvents).where(eq(emailEvents.providerEventId, eventId));
      if (!stored) throw new Error("Missing stored mail event");
      // 0012 stores no permanence bit: keep insert and matching bounce replay consistent.
      const permanent = stored.type === type && stored.providerMessageId === providerId &&
        entry.event.type === "bounced" && (entry.event.permanent || suppress !== null);
      return { recorded, event: webhookEvent(stored, permanent) };
    });
  }
}

function webhookEvent({ type, providerMessageId: providerId }: typeof emailEvents.$inferSelect, permanent: boolean): MailWebhookEvent {
  if (type === "bounced") return { type, providerId, permanent };
  if (type === "delivered" || type === "complained") return { type, providerId };
  throw new Error("Unsupported stored mail event");
}

type Delivery = typeof mail.$inferSelect;
export type MailEnqueue = Pick<typeof mail.$inferInsert,
  "id" | "templateName" | "idempotencyKey" | "orderItemId" | "customerId" |
  "deletionReceiptId" | "deletionReceiptRevision" | "templateRefs"
> & { orderId: string; orderGeneration: number; recipientEmail: string };

type ClaimOptions = {
  /** Takes nothing that is due later than this. Without it, the database's clock alone decides. */
  nowMs?: number;
  leaseMs: number;
  /** Bound on non-permanent ineligible rows skipped in a single `claimNext` scan. Defaults to 25. */
  maxSkips?: number;
  /** Bound on permanently ineligible rows canceled in a single `claimNext` scan. Defaults to 100. */
  maxCancels?: number;
  /** Optional IDs excluded from this scan. */
  excludeIds?: readonly string[];
  /** Called synchronously when `claimNext` skips or cancels an ineligible row. */
  onSkipped?: (id: string, constraint: string) => void;
};
export interface MailDeliveryClaim {
  row: Delivery & { leaseToken: string; recipientEmail: string };
  previousUncertainSinceAt: Date | null;
}

export interface MailSettlement {
  id: string;
  leaseToken: string;
  outcome: Exclude<Delivery["status"], "sending">;
  providerMessageId?: string | null;
  lastErrorCode?: string | null;
  nextAttemptAt?: Date;
  /** Omit to keep the first uncertain attempt. Explicit null clears it. */
  uncertainSinceAt?: Date | null;
}

// Only eligibility failures justify canceling a retry. Leave programming and transient errors visible.
const retryRefusals = new Set([
  "email_erased", "customer_erased", "email_outbox_suppressed", "email_outbox_generation_check",
  "email_outbox_customer", "email_outbox_card_required", "email_outbox_request", "email_outbox_receipt_check",
  "email_outbox_refs_check", "order_not_active", "media_order_ineligible", "media_edition_restricted", "media_card_ineligible",
]);
// These refusals cannot become eligible again under 0012, so claimNext cancels them via CAS instead of stalling the queue.
export const permanentClaimRefusals: ReadonlySet<string> = new Set([
  "email_outbox_suppressed", "email_erased", "customer_erased",
  "email_outbox_generation_check", "email_outbox_request", "email_outbox_receipt_check",
]);
/** What `onSkipped` gets for a mail whose order or buyer was locked. It is due again at once. */
export const MAIL_BUSY = "busy";
const enqueueRefusals = new Map<string, "exists" | "suppressed" | "erased">([
  ["email_outbox_idempotency_idx", "exists"], ["email_outbox_suppressed", "suppressed"], ["email_erased", "erased"], ["customer_erased", "erased"],
]);
type PickedMail = { id: string; status: Delivery["status"]; attempts: number; leaseToken: string | null };

/** Relational delivery queue. Render from references only after a successful claim. */
export class PostgresMailOutbox extends MailStore {
  /** With `within`, the mail and the work of that transaction are stored together or not at all. */
  async enqueue(input: MailEnqueue, within?: PlaneCTransaction): Promise<"created" | "exists" | "suppressed" | "erased"> {
    const { id, templateName, idempotencyKey, orderId, orderGeneration, orderItemId, customerId,
      deletionReceiptId, deletionReceiptRevision, recipientEmail, templateRefs } = input;
    const delivery = {
      id, templateName, idempotencyKey, orderId, orderGeneration, orderItemId, customerId,
      deletionReceiptId, deletionReceiptRevision, recipientEmail, recipientEmailHmac: this.digest(recipientEmail),
      templateRefs: structuredClone(templateRefs),
    };
    const add = async (tx: PlaneCTransaction) => {
      // Check idempotency before insert: BEFORE INSERT triggers fire before ON CONFLICT DO NOTHING,
      // so redeliveries after a later hold, suppression, or erasure would otherwise throw or misclassify.
      const [existing] = await tx.select({ id: mail.id }).from(mail).where(eq(mail.idempotencyKey, idempotencyKey));
      if (existing) return "exists";
      const added = await tx.insert(mail).values(delivery).onConflictDoNothing({ target: mail.idempotencyKey })
        .returning({ id: mail.id });
      return added.length ? "created" : "exists";
    };
    if (within) await within.execute(sql`savepoint enqueue_mail`);
    try {
      const result = within ? await add(within) : await this.database.withTransaction(add);
      if (within) await within.execute(sql`release savepoint enqueue_mail`);
      return result;
    } catch (error) {
      const { constraint } = safeDbError(error);
      const answer = constraint ? enqueueRefusals.get(constraint) : undefined;
      // Everything else ends the transaction around it too, which may have to run again as a whole.
      if (!answer) throw error;
      // The refused insert goes, the work before it stays.
      if (within) await within.execute(sql`rollback to savepoint enqueue_mail; release savepoint enqueue_mail`);
      return answer;
    }
  }

  /**
   * Claims the next eligible due row. Permanently ineligible rows (suppressed, erased, superseded)
   * are canceled via CAS in a separate short transaction so they cannot stall the queue. Other
   * eligibility refusals, and rows that stay locked through the retries, are skipped up to `maxSkips` and reported via `onSkipped`.
   */
  async claimNext(options: ClaimOptions): Promise<MailDeliveryClaim | null> {
    const maxSkips = options.maxSkips ?? 25;
    const maxCancels = options.maxCancels ?? 100;
    if (!Number.isInteger(maxSkips) || maxSkips < 0) throw new DatabaseUsageError("Invalid maxSkips");
    if (!Number.isInteger(maxCancels) || maxCancels < 0) throw new DatabaseUsageError("Invalid maxCancels");
    const skipped: string[] = [...(options.excludeIds ?? [])];
    let skipCount = 0;
    let cancelCount = 0;
    while (true) {
      let picked: PickedMail | undefined;
      try {
        return await this.take(options, undefined, skipped, (candidate) => {
          picked = candidate;
        });
      } catch (error) {
        const { sqlState, constraint } = safeDbError(error);
        // Somebody had the order or the buyer all through the retries. The mail after it need not wait for that.
        if (picked && isRetryableTransactionError(error) && skipCount < maxSkips) {
          options.onSkipped?.(picked.id, MAIL_BUSY);
          skipCount++;
          skipped.push(picked.id);
          continue;
        }
        if (!picked || sqlState !== "23514" || !constraint || !(retryRefusals.has(constraint) || permanentClaimRefusals.has(constraint))) {
          throw error;
        }
        if (permanentClaimRefusals.has(constraint) && cancelCount < maxCancels) {
          cancelCount++;
          const canceled = await this.cancelPicked(picked);
          if (!canceled) skipped.push(picked.id);
          options.onSkipped?.(picked.id, constraint);
          continue;
        }
        options.onSkipped?.(picked.id, constraint);
        if (skipCount >= maxSkips) throw error;
        skipCount++;
        skipped.push(picked.id);
      }
    }
  }

  /** Where the mail with this key stands, for a worker whose lease was no longer the row's. */
  async stateOf(idempotencyKey: string, nowMs: number): Promise<MailOutboxState | null> {
    const [row] = await this.database.db.select().from(mail).where(eq(mail.idempotencyKey, idempotencyKey));
    if (!row) return null;
    if (row.status === "sent" && row.providerMessageId) return { state: "sent", providerId: row.providerMessageId };
    if (row.status === "suppressed") return { state: "suppressed", uncertainSinceMs: row.uncertainSinceAt?.getTime() ?? null };
    if (row.status === "failed" || row.status === "canceled") {
      return { state: "failed", code: row.status === "canceled" ? "canceled" : row.lastErrorCode ?? "failed" };
    }
    return {
      state: "pending", code: row.lastErrorCode, retryAtMs: row.nextAttemptAt.getTime(), leased: (row.leaseExpiresAt?.getTime() ?? 0) > nowMs,
    };
  }

  /** Cancels what has waited longer than this, and returns the ids. Not what a worker is sending at this moment. */
  async cancelOlderThan(ageMs: number, limit = 500): Promise<string[]> {
    return this.database.withTransaction(async (tx) => {
      const { rows } = await tx.execute<{ id: string }>(sql`update ${mail} set status = 'canceled' where id in (
        select id from ${mail} where (status = 'pending' or (status = 'sending' and lease_expires_at <= clock_timestamp()))
          and created_at < now() - ${ageMs}::double precision * interval '1 millisecond'
        order by created_at limit ${limit} for update skip locked) returning id`);
      return rows.map(({ id }) => id);
    });
  }

  /** Cancels a pending or expired-lease delivery without raw SQL. */
  async cancel({ id }: { id: string }): Promise<boolean> {
    return this.database.withTransaction(async (tx) => {
      const changed = await tx.update(mail).set({ status: "canceled" }).where(and(
        eq(mail.id, id),
        or(eq(mail.status, "pending"), and(eq(mail.status, "sending"), lte(mail.leaseExpiresAt, sql`clock_timestamp()`))),
      )).returning({ id: mail.id });
      return changed.length > 0;
    });
  }

  private async cancelPicked(picked: PickedMail): Promise<boolean> {
    const unchanged = picked.status === "sending" && picked.leaseToken !== null
      ? and(eq(mail.id, picked.id), eq(mail.status, "sending"), eq(mail.leaseToken, picked.leaseToken), lte(mail.leaseExpiresAt, sql`clock_timestamp()`))
      : and(eq(mail.id, picked.id), eq(mail.status, "pending"), eq(mail.attempts, picked.attempts));
    return this.database.withTransaction(async (tx) => {
      const changed = await tx.update(mail).set({ status: "canceled" }).where(unchanged).returning({ id: mail.id });
      return changed.length > 0;
    });
  }

  claim({ id, ...options }: Pick<ClaimOptions, "nowMs" | "leaseMs"> & { id: string }): Promise<MailDeliveryClaim | null> {
    return this.take(options, id);
  }

  private async take(
    { nowMs, leaseMs }: Pick<ClaimOptions, "nowMs" | "leaseMs">,
    id?: string,
    skipped: string[] = [],
    onPicked?: (picked: PickedMail | undefined) => void,
  ): Promise<MailDeliveryClaim | null> {
    if (!Number.isSafeInteger(nowMs ?? 0) || (nowMs ?? 0) < 0 || !Number.isSafeInteger(leaseMs) || leaseMs <= 0 ||
        (nowMs ?? 0) + leaseMs >= Date.UTC(10000, 0)) throw new DatabaseUsageError("Invalid mail lease times");
    // Include the whole requested millisecond (Postgres stores microseconds), capped by the server clock.
    const due = nowMs === undefined ? sql`statement_timestamp()` : sql`least(statement_timestamp(), to_timestamp(${nowMs}::double precision / 1000) + interval '999 microseconds')`;
    return this.database.withTransaction(async (tx) => {
      onPicked?.(undefined);
      const [before] = await tx.select({
        id: mail.id, status: mail.status, attempts: mail.attempts, leaseToken: mail.leaseToken, uncertain: mail.uncertainSinceAt,
      }).from(mail)
        .where(and(
          id === undefined ? undefined : eq(mail.id, id),
          skipped.length ? notInArray(mail.id, skipped) : undefined,
          or(
            and(eq(mail.status, "pending"), lte(mail.nextAttemptAt, due)),
            and(eq(mail.status, "sending"), lte(mail.leaseExpiresAt, due)),
          ),
        ))
        .orderBy(sql`coalesce(${mail.leaseExpiresAt}, ${mail.nextAttemptAt})`, mail.id)
        .limit(1).for("update", { skipLocked: true });
      if (!before) return null;
      onPicked?.(before);
      const [row] = await tx.update(mail).set({
        status: "sending", attempts: sql`${mail.attempts} + 1`, leaseToken: randomUUID(),
        // Use the database clock so a worker lagging behind wall time cannot write an expired lease.
        leaseExpiresAt: sql`clock_timestamp() + ${leaseMs}::double precision * interval '1 millisecond'`,
      }).where(eq(mail.id, before.id)).returning();
      if (!row?.leaseToken || !row.recipientEmail) throw new Error("Incomplete mail claim");
      return { row: { ...row, leaseToken: row.leaseToken, recipientEmail: row.recipientEmail }, previousUncertainSinceAt: before.uncertain };
    });
  }

  async settle(input: MailSettlement): Promise<boolean | "canceled"> {
    const { id, leaseToken, outcome, providerMessageId, lastErrorCode, nextAttemptAt, uncertainSinceAt } = structuredClone(input);
    if (outcome === "pending" && !(nextAttemptAt instanceof Date && Number.isFinite(nextAttemptAt.getTime()))) {
      throw new DatabaseUsageError("A pending settlement needs a valid nextAttemptAt");
    }
    const holds = held({ id, leaseToken });
    try {
      return await this.database.withTransaction(async (tx) => {
        const changed = await tx.update(mail).set({
          status: outcome, providerMessageId, lastErrorCode: lastErrorCode ?? null, nextAttemptAt, uncertainSinceAt,
          sentAt: outcome === "sent" ? sql`clock_timestamp()` : null,
        }).where(holds).returning({ id: mail.id });
        return changed.length > 0;
      });
    } catch (error) {
      const { sqlState, constraint } = safeDbError(error);
      if (outcome !== "pending" || sqlState !== "23514" || !constraint || !retryRefusals.has(constraint)) throw error;
      // The failed retry (including any deferred check) rolled back. Another worker may have taken over.
      return this.database.withTransaction(async (tx) => {
        const changed = await tx.update(mail).set({ status: "canceled", uncertainSinceAt }).where(holds).returning({ id: mail.id });
        return changed.length ? "canceled" : false;
      });
    }
  }

  async acknowledgeLate(input: { id: string; providerMessageId: string; sentAt: Date }): Promise<boolean> {
    const { id, providerMessageId, sentAt } = structuredClone(input);
    return this.database.withTransaction(async (tx) => {
      const changed = await tx.update(mail).set({ status: "sent", providerMessageId, sentAt })
        .where(and(eq(mail.id, id), eq(mail.status, "canceled"), gt(mail.attempts, 0))).returning({ id: mail.id });
      return changed.length > 0;
    });
  }
}
