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
/** The id is already used for something else, or its copy was already confirmed as deleted. */
export type IdRefusal = "id_already_used";
export type FenceDecision = { ok: true } | { ok: false; reason: FenceRefusal | IdRefusal };
export type StagingGrantDecision =
  | { ok: true; generation: number; expiresAtMs: number }
  | { ok: false; reason: FenceRefusal };

/**
 * What an order allowed while it was ACTIVE, and what became of it.
 *
 * Every method is ONE atomic step: reading the state and the write that depends on it cannot be separated by another
 * call. The store's clock is the only clock. A method that throws has changed nothing.
 */
export interface DeletionAuthorizationStore {
  getOrder(orderId: string): Promise<FencedOrderRecord | null>;
  /** Inserts an ACTIVE order at generation 1. An existing order is returned unchanged, whatever its state. */
  createActiveOrder(orderId: string): Promise<FencedOrderRecord>;

  /** ACTIVE only. The link lives `limits.maxTokenLifeSeconds`, and the store keeps its expiry and its limits. */
  authorizeStagingGrant(request: {
    orderId: string;
    limits: Readonly<DeletionHorizonLimits>;
  }): Promise<StagingGrantDecision>;
  listStagingGrants(orderId: string): Promise<StagingGrantRecord[]>;

  /** ACTIVE and current generation only. The caller picks `promotionId`; repeating the call registers it once. */
  registerPromotion(request: {
    orderId: string;
    generation: number;
    promotionId: string;
    finalKey: string;
  }): Promise<FenceDecision>;
  /** Idempotent. Never changes the state or the generation. */
  releasePromotion(orderId: string, promotionId: string): Promise<void>;
  listPromotions(orderId: string): Promise<PromotionRecord[]>;

  /**
   * ACTIVE and current generation only. Ask right before the media leaves our storage, with a new `copyId` for every
   * submission, download or job. Repeating a call whose reply was lost registers the copy once.
   */
  authorizeExternalCopy(
    request: ExternalCopyId & { orderId: string; generation: number },
  ): Promise<FenceDecision>;
  /**
   * Reports copies that exist but were never authorized here. Works in every state and allows nothing. All of them
   * are added or none is. A copy that is already known stays as it is, also when it was confirmed.
   */
  declareExternalCopies(request: { orderId: string; copies: readonly ExternalCopyId[] }): Promise<ExternalCopyList>;
  /**
   * Adds the last known copies and closes the list, in the same step. Not for an ACTIVE order, which can still allow
   * copies. A copy declared later is still added, as outstanding.
   */
  closeExternalCopies(request: { orderId: string; copies: readonly ExternalCopyId[] }): Promise<ExternalCopyList>;
  /** Confirms exactly this copy. Repeating it returns the first confirmation. Throws for an unknown copy. */
  confirmExternalCopy(
    request: ExternalCopyConfirmation & { orderId: string; copyId: string },
  ): Promise<ExternalCopyRecord>;
  listExternalCopies(orderId: string): Promise<ExternalCopyList>;

  /**
   * ACTIVE -> DELETING, generation + 1, the start time and the horizon: all or nothing. The horizon ends at the latest
   * of `horizonMs` after the start and the moment at which each grant ever given out has settled under its own limits.
   * On a DELETING order only a later end of the horizon has an effect. On a DELETED order nothing has.
   */
  beginDeletion(request: { orderId: string; horizonMs: number }): Promise<FencedOrderRecord>;
}
