import { z } from "zod";
import { IsoTimeSchema } from "../iso-time.js";
import {
  QA_RELEASE_MAX_FALSE_APPROVE,
  qaFalseApproveUpperBound95,
  qaReleaseEvidence,
  type QaCalibrationRecord,
} from "./calibration.js";
import type { QaConfig } from "./config.js";
import { QA_ASSET_KINDS, QaComponentNameSchema, QaOpaqueIdSchema, QaSha256Schema, type QaAssetKind } from "./types.js";

/**
 * Revision of the list "Before automatic approval may be turned on" in docs/qa/README.md. Raise it
 * whenever that list changes: evidence that was approved against an older list then stops counting.
 */
export const QA_APPROVAL_CHECKLIST_REVISION = 1;

const proofCount = z.number().int().min(0).max(100_000);

/**
 * One person's statement that physical proofs qualify exactly this combination. The gate approves
 * nothing without one. The proof counts are kept instead of a verdict, so the bound is worked out again
 * every time and a record without enough proofs is never valid. Make it with {@link qaApprovalEvidence}.
 */
export const QaApprovalEvidenceSchema = z
  .object({
    assetKind: z.enum(QA_ASSET_KINDS),
    /** Full version from `qaConfigVersion`, hash included. */
    configVersion: z.string().min(1),
    decisionVersion: z.number().int().positive(),
    visionAdapterId: QaComponentNameSchema,
    visionAdapterVersion: QaComponentNameSchema,
    visionModelId: QaComponentNameSchema,
    visionModelVersion: QaComponentNameSchema,
    /** Null for a customer image, and when no proof carried a QR code: then no card with one is covered. */
    qrVerifierId: QaComponentNameSchema.nullable(),
    /** The checklist this was qualified against. Must be {@link QA_APPROVAL_CHECKLIST_REVISION}. */
    checklistRevision: z.number().int().positive(),
    /** Distinct physical proofs labelled bad, and how many of those the gate approved. */
    badProofs: proofCount,
    falseApproved: proofCount,
    /** `recordsSha256` of the release evidence, to find the records again. */
    recordsSha256: QaSha256Schema,
    /** Opaque id of the person who approved it. Never a name or an email address. */
    approvedBy: QaOpaqueIdSchema,
    approvedAt: IsoTimeSchema,
  })
  .strict()
  .refine((e) => e.checklistRevision === QA_APPROVAL_CHECKLIST_REVISION, {
    path: ["checklistRevision"],
    message: "qualified against another revision of the checklist",
  })
  .refine((e) => e.falseApproved <= e.badProofs && qaFalseApproveUpperBound95(e.falseApproved, e.badProofs) < QA_RELEASE_MAX_FALSE_APPROVE, {
    path: ["badProofs"],
    message: "the proofs do not show a false-approve rate under the limit",
  })
  .refine((e) => e.assetKind === "print_composite" || e.qrVerifierId === null, {
    path: ["qrVerifierId"],
    message: "a customer image has no QR code",
  });
export type QaApprovalEvidence = z.infer<typeof QaApprovalEvidenceSchema>;

/** Throws unless the proofs belong to this configuration and meet the release bound. */
export function qaApprovalEvidence(
  records: readonly QaCalibrationRecord[],
  config: QaConfig,
  assetKind: QaAssetKind,
  approval: Pick<QaApprovalEvidence, "approvedBy" | "approvedAt" | "checklistRevision">,
): QaApprovalEvidence {
  const { measuredBy, report, recordsSha256 } = qaReleaseEvidence(records, config, assetKind);
  return QaApprovalEvidenceSchema.parse({
    assetKind,
    ...measuredBy,
    badProofs: report.bad,
    falseApproved: report.falseApproved,
    recordsSha256,
    checklistRevision: approval.checklistRevision,
    approvedBy: approval.approvedBy,
    approvedAt: approval.approvedAt,
  });
}
