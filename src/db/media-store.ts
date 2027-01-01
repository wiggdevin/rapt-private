import { and, eq, gt, isNull, lte, ne, notInArray, or, sql } from "drizzle-orm";
import type { ExternalCopyKind } from "../deletion/ports.js";
import type { PlaneCDatabase } from "./client.js";
import { DatabaseUsageError, safeDbError } from "./errors.js";
import { modeBJobs as jobs, registeredMediaCopies as copies, stagingUploadGrants } from "./schema.js";

const mediaEligibilityRefusals = new Set([
  "order_not_active", "media_order_ineligible", "media_edition_restricted", "media_card_ineligible",
]);

type Job = typeof jobs.$inferSelect;
type NewJob = Pick<typeof jobs.$inferInsert, "id" | "orderId" | "orderGeneration" | "attempt" | "stagingKey" | "priority" | "availableAt">;
type MediaCopy = Omit<typeof copies.$inferInsert, "deletedAt" | "location"> & { location: "internal" | ExternalCopyKind };
type Lease = Pick<Job, "id" | "runCount"> & { leaseOwner: string };
type Step = {
  status: "queued" | "qa_passed" | "qa_flagged" | "promoted" | "cancelled" | "rejected_stale" | "failed";
  lastErrorCode?: string | null;
  availableAt?: Date;
};

const clock = sql`clock_timestamp()`;
const due = sql`statement_timestamp()`;
function expiry(leaseMs: number) {
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw new DatabaseUsageError("Invalid media lease duration");
  return sql`clock_timestamp() + ${leaseMs}::double precision * interval '1 millisecond'`;
}

function holds({ id, leaseOwner, runCount }: Lease, stopping = false) {
  return and(eq(jobs.id, id), eq(jobs.status, "running"), eq(jobs.leaseOwner, leaseOwner),
    eq(jobs.runCount, runCount), stopping ? undefined : gt(jobs.leaseExpiresAt, clock));
}

/** Eligibility is checked by 0011 on the write and again at commit. Do no vendor work until commit succeeds. */
export class PostgresMediaStore {
  constructor(private readonly database: PlaneCDatabase) {}

  /** Record the key binding after the deletion store has authorized the staging grant. */
  async recordUploadGrant(input: typeof stagingUploadGrants.$inferInsert): Promise<void> {
    const grant = structuredClone(input);
    await this.database.withTransaction(async (tx) => {
      await tx.insert(stagingUploadGrants).values(grant);
    });
  }

  async registerMediaCopy(input: MediaCopy): Promise<void> {
    const copy = structuredClone(input);
    await this.database.withTransaction(async (tx) => {
      await tx.insert(copies).values(copy);
    });
  }

  /** The guard requires the exact external copy's confirmation and stamps the first deletion. */
  async markMediaCopyDeleted({ id }: { id: string }): Promise<boolean> {
    return this.database.withTransaction(async (tx) => {
      const changed = await tx.update(copies).set({ deletedAt: clock })
        .where(and(eq(copies.id, id), isNull(copies.deletedAt))).returning({ id: copies.id });
      return changed.length > 0;
    });
  }

  async enqueueModeBJob(input: NewJob): Promise<void> {
    const { id, orderId, orderGeneration, attempt, stagingKey, priority, availableAt } = structuredClone(input);
    await this.database.withTransaction(async (tx) => {
      await tx.insert(jobs).values({ id, orderId, orderGeneration, attempt, stagingKey, priority, availableAt });
    });
  }

  /**
   * Claims the next eligible due job. Because `0011_media.sql` validates eligibility on every update,
   * refused rows cannot be deferred while remaining queued; they are skipped up to `maxSkips` and
   * reported synchronously via `onSkipped` so the caller can cancel or pass `excludeIds`.
   */
  async claimNextModeBJob({
    leaseOwner,
    leaseMs,
    maxSkips = 25,
    excludeIds,
    onSkipped,
  }: {
    leaseOwner: string;
    leaseMs: number;
    maxSkips?: number;
    excludeIds?: readonly string[];
    onSkipped?: (id: string, constraint: string) => void;
  }): Promise<(Job & Lease) | null> {
    if (!Number.isInteger(maxSkips) || maxSkips < 0) throw new DatabaseUsageError("Invalid maxSkips");
    const leaseExpiresAt = expiry(leaseMs);
    const skipped: string[] = [...(excludeIds ?? [])];
    for (let skipCount = 0; ; ) {
      let candidateId: string | undefined;
      try {
        return await this.database.withTransaction(async (tx) => {
          candidateId = undefined;
          const [next] = await tx.select({ id: jobs.id }).from(jobs).where(and(
            skipped.length ? notInArray(jobs.id, skipped) : undefined,
            or(
              and(eq(jobs.status, "queued"), lte(jobs.availableAt, due)),
              and(eq(jobs.status, "running"), lte(jobs.leaseExpiresAt, due)),
            ),
          )).orderBy(jobs.priority, jobs.availableAt, jobs.id).limit(1).for("update", { skipLocked: true });
          if (!next) return null;
          candidateId = next.id;
          const [row] = await tx.update(jobs).set({
            status: "running", leaseOwner, leaseExpiresAt, runCount: sql`${jobs.runCount} + 1`,
          }).where(eq(jobs.id, next.id)).returning();
          if (!row?.leaseOwner) throw new Error("Incomplete media claim");
          return { ...row, leaseOwner: row.leaseOwner };
        });
      } catch (error) {
        const { sqlState, constraint } = safeDbError(error);
        if (!candidateId || sqlState !== "23514" || !constraint || !mediaEligibilityRefusals.has(constraint)) {
          throw error;
        }
        onSkipped?.(candidateId, constraint);
        if (skipCount >= maxSkips) throw error;
        skipCount++;
        skipped.push(candidateId);
      }
    }
  }

  async renewModeBJobLease(input: Lease & { leaseMs: number }): Promise<boolean> {
    const current = holds(input);
    const leaseExpiresAt = sql`greatest(${jobs.leaseExpiresAt}, ${expiry(input.leaseMs)})`;
    return this.database.withTransaction(async (tx) => {
      const changed = await tx.update(jobs).set({ leaseExpiresAt }).where(current).returning({ id: jobs.id });
      return changed.length > 0;
    });
  }

  /** Unleased QA and requeue cannot advance a running job. An independent stop needs no worker lease. */
  async transitionModeBJob(input: Step & (Lease | { id: string; leaseOwner?: never; runCount?: never })): Promise<boolean> {
    const { id, status, lastErrorCode, availableAt } = structuredClone(input);
    const stopping = status === "cancelled" || status === "rejected_stale" || status === "failed";
    const terminalForStop = status === "failed"
      ? ["promoted", "cancelled", "rejected_stale", "failed"]
      : ["promoted", "cancelled", "rejected_stale"];
    const current = input.leaseOwner !== undefined ? holds(input, stopping)
      : and(eq(jobs.id, id), stopping ? notInArray(jobs.status, terminalForStop) : ne(jobs.status, "running"));
    return this.database.withTransaction(async (tx) => {
      const changed = await tx.update(jobs).set({ status, lastErrorCode: lastErrorCode ?? null, availableAt })
        .where(current).returning({ id: jobs.id });
      return changed.length > 0;
    });
  }

  /**
   * Write-once while the lease is still live (`0011_media.sql` refuses updates on an expired running
   * lease without incrementing `run_count`). Callers must reconcile when false is returned.
   */
  async recordVendorJobId(input: Lease & { aiVendorJobId: string }): Promise<boolean> {
    const current = holds(input);
    const { aiVendorJobId } = input;
    return this.database.withTransaction(async (tx) => {
      const changed = await tx.update(jobs).set({ aiVendorJobId })
        .where(and(current, isNull(jobs.aiVendorJobId))).returning({ id: jobs.id });
      return changed.length > 0;
    });
  }
}
