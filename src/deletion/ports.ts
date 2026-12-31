export type OrderDeletionState = "ACTIVE" | "DELETING" | "DELETED";
export type ExternalCopyStatus = "not_applicable" | "outstanding" | "confirmed";

export interface ExternalCopiesState {
  ai_vendor: ExternalCopyStatus;
  downloaded_print_composite: ExternalCopyStatus;
  print_vendor: ExternalCopyStatus;
}
export type ExternalCopyKind = keyof ExternalCopiesState;
export const EXTERNAL_COPY_KINDS: readonly ExternalCopyKind[] = [
  "ai_vendor",
  "downloaded_print_composite",
  "print_vendor",
];

export interface FencedOrderRecord {
  orderId: string;
  /** DELETED means our own storage was proven empty after the horizon. External copies may still be outstanding. */
  deletionState: OrderDeletionState;
  orderGeneration: number;
  /** Number of registered copies that have not been released. */
  inFlightPromotions: number;
  /** False on a DELETING order means DELETE_ORDER is requested but not yet known to be durable. */
  durableDeleteRecorded: boolean;
  /** Copies that left our storage while the order was ACTIVE. From DELETING on, the receipt holds them. */
  externalCopies: ExternalCopiesState;
  /** Store clock, at the DELETING transition. */
  deletionStartedAtMs?: number;
  horizonExpiresAtMs?: number;
  /** The last sweep that was recorded. Absent until the initial sweep is done. */
  lastSweep?: { seq: number; leftovers: number };
}

/** Exactly the fields the deletion email accepts. Sweep details stay on the order record. */
export interface DeletionReceiptRecord {
  receiptId: string;
  orderId: string;
  orderGeneration: number;
  status: "PROVISIONAL" | "FINAL";
  /** Null while our storage is not known to be empty: before the first clean sweep and after a dirty one. */
  internalPrefixEmptyVerifiedAt: string | null;
  horizonSatisfied: boolean;
  externalCopies: ExternalCopiesState;
  issuedAt: string;
  finalizedAt?: string;
}

/** A receipt that may be shown to the customer: our storage was proven empty after the horizon. */
export type SendableDeletionReceipt = DeletionReceiptRecord & {
  internalPrefixEmptyVerifiedAt: string;
  horizonSatisfied: true;
};

export function hasOutstandingCopy(copies: ExternalCopiesState): boolean {
  return EXTERNAL_COPY_KINDS.some((kind) => copies[kind] === "outstanding");
}

export function isSendableDeletionReceipt(receipt: DeletionReceiptRecord): receipt is SendableDeletionReceipt {
  return (
    receipt.horizonSatisfied &&
    receipt.internalPrefixEmptyVerifiedAt !== null &&
    (receipt.status === "FINAL" || hasOutstandingCopy(receipt.externalCopies))
  );
}

export type FenceRefusal = "order_not_found" | "order_state_DELETING" | "order_state_DELETED" | "stale_generation";
export type FenceDecision = { ok: true } | { ok: false; reason: FenceRefusal };
export type StagingGrantDecision =
  | { ok: true; generation: number; expiresAtMs: number }
  | { ok: false; reason: FenceRefusal };

export interface RegisteredCopy {
  copyId: string;
  finalKey: string;
  registeredAtMs: number;
}

export interface SweepTicket {
  seq: number;
  /** This sweep may prove emptiness: when it began, the horizon had passed, nothing was copying and DELETE_ORDER was durable. */
  qualifying: boolean;
  horizonPassed: boolean;
  horizonExpiresAtMs: number;
  inFlightPromotions: number;
}

/**
 * The fence's whole state. Every method is ONE atomic step, and the store's clock is the only clock: it dates the
 * DELETING transition and it decides whether the horizon has passed. See `docs/deletion/store-contract.md`.
 */
export interface DurableDeletionStore {
  getOrder(orderId: string): Promise<FencedOrderRecord | null>;
  /** Inserts an ACTIVE order at generation 1. An existing order is returned unchanged, whatever its state. */
  createActiveOrder(orderId: string): Promise<FencedOrderRecord>;
  /** ACTIVE only. The expiry is counted from the store clock in the same step, so it is never after DELETING + life. */
  authorizeStagingGrant(request: { orderId: string; lifeMs: number }): Promise<StagingGrantDecision>;
  /** ACTIVE and current generation only. The caller picks `copyId`; repeating it registers one copy. */
  registerCopy(request: {
    orderId: string;
    generation: number;
    copyId: string;
    finalKey: string;
  }): Promise<FenceDecision>;
  /** Idempotent. Never changes the state or the generation. */
  releaseCopy(orderId: string, copyId: string): Promise<void>;
  listRegisteredCopies(orderId: string): Promise<RegisteredCopy[]>;
  /** ACTIVE and current generation only. Marks the copy `outstanding` in the same step as the check. */
  authorizeExternalCopy(request: {
    orderId: string;
    generation: number;
    copy: ExternalCopyKind;
  }): Promise<FenceDecision>;
  /**
   * ACTIVE -> DELETING, generation + 1, start time, horizon, the DELETE_ORDER request and a PROVISIONAL receipt that
   * takes over the external copies: all or nothing. On a DELETING order it changes nothing, except that a longer
   * horizon replaces a shorter one.
   */
  beginDeletion(request: { orderId: string; horizonMs: number }): Promise<FencedOrderRecord>;
  /** Writes DELETE_ORDER to Log A + Witness B. Idempotent for one order and generation. */
  recordDurableDeleteOrder(orderId: string, orderGeneration: number): Promise<void>;
  markDurableDeleteRecorded(orderId: string): Promise<void>;
  /** Refuses an ACTIVE order. Call it before the first delete or list of the sweep. */
  beginSweep(orderId: string): Promise<SweepTicket>;
  /**
   * The only step that can make a receipt FINAL. `leftovers` counts what was still listed at the end of the sweep.
   * A clean result counts only if that sweep began after the last dirty result was recorded.
   */
  recordSweep(result: { orderId: string; seq: number; leftovers: number }): Promise<DeletionReceiptRecord>;
  /**
   * Changes ONE copy on the receipt and nothing else, so concurrent updates cannot overwrite each other.
   * `confirmed` always wins over `outstanding`. A FINAL receipt never changes.
   */
  updateExternalCopy(
    orderId: string,
    copy: ExternalCopyKind,
    status: "outstanding" | "confirmed",
  ): Promise<DeletionReceiptRecord>;
  getReceipt(orderId: string): Promise<DeletionReceiptRecord | null>;
}

export type CopyObjectResult = { copied: true } | { copied: false; reason: "source_changed" | "source_missing" };

export interface MediaBucketAdapter {
  putObject(key: string, bytes: string, grantExpiresAtMs?: number): Promise<unknown>;
  /** Copies only if the source still has this ETag, checked by storage itself (`x-amz-copy-source-if-match`). */
  copyObject(srcKey: string, dstKey: string, condition: { sourceEtag: string }): Promise<CopyObjectResult>;
  listPrefix(prefix: string): Promise<string[]>;
  listVersions(prefix: string): Promise<string[]>;
  listMultipartUploads(prefix: string): Promise<string[]>;
  deleteAllUnderPrefix(
    prefix: string,
  ): Promise<{ deletedObjects: number; deletedVersions: number; abortedMultiparts: number }>;
}

/** Best effort. The fence never waits for it and never relies on it. */
export interface DeletionJobCanceller {
  cancelJobs(orderId: string): Promise<void>;
}
