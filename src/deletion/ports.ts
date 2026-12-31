import type { DeletionHorizonLimits } from "./horizon.js";

/** An order only moves forward. DELETED means our own storage was proven empty; copies elsewhere may still exist. */
export type OrderDeletionState = "ACTIVE" | "DELETING" | "DELETED";

/** Where a copy outside our storage can be. */
export const EXTERNAL_COPY_KINDS = Object.freeze(["ai_vendor", "downloaded_print_composite", "print_vendor"] as const);
export type ExternalCopyKind = (typeof EXTERNAL_COPY_KINDS)[number];

export interface FencedOrderRecord {
  orderId: string;
  deletionState: OrderDeletionState;
  orderGeneration: number;
  /** Copies from staging to final that were registered and not yet released. */
  inFlightPromotions: number;
  /** Store clock, at the DELETING transition. */
  deletionStartedAtMs?: number;
  /** The second sweep may not begin before this. It can move later, never earlier. */
  horizonExpiresAtMs?: number;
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
  /** Who says that the copy is gone, and the ticket or request that proves it. References only, no customer data. */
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
  /** When everything known had been declared. No receipt may be FINAL while this is null. */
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
 * - A refusal, or an error about the input, the clock or the order, means that this call changed nothing. An error that
 *   leaves open whether the write was committed, such as a lost connection, means UNKNOWN. Repeat the call with the same
 *   input, or read the state. Each method says what a repeat does.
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
   * still added, as outstanding.
   */
  closeExternalCopies(request: { orderId: string; copies: readonly ExternalCopyId[] }): Promise<ExternalCopyList>;
  /** Confirms exactly this copy. A repeat returns the first confirmation. Throws for a copy this order does not have. */
  confirmExternalCopy(
    request: ExternalCopyConfirmation & { orderId: string; copyId: string },
  ): Promise<ExternalCopyRecord>;
  listExternalCopies(orderId: string): Promise<ExternalCopyList>;

  /**
   * ACTIVE -> DELETING, generation + 1, the start time and the horizon: all or nothing. The horizon ends at the latest
   * of `horizonMs` after the start and the moment at which each grant ever given out has settled under its own limits.
   *
   * On a DELETING order the generation and the start time stay, and only a later end of the horizon has an effect, so a
   * repeat changes nothing. On a DELETED order nothing has an effect.
   */
  beginDeletion(request: { orderId: string; horizonMs: number }): Promise<FencedOrderRecord>;
}
