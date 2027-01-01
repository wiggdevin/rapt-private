import { and, asc, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import {
  QaQueueError, type ExceptionQueuePort, type QaDecisionStorePort, type QaExceptionFilter, type QaExceptionRecord, type QaOrderState,
  type QaOrderStatePort, type QaQueueErrorCode, type QaResolution, type QaReviewEvent, type QaStoreOptions,
} from "../qa/ports.js";
import { QaOpaqueIdSchema, type QaAssetKey, type QaDecisionRecord } from "../qa/types.js";
import type { PlaneCDatabase, PlaneCQueryable, PlaneCTransaction } from "./client.js";
import { DatabaseUsageError, safeDbError } from "./errors.js";
import { orderFences, qaDecisions as decisions, qaExceptions as exceptions, qaReviewEvents as events } from "./schema.js";

const iso = (time: Date | null) => time && time.toISOString();

/** The rows go back as they are. The gate checks them strictly before it trusts them. */
const decisionOf = ({ decidedAt, ...row }: typeof decisions.$inferSelect): QaDecisionRecord => ({ ...row, decidedAt: decidedAt.toISOString() });
const exceptionOf = ({ row, decision }: { row: typeof exceptions.$inferSelect; decision: typeof decisions.$inferSelect }): QaExceptionRecord => ({
  ...row, decision: decisionOf(decision), createdAt: row.createdAt.toISOString(),
  claimedAt: iso(row.claimedAt), claimExpiresAt: iso(row.claimExpiresAt), resolvedAt: iso(row.resolvedAt),
});

const exceptionsIn = (database: PlaneCQueryable) => database.select({ row: getTableColumns(exceptions), decision: getTableColumns(decisions) })
  .from(exceptions).innerJoin(decisions, eq(decisions.decisionId, exceptions.decisionId)).$dynamic();

/**
 * The signal is looked at before each statement and before the commit, and an aborted transaction writes nothing. A
 * statement that runs already is not cut off: the statement timeout ends it.
 */
export class PostgresQaDecisionStore implements QaDecisionStorePort {
  constructor(private readonly database: PlaneCDatabase) {}

  find(key: QaAssetKey, { signal }: QaStoreOptions = {}): Promise<QaDecisionRecord | null> {
    return this.read(this.database.db, key, signal);
  }

  /** Refused with `order_not_active` once the deletion of the order has begun. Its earlier rows are gone by then. */
  async insertIfAbsent(record: QaDecisionRecord, { signal }: QaStoreOptions = {}): Promise<QaDecisionRecord> {
    const { decidedAt, ...row } = structuredClone(record);
    signal?.throwIfAborted();
    return this.database.withTransaction(async (tx) => {
      const before = await this.read(tx, row, signal);
      if (before) return before;
      signal?.throwIfAborted();
      // Whoever inserts the same file at this moment holds the order's fence, and this waits for it.
      await tx.insert(decisions).values({ ...row, decidedAt: new Date(decidedAt) }).onConflictDoNothing();
      const stored = await this.read(tx, row, signal);
      if (!stored) throw new DatabaseUsageError("The decision id belongs to another file");
      signal?.throwIfAborted(); // the last look before the commit
      return stored;
    });
  }

  private async read(database: PlaneCQueryable, { orderId, orderGeneration, assetSha256 }: QaAssetKey, signal?: AbortSignal): Promise<QaDecisionRecord | null> {
    signal?.throwIfAborted();
    const [row] = await database.select().from(decisions).where(and(
      eq(decisions.orderId, orderId), eq(decisions.orderGeneration, orderGeneration), eq(decisions.assetSha256, assetSha256),
    ));
    return row ? decisionOf(row) : null;
  }
}

/** Reads the fence itself. Give it the primary, never a replica. */
export class PostgresQaOrderState implements QaOrderStatePort {
  constructor(private readonly database: PlaneCDatabase) {}

  async read(orderId: string, { signal }: QaStoreOptions = {}): Promise<QaOrderState | null> {
    signal?.throwIfAborted();
    const [row] = await this.database.db.select({ state: orderFences.deletionState, generation: orderFences.orderGeneration })
      .from(orderFences).where(eq(orderFences.orderId, orderId));
    return row ?? null;
  }
}

/** What the database refuses, in the words of the queue. */
const refusals = new Map<string, QaQueueErrorCode>([
  ["qa_exceptions_need_exception", "not_an_exception"], ["qa_exceptions_resolved", "already_resolved"], ["qa_exceptions_claimed", "already_claimed"],
  ["qa_exceptions_not_claimed", "not_claimed_by_reviewer"], ["qa_exceptions_approval", "approval_not_allowed"],
  // Its order was deleted after we had seen the decision.
  ["qa_exceptions_decision_id_qa_decisions_decision_id_fk", "not_found"],
]);

/**
 * The review queue. Who may claim and decide, and every time, is settled by the trigger on the table, while the row is
 * locked. Another one writes the history.
 */
export class PostgresExceptionQueue implements ExceptionQueuePort {
  private readonly claimLeaseMs: number;

  constructor(private readonly database: PlaneCDatabase, { claimLeaseMs = 15 * 60_000 }: { claimLeaseMs?: number } = {}) {
    if (!Number.isSafeInteger(claimLeaseMs) || claimLeaseMs <= 0 || claimLeaseMs > 86_400_000) throw new DatabaseUsageError("Invalid claim lease");
    this.claimLeaseMs = claimLeaseMs;
  }

  /** Takes the id only. What is queued is the stored decision. */
  async enqueue({ decisionId, outcome }: QaDecisionRecord, { signal }: QaStoreOptions = {}): Promise<QaExceptionRecord> {
    if (outcome !== "exception") throw new QaQueueError("not_an_exception");
    signal?.throwIfAborted();
    return this.refusing(() => this.database.withTransaction(async (tx) => {
      const before = await this.one(tx, decisionId, signal);
      if (before) return before;
      signal?.throwIfAborted();
      const [known] = await tx.select({ id: decisions.decisionId }).from(decisions).where(eq(decisions.decisionId, decisionId));
      if (!known) throw new QaQueueError("not_found");
      signal?.throwIfAborted();
      await tx.insert(exceptions).values({ exceptionId: `qax_${decisionId}`, decisionId }).onConflictDoNothing();
      const queued = await this.one(tx, decisionId, signal);
      if (!queued) throw new QaQueueError("not_found");
      signal?.throwIfAborted(); // the last look before the commit
      return queued;
    }));
  }

  /** `within` is for a caller that has other rows to read or write with it, and that checks access itself. */
  claim(exceptionId: string, reviewerId: string, within?: PlaneCTransaction): Promise<QaExceptionRecord> {
    return this.change(exceptionId, reviewerId, {
      // The trigger takes only the time between the two, and counts it from its own clock.
      status: "claimed", claimedBy: reviewerId, claimedAt: sql`now()`,
      claimExpiresAt: sql`now() + ${this.claimLeaseMs}::double precision * interval '1 millisecond'`,
    }, within);
  }

  /** With `within`, a repeated call is refused as `already_resolved`, because the transaction is over by then. */
  async resolve(exceptionId: string, reviewerId: string, resolution: QaResolution, within?: PlaneCTransaction): Promise<QaExceptionRecord> {
    try {
      return await this.change(exceptionId, reviewerId, { status: "resolved", resolution, resolvedBy: reviewerId }, within);
    } catch (error) {
      if (within || !(error instanceof QaQueueError) || error.code !== "already_resolved") throw error;
      const [row] = await exceptionsIn(this.database.db).where(eq(exceptions.exceptionId, exceptionId));
      if (row?.row.resolvedBy === reviewerId && row.row.resolution === resolution) return exceptionOf(row);
      throw error;
    }
  }

  async list({ statuses = ["open", "claimed"], orderId, reasonCode, limit = 50, after }: QaExceptionFilter = {}): Promise<QaExceptionRecord[]> {
    const rows = await exceptionsIn(this.database.db).where(and(
      inArray(exceptions.status, [...statuses]),
      orderId === undefined ? undefined : eq(decisions.orderId, orderId),
      reasonCode === undefined ? undefined : sql`${decisions.reasonCodes} @> ${JSON.stringify([reasonCode])}::jsonb`,
      // A last row that is gone, because its order was deleted, starts from the beginning.
      after === undefined ? undefined : sql`coalesce((${exceptions.createdAt}, ${exceptions.exceptionId}) >
        (select l.created_at, l.exception_id from public.qa_exceptions l where l.exception_id = ${after}), true)`,
    )).orderBy(asc(exceptions.createdAt), asc(exceptions.exceptionId)).limit(Math.min(200, Math.max(1, Math.trunc(limit))));
    return rows.map(exceptionOf);
  }

  findByDecision(decisionId: string, { signal }: QaStoreOptions = {}): Promise<QaExceptionRecord | null> {
    return this.one(this.database.db, decisionId, signal);
  }

  async history(exceptionId: string): Promise<QaReviewEvent[]> {
    const rows = await this.database.db.select().from(events).where(eq(events.exceptionId, exceptionId)).orderBy(asc(events.sequence));
    return rows.map((row) => ({ ...row, at: row.at.toISOString() }));
  }

  private async one(database: PlaneCQueryable, decisionId: string, signal?: AbortSignal): Promise<QaExceptionRecord | null> {
    signal?.throwIfAborted();
    const [row] = await exceptionsIn(database).where(eq(exceptions.decisionId, decisionId));
    return row ? exceptionOf(row) : null;
  }

  private change(
    exceptionId: string, reviewerId: string, set: Parameters<ReturnType<PlaneCQueryable["update"]>["set"]>[0], within?: PlaneCTransaction,
  ): Promise<QaExceptionRecord> {
    if (!QaOpaqueIdSchema.safeParse(reviewerId).success) return Promise.reject(new QaQueueError("invalid_reviewer"));
    const work = async (tx: PlaneCTransaction) => {
      // A row that was queued only after this changed nothing would be found by the second statement.
      const changed = await tx.update(exceptions).set(set).where(eq(exceptions.exceptionId, exceptionId)).returning({ id: exceptions.exceptionId });
      const [row] = changed.length ? await exceptionsIn(tx).where(eq(exceptions.exceptionId, exceptionId)) : [];
      if (!row) throw new QaQueueError("not_found");
      return exceptionOf(row);
    };
    return this.refusing(() => within ? work(within) : this.database.withTransaction(work));
  }

  private async refusing<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      const { sqlState, constraint } = safeDbError(error);
      const code = (sqlState === "23514" || sqlState === "23503") && constraint ? refusals.get(constraint) : undefined;
      throw code ? new QaQueueError(code) : error;
    }
  }
}
