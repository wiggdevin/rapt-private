import { z } from "zod";
import { qaContentHash } from "./config.js";
import type { QaExceptionRecord } from "./ports.js";
import { QA_REASONS } from "./reasons.js";
import { decideQa, type QaRuling } from "./rules.js";
import {
  QA_DECISION_VERSION,
  QaComponentNameSchema,
  QaDecisionRecordSchema,
  QaOpaqueIdSchema,
  qaDecisionId,
  type QaDecisionRecord,
  type QaFinding,
} from "./types.js";

/**
 * What the gate may approve without a person. Everything is an exact match and nothing is allowed by
 * default. It is checked when an approval is made and again right before printing, so taking an entry
 * out stops approvals that were stored earlier. Approvals by a person do not depend on it.
 */
export const QaApprovalPolicySchema = z
  .object({
    enabled: z.boolean(),
    approvedVisionModels: z.array(
      z
        .object({
          adapterId: QaComponentNameSchema,
          adapterVersion: QaComponentNameSchema,
          modelId: QaComponentNameSchema,
          modelVersion: QaComponentNameSchema,
        })
        .strict(),
    ),
    approvedQrVerifiers: z.array(QaComponentNameSchema),
    /** Full versions from `qaConfigVersion`, hash included. */
    acceptedConfigVersions: z.array(z.string().min(1)),
    acceptedDecisionVersions: z.array(z.number().int().positive()),
  })
  .strict();
export type QaApprovalPolicy = z.infer<typeof QaApprovalPolicySchema>;

/** Off. Every asset that passes the checks goes to a person. */
export const QA_DEFAULT_APPROVAL_POLICY: QaApprovalPolicy = {
  enabled: false,
  approvedVisionModels: [],
  approvedQrVerifiers: [],
  acceptedConfigVersions: [],
  acceptedDecisionVersions: [],
};

type Provenance = Pick<
  QaDecisionRecord,
  | "measurements"
  | "configVersion"
  | "decisionVersion"
  | "visionAdapterId"
  | "visionAdapterVersion"
  | "visionModelId"
  | "visionModelVersion"
  | "qrVerifierId"
>;

/** The policy conditions this record does not meet. Empty means the gate may approve it alone. */
export function unmetQaApprovalConditions(record: Provenance, policy: QaApprovalPolicy): QaFinding[] {
  const unmet: QaFinding[] = [];
  const need = (ok: boolean, field: string, measured: QaFinding["measured"], threshold: QaFinding["threshold"]): void => {
    if (!ok) unmet.push({ code: "approval_not_qualified", field, measured, threshold });
  };
  const { print, qr } = record.measurements;
  const model = [record.visionAdapterId, record.visionAdapterVersion, record.visionModelId, record.visionModelVersion];

  need(policy.enabled, "approval.enabled", "off", "on");
  need(policy.acceptedConfigVersions.includes(record.configVersion), "approval.configVersion", record.configVersion, "accepted");
  need(policy.acceptedDecisionVersions.includes(record.decisionVersion), "approval.decisionVersion", record.decisionVersion, "accepted");
  need(
    policy.approvedVisionModels.some((m) => [m.adapterId, m.adapterVersion, m.modelId, m.modelVersion].every((name, i) => name === model[i])),
    "approval.visionModel",
    model.map((name) => name ?? "none").join("/"),
    "approved",
  );
  if (record.measurements.assetKind === "print_composite") {
    need(print?.vendorVerified === true, "approval.printTemplate", "provisional", "verified");
    if (qr?.requiredCount !== 0) {
      need(policy.approvedQrVerifiers.some((id) => id === record.qrVerifierId), "approval.qrVerifier", record.qrVerifierId, "approved");
    }
  }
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
  /** An approval that no longer meets the policy, or rows that contradict each other. Do not print. */
  | "needs_reevaluation";

/**
 * Pure half of `QaGateService.disposition()`, which fulfilment should call instead: that one loads
 * the rows itself and uses the current policy.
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
  if (!exception) return "awaiting_review";
  if (exception.decisionId !== decision.decisionId || qaContentHash(exception.decision) !== qaContentHash(decision)) return "needs_reevaluation";
  if (exception.status !== "resolved") return exception.resolution === null ? "awaiting_review" : "needs_reevaluation";
  switch (exception.resolution) {
    case "approve": {
      const signed = QaOpaqueIdSchema.safeParse(exception.resolvedBy).success && exception.resolvedAt !== null;
      const allowed = decision.reasonCodes.every((code) => QA_REASONS[code].humanMayApprove);
      return signed && allowed ? "printable" : "needs_reevaluation";
    }
    case "request_reupload":
      return "needs_reupload";
    case "reject":
      return "blocked";
    default:
      return "needs_reevaluation";
  }
}
