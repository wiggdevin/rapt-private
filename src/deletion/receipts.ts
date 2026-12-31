import {
  EXTERNAL_COPY_KINDS,
  type ExternalCopiesState,
  type ExternalCopyRecord,
  type ExternalCopyStatus,
  type DeletionReceiptRecord,
  type FencedOrderRecord,
} from "./ports.js";

/** A receipt that may be shown to the customer: our storage was proven empty after the horizon, and nothing disputes it. */
export type SendableDeletionReceipt = DeletionReceiptRecord & {
  internalPrefixEmptyVerifiedAt: string;
  horizonSatisfied: true;
};

/**
 * Whether the email schema accepts this revision. It says nothing about whether to send it: a revision with
 * `correctsRevision` replaces a receipt the customer may already have, and sending it is off unless the owner allows it.
 */
export function isSendableDeletionReceipt(receipt: DeletionReceiptRecord): receipt is SendableDeletionReceipt {
  return (
    receipt.horizonSatisfied &&
    receipt.internalPrefixEmptyVerifiedAt !== null &&
    (receipt.status === "FINAL" || hasOutstandingCopy(receipt.externalCopies))
  );
}

/** One line per kind. A kind is confirmed only when every single copy of it is. */
export function summarizeExternalCopies(copies: Iterable<ExternalCopyRecord>): ExternalCopiesState {
  const summary: ExternalCopiesState = {
    ai_vendor: "not_applicable",
    downloaded_print_composite: "not_applicable",
    print_vendor: "not_applicable",
  };
  for (const { kind, confirmation } of copies) {
    const status: ExternalCopyStatus = confirmation ? "confirmed" : "outstanding";
    if (summary[kind] !== "outstanding") summary[kind] = status;
  }
  return summary;
}

/** Revision 1, written in the step that starts the deletion. Nothing is proven yet, so it is always PROVISIONAL. */
export function firstReceiptRevision(
  order: FencedOrderRecord,
  copies: Iterable<ExternalCopyRecord>,
  nowMs: number,
): DeletionReceiptRecord {
  return {
    receiptId: `del-${order.orderId}-g${order.orderGeneration}`,
    orderId: order.orderId,
    orderGeneration: order.orderGeneration,
    revision: 1,
    status: "PROVISIONAL",
    internalPrefixEmptyVerifiedAt: null,
    horizonSatisfied: false,
    externalCopies: summarizeExternalCopies(copies),
    issuedAt: new Date(nowMs).toISOString(),
  };
}

/**
 * The revision that follows `current`, or null if there is nothing new to say. `current` itself never changes.
 *
 * `secondSweep` is the accepted result of a second sweep, if that is what happened. Only a clean one can lead to FINAL.
 * The store refuses a clean one while its clock is behind `current`, so the verification time is the real time.
 * What contradicts a FINAL revision leads to a PROVISIONAL one that names it, and stays named until the next FINAL.
 */
export function nextReceiptRevision(
  current: DeletionReceiptRecord,
  copies: Iterable<ExternalCopyRecord>,
  nowMs: number,
  secondSweep?: "clean" | "dirty",
): DeletionReceiptRecord | null {
  const externalCopies = summarizeExternalCopies(copies);
  const outstanding = hasOutstandingCopy(externalCopies);
  if (current.status === "FINAL" && !outstanding && secondSweep !== "dirty") return null;

  // Never dated before the revision it follows, even if the clock went back.
  const issuedAt = new Date(Math.max(nowMs, Date.parse(current.issuedAt))).toISOString();
  const { receiptId, orderId, orderGeneration, correctsRevision, correctionOpenedAt } = current;
  const correction =
    current.status === "FINAL"
      ? { correctsRevision: current.revision, correctionOpenedAt: issuedAt }
      : { ...(correctsRevision === undefined ? {} : { correctsRevision, correctionOpenedAt }) };
  const base = {
    receiptId,
    orderId,
    orderGeneration,
    revision: current.revision + 1,
    externalCopies,
    issuedAt,
    ...correction,
  };
  if (secondSweep === "clean" && !outstanding) {
    return {
      ...base,
      status: "FINAL",
      internalPrefixEmptyVerifiedAt: issuedAt,
      horizonSatisfied: true,
      finalizedAt: issuedAt,
    };
  }
  const verifiedAt = current.internalPrefixEmptyVerifiedAt ?? (secondSweep === "clean" ? issuedAt : null);
  const next: DeletionReceiptRecord = {
    ...base,
    status: "PROVISIONAL",
    internalPrefixEmptyVerifiedAt: secondSweep === "dirty" ? null : verifiedAt,
    horizonSatisfied: current.horizonSatisfied || secondSweep === "clean",
  };
  return statesTheSame(current, next) ? null : next;
}

function hasOutstandingCopy(copies: ExternalCopiesState): boolean {
  return EXTERNAL_COPY_KINDS.some((kind) => copies[kind] === "outstanding");
}

/** `horizonSatisfied` is not compared: it only ever changes together with the verification time. */
function statesTheSame(a: DeletionReceiptRecord, b: DeletionReceiptRecord): boolean {
  return (
    a.status === b.status &&
    a.internalPrefixEmptyVerifiedAt === b.internalPrefixEmptyVerifiedAt &&
    EXTERNAL_COPY_KINDS.every((kind) => a.externalCopies[kind] === b.externalCopies[kind])
  );
}
