import type {
  DeletionIncident,
  DeletionReceiptRecord,
  ExternalCopyRecord,
  FencedOrderRecord,
  PromotionRecord,
  StagingGrantRecord,
  SweepRecord,
} from "../deletion/ports.js";
import type {
  deletionIncidents,
  deletionReceiptRevisions,
  deletionSweeps,
  externalCopies,
  mediaPromotions,
  orderFences,
  stagingGrants,
} from "./schema.js";

export type FenceRow = typeof orderFences.$inferSelect;
export type ReceiptRow = typeof deletionReceiptRevisions.$inferSelect;

/** The records of src/deletion/ports.ts leave a field out when it has no value, or have null: each as stated there. */
export function orderOf(row: FenceRow, inFlightPromotions: number): FencedOrderRecord {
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

export function grantOf(row: typeof stagingGrants.$inferSelect): StagingGrantRecord {
  return { generation: row.orderGeneration, expiresAtMs: row.expiresAt.getTime(), limits: row.limits };
}

/** Null for an id that was released before it was registered. */
export function promotionOf(row: typeof mediaPromotions.$inferSelect): PromotionRecord | null {
  const { promotionId, finalKey, registeredAt } = row;
  return finalKey !== null && registeredAt ? { promotionId, finalKey, registeredAtMs: registeredAt.getTime() } : null;
}

export function copyOf(row: typeof externalCopies.$inferSelect): ExternalCopyRecord {
  const { copyId, kind, confirmedAt, confirmedBy, evidenceRef } = row;
  return {
    copyId,
    kind,
    registeredAtMs: row.registeredAt.getTime(),
    ...(confirmedAt &&
      confirmedBy !== null &&
      evidenceRef !== null && { confirmation: { confirmedBy, evidenceRef, recordedAtMs: confirmedAt.getTime() } }),
  };
}

export function sweepOf(row: typeof deletionSweeps.$inferSelect): SweepRecord {
  const { seq, kind, leftovers, recordedAt, refusal } = row;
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
  const { contradictsRevision, detectedAt, externalCopyIds, leftovers } = row;
  return { contradictsRevision, detectedAtMs: detectedAt.getTime(), externalCopyIds, leftovers };
}

export function receiptOf(row: ReceiptRow): DeletionReceiptRecord {
  return {
    receiptId: row.receiptId,
    orderId: row.orderId,
    orderGeneration: row.orderGeneration,
    revision: row.revision,
    status: row.status,
    internalPrefixEmptyVerifiedAt: row.internalPrefixEmptyVerifiedAt?.toISOString() ?? null,
    horizonSatisfied: row.horizonSatisfied,
    externalCopies: {
      ai_vendor: row.aiVendor,
      downloaded_print_composite: row.downloadedPrintComposite,
      print_vendor: row.printVendor,
    },
    issuedAt: row.issuedAt.toISOString(),
    ...(row.finalizedAt && { finalizedAt: row.finalizedAt.toISOString() }),
    ...(row.correctsRevision !== null && { correctsRevision: row.correctsRevision }),
    ...(row.correctionOpenedAt && { correctionOpenedAt: row.correctionOpenedAt.toISOString() }),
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
