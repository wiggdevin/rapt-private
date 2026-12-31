import { and, asc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import type { HandledEvent, InboxEvent, InboxLane } from "../stripe/events.js";
import type { FailureCode } from "../stripe/failures.js";
import type { ClaimedEvent, InboxOutcome, WebhookInbox } from "../stripe/ports.js";
import { restrictionOf, type Restriction } from "../stripe/restrictions.js";
import type { PlaneCDatabase, PlaneCTransaction } from "./client.js";
import { paymentRestrictions, pendingRestrictions, stripeEvents } from "./schema.js";
import { claimable } from "./schema/stripe-events.js";

/** Below the processor's `callTimeoutMs`, and above the pool's lock timeout, so that a wait ends as one. */
const STATEMENT_TIMEOUT_MS = 6_000;

const clock = sql`clock_timestamp()`;
const clockPlus = (ms: number) => sql`clock_timestamp() + ${ms}::double precision * interval '1 millisecond'`;

const stored = {
  id: stripeEvents.id,
  eventId: stripeEvents.eventId,
  type: stripeEvents.type,
  createdAt: sql`extract(epoch from ${stripeEvents.occurredAt})`.mapWith(Number),
  livemode: stripeEvents.livemode,
  apiVersion: stripeEvents.apiVersion,
  startLane: stripeEvents.startLane,
  facts: stripeEvents.facts,
  attempt: stripeEvents.attempt,
};
type StoredRow = Pick<typeof stripeEvents.$inferSelect, Exclude<keyof typeof stored, "createdAt">> & { createdAt: number };

/** The event as it was stored, or null for a type that we do not act on. The facts are not checked here. */
function eventOf({ eventId, type, createdAt, livemode, apiVersion, startLane, facts }: StoredRow): HandledEvent | null {
  if (startLane === null || facts === null) return null;
  return { eventId, type, createdAt, livemode, apiVersion, handled: true, lane: startLane, facts };
}

function rowOf(event: InboxEvent): typeof stripeEvents.$inferInsert {
  const { eventId, type, livemode, apiVersion } = event;
  const base = { eventId, type, occurredAt: new Date(event.createdAt * 1_000), livemode, apiVersion };
  if (!event.handled) return { ...base, status: "ignored" };
  const facts = structuredClone(event.facts);
  return {
    ...base,
    status: "waiting",
    startLane: event.lane,
    lane: event.lane,
    facts,
    stripePaymentIntentId: facts.paymentIntentId,
    stripeChargeId: facts.kind === "checkout_session" ? null : facts.chargeId,
  };
}

const pendingRow = ({ eventId, paymentIntentId, chargeId, hold }: Restriction) => ({
  eventId,
  stripePaymentIntentId: paymentIntentId,
  stripeChargeId: chargeId,
  hold,
});

/** Locks the row, in a statement of its own: only the ones after it see what was committed during the wait. */
async function lockRow(tx: PlaneCTransaction, eventId: string): Promise<StoredRow | undefined> {
  return (await tx.select(stored).from(stripeEvents).where(eq(stripeEvents.eventId, eventId)).for("update"))[0];
}

const addPending = (tx: PlaneCTransaction, row: ReturnType<typeof pendingRow>) =>
  tx.insert(pendingRestrictions).values(row).onConflictDoNothing({ target: pendingRestrictions.eventId });

/** Whether the permanent restriction of this event is in, with the same two ids (`sameRestriction`). */
async function isPermanent(tx: PlaneCTransaction, row: ReturnType<typeof pendingRow>): Promise<boolean> {
  const { eventId, stripePaymentIntentId, stripeChargeId } = paymentRestrictions;
  const found = await tx
    .select({ eventId })
    .from(paymentRestrictions)
    .where(
      sql`${eventId} = ${row.eventId} and ${stripePaymentIntentId} is not distinct from ${row.stripePaymentIntentId} and ${stripeChargeId} is not distinct from ${row.stripeChargeId}`,
    );
  return found.length > 0;
}

/**
 * The inbox on Postgres. The rules are on `WebhookInbox` in src/stripe/ports.ts, src/stripe/memory.ts is the reference.
 *
 * Every method is one short transaction, and no error is caught in it. What changes a stored event locks its row first.
 * No lock here is one that a payment, a refund or an order takes. Input is copied before the first `await`, because
 * `withTransaction` may run its callback more than once.
 */
export class PostgresWebhookInbox implements WebhookInbox {
  constructor(private readonly database: PlaneCDatabase) {}

  async insertIfNew(event: InboxEvent, pending: Restriction | null): Promise<"inserted" | "duplicate"> {
    const row = rowOf(event);
    const restriction = pending && pendingRow(pending);
    return this.unit(async (tx) => {
      const { eventId } = stripeEvents;
      // Waits for another delivery that is storing the same event, and then knows how that ended.
      const added = await tx.insert(stripeEvents).values(row).onConflictDoNothing({ target: eventId }).returning({ eventId });
      if (added.length === 0) return "duplicate";
      if (restriction) await addPending(tx, restriction);
      return "inserted";
    });
  }

  async ensurePending(eventId: string, delivered: Restriction | null): Promise<void> {
    const instead = delivered && pendingRow(delivered);
    await this.unit(async (tx) => {
      // Also makes this take turns with the handover, which would otherwise leave behind what is added here.
      const row = await lockRow(tx, eventId);
      if (!row) throw new Error("event is not stored");
      const needed = neededBy(row) ?? instead;
      if (needed && !(await isPermanent(tx, needed))) await addPending(tx, needed);
    });
  }

  async claim(request: { lane: InboxLane; limit: number; leaseMs: number }): Promise<ClaimedEvent[]> {
    const { lane, limit, leaseMs } = request;
    const { id, dueAt, attempt } = stripeEvents;
    return this.unit(async (tx) => {
      const due = await tx
        .select({ id })
        .from(stripeEvents)
        // The time of the statement and not of the clock, which the index cannot use.
        .where(and(eq(stripeEvents.lane, lane), claimable, lte(dueAt, sql`statement_timestamp()`)))
        .orderBy(asc(dueAt), asc(id))
        .limit(limit)
        .for("update", { skipLocked: true });
      if (due.length === 0) return [];
      const ids = due.map((row) => row.id);
      const leased = await tx
        .update(stripeEvents)
        .set({ status: "leased", attempt: sql`${attempt} + 1`, dueAt: clockPlus(leaseMs) })
        .where(inArray(id, ids))
        .returning(stored);
      return leased
        .sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id))
        .map((row) => ({ event: eventOf(row)!, lane, attempt: row.attempt }));
    });
  }

  async moveToAccounting(claimed: ClaimedEvent): Promise<boolean> {
    return this.withLease(
      claimed,
      { lane: "accounting", status: "waiting", dueAt: clock, note: null },
      async (tx, row) => {
        // From the row, not from `claimed`: what the worker was given may name another payment.
        const needed = neededBy(row);
        return needed === null || isPermanent(tx, needed);
      },
      async (tx, row) => {
        // If the row calls for none, a pending one came from a later delivery. Nothing replaces it, so it stays.
        if (neededBy(row)) await tx.delete(pendingRestrictions).where(eq(pendingRestrictions.eventId, row.eventId));
      },
    );
  }

  async complete(claimed: ClaimedEvent, outcome: InboxOutcome): Promise<boolean> {
    const review = outcome.status === "needs_review" ? outcome : null;
    return this.withLease(claimed, { status: outcome.status, note: review?.reason ?? null, hold: review?.hold ?? null });
  }

  async release(claimed: ClaimedEvent, retry: { delayMs: number; failure: FailureCode }): Promise<boolean> {
    return this.withLease(claimed, { status: "waiting", dueAt: clockPlus(retry.delayMs), note: retry.failure });
  }

  /** Makes `change` if the lease still holds after the wait for the row, and `allowed` agrees. Otherwise changes nothing. */
  private async withLease(
    { event: { eventId }, attempt }: ClaimedEvent,
    change: PgUpdateSetSource<typeof stripeEvents>,
    allowed: (tx: PlaneCTransaction, row: StoredRow) => Promise<boolean> = async () => true,
    afterwards: (tx: PlaneCTransaction, row: StoredRow) => Promise<void> = async () => undefined,
  ): Promise<boolean> {
    return this.unit(async (tx) => {
      const row = await lockRow(tx, eventId);
      if (!row || !(await allowed(tx, row))) return false;
      const { id, status, dueAt } = stripeEvents;
      const holds = and(eq(id, row.id), eq(status, "leased"), eq(stripeEvents.attempt, attempt), gt(dueAt, clock));
      const changed = await tx.update(stripeEvents).set(change).where(holds).returning({ id });
      if (changed.length === 0) return false;
      await afterwards(tx, row);
      return true;
    });
  }

  private unit<T>(work: (tx: PlaneCTransaction) => Promise<T>): Promise<T> {
    return this.database.withTransaction(work, { statementTimeoutMs: STATEMENT_TIMEOUT_MS });
  }
}

/** The pending restriction that the stored event calls for. */
function neededBy(row: StoredRow): ReturnType<typeof pendingRow> | null {
  const event = eventOf(row);
  const needed = event && restrictionOf(event);
  return needed && pendingRow(needed);
}
