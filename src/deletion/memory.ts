import {
  assertTimestampMs,
  deadlineAfter,
  grantSettledAtMs,
  resolveHorizonLimits,
  type DeletionHorizonLimits,
} from "./horizon.js";
import { assertFencedOrderId } from "./keys.js";
import {
  EXTERNAL_COPY_KINDS,
  type DeletionAuthorizationStore,
  type ExternalCopyConfirmation,
  type ExternalCopyId,
  type ExternalCopyList,
  type ExternalCopyRecord,
  type FencedOrderRecord,
  type FenceDecision,
  type FenceRefusal,
  type PromotionRecord,
  type StagingGrantDecision,
  type StagingGrantRecord,
} from "./ports.js";

interface OrderRow {
  order: Omit<FencedOrderRecord, "inFlightPromotions">;
  grants: StagingGrantRecord[];
  promotions: Map<string, PromotionRecord>;
  externalCopies: Map<string, ExternalCopyRecord>;
  externalCopiesClosedAtMs: number | null;
}

/**
 * Reference implementation of the store. Each method body runs without an `await`, which is what makes it one atomic
 * step here, and does everything that can throw before its first write.
 */
export class InMemoryDeletionStore implements DeletionAuthorizationStore {
  private readonly rows = new Map<string, OrderRow>();
  /** Which order each external copy belongs to. An id is never used twice, not even by two orders. */
  private readonly externalCopyOwners = new Map<string, string>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  async getOrder(orderId: string): Promise<FencedOrderRecord | null> {
    const row = this.rows.get(orderId);
    return row ? orderOf(row) : null;
  }

  async createActiveOrder(orderId: string): Promise<FencedOrderRecord> {
    assertFencedOrderId(orderId);
    let row = this.rows.get(orderId);
    if (!row) {
      row = {
        order: { orderId, deletionState: "ACTIVE", orderGeneration: 1 },
        grants: [],
        promotions: new Map(),
        externalCopies: new Map(),
        externalCopiesClosedAtMs: null,
      };
      this.rows.set(orderId, row);
    }
    return orderOf(row);
  }

  async authorizeStagingGrant(request: {
    orderId: string;
    limits: Readonly<DeletionHorizonLimits>;
  }): Promise<StagingGrantDecision> {
    const limits = resolveHorizonLimits(request.limits);
    const row = this.rows.get(request.orderId);
    const reason = refusal(row);
    if (!row || reason) return { ok: false, reason: reason ?? "order_not_found" };
    const generation = row.order.orderGeneration;
    const expiresAtMs = deadlineAfter(this.nowMs(), limits.maxTokenLifeSeconds * 1000);
    row.grants.push({ generation, expiresAtMs, limits });
    return { ok: true, generation, expiresAtMs };
  }

  async listStagingGrants(orderId: string): Promise<StagingGrantRecord[]> {
    return structuredClone(this.rows.get(orderId)?.grants ?? []);
  }

  async registerPromotion(request: {
    orderId: string;
    generation: number;
    promotionId: string;
    finalKey: string;
  }): Promise<FenceDecision> {
    const { promotionId, finalKey } = request;
    assertReference(promotionId, "promotion id");
    const row = this.rows.get(request.orderId);
    const reason = refusal(row, request.generation);
    if (!row || reason) return { ok: false, reason: reason ?? "order_not_found" };
    const known = row.promotions.get(promotionId);
    if (known) return known.finalKey === finalKey ? { ok: true } : { ok: false, reason: "id_already_used" };
    row.promotions.set(promotionId, { promotionId, finalKey, registeredAtMs: this.nowMs() });
    return { ok: true };
  }

  async releasePromotion(orderId: string, promotionId: string): Promise<void> {
    this.rows.get(orderId)?.promotions.delete(promotionId);
  }

  async listPromotions(orderId: string): Promise<PromotionRecord[]> {
    return structuredClone([...(this.rows.get(orderId)?.promotions.values() ?? [])]);
  }

  async authorizeExternalCopy(
    request: ExternalCopyId & { orderId: string; generation: number },
  ): Promise<FenceDecision> {
    const { orderId, copyId, kind } = request;
    assertExternalCopyId(request);
    const row = this.rows.get(orderId);
    const reason = refusal(row, request.generation);
    if (!row || reason) return { ok: false, reason: reason ?? "order_not_found" };
    // A confirmed copy is gone. Media that is sent again is another copy and needs its own id.
    if (this.isUsedForAnother(orderId, request) || row.externalCopies.get(copyId)?.confirmation) {
      return { ok: false, reason: "id_already_used" };
    }
    this.addExternalCopies(row, [{ copyId, kind }], this.nowMs());
    return { ok: true };
  }

  async declareExternalCopies(request: {
    orderId: string;
    copies: readonly ExternalCopyId[];
  }): Promise<ExternalCopyList> {
    const row = this.mustFind(request.orderId);
    this.assertDeclarable(request.orderId, request.copies);
    this.addExternalCopies(row, request.copies, this.nowMs());
    return externalCopiesOf(row);
  }

  async closeExternalCopies(request: {
    orderId: string;
    copies: readonly ExternalCopyId[];
  }): Promise<ExternalCopyList> {
    const row = this.mustFind(request.orderId);
    if (row.order.deletionState === "ACTIVE") throw new Error(`Order ${request.orderId} is not being deleted`);
    this.assertDeclarable(request.orderId, request.copies);
    const nowMs = this.nowMs();
    this.addExternalCopies(row, request.copies, nowMs);
    row.externalCopiesClosedAtMs ??= nowMs;
    return externalCopiesOf(row);
  }

  async confirmExternalCopy(
    request: ExternalCopyConfirmation & { orderId: string; copyId: string },
  ): Promise<ExternalCopyRecord> {
    const { orderId, copyId, confirmedBy, evidenceRef } = request;
    assertReference(confirmedBy, "confirmer");
    assertReference(evidenceRef, "evidence reference");
    const copy = this.mustFind(orderId).externalCopies.get(copyId);
    if (!copy) throw new Error(`Unknown external copy for order ${orderId}`);
    copy.confirmation ??= { confirmedBy, evidenceRef, recordedAtMs: this.nowMs() };
    return structuredClone(copy);
  }

  async listExternalCopies(orderId: string): Promise<ExternalCopyList> {
    return externalCopiesOf(this.mustFind(orderId));
  }

  async beginDeletion(request: { orderId: string; horizonMs: number }): Promise<FencedOrderRecord> {
    const row = this.mustFind(request.orderId);
    const { order } = row;
    if (order.deletionState === "DELETED") return orderOf(row);
    const startedAtMs = order.deletionStartedAtMs ?? this.nowMs();
    const horizonExpiresAtMs = row.grants.reduce(
      (latest, grant) => Math.max(latest, grantSettledAtMs(startedAtMs, grant)),
      Math.max(order.horizonExpiresAtMs ?? 0, deadlineAfter(startedAtMs, request.horizonMs)),
    );
    row.order = {
      ...order,
      deletionState: "DELETING",
      orderGeneration: order.deletionState === "ACTIVE" ? order.orderGeneration + 1 : order.orderGeneration,
      deletionStartedAtMs: startedAtMs,
      horizonExpiresAtMs,
    };
    return orderOf(row);
  }

  private nowMs(): number {
    return assertTimestampMs(this.now().getTime(), "The store clock");
  }

  private mustFind(orderId: string): OrderRow {
    const row = this.rows.get(orderId);
    if (!row) throw new Error(`Unknown order ${orderId}`);
    return row;
  }

  private isUsedForAnother(orderId: string, { copyId, kind }: ExternalCopyId): boolean {
    const owner = this.externalCopyOwners.get(copyId);
    if (owner === undefined) return false;
    return owner !== orderId || this.rows.get(owner)?.externalCopies.get(copyId)?.kind !== kind;
  }

  /** Checks the whole batch, so that a bad entry cannot leave the ones before it behind. */
  private assertDeclarable(orderId: string, copies: readonly ExternalCopyId[]): void {
    const kinds = new Map<string, string>();
    for (const copy of copies) {
      assertExternalCopyId(copy);
      const sameId = kinds.get(copy.copyId);
      if (this.isUsedForAnother(orderId, copy) || (sameId !== undefined && sameId !== copy.kind)) {
        throw new Error("An external copy id is already used for another copy");
      }
      kinds.set(copy.copyId, copy.kind);
    }
  }

  private addExternalCopies(row: OrderRow, copies: readonly ExternalCopyId[], registeredAtMs: number): void {
    for (const { copyId, kind } of copies) {
      if (row.externalCopies.has(copyId)) continue;
      row.externalCopies.set(copyId, { copyId, kind, registeredAtMs });
      this.externalCopyOwners.set(copyId, row.order.orderId);
    }
  }
}

function refusal(row: OrderRow | undefined, generation?: number): FenceRefusal | null {
  if (!row) return "order_not_found";
  if (row.order.deletionState !== "ACTIVE") return `order_state_${row.order.deletionState}`;
  if (generation !== undefined && generation !== row.order.orderGeneration) return "stale_generation";
  return null;
}

/** Ids and references end up in logs and receipts, so free text is refused. The value is not repeated in the error. */
function assertReference(value: string, name: string): void {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.:-]{1,120}$/.test(value)) throw new Error(`Invalid ${name}`);
}

function assertExternalCopyId({ copyId, kind }: ExternalCopyId): void {
  assertReference(copyId, "external copy id");
  if (!EXTERNAL_COPY_KINDS.includes(kind)) throw new Error("Unknown kind of external copy");
}

function orderOf(row: OrderRow): FencedOrderRecord {
  return { ...row.order, inFlightPromotions: row.promotions.size };
}

function externalCopiesOf(row: OrderRow): ExternalCopyList {
  return { copies: structuredClone([...row.externalCopies.values()]), closedAtMs: row.externalCopiesClosedAtMs };
}
