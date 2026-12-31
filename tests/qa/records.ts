import type { QaApprovalPolicy } from "../../src/qa/approval.js";
import { QA_DEFAULT_CONFIG, qaConfigVersion, type QaConfig } from "../../src/qa/config.js";
import { decideQa } from "../../src/qa/rules.js";
import { syntheticQaCalibrationSet } from "../../src/qa/synthetic.js";
import { QA_DECISION_VERSION, qaDecisionId, type QaDecisionRecord, type QaMeasurements } from "../../src/qa/types.js";

const synthetic = syntheticQaCalibrationSet();

/** A clean record for either kind: one or two faces, everything comfortably inside the limits. */
export function goodMeasurements(assetKind: QaMeasurements["assetKind"] = "print_composite"): QaMeasurements {
  return structuredClone(synthetic.findLast((r) => r.label === "good" && r.measurements.assetKind === assetKind)!.measurements);
}

/** Switched on for exactly the test doubles, the shipped QR verifier and the given configurations. */
export function testPolicy(...configs: QaConfig[]): QaApprovalPolicy {
  return {
    enabled: true,
    approvedVisionModels: [{ adapterId: "fake-adapter", adapterVersion: "test-1", modelId: "fake-vision", modelVersion: "test-1" }],
    approvedQrVerifiers: ["qr-0.7.2-pixel-v1"],
    acceptedConfigVersions: configs.map(qaConfigVersion),
    acceptedDecisionVersions: [QA_DECISION_VERSION],
  };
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
    configVersion: qaConfigVersion(QA_DEFAULT_CONFIG),
    decisionVersion: QA_DECISION_VERSION,
    visionAdapterId: "fake-adapter",
    visionAdapterVersion: "test-1",
    visionModelId: "fake-vision",
    visionModelVersion: "test-1",
    qrVerifierId: "qr-0.7.2-pixel-v1",
    decidedAt: "2027-01-10T12:00:00.000Z",
  };
}
