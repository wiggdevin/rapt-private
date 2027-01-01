import { and, eq, gt, inArray, isNull, lte, notInArray, or, sql } from "drizzle-orm";
import type { PlaneCDatabase } from "./client.js";
import { DatabaseUsageError, safeDbError } from "./errors.js";
import { printJobItems, printJobs as jobs } from "./schema.js";

const printEligibilityRefusals = new Set([
  "order_not_active", "print_jobs_order_ineligible", "print_jobs_edition_restricted", "print_jobs_card_ineligible",
]);

type Job = typeof jobs.$inferSelect;
type Lease = Pick<Job, "id" | "attempts"> & { leaseOwner: string };
type PrintLine = { orderItemId: string; copyId: string; artworkSha256: string };
type NewJob = Pick<typeof jobs.$inferInsert,
  "id" | "orderId" | "orderGeneration" | "vendor" | "idempotencyKey" | "fulfillmentMode" | "costCents" | "nextAttemptAt"
> & { items: readonly PrintLine[] };

const clock = sql`clock_timestamp()`;
const due = sql`statement_timestamp()`;

function expiry(leaseMs: number) {
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw new DatabaseUsageError("Invalid print lease duration");
  return sql`clock_timestamp() + ${leaseMs}::double precision * interval '1 millisecond'`;
}

function attempt({ id, leaseOwner, attempts }: Lease) {
  return and(eq(jobs.id, id), eq(jobs.status, "submitting"), eq(jobs.leaseOwner, leaseOwner), eq(jobs.attempts, attempts));
}

export class PostgresPrintStore {
  constructor(private readonly database: PlaneCDatabase) {}

  /** Insert the job and all card bindings atomically. The line guard locks parents before the queued job. */
  async enqueuePrintJob(input: NewJob): Promise<void> {
    const { id, orderId, orderGeneration, vendor, idempotencyKey, fulfillmentMode, costCents, nextAttemptAt, items } = structuredClone(input);
    if (!items.length) throw new DatabaseUsageError("A print job needs at least one card");
    const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const lines = items.map(({ orderItemId, copyId, artworkSha256 }) => ({
      printJobId: id, orderId, orderItemId, copyId, artworkSha256,
    })).sort((a, b) => compareText(a.orderItemId, b.orderItemId) || compareText(a.copyId, b.copyId));
    await this.database.withTransaction(async (tx) => {
      await tx.insert(jobs).values({ id, orderId, orderGeneration, vendor, idempotencyKey, fulfillmentMode, costCents, nextAttemptAt });
      await tx.insert(printJobItems).values(lines);
    });
  }

  async claimNextPrintJob({
    leaseOwner,
    leaseMs,
    maxSkips = 25,
    onSkipped,
  }: {
    leaseOwner: string;
    leaseMs: number;
    maxSkips?: number;
    onSkipped?: (id: string, constraint: string) => void;
  }): Promise<(Job & Lease) | null> {
    if (!Number.isInteger(maxSkips) || maxSkips < 0) throw new DatabaseUsageError("Invalid maxSkips");
    const leaseExpiresAt = expiry(leaseMs);
    const skipped: string[] = [];
    for (let i = 0; i <= maxSkips; i++) {
      let candidateId: string | undefined;
      try {
        return await this.database.withTransaction(async (tx) => {
          // Lock only the job here. With that lock held we must never wait for parents. 0010's
          // rapt_print_check_claim probes order, fence, sorted editions/cards and payment without
          // waiting, releases the probe locks, then checks again at commit. Contention raises 40001.
          const [next] = await tx.select({ id: jobs.id }).from(jobs).where(and(
            skipped.length ? notInArray(jobs.id, skipped) : undefined,
            lte(jobs.nextAttemptAt, due),
            or(eq(jobs.status, "queued"), and(eq(jobs.status, "submitting"), lte(jobs.leaseExpiresAt, due))),
          )).orderBy(jobs.nextAttemptAt, jobs.id).limit(1).for("update", { skipLocked: true });
          if (!next) return null;
          candidateId = next.id;
          const [row] = await tx.update(jobs).set({
            status: "submitting", leaseOwner, leaseExpiresAt, attempts: sql`${jobs.attempts} + 1`,
          }).where(eq(jobs.id, next.id)).returning();
          if (!row?.leaseOwner) throw new Error("Incomplete print claim");
          return { ...row, leaseOwner: row.leaseOwner };
        });
      } catch (error) {
        const { sqlState, constraint } = safeDbError(error);
        if (!candidateId || sqlState !== "23514" || !constraint || !printEligibilityRefusals.has(constraint) || i === maxSkips) {
          throw error;
        }
        skipped.push(candidateId);
        onSkipped?.(candidateId, constraint);
      }
    }
    return null;
  }

  /** Only submitting can hold a lease. Recheck eligibility just before handoff and optionally extend that lease. */
  async markSubmitting(input: Lease & { leaseMs?: number }): Promise<boolean> {
    const live = and(attempt(input), gt(jobs.leaseExpiresAt, clock));
    const leaseExpiresAt = input.leaseMs === undefined ? undefined : sql`greatest(${jobs.leaseExpiresAt}, ${expiry(input.leaseMs)})`;
    return this.database.withTransaction(async (tx) => {
      const changed = await tx.update(jobs).set({ status: "submitting", leaseExpiresAt }).where(live).returning({ id: jobs.id });
      return changed.length > 0;
    });
  }

  /** An acknowledgement may arrive after expiry or a hold, but never overwrite a newer attempt. Callers must reconcile when false is returned (for example if the job was cancelled mid-flight). */
  async recordPrintSubmitted(input: Lease & { vendorOrderId: string; submittedAt?: Date | null; costCents?: number | null }): Promise<boolean> {
    const current = attempt(input);
    const { vendorOrderId, submittedAt, costCents } = structuredClone(input);
    return this.database.withTransaction(async (tx) => {
      const changed = await tx.update(jobs).set({
        status: "accepted", vendorOrderId, submittedAt: submittedAt ?? clock, costCents: costCents ?? undefined, lastErrorCode: null,
      }).where(and(current, isNull(jobs.vendorOrderId))).returning({ id: jobs.id });
      return changed.length > 0;
    });
  }

  /** A worker can report a failed submission. Later vendor events must identify the accepted order. */
  async recordPrintOutcome(input:
    | (Lease & { status: "failed"; lastErrorCode: string })
    | { id: string; vendorOrderId: string; status: "in_production" | "shipped" | "delivered" | "failed";
        lastErrorCode?: string; occurredAt?: Date; leaseOwner?: never; attempts?: never }
  ): Promise<boolean> {
    const { status, lastErrorCode } = input;
    const at = "occurredAt" in input && input.occurredAt ? new Date(input.occurredAt) : clock;
    const allowedFrom: Record<"in_production" | "shipped" | "delivered" | "failed", readonly Job["status"][]> = {
      in_production: ["accepted"],
      shipped: ["accepted", "in_production"],
      delivered: ["accepted", "in_production", "shipped"],
      failed: ["accepted", "in_production", "shipped"],
    };
    const current = input.leaseOwner !== undefined
      ? and(attempt(input), gt(jobs.leaseExpiresAt, clock))
      : and(eq(jobs.id, input.id), eq(jobs.vendorOrderId, input.vendorOrderId), inArray(jobs.status, allowedFrom[status]));
    return this.database.withTransaction(async (tx) => {
      const changed = await tx.update(jobs).set({
        status, lastErrorCode: lastErrorCode ?? null,
        shippedAt: status === "shipped" ? at : undefined, deliveredAt: status === "delivered" ? at : undefined,
      }).where(current).returning({ id: jobs.id });
      return changed.length > 0;
    });
  }

  /** An order-level stop remains possible after a hold. Workers supply their attempt as well. */
  async cancelPrintJob(input: Lease | { id: string; attempts?: never; leaseOwner?: never }): Promise<boolean> {
    const current = input.leaseOwner !== undefined ? attempt(input)
      : and(eq(jobs.id, input.id), inArray(jobs.status, ["queued", "submitting", "accepted", "in_production", "shipped"]));
    return this.database.withTransaction(async (tx) => {
      const changed = await tx.update(jobs).set({ status: "cancelled" }).where(current).returning({ id: jobs.id });
      return changed.length > 0;
    });
  }
}
