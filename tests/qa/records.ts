import type { QaApprovalPolicy } from "../../src/qa/approval.js";
import type { QaCalibrationRecord } from "../../src/qa/calibration.js";
import { QA_DEFAULT_CONFIG, qaConfigVersion, type QaConfig } from "../../src/qa/config.js";
import { QA_APPROVAL_CHECKLIST_REVISION, type QaApprovalEvidence } from "../../src/qa/evidence.js";
import { decideQa } from "../../src/qa/rules.js";
import { syntheticQaCalibrationSet } from "../../src/qa/synthetic.js";
import {
  QA_ASSET_KINDS,
  QA_DECISION_VERSION,
  qaDecisionId,
  type QaAssetKind,
  type QaDecisionRecord,
  type QaMeasuredBy,
  type QaMeasurements,
} from "../../src/qa/types.js";

const synthetic = syntheticQaCalibrationSet();

/** A clean record for either kind: one or two faces, everything comfortably inside the limits. */
export function goodMeasurements(assetKind: QaMeasurements["assetKind"] = "print_composite"): QaMeasurements {
  return structuredClone(synthetic.filter((r) => r.label === "good" && r.measurements.assetKind === assetKind).at(-1)!.measurements);
}

/** What the test doubles and the shipped QR verifier leave on a decision. */
export const measuredBy = (config: QaConfig): QaMeasuredBy => ({
  configVersion: qaConfigVersion(config),
  decisionVersion: QA_DECISION_VERSION,
  visionAdapterId: "fake-adapter",
  visionAdapterVersion: "test-1",
  visionModelId: "fake-vision",
  visionModelVersion: "test-1",
  qrVerifierId: "qr-0.7.2-pixel-v1",
});

/** An approved evidence record for the test doubles. The proofs behind it are made up. */
export const evidenceFor = (config: QaConfig, assetKind: QaAssetKind, over: Partial<QaApprovalEvidence> = {}): QaApprovalEvidence =>
  ({
    ...measuredBy(config),
    ...(assetKind === "customer_image" && { qrVerifierId: null }),
    assetKind,
    checklistRevision: QA_APPROVAL_CHECKLIST_REVISION,
    badProofs: 299,
    falseApproved: 0,
    recordsSha256: "0".repeat(64),
    approvedBy: "rev-1",
    approvedAt: "2027-01-10T12:00:00.000Z",
    ...over,
  }) as QaApprovalEvidence;

/** Switched on for exactly the test doubles, the shipped QR verifier and the given configurations. */
export function testPolicy(...configs: QaConfig[]): QaApprovalPolicy {
  return { enabled: true, evidence: configs.flatMap((config) => QA_ASSET_KINDS.map((kind) => evidenceFor(config, kind))) };
}

/** n different bad proofs that the gate rejects, measured by the test doubles. */
export function badProofs(n: number, config: QaConfig, assetKind: QaAssetKind = "print_composite"): QaCalibrationRecord[] {
  const blank = synthetic.find((r) => r.defect === "blank" && r.measurements.assetKind === assetKind)!;
  return Array.from({ length: n }, (_, i) => {
    const copy = structuredClone(blank);
    copy.source = "physical_proof";
    copy.measuredBy = { ...measuredBy(config), ...(assetKind === "customer_image" && { qrVerifierId: null }) };
    copy.measurements.file.byteLength = 1000 + i;
    return copy;
  });
}

/** A stored row that agrees with itself: the ruling is worked out from the measurements. */
export function decisionFor(n: number, change: (m: QaMeasurements) => void = () => {}): QaDecisionRecord {
  const measurements = goodMeasurements();
  change(measurements);
  const key = { orderId: `ord-${n}`, orderGeneration: 1, assetSha256: "a".repeat(64) };
  const thresholds = QA_DEFAULT_CONFIG.thresholds.print_composite;
  return {
    decisionId: qaDecisionId(key),
    ...key,
    assetKind: "print_composite",
    inputFingerprint: "f",
    ...decideQa(measurements, thresholds),
    measurements,
    thresholds,
    ...measuredBy(QA_DEFAULT_CONFIG),
    decidedAt: "2027-01-10T12:00:00.000Z",
  };
}
