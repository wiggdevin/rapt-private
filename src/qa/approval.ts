import { z } from "zod";
import { qaContentHash } from "./config.js";
import { QaApprovalEvidenceSchema } from "./evidence.js";
import { QaExceptionRecordSchema, type QaExceptionRecord } from "./ports.js";
import { QA_REASONS } from "./reasons.js";
import { decideQa, type QaRuling } from "./rules.js";
import { QA_DECISION_VERSION, QaDecisionRecordSchema, qaDecisionId, type QaDecisionRecord, type QaFinding, type QaMeasuredBy } from "./types.js";

/**
 * What the gate may approve without a person: exactly the combinations that an approved evidence
 * record covers, and nothing by default. It is checked when an approval is made and again right before
 * printing, so taking a record out stops approvals that were stored earlier. Approvals by a person do
 * not depend on it.
 */
export const QaApprovalPolicySchema = z
  .object({ enabled: z.boolean(), evidence: z.array(QaApprovalEvidenceSchema) })
  .strict()
  .refine((p) => !p.enabled || p.evidence.length > 0, { path: ["evidence"], message: "approval cannot be enabled without evidence" });
export type QaApprovalPolicy = z.infer<typeof QaApprovalPolicySchema>;

/** Off. Every asset that passes the checks goes to a person. */
export const QA_DEFAULT_APPROVAL_POLICY: QaApprovalPolicy = { enabled: false, evidence: [] };

type Provenance = Pick<QaDecisionRecord, "measurements" | keyof QaMeasuredBy>;

/**
 * The policy conditions this record does not meet. Empty means the gate may approve it alone. The
 * policy is validated here as well: one that is not valid, such as "enabled" without evidence, is off.
 */
export function unmetQaApprovalConditions(record: Provenance, rawPolicy: QaApprovalPolicy): QaFinding[] {
  const parsed = QaApprovalPolicySchema.safeParse(rawPolicy);
  const policy = parsed.success ? parsed.data : QA_DEFAULT_APPROVAL_POLICY;
  const unmet: QaFinding[] = [];
  const need = (ok: boolean, field: string, measured: QaFinding["measured"], threshold: QaFinding["threshold"]): void => {
    if (!ok) unmet.push({ code: "approval_not_qualified", field, measured, threshold });
  };
  const { assetKind, print, qr } = record.measurements;
  const composite = assetKind === "print_composite";
  // A card without a code needs no verifier. "Not checked" must never match "not covered".
  const readsQr = composite && qr?.requiredCount !== 0;
  const covered = policy.evidence.some(
    (e) =>
      e.assetKind === assetKind &&
      e.configVersion === record.configVersion &&
      e.decisionVersion === record.decisionVersion &&
      e.visionAdapterId === record.visionAdapterId &&
      e.visionAdapterVersion === record.visionAdapterVersion &&
      e.visionModelId === record.visionModelId &&
      e.visionModelVersion === record.visionModelVersion &&
      (!readsQr || (record.qrVerifierId !== null && e.qrVerifierId === record.qrVerifierId)),
  );
  const model = [record.visionAdapterId, record.visionAdapterVersion, record.visionModelId, record.visionModelVersion];
  const binding = [assetKind, record.configVersion, `rules ${record.decisionVersion}`, model.map((name) => name ?? "none").join("/"), record.qrVerifierId ?? "no QR check"];

  need(policy.enabled, "approval.enabled", "off", "on");
  need(covered, "approval.evidence", binding.join(", "), "covered by approved evidence");
  if (composite) need(print?.vendorVerified === true, "approval.printTemplate", "provisional", "verified");
  return unmet;
}

/** Turns a would-be approval into an exception unless the policy allows it. Never the other way round. */
export function applyQaApprovalPolicy(ruling: QaRuling, record: Provenance, policy: QaApprovalPolicy): QaRuling {
  if (ruling.outcome !== "auto_approve") return ruling;
  const findings = unmetQaApprovalConditions(record, policy);
  return findings.length === 0 ? ruling : { outcome: "exception", reasonCodes: ["approval_not_qualified"], findings };
}

/**
 * True when a stored decision still makes sense by itself: complete, under its own id, and with an
 * outcome that follows from its own measurements and thresholds. A row from another rules version
 * cannot be worked out again, so there only the outcome and its reasons have to agree.
 */
export function isConsistentQaDecision(value: unknown): value is QaDecisionRecord {
  const parsed = QaDecisionRecordSchema.safeParse(value);
  if (!parsed.success) return false;
  const d = parsed.data;
  if (d.decisionId !== qaDecisionId(d) || d.measurements.assetKind !== d.assetKind) return false;
  // The size is null only for a file that was not read into pixels. Checked for every rules version.
  const { file, pixels } = d.measurements;
  if (pixels && (file.widthPx === null || file.heightPx === null || pixels.shortSidePx === null)) return false;

  const rejects = d.reasonCodes.some((code) => QA_REASONS[code].disposition === "reject");
  if (d.outcome !== (rejects ? "reject" : d.reasonCodes.length > 0 ? "exception" : "auto_approve")) return false;
  if (qaContentHash([...new Set(d.findings.map((f) => f.code))]) !== qaContentHash(d.reasonCodes)) return false;
  if (d.decisionVersion !== QA_DECISION_VERSION) return true;

  const again = decideQa(d.measurements, d.thresholds);
  if (again.outcome === "auto_approve") return d.reasonCodes.every((code) => code === "approval_not_qualified");
  return qaContentHash(again.findings) === qaContentHash(d.findings);
}

export type QaAssetDisposition =
  | "printable"
  | "awaiting_review"
  | "needs_reupload"
  | "blocked"
  /**
   * An approval that no longer meets the policy, a result measured against another print area or blur
   * reference (the service checks that), or rows that contradict each other. Do not print.
   */
  | "needs_reevaluation";

/**
 * Pure half of `QaGateService.disposition()` and not exported from the package: only the service
 * also compares the asset kind and reads the state of the order.
 */
export function qaAssetDisposition(
  decision: QaDecisionRecord,
  exception: QaExceptionRecord | null,
  policy: QaApprovalPolicy,
): QaAssetDisposition {
  if (!isConsistentQaDecision(decision)) return "needs_reevaluation";
  if (decision.outcome === "reject") return "blocked";
  if (decision.outcome === "auto_approve") {
    return unmetQaApprovalConditions(decision, policy).length === 0 ? "printable" : "needs_reevaluation";
  }
  if (exception === null) return "awaiting_review";
  // The whole row has to make sense, not only the fields read below: a missing value is not an approval.
  if (!QaExceptionRecordSchema.safeParse(exception).success) return "needs_reevaluation";
  if (exception.decisionId !== decision.decisionId || qaContentHash(exception.decision) !== qaContentHash(decision)) return "needs_reevaluation";
  if (exception.status !== "resolved") return "awaiting_review";
  switch (exception.resolution) {
    case "approve":
      return decision.reasonCodes.every((code) => QA_REASONS[code].humanMayApprove) ? "printable" : "needs_reevaluation";
    case "request_reupload":
      return "needs_reupload";
    case "reject":
      return "blocked";
    default:
      return "needs_reevaluation";
  }
}
