import {
  assertTimestampMs,
  deadlineAfter,
  grantSettledAtMs,
  resolveHorizonLimits,
  type DeletionHorizonLimits,
} from "./horizon.js";
import { assertFencedOrderId, isFinalKeyOf } from "./keys.js";
import { firstReceiptRevision, nextReceiptRevision } from "./receipts.js";
import {
  EXTERNAL_COPY_KINDS,
  type DeletionIncident,
  type DeletionReceiptRecord,
  type DurableDeletionStore,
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
  type SweepDecision,
  type SweepKind,
  type SweepRecord,
  type SweepRefusal,
  type SweepResultDecision,
  type SweepResultRefusal,
} from "./ports.js";

interface OrderRow {
  order: Omit<FencedOrderRecord, "inFlightPromotions">;
  grants: StagingGrantRecord[];
  promotions: Map<string, PromotionRecord>;
  releasedPromotionIds: Set<string>;
  externalCopies: Map<string, ExternalCopyRecord>;
  externalCopiesClosedAtMs: number | null;
  sweeps: SweepRecord[];
  /** Sweeps up to this number had begun when something was found. A clean result of theirs proves nothing. */
  outdatedUpToSeq: number;
  /** Append-only. Revision n is at index n - 1. */
  receipts: DeletionReceiptRecord[];
  incidents: DeletionIncident[];
}

/**
 * Reference implementation of the store. Each method body runs without an `await`, which is what makes it one atomic
 * step here. It goes through the same steps in the same order: copy the input, read the clock, read the state, decide,
 * write. The first two can run code of the caller, which may call this store again, so no state is read before them.
 * Everything that can throw comes before the first write.
 */
export class InMemoryDeletionStore implements DurableDeletionStore {
  private readonly rows = new Map<string, OrderRow>();
  /** Which order each external copy belongs to. An id is never used twice, not even by two orders. */
  private readonly externalCopyOwners = new Map<string, string>();

  private readonly deleteOrders: Array<{ orderId: string; orderGeneration: number }> = [];

  constructor(private readonly now: () => Date = () => new Date()) {}

  /** A copy of the log. Changing it makes nothing durable. */
  get durableDeleteLog(): Array<{ orderId: string; orderGeneration: number }> {
    return structuredClone(this.deleteOrders);
  }

  async getOrder(orderId: string): Promise<FencedOrderRecord | null> {
    const row = this.rows.get(orderId);
    return row ? orderOf(row) : null;
  }

  async createActiveOrder(orderId: string): Promise<FencedOrderRecord> {
    assertFencedOrderId(orderId);
    let row = this.rows.get(orderId);
    if (!row) {
      row = {
        order: { orderId, deletionState: "ACTIVE", orderGeneration: 1, durableDeleteRecorded: false },
        grants: [],
        promotions: new Map(),
        releasedPromotionIds: new Set(),
        externalCopies: new Map(),
        externalCopiesClosedAtMs: null,
        sweeps: [],
        outdatedUpToSeq: 0,
        receipts: [],
        incidents: [],
      };
      this.rows.set(orderId, row);
    }
    return orderOf(row);
  }

  async authorizeStagingGrant(request: {
    orderId: string;
    limits: Readonly<DeletionHorizonLimits>;
  }): Promise<StagingGrantDecision> {
    const { orderId, limits: givenLimits } = request;
    const limits = resolveHorizonLimits(givenLimits);
    const expiresAtMs = deadlineAfter(this.nowMs(), limits.maxTokenLifeSeconds * 1000);
    const row = this.rows.get(orderId);
    const reason = stateRefusal(row);
    if (!row || reason) return { ok: false, reason: reason ?? "order_not_found" };
    const generation = row.order.orderGeneration;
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
    const { orderId, generation, promotionId, finalKey } = request;
    assertReference(promotionId, "promotion id");
    const registeredAtMs = this.nowMs();
    const row = this.rows.get(orderId);
    const reason = refusal(row, generation);
    if (!row || reason) return { ok: false, reason: reason ?? "order_not_found" };
    if (!isFinalKeyOf(finalKey, orderId)) throw new Error("The final key is not one of this order");
    const known = row.promotions.get(promotionId);
    if (row.releasedPromotionIds.has(promotionId) || (known && known.finalKey !== finalKey)) {
      return { ok: false, reason: "id_already_used" };
    }
    if (!known) row.promotions.set(promotionId, { promotionId, finalKey, registeredAtMs });
    return { ok: true };
  }

  async releasePromotion(orderId: string, promotionId: string): Promise<void> {
    assertReference(promotionId, "promotion id");
    const row = this.rows.get(orderId);
    if (!row) return;
    row.releasedPromotionIds.add(promotionId);
    row.promotions.delete(promotionId);
  }

  async listPromotions(orderId: string): Promise<PromotionRecord[]> {
    return structuredClone([...(this.rows.get(orderId)?.promotions.values() ?? [])]);
  }

  async authorizeExternalCopy(
    request: ExternalCopyId & { orderId: string; generation: number },
  ): Promise<FenceDecision> {
    const { orderId, generation, copyId, kind } = request;
    const copy = plainCopyId({ copyId, kind });
    const nowMs = this.nowMs();
    const row = this.rows.get(orderId);
    const reason = refusal(row, generation);
    if (!row || reason) return { ok: false, reason: reason ?? "order_not_found" };
    // A confirmed copy is gone. Media that is sent again is another copy and needs its own id.
    if (this.isUsedForAnother(orderId, copy) || row.externalCopies.get(copyId)?.confirmation) {
      return { ok: false, reason: "id_already_used" };
    }
    this.addExternalCopies(row, [copy], nowMs);
    return { ok: true };
  }

  async declareExternalCopies(request: {
    orderId: string;
    copies: readonly ExternalCopyId[];
  }): Promise<ExternalCopyList> {
    const { orderId, copies: givenCopies } = request;
    const copies = plainCopyIds(givenCopies);
    const nowMs = this.nowMs();
    const row = this.mustFind(orderId);
    this.assertDeclarable(orderId, copies);
    this.addExternalCopies(row, copies, nowMs);
    return externalCopiesOf(row);
  }

  async closeExternalCopies(request: {
    orderId: string;
    copies: readonly ExternalCopyId[];
  }): Promise<ExternalCopyList> {
    const { orderId, copies: givenCopies } = request;
    const copies = plainCopyIds(givenCopies);
    const nowMs = this.nowMs();
    const row = this.mustFind(orderId);
    if (row.order.deletionState === "ACTIVE") throw new Error(`Order ${orderId} is not being deleted`);
    this.assertDeclarable(orderId, copies);
    this.addExternalCopies(row, copies, nowMs);
    row.externalCopiesClosedAtMs ??= nowMs;
    return externalCopiesOf(row);
  }

  async confirmExternalCopy(
    request: ExternalCopyConfirmation & { orderId: string; copyId: string },
  ): Promise<ExternalCopyRecord> {
    const { orderId, copyId, confirmedBy, evidenceRef } = request;
    assertReference(confirmedBy, "confirmer");
    assertReference(evidenceRef, "evidence reference");
    const recordedAtMs = this.nowMs();
    const row = this.mustFind(orderId);
    const copy = row.externalCopies.get(copyId);
    if (!copy) throw new Error(`Unknown external copy for order ${orderId}`);
    if (!copy.confirmation) {
      copy.confirmation = { confirmedBy, evidenceRef, recordedAtMs };
      this.reviseReceipt(row, recordedAtMs);
    }
    return structuredClone(copy);
  }

  async listExternalCopies(orderId: string): Promise<ExternalCopyList> {
    return externalCopiesOf(this.mustFind(orderId));
  }

  async beginDeletion(request: { orderId: string; horizonMs: number }): Promise<FencedOrderRecord> {
    const { orderId, horizonMs } = request;
    const nowMs = this.nowMs();
    const row = this.mustFind(orderId);
    const { order } = row;
    if (order.deletionState === "DELETED") return orderOf(row);
    const startedAtMs = order.deletionStartedAtMs ?? nowMs;
    const horizonExpiresAtMs = row.grants.reduce(
      (latest, grant) => Math.max(latest, grantSettledAtMs(startedAtMs, grant)),
      Math.max(order.horizonExpiresAtMs ?? 0, deadlineAfter(startedAtMs, horizonMs)),
    );
    if (order.deletionState === "DELETING") {
      row.order = { ...order, horizonExpiresAtMs };
      return orderOf(row);
    }
    row.order = {
      ...order,
      deletionState: "DELETING",
      orderGeneration: order.orderGeneration + 1,
      deletionStartedAtMs: startedAtMs,
      horizonExpiresAtMs,
    };
    row.receipts.push(firstReceiptRevision(orderOf(row), row.externalCopies.values(), startedAtMs));
    return orderOf(row);
  }

  async recordDurableDeleteOrder(orderId: string, orderGeneration: number): Promise<void> {
    if (!this.isDeleteOrderDurable(orderId, orderGeneration)) this.deleteOrders.push({ orderId, orderGeneration });
  }

  async markDurableDeleteRecorded(orderId: string): Promise<void> {
    const row = this.mustFind(orderId);
    if (row.order.deletionState === "ACTIVE") throw new Error(`Order ${orderId} is not being deleted`);
    if (!this.isDeleteOrderDurable(orderId, row.order.orderGeneration)) {
      throw new Error(`DELETE_ORDER for order ${orderId} is not in the durable log`);
    }
    if (!row.order.durableDeleteRecorded) row.order = { ...row.order, durableDeleteRecorded: true };
  }

  async beginSweep(request: { orderId: string; kind: SweepKind }): Promise<SweepDecision> {
    const { orderId, kind } = request;
    if (kind !== "first" && kind !== "second") throw new Error("Unknown kind of sweep");
    const beganAtMs = this.nowMs();
    const row = this.mustFind(orderId);
    const { horizonExpiresAtMs } = row.order;
    if (horizonExpiresAtMs === undefined) throw new Error(`Order ${orderId} is ACTIVE; refusing to sweep its media`);
    const reason = kind === "first" ? firstSweepRefusal(row) : secondSweepRefusal(row, horizonExpiresAtMs, beganAtMs);
    if (reason) return { ok: false, reason };
    const ticket = { seq: row.sweeps.length + 1, kind, horizonExpiresAtMs };
    row.sweeps.push({ ...ticket, beganAtMs });
    return { ok: true, ticket };
  }

  async recordSweep(request: { orderId: string; seq: number; leftovers: number }): Promise<SweepResultDecision> {
    const { orderId, seq, leftovers } = request;
    if (!Number.isSafeInteger(leftovers) || leftovers < 0) throw new Error("Invalid leftovers count");
    const nowMs = this.nowMs();
    const row = this.mustFind(orderId);
    const sweep = row.sweeps.find((known) => known.seq === seq);
    if (!sweep) throw new Error(`Unknown sweep ${seq} for order ${orderId}`);
    if (sweep.result) return { ok: false, reason: "ticket_already_used" };

    if (leftovers > 0) {
      sweep.result = { leftovers, recordedAtMs: nowMs };
      row.outdatedUpToSeq = row.sweeps.length;
      this.reviseReceipt(row, nowMs, "dirty", { externalCopyIds: [], leftovers });
      return { ok: true, receipt: currentReceipt(row) };
    }
    const reason = cleanResultRefusal(row, sweep, nowMs);
    sweep.result = { leftovers, recordedAtMs: nowMs, ...(reason ? { refusal: reason } : {}) };
    if (reason) return { ok: false, reason };
    if (sweep.kind === "first") {
      row.order = { firstSweepDoneAtMs: nowMs, ...row.order };
    } else {
      if (row.order.deletionState !== "DELETED") row.order = { ...row.order, deletionState: "DELETED" };
      this.reviseReceipt(row, nowMs, "clean");
    }
    return { ok: true, receipt: currentReceipt(row) };
  }

  async listSweeps(orderId: string): Promise<SweepRecord[]> {
    return structuredClone(this.rows.get(orderId)?.sweeps ?? []);
  }

  async getReceipt(orderId: string): Promise<DeletionReceiptRecord | null> {
    return structuredClone(this.rows.get(orderId)?.receipts.at(-1) ?? null);
  }

  async listReceiptRevisions(orderId: string): Promise<DeletionReceiptRecord[]> {
    return structuredClone(this.rows.get(orderId)?.receipts ?? []);
  }

  async listIncidents(orderId: string): Promise<DeletionIncident[]> {
    return structuredClone(this.rows.get(orderId)?.incidents ?? []);
  }

  /** Appends a revision if there is something new to say, and an incident if a FINAL one had said that nothing was left. */
  private reviseReceipt(
    row: OrderRow,
    nowMs: number,
    secondSweep?: "clean" | "dirty",
    found?: Pick<DeletionIncident, "externalCopyIds" | "leftovers">,
  ): void {
    const current = row.receipts.at(-1);
    if (!current) return;
    const contradicted = row.receipts.filter((receipt) => receipt.status === "FINAL").at(-1);
    if (found && contradicted) {
      row.incidents.push({ contradictsRevision: contradicted.revision, detectedAtMs: nowMs, ...found });
      row.outdatedUpToSeq = row.sweeps.length;
    }
    const next = nextReceiptRevision(current, row.externalCopies.values(), nowMs, secondSweep);
    if (next) row.receipts.push(next);
  }

  private isDeleteOrderDurable(orderId: string, orderGeneration: number): boolean {
    return this.deleteOrders.some((entry) => entry.orderId === orderId && entry.orderGeneration === orderGeneration);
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

  /** Checks the whole batch against the state, so that a bad entry cannot leave the ones before it behind. */
  private assertDeclarable(orderId: string, copies: readonly ExternalCopyId[]): void {
    const kinds = new Map<string, string>();
    for (const copy of copies) {
      const sameId = kinds.get(copy.copyId);
      if (this.isUsedForAnother(orderId, copy) || (sameId !== undefined && sameId !== copy.kind)) {
        throw new Error("An external copy id is already used for another copy");
      }
      kinds.set(copy.copyId, copy.kind);
    }
  }

  private addExternalCopies(row: OrderRow, copies: readonly ExternalCopyId[], registeredAtMs: number): void {
    const externalCopyIds: string[] = [];
    for (const { copyId, kind } of copies) {
      if (row.externalCopies.has(copyId)) continue;
      row.externalCopies.set(copyId, { copyId, kind, registeredAtMs });
      this.externalCopyOwners.set(copyId, row.order.orderId);
      externalCopyIds.push(copyId);
    }
    if (externalCopyIds.length > 0) this.reviseReceipt(row, registeredAtMs, undefined, { externalCopyIds, leftovers: 0 });
  }
}

function stateRefusal(row: OrderRow | undefined): FenceRefusal | null {
  if (!row) return "order_not_found";
  return row.order.deletionState === "ACTIVE" ? null : `order_state_${row.order.deletionState}`;
}

/** For calls that name the generation they belong to. A missing one is refused like an old one. */
function refusal(row: OrderRow | undefined, generation: number): FenceRefusal | null {
  return stateRefusal(row) ?? (row?.order.orderGeneration === generation ? null : "stale_generation");
}

function firstSweepRefusal(row: OrderRow): SweepRefusal | null {
  return row.order.firstSweepDoneAtMs === undefined ? null : "first_sweep_done";
}

function secondSweepRefusal(row: OrderRow, horizonExpiresAtMs: number, nowMs: number): SweepRefusal | null {
  if (row.order.firstSweepDoneAtMs === undefined) return "first_sweep_missing";
  if (!row.order.durableDeleteRecorded) return "delete_order_not_durable";
  if (row.externalCopiesClosedAtMs === null) return "external_copies_not_closed";
  if (nowMs < horizonExpiresAtMs) return "horizon_not_passed";
  if (row.promotions.size > 0) return "promotions_in_flight";
  return null;
}

function cleanResultRefusal(row: OrderRow, sweep: SweepRecord, nowMs: number): SweepResultRefusal | null {
  if (sweep.horizonExpiresAtMs !== row.order.horizonExpiresAtMs) return "horizon_moved";
  // The clock went back since the sweep began, so it may have begun too early.
  if (sweep.kind === "second" && nowMs < sweep.horizonExpiresAtMs) return "horizon_not_passed";
  if (sweep.seq <= row.outdatedUpToSeq) return "older_than_a_finding";
  // The receipt would have to say that our storage was verified at a time that is not the real one.
  if (sweep.kind === "second" && nowMs < Date.parse(currentReceipt(row).issuedAt)) return "clock_behind_receipt";
  return null;
}

function currentReceipt(row: OrderRow): DeletionReceiptRecord {
  return structuredClone(row.receipts.at(-1)!);
}

/** Ids and references end up in logs and receipts, so free text is refused. The value is not repeated in the error. */
function assertReference(value: string, name: string): void {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.:-]{1,120}$/.test(value)) throw new Error(`Invalid ${name}`);
}

/** Reads each field once. What was checked here is what is compared and stored. */
function plainCopyId({ copyId, kind }: ExternalCopyId): ExternalCopyId {
  assertReference(copyId, "external copy id");
  if (!EXTERNAL_COPY_KINDS.includes(kind)) throw new Error("Unknown kind of external copy");
  return { copyId, kind };
}

/** Reads the length once, and copies each entry before it reads the next: two entries may be one object that changes. */
function plainCopyIds(given: readonly ExternalCopyId[]): ExternalCopyId[] {
  if (!Array.isArray(given)) throw new Error("The external copies are not a list");
  const { length } = given;
  const copies: ExternalCopyId[] = [];
  for (let index = 0; index < length; index++) {
    const entry: ExternalCopyId | undefined = given[index];
    if (!entry) throw new Error("An external copy is missing from the list");
    copies.push(plainCopyId(entry));
  }
  return copies;
}

function orderOf(row: OrderRow): FencedOrderRecord {
  return { ...row.order, inFlightPromotions: row.promotions.size };
}

function externalCopiesOf(row: OrderRow): ExternalCopyList {
  return { copies: structuredClone([...row.externalCopies.values()]), closedAtMs: row.externalCopiesClosedAtMs };
}
