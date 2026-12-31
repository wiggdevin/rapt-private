import { QA_REASONS } from "./reasons.js";
import {
  QaQueueError,
  type ExceptionQueuePort,
  type QaDecisionStorePort,
  type QaExceptionFilter,
  type QaExceptionRecord,
  type QaOrderState,
  type QaOrderStatePort,
  type QaResolution,
  type QaReviewEvent,
} from "./ports.js";
import { QaOpaqueIdSchema, qaDecisionKey, type QaAssetKey, type QaDecisionRecord } from "./types.js";

/** In-memory decision store for tests and local runs. Rows are copied in and out like a database. */
export class InMemoryQaDecisionStore implements QaDecisionStorePort {
  private readonly rows = new Map<string, QaDecisionRecord>();

  async find(key: QaAssetKey): Promise<QaDecisionRecord | null> {
    const row = this.rows.get(qaDecisionKey(key));
    return row ? structuredClone(row) : null;
  }

  async insertIfAbsent(record: QaDecisionRecord): Promise<QaDecisionRecord> {
    const key = qaDecisionKey(record);
    if (!this.rows.has(key)) this.rows.set(key, structuredClone(record));
    return structuredClone(this.rows.get(key)!);
  }
}

/** In-memory order state for tests and local runs. An order that was never set does not exist. */
export class InMemoryQaOrderState implements QaOrderStatePort {
  private readonly orders = new Map<string, QaOrderState>();

  set(orderId: string, order: QaOrderState): void {
    this.orders.set(orderId, { ...order });
  }

  async read(orderId: string): Promise<QaOrderState | null> {
    const order = this.orders.get(orderId);
    return order ? { ...order } : null;
  }
}

/** In-memory exception queue. Each method is one synchronous step, matching one SQL statement or transaction. */
export class InMemoryExceptionQueue implements ExceptionQueuePort {
  private readonly rows = new Map<string, QaExceptionRecord>();
  private readonly events = new Map<string, QaReviewEvent[]>();
  private readonly now: () => Date;
  private readonly claimLeaseMs: number;

  constructor(options: { now?: () => Date; claimLeaseMs?: number } = {}) {
    this.now = options.now ?? (() => new Date());
    this.claimLeaseMs = options.claimLeaseMs ?? 15 * 60_000;
  }

  async enqueue(decision: QaDecisionRecord): Promise<QaExceptionRecord> {
    if (decision.outcome !== "exception") throw new QaQueueError("not_an_exception");
    const exceptionId = `qax_${decision.decisionId}`;
    const existing = this.rows.get(exceptionId);
    if (existing) return structuredClone(existing);
    const row: QaExceptionRecord = {
      exceptionId,
      decisionId: decision.decisionId,
      decision: structuredClone(decision),
      status: "open",
      claimedBy: null,
      claimedAt: null,
      claimExpiresAt: null,
      resolution: null,
      resolvedBy: null,
      resolvedAt: null,
      createdAt: this.now().toISOString(),
    };
    this.rows.set(exceptionId, row);
    this.record(exceptionId, { kind: "queued" });
    return structuredClone(row);
  }

  async claim(exceptionId: string, reviewerId: string): Promise<QaExceptionRecord> {
    const row = this.row(exceptionId, reviewerId);
    if (row.status === "resolved") throw new QaQueueError("already_resolved");
    if (row.claimedBy !== reviewerId && this.claimIsLive(row)) throw new QaQueueError("already_claimed");
    const now = this.now();
    if (row.claimedBy !== null && row.claimedBy !== reviewerId) {
      this.record(exceptionId, { kind: "claim_taken_over", reviewerId, previousReviewerId: row.claimedBy });
    } else {
      this.record(exceptionId, { kind: this.claimIsLive(row) ? "claim_extended" : "claimed", reviewerId });
    }
    row.status = "claimed";
    row.claimedBy = reviewerId;
    row.claimedAt = now.toISOString();
    row.claimExpiresAt = new Date(now.getTime() + this.claimLeaseMs).toISOString();
    return structuredClone(row);
  }

  async resolve(exceptionId: string, reviewerId: string, resolution: QaResolution): Promise<QaExceptionRecord> {
    const row = this.row(exceptionId, reviewerId);
    if (row.status === "resolved") {
      if (row.resolvedBy === reviewerId && row.resolution === resolution) return structuredClone(row);
      throw new QaQueueError("already_resolved");
    }
    if (row.claimedBy !== reviewerId || !this.claimIsLive(row)) throw new QaQueueError("not_claimed_by_reviewer");
    if (resolution === "approve" && !row.decision.reasonCodes.every((code) => QA_REASONS[code].humanMayApprove)) {
      throw new QaQueueError("approval_not_allowed");
    }
    row.status = "resolved";
    row.resolution = resolution;
    row.resolvedBy = reviewerId;
    row.resolvedAt = this.now().toISOString();
    this.record(exceptionId, { kind: "resolved", reviewerId, resolution });
    return structuredClone(row);
  }

  async list(filter: QaExceptionFilter = {}): Promise<QaExceptionRecord[]> {
    const statuses = filter.statuses ?? ["open", "claimed"];
    // A Map keeps insertion order, which is creation order: the oldest exception comes first.
    let rows = [...this.rows.values()];
    if (filter.after !== undefined) rows = rows.slice(rows.findIndex((r) => r.exceptionId === filter.after) + 1);
    return rows
      .filter(
        (r) =>
          statuses.includes(r.status) &&
          (filter.orderId === undefined || r.decision.orderId === filter.orderId) &&
          (filter.reasonCode === undefined || r.decision.reasonCodes.includes(filter.reasonCode)),
      )
      .slice(0, Math.min(200, Math.max(1, filter.limit ?? 50)))
      .map((r) => structuredClone(r));
  }

  async findByDecision(decisionId: string): Promise<QaExceptionRecord | null> {
    const row = this.rows.get(`qax_${decisionId}`);
    return row ? structuredClone(row) : null;
  }

  async history(exceptionId: string): Promise<QaReviewEvent[]> {
    return structuredClone(this.events.get(exceptionId) ?? []);
  }

  private record(exceptionId: string, event: Pick<QaReviewEvent, "kind"> & Partial<QaReviewEvent>): void {
    const events = this.events.get(exceptionId) ?? [];
    events.push({ exceptionId, sequence: events.length + 1, reviewerId: null, previousReviewerId: null, resolution: null, at: this.now().toISOString(), ...event });
    this.events.set(exceptionId, events);
  }

  private row(exceptionId: string, reviewerId: string): QaExceptionRecord {
    if (!QaOpaqueIdSchema.safeParse(reviewerId).success) throw new QaQueueError("invalid_reviewer");
    const row = this.rows.get(exceptionId);
    if (!row) throw new QaQueueError("not_found");
    return row;
  }

  private claimIsLive(row: QaExceptionRecord): boolean {
    return row.status === "claimed" && row.claimExpiresAt !== null && Date.parse(row.claimExpiresAt) > this.now().getTime();
  }
}
