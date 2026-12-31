import type { DeletionHorizonLimits } from "./horizon.js";

/** An order only moves forward. DELETED means our own storage was proven empty; copies elsewhere may still exist. */
export type OrderDeletionState = "ACTIVE" | "DELETING" | "DELETED";

/** Where a copy outside our storage can be. */
export const EXTERNAL_COPY_KINDS = Object.freeze(["ai_vendor", "downloaded_print_composite", "print_vendor"] as const);
export type ExternalCopyKind = (typeof EXTERNAL_COPY_KINDS)[number];
export type ExternalCopyStatus = "not_applicable" | "outstanding" | "confirmed";
export type ExternalCopiesState = Record<ExternalCopyKind, ExternalCopyStatus>;

/** Never changes again once the order is DELETED. Later sweeps are in their own history. */
export interface FencedOrderRecord {
  orderId: string;
  deletionState: OrderDeletionState;
  orderGeneration: number;
  /** Copies from staging to final that were registered and not yet released. */
  inFlightPromotions: number;
  /** False on a DELETING order means DELETE_ORDER is requested but not yet known to be durable. */
  durableDeleteRecorded: boolean;
  /** Store clock, at the DELETING transition. */
  deletionStartedAtMs?: number;
  /** The second sweep may not begin before this. It can move later, never earlier. */
  horizonExpiresAtMs?: number;
  /** Set when a clean result of a `first` sweep is accepted for the first time. Only then may a second sweep begin. */
  firstSweepDoneAtMs?: number;
}

/** An upload link that was allowed, with the limits that applied to it then. Kept for good. */
export interface StagingGrantRecord {
  generation: number;
  expiresAtMs: number;
  limits: Readonly<DeletionHorizonLimits>;
}

export interface PromotionRecord {
  promotionId: string;
  finalKey: string;
  registeredAtMs: number;
}

/** One print submission, one download or one AI job. Two of the same kind are two records. */
export interface ExternalCopyId {
  /** Unique across all orders, for good. */
  copyId: string;
  kind: ExternalCopyKind;
}

export interface ExternalCopyConfirmation {
  /**
   * Who says that the copy is gone, and the reference that proves it. An open ticket or a cancellation proves nothing:
   * the copy may still exist. References only, no customer data.
   */
  confirmedBy: string;
  evidenceRef: string;
}

export interface ExternalCopyRecord extends ExternalCopyId {
  registeredAtMs: number;
  /** Absent while the copy is outstanding. Never changes once set. */
  confirmation?: ExternalCopyConfirmation & { recordedAtMs: number };
}

export interface ExternalCopyList {
  copies: ExternalCopyRecord[];
  /** When everything known had been declared. No second sweep begins, and so no receipt is FINAL, while this is null. */
  closedAtMs: number | null;
}

export type FenceRefusal = "order_not_found" | "order_state_DELETING" | "order_state_DELETED" | "stale_generation";
/** The id belongs to something else, its promotion was released, or its copy was already confirmed as deleted. */
export type IdRefusal = "id_already_used";
export type FenceDecision = { ok: true } | { ok: false; reason: FenceRefusal | IdRefusal };
export type StagingGrantDecision =
  | { ok: true; generation: number; expiresAtMs: number }
  | { ok: false; reason: FenceRefusal };

/**
 * What an order allowed while it was ACTIVE, and what became of it.
 *
 * - Every method is ONE atomic step: reading the state and the write that depends on it cannot be separated by another
 *   call. The store's clock is the only clock, and it is read before the state.
 * - Input is read once, before the state, and copied. Results are copies too: changing either changes nothing here.
 * - A refusal, or an error about the input, the clock or the order, means that this call changed nothing. The one
 *   exception is `recordSweep`: a clean result that it refuses is recorded and uses the ticket up, unless the refusal is
 *   `ticket_already_used`.
 * - An error that leaves open whether the write was committed, such as a lost connection, means UNKNOWN. Repeat the call
 *   with the same input, or read the state. Each method says what a repeat does.
 * - An order id that is not a string in the allowed form throws, in every method and before the lookup.
 * - An unknown order gives `null` from `getOrder`, an empty list of grants or promotions, and the refusal
 *   `order_not_found` from the three calls that need an ACTIVE order. Releasing a promotion does nothing and reserves
 *   nothing. The rest throw.
 */
export interface DeletionAuthorizationStore {
  getOrder(orderId: string): Promise<FencedOrderRecord | null>;
  /** Inserts an ACTIVE order at generation 1. An existing order is returned unchanged, whatever its state. */
  createActiveOrder(orderId: string): Promise<FencedOrderRecord>;

  /**
   * ACTIVE only. The link lives `limits.maxTokenLifeSeconds`, and the store keeps its expiry and its limits. A repeat
   * adds another record, also in the same millisecond. One too many is harmless: the deletion waits for all of them.
   * Throws if the limits add up to more than `MAX_DELETION_LIMITS_SUM_SECONDS`.
   */
  authorizeStagingGrant(request: {
    orderId: string;
    limits: Readonly<DeletionHorizonLimits>;
  }): Promise<StagingGrantDecision>;
  listStagingGrants(orderId: string): Promise<StagingGrantRecord[]>;

  /**
   * ACTIVE and exactly the current generation only. `finalKey` must be a final key of this order, or the call throws.
   *
   * The caller picks `promotionId`, which is used up for the life of the order. A repeat for the same file registers it
   * once, any other file is refused, and so is every call after the release. A repeat can also be refused because the
   * deletion has started since, while the first call did register the promotion: release it then.
   */
  registerPromotion(request: {
    orderId: string;
    generation: number;
    promotionId: string;
    finalKey: string;
  }): Promise<FenceDecision>;
  /**
   * Call it when the copy can no longer write. Works in every state and changes neither state nor generation. For an
   * order the store knows, the id is used up from then on, also if it was never registered: a later registration under
   * it is refused, so a repeat cannot remove another promotion.
   *
   * For an unknown order nothing happens and nothing is reserved: the id is still free once that order is created. So
   * make up a `promotionId` only after its order exists. Then a repeated release cannot meet that case.
   */
  releasePromotion(orderId: string, promotionId: string): Promise<void>;
  listPromotions(orderId: string): Promise<PromotionRecord[]>;

  /**
   * ACTIVE and exactly the current generation only. Ask right before the media leaves our storage, with a new `copyId`
   * for every submission, download or job.
   *
   * A repeat registers the copy once and keeps its first time. The id is refused if any order uses it for another copy,
   * or if the copy was confirmed. A repeat can also be refused because the deletion has started since, while the first
   * call did register the copy: it then stays outstanding until it is confirmed.
   */
  authorizeExternalCopy(
    request: ExternalCopyId & { orderId: string; generation: number },
  ): Promise<FenceDecision>;
  /**
   * Reports copies that exist but were never authorized here. Works in every state and allows nothing.
   *
   * All of them are added or none is. The whole batch throws if one id belongs to another order, or has another kind
   * here or elsewhere in the batch. A copy that is already known stays as it is, with its first time and its
   * confirmation, so a repeat adds nothing.
   */
  declareExternalCopies(request: { orderId: string; copies: readonly ExternalCopyId[] }): Promise<ExternalCopyList>;
  /**
   * Adds the last known copies, under the same rules, and closes the list in the same step. Throws for an ACTIVE order,
   * which can still allow copies. The first closing time stays, also when a repeat adds more. A copy declared later is
   * still added, as outstanding. After a FINAL receipt it opens a correction.
   */
  closeExternalCopies(request: { orderId: string; copies: readonly ExternalCopyId[] }): Promise<ExternalCopyList>;
  /** Confirms exactly this copy. A repeat returns the first confirmation. Throws for a copy this order does not have. */
  confirmExternalCopy(
    request: ExternalCopyConfirmation & { orderId: string; copyId: string },
  ): Promise<ExternalCopyRecord>;
  listExternalCopies(orderId: string): Promise<ExternalCopyList>;

  /**
   * ACTIVE -> DELETING, generation + 1, the start time, the horizon, the DELETE_ORDER request and receipt revision 1,
   * which is always PROVISIONAL: all or nothing. The horizon ends at the latest of `horizonMs` after the start and the
   * moment at which each grant ever given out has settled under its own limits.
   *
   * On ACTIVE and DELETING orders, throws without changes unless `horizonMs` is a nonnegative whole number of
   * milliseconds and the start plus that duration is within the calendar through year 9999 (see `deadlineAfter`).
   * On a DELETING order the generation and the start time stay, and only a later end of the horizon has an effect, so a
   * repeat changes nothing. On a DELETED order nothing has an effect.
   */
  beginDeletion(request: { orderId: string; horizonMs: number }): Promise<FencedOrderRecord>;
}

/**
 * One revision of the receipt, with exactly the fields the deletion email accepts. A revision never changes and is
 * never deleted. The highest one is current. Every time in it is a time of this revision, except the verification time
 * and `correctionOpenedAt`, which may come from an earlier one.
 *
 * Issue times never go back. If the store's clock did, the new revision gets the issue time of the one before it.
 */
export interface DeletionReceiptRecord {
  /** The same for all revisions. */
  receiptId: string;
  orderId: string;
  orderGeneration: number;
  revision: number;
  status: "PROVISIONAL" | "FINAL";
  /**
   * When the result of the second sweep that first found our storage empty was recorded, by the store's clock and never
   * adjusted. Null before that, and after media was found again. On a FINAL one it is the time of the sweep that made it.
   */
  internalPrefixEmptyVerifiedAt: string | null;
  /** True from the first clean second sweep on, also after media was found again. */
  horizonSatisfied: boolean;
  externalCopies: ExternalCopiesState;
  issuedAt: string;
  finalizedAt?: string;
  /** On every revision from the one that contradicts a FINAL revision up to the next FINAL one: the number of the former. */
  correctsRevision?: number;
  correctionOpenedAt?: string;
}

/**
 * Something was found after a FINAL receipt had said that nothing was left. It outdates every ticket already given out:
 * only a sweep that begins later can lead to a corrected FINAL.
 */
export interface DeletionIncident {
  contradictsRevision: number;
  detectedAtMs: number;
  /** Empty if the finding is media in our own storage. */
  externalCopyIds: string[];
  /** Number of files a sweep found in our own storage. */
  leftovers: number;
}

/** `first` empties our storage when the deletion starts. `second` proves, after the horizon, that it stayed empty. */
export type SweepKind = "first" | "second";

export interface SweepTicket {
  seq: number;
  kind: SweepKind;
  /** The horizon this ticket belongs to. If the order's horizon has moved since, the ticket proves nothing. */
  horizonExpiresAtMs: number;
}

export type SweepRefusal =
  | "first_sweep_done"
  | "first_sweep_missing"
  | "delete_order_not_durable"
  | "external_copies_not_closed"
  | "horizon_not_passed"
  | "promotions_in_flight";
export type SweepDecision = { ok: true; ticket: SweepTicket } | { ok: false; reason: SweepRefusal };

/** Why a result proves nothing. After `ticket_already_used` nothing was recorded either. */
export type SweepResultRefusal =
  | "ticket_already_used"
  | "horizon_moved"
  | "horizon_not_passed"
  | "older_than_a_finding"
  | "clock_behind_receipt";
export type SweepResultDecision =
  | { ok: true; receipt: DeletionReceiptRecord }
  | { ok: false; reason: SweepResultRefusal };

export interface SweepRecord extends SweepTicket {
  beganAtMs: number;
  /** Absent while the sweep runs, and for good if its process died. */
  result?: { leftovers: number; recordedAtMs: number; refusal?: SweepResultRefusal };
}

/**
 * The sweeps of an order that is being deleted, and the receipts they lead to. The same rules apply as above. An unknown
 * order has no receipt (`null`) and empty lists. The writes throw for it, except `recordDurableDeleteOrder`.
 */
export interface DeletionSweepStore {
  /** Writes DELETE_ORDER to both durable logs. Idempotent for one order and generation. */
  recordDurableDeleteOrder(orderId: string, orderGeneration: number): Promise<void>;
  /** Only after `recordDurableDeleteOrder` succeeded, or it throws. A repeat changes nothing. */
  markDurableDeleteRecorded(orderId: string): Promise<void>;
  /**
   * Call it before the first delete or list of the sweep. Throws for an ACTIVE order. A refusal leaves nothing behind.
   * A second sweep needs a clean first one, a durable DELETE_ORDER, a closed list of external copies, a passed horizon
   * and no promotion in flight. It can be repeated on a DELETED order. A repeat gives another ticket; one that is never
   * used proves nothing and blocks nothing.
   */
  beginSweep(request: { orderId: string; kind: SweepKind }): Promise<SweepDecision>;
  /**
   * Uses the ticket up, also when a clean result is refused: that result is recorded with the reason, and another try
   * needs a new sweep. `leftovers` counts what was still listed at the end of the sweep; the listing must be complete.
   * Throws for a ticket that this order does not have.
   *
   * Leftovers always count, even on a ticket whose horizon has moved. From then on, no sweep that had already begun can
   * prove anything. A clean second sweep makes the order DELETED, and it is the only thing that can make a receipt FINAL.
   *
   * A confirmation alone never makes a receipt FINAL: the clean result must be recorded after the last confirmation. The
   * sweep itself may have begun before it. That our storage is empty and that a copy elsewhere is gone are separate facts,
   * and nothing elsewhere can put media back into our storage.
   *
   * A clean second sweep is refused as `clock_behind_receipt` while the store's clock is behind the issue time of the
   * current receipt or the time of any confirmation, also of one that made no revision. So a verification time is always
   * the real one, and never before a confirmation or before the correction that it closes.
   *
   * A repeat gives `ticket_already_used`. After a lost answer, `listSweeps` has the result and `getReceipt` the receipt.
   */
  recordSweep(request: { orderId: string; seq: number; leftovers: number }): Promise<SweepResultDecision>;
  listSweeps(orderId: string): Promise<SweepRecord[]>;
  /** The current revision, or null before the deletion started. */
  getReceipt(orderId: string): Promise<DeletionReceiptRecord | null>;
  /** All revisions, the first one first. */
  listReceiptRevisions(orderId: string): Promise<DeletionReceiptRecord[]>;
  listIncidents(orderId: string): Promise<DeletionIncident[]>;
}

export interface DurableDeletionStore extends DeletionAuthorizationStore, DeletionSweepStore {}
