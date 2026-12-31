import { assertTimestampMs, minimumDeletionHorizonMs, type DeletionHorizonLimits } from "../deletion/horizon.js";
import { assertReference } from "../deletion/input.js";
import { assertFencedOrderId, isFinalKeyOf } from "../deletion/keys.js";
import type {
  DeletionIncident,
  DeletionReceiptRecord,
  ExternalCopyRecord,
  FencedOrderRecord,
  PromotionRecord,
  StagingGrantRecord,
  SweepRecord,
} from "../deletion/ports.js";
import {
  deleteOrders,
  deletionIncidents,
  deletionReceiptRevisions,
  deletionSweeps,
  externalCopies,
  mediaPromotions,
  orderFences,
  stagingGrants,
} from "./schema.js";
import { HEX64 } from "./schema/columns.js";
import { MAX_STORED_LIMITS_SUM_SECONDS, RECEIPT_ID } from "./schema/deletion.js";

export type FenceRow = typeof orderFences.$inferSelect;
export type ReceiptRow = typeof deletionReceiptRevisions.$inferSelect;

/**
 * Checks a rule of the table again, by its name there. The table refuses such a row, so there is one only if the rule is
 * missing or a value was read wrongly. A record without the damaged part could hide a copy, a promotion or a finding.
 */
function need(rule: string, holds: boolean): void {
  if (!holds) throw new Error(`A stored row breaks ${rule}`);
}
const isNull = (value: unknown) => value === null;
/** Whether all of them are null or none is. */
const goTogether = (...values: unknown[]) => values.every(isNull) || !values.some(isNull);

/** Whether a check of src/deletion takes the value. */
function passes(check: () => void): boolean {
  try {
    check();
    return true;
  } catch {
    return false;
  }
}
const isOrderId = (value: string) => passes(() => assertFencedOrderId(value));
const isReference = (value: string | null) => value === null || passes(() => assertReference(value, "stored reference"));

/** Throws for `infinity` too, which Postgres takes for a time and JavaScript does not: nothing is before or after NaN. */
export const timeOf = (time: Date): number => assertTimestampMs(time.getTime(), "A stored time");
function needTimes(row: object): void {
  for (const value of Object.values(row)) if (value instanceof Date) timeOf(value);
}

/** The store also decides with the row itself, so every step checks it first. */
export function checkFence(row: FenceRow): void {
  needTimes(row);
  const { deletionState, deletionStartedAt, horizonExpiresAt, externalCopiesClosedAt } = row;
  const isActive = deletionState === "ACTIVE";
  need("order_fences_id_check", isOrderId(row.orderId));
  need("order_fences_state_check", orderFences.deletionState.enumValues.includes(deletionState));
  need("order_fences_started_check", isActive === isNull(deletionStartedAt) && isActive === isNull(horizonExpiresAt));
  need("order_fences_closed_check", !isActive || isNull(externalCopiesClosedAt));
  need(
    "order_fences_progress_check",
    !isActive ||
      (isNull(row.durableDeleteRecordedAt) && isNull(row.firstSweepDoneAt) && row.outdatedUpToSeq === 0 && isNull(row.deletedInTransaction)),
  );
  need("order_fences_horizon_check", !deletionStartedAt || !horizonExpiresAt || horizonExpiresAt >= deletionStartedAt);
}

/** The records of src/deletion/ports.ts leave a field out when it has no value, or have null: each as stated there. */
export function orderOf(row: FenceRow, inFlightPromotions: number): FencedOrderRecord {
  checkFence(row);
  return {
    orderId: row.orderId,
    deletionState: row.deletionState,
    orderGeneration: row.orderGeneration,
    inFlightPromotions,
    durableDeleteRecorded: row.durableDeleteRecordedAt !== null,
    ...(row.deletionStartedAt && { deletionStartedAtMs: row.deletionStartedAt.getTime() }),
    ...(row.horizonExpiresAt && { horizonExpiresAtMs: row.horizonExpiresAt.getTime() }),
    ...(row.firstSweepDoneAt && { firstSweepDoneAtMs: row.firstSweepDoneAt.getTime() }),
  };
}

function areUsableLimits(limits: DeletionHorizonLimits): boolean {
  let sumMs = Infinity;
  return passes(() => void (sumMs = minimumDeletionHorizonMs(limits))) && sumMs <= MAX_STORED_LIMITS_SUM_SECONDS * 1000;
}

export function grantOf(row: typeof stagingGrants.$inferSelect): StagingGrantRecord {
  needTimes(row);
  need("staging_grants_limits_check", areUsableLimits(row.limits));
  need("staging_grants_expires_check", row.expiresAt.getTime() < Date.UTC(9999, 0, 1));
  return { generation: row.orderGeneration, expiresAtMs: row.expiresAt.getTime(), limits: row.limits };
}

/** Null for an id that was released before it was registered. */
export function promotionOf(row: typeof mediaPromotions.$inferSelect): PromotionRecord | null {
  needTimes(row);
  const { promotionId, finalKey, registeredAt, orderGeneration, releasedAt } = row;
  need("media_promotions_id_check", isReference(promotionId));
  need(
    "media_promotions_registered_check",
    goTogether(finalKey, registeredAt, orderGeneration) && !(isNull(finalKey) && isNull(releasedAt)),
  );
  need("media_promotions_key_check", isNull(finalKey) || isFinalKeyOf(finalKey, row.orderId));
  return finalKey !== null && registeredAt ? { promotionId, finalKey, registeredAtMs: registeredAt.getTime() } : null;
}

export function copyOf(row: typeof externalCopies.$inferSelect): ExternalCopyRecord {
  needTimes(row);
  const { copyId, kind, confirmedAt, confirmedBy, evidenceRef } = row;
  need("external_copies_id_check", isReference(copyId));
  need("external_copies_kind_check", externalCopies.kind.enumValues.includes(kind));
  need("external_copies_confirmed_check", goTogether(confirmedAt, confirmedBy, evidenceRef));
  need("external_copies_confirmed_by_check", isReference(confirmedBy));
  need("external_copies_evidence_check", isReference(evidenceRef));
  return {
    copyId,
    kind,
    registeredAtMs: row.registeredAt.getTime(),
    ...(confirmedAt &&
      confirmedBy !== null &&
      evidenceRef !== null && { confirmation: { confirmedBy, evidenceRef, recordedAtMs: confirmedAt.getTime() } }),
  };
}

/** The stored answer of the ledger. */
export function deleteOrderOf(row: typeof deleteOrders.$inferSelect): { ledgerSeq: number; headHash: string } {
  needTimes(row);
  const { ledgerSeq, headHash } = row;
  need("delete_orders_id_check", isOrderId(row.orderId));
  need("delete_orders_numbers_check", row.orderGeneration > 0 && ledgerSeq > 0);
  need("delete_orders_hash_check", HEX64.test(headHash));
  return { ledgerSeq, headHash };
}

export function sweepOf(row: typeof deletionSweeps.$inferSelect): SweepRecord {
  needTimes(row);
  const { seq, kind, leftovers, recordedAt, refusal } = row;
  need("deletion_sweeps_kind_check", deletionSweeps.kind.enumValues.includes(kind));
  need("deletion_sweeps_result_check", goTogether(recordedAt, leftovers, row.confirmedCopies) && (leftovers === null || leftovers >= 0));
  need(
    "deletion_sweeps_refusal_check",
    refusal === null || (leftovers === 0 && deletionSweeps.refusal.enumValues.includes(refusal)),
  );
  return {
    seq,
    kind,
    horizonExpiresAtMs: row.horizonExpiresAt.getTime(),
    beganAtMs: row.beganAt.getTime(),
    ...(recordedAt &&
      leftovers !== null && { result: { leftovers, recordedAtMs: recordedAt.getTime(), ...(refusal && { refusal }) } }),
  };
}

export function incidentOf(row: typeof deletionIncidents.$inferSelect): DeletionIncident {
  needTimes(row);
  const { contradictsRevision, detectedAt, externalCopyIds, leftovers } = row;
  need(
    "deletion_incidents_finding_check",
    leftovers >= 0 && leftovers + externalCopyIds.length > 0 && !externalCopyIds.some((id) => !id),
  );
  return { contradictsRevision, detectedAtMs: detectedAt.getTime(), externalCopyIds, leftovers };
}

export function receiptOf(row: ReceiptRow): DeletionReceiptRecord {
  needTimes(row);
  const { status, internalPrefixEmptyVerifiedAt: verifiedAt, horizonSatisfied, issuedAt, finalizedAt } = row;
  const { correctsRevision, correctionOpenedAt } = row;
  const externalCopies = {
    ai_vendor: row.aiVendor,
    downloaded_print_composite: row.downloadedPrintComposite,
    print_vendor: row.printVendor,
  };
  const isFinal = status === "FINAL";
  const hasOutstanding = Object.values(externalCopies).includes("outstanding");
  need("deletion_receipt_revisions_receipt_id_check", RECEIPT_ID.test(row.receiptId));
  need("deletion_receipt_revisions_status_check", deletionReceiptRevisions.status.enumValues.includes(status));
  for (const [kind, copies] of Object.entries(externalCopies)) {
    need(`deletion_receipt_revisions_${kind}_check`, deletionReceiptRevisions.aiVendor.enumValues.includes(copies));
  }
  need("deletion_receipt_revisions_verified_check", isNull(verifiedAt) || horizonSatisfied);
  need(
    "deletion_receipt_revisions_final_check",
    isFinal !== isNull(finalizedAt) && !(isFinal && (!horizonSatisfied || isNull(verifiedAt) || hasOutstanding)),
  );
  need("deletion_receipt_revisions_finalized_check", !finalizedAt || finalizedAt >= issuedAt);
  need(
    "deletion_receipt_revisions_correction_check",
    goTogether(correctsRevision, correctionOpenedAt) && (correctsRevision === null || correctsRevision < row.revision),
  );
  return {
    receiptId: row.receiptId,
    orderId: row.orderId,
    orderGeneration: row.orderGeneration,
    revision: row.revision,
    status,
    internalPrefixEmptyVerifiedAt: verifiedAt?.toISOString() ?? null,
    horizonSatisfied,
    externalCopies,
    issuedAt: issuedAt.toISOString(),
    ...(finalizedAt && { finalizedAt: finalizedAt.toISOString() }),
    ...(correctsRevision !== null && { correctsRevision }),
    ...(correctionOpenedAt && { correctionOpenedAt: correctionOpenedAt.toISOString() }),
  };
}

export function receiptRow(receipt: DeletionReceiptRecord): ReceiptRow {
  const { externalCopies: copies, internalPrefixEmptyVerifiedAt, issuedAt, finalizedAt, correctionOpenedAt } = receipt;
  const date = (iso: string | null | undefined) => (iso ? new Date(iso) : null);
  return {
    orderId: receipt.orderId,
    revision: receipt.revision,
    receiptId: receipt.receiptId,
    orderGeneration: receipt.orderGeneration,
    status: receipt.status,
    internalPrefixEmptyVerifiedAt: date(internalPrefixEmptyVerifiedAt),
    horizonSatisfied: receipt.horizonSatisfied,
    aiVendor: copies.ai_vendor,
    downloadedPrintComposite: copies.downloaded_print_composite,
    printVendor: copies.print_vendor,
    issuedAt: new Date(issuedAt),
    finalizedAt: date(finalizedAt),
    correctsRevision: receipt.correctsRevision ?? null,
    correctionOpenedAt: date(correctionOpenedAt),
  };
}
