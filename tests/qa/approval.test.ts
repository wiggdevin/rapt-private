import { describe, expect, it } from "vitest";
import {
  QA_DEFAULT_APPROVAL_POLICY,
  QaApprovalPolicySchema,
  isConsistentQaDecision,
  qaAssetDisposition,
  unmetQaApprovalConditions,
  type QaApprovalPolicy,
} from "../../src/qa/approval.js";
import { QA_DEFAULT_CONFIG } from "../../src/qa/config.js";
import { InMemoryExceptionQueue } from "../../src/qa/memory.js";
import type { QaExceptionRecord, QaResolution } from "../../src/qa/ports.js";
import type { QaDecisionRecord } from "../../src/qa/types.js";
import { decisionFor, testPolicy } from "./records.js";

const policy = testPolicy(QA_DEFAULT_CONFIG);
const approved = decisionFor(1);
const blurry = decisionFor(1, (m) => (m.pixels!.laplacianVariance = 1));
const wrongFile = decisionFor(1, (m) => {
  m.file.fault = "asset_hash_mismatch";
  m.pixels = null;
  m.regions = null;
  m.vision = { ...m.vision, status: "skipped" };
  for (const key of Object.keys(m.vision)) if (key !== "status") (m.vision as Record<string, unknown>)[key] = null;
});

async function reviewed(decision: QaDecisionRecord, resolution: QaResolution): Promise<QaExceptionRecord> {
  const queue = new InMemoryExceptionQueue();
  const { exceptionId } = await queue.enqueue(decision);
  await queue.claim(exceptionId, "rev-1");
  return queue.resolve(exceptionId, "rev-1", resolution);
}

describe("approval policy", () => {
  it("accepts nothing by default and everything it needs when switched on", () => {
    expect(QaApprovalPolicySchema.parse(QA_DEFAULT_APPROVAL_POLICY).enabled).toBe(false);
    expect(unmetQaApprovalConditions(approved, policy)).toEqual([]);
    expect(unmetQaApprovalConditions(approved, QA_DEFAULT_APPROVAL_POLICY).map((f) => f.field)).toEqual([
      "approval.enabled", "approval.configVersion", "approval.decisionVersion", "approval.visionModel", "approval.qrVerifier",
    ]);
  });

  const model = policy.approvedVisionModels[0]!;
  it.each([
    ["switched off", { enabled: false }, "approval.enabled"],
    ["another configuration", { acceptedConfigVersions: ["other+000000000000"] }, "approval.configVersion"],
    ["another rules version", { acceptedDecisionVersions: [2] }, "approval.decisionVersion"],
    ["no approved model", { approvedVisionModels: [] }, "approval.visionModel"],
    ["another adapter", { approvedVisionModels: [{ ...model, adapterId: "x" }] }, "approval.visionModel"],
    ["another adapter version", { approvedVisionModels: [{ ...model, adapterVersion: "x" }] }, "approval.visionModel"],
    ["another model", { approvedVisionModels: [{ ...model, modelId: "x" }] }, "approval.visionModel"],
    ["another model version", { approvedVisionModels: [{ ...model, modelVersion: "x" }] }, "approval.visionModel"],
    ["parts of two approved models", { approvedVisionModels: [{ ...model, modelId: "x" }, { ...model, adapterId: "x" }] }, "approval.visionModel"],
    ["another QR verifier", { approvedQrVerifiers: ["x"] }, "approval.qrVerifier"],
  ] as const)("%s: a stored approval may not print", (_name, change, field) => {
    const changed = QaApprovalPolicySchema.parse({ ...policy, ...change }) satisfies QaApprovalPolicy;
    expect(unmetQaApprovalConditions(approved, changed).map((f) => f.field)).toEqual([field]);
    expect(qaAssetDisposition(approved, null, changed)).toBe("needs_reevaluation");
  });

  it("needs a verified print template", () => {
    const provisional = decisionFor(1, (m) => (m.print!.vendorVerified = false));
    expect(provisional.outcome).toBe("auto_approve");
    expect(qaAssetDisposition(provisional, null, policy)).toBe("needs_reevaluation");
  });

  it("refuses an incomplete or misspelled policy", () => {
    for (const bad of [{ enabled: true }, { ...policy, extra: 1 }, { ...policy, approvedVisionModels: [{ adapterId: "a" }] }]) {
      expect(QaApprovalPolicySchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("qaAssetDisposition", () => {
  it("is printable only after an automatic or a human approval of this very decision", async () => {
    expect(qaAssetDisposition(approved, null, policy)).toBe("printable");
    expect(qaAssetDisposition(decisionFor(1, (m) => (m.pixels!.dominantColorFraction = 1)), null, policy)).toBe("blocked");
    expect(qaAssetDisposition(blurry, null, policy)).toBe("awaiting_review");
    const expected = { approve: "printable", reject: "blocked", request_reupload: "needs_reupload" } as const;
    for (const [resolution, disposition] of Object.entries(expected)) {
      const row = await reviewed(blurry, resolution as QaResolution);
      expect(qaAssetDisposition(blurry, row, policy)).toBe(disposition);
      // A person's decision does not depend on what the gate may do alone.
      expect(qaAssetDisposition(blurry, row, QA_DEFAULT_APPROVAL_POLICY)).toBe(disposition);
      expect(qaAssetDisposition(decisionFor(2, (m) => (m.pixels!.laplacianVariance = 1)), row, policy)).toBe("needs_reevaluation");
    }
  });

  it("refuses an approval row for something nobody may approve", async () => {
    expect(wrongFile).toMatchObject({ outcome: "exception", reasonCodes: ["asset_hash_mismatch"] });
    const forged: QaExceptionRecord = { ...(await reviewed(wrongFile, "reject")), resolution: "approve" };
    expect(qaAssetDisposition(wrongFile, forged, policy)).toBe("needs_reevaluation");
  });

  it("refuses a review row that does not add up", async () => {
    const row = await reviewed(blurry, "approve");
    const damage: Partial<QaExceptionRecord>[] = [
      { resolution: null }, { resolvedBy: null }, { resolvedBy: "someone@example.com" }, { resolvedAt: null },
      { status: "open" }, { status: "claimed" }, { decisionId: "qad_other" }, { decision: { ...blurry, reasonCodes: [] } },
    ];
    for (const change of damage) expect(qaAssetDisposition(blurry, { ...row, ...change }, policy), JSON.stringify(Object.keys(change))).toBe("needs_reevaluation");
  });
});

describe("isConsistentQaDecision", () => {
  it("accepts what the gate stores, also after a trip through JSON", () => {
    for (const row of [approved, blurry, wrongFile]) expect(isConsistentQaDecision(JSON.parse(JSON.stringify(row)))).toBe(true);
  });

  it("notices a row whose outcome does not follow from its own values", () => {
    const damage: [string, (d: QaDecisionRecord) => unknown][] = [
      ["outcome only", (d) => (d.outcome = "auto_approve")],
      ["outcome and reasons", (d) => Object.assign(d, { outcome: "auto_approve", reasonCodes: [], findings: [] })],
      ["reasons only", (d) => (d.reasonCodes = ["too_dark"])],
      ["another finding", (d) => (d.findings[0]!.measured = 39)],
      ["someone else's id", (d) => (d.decisionId = "qad_x")],
      ["another asset kind", (d) => (d.assetKind = "customer_image")],
      ["impossible value", (d) => (d.measurements.pixels!.meanLuma = -1)],
      ["missing thresholds", (d) => delete (d as Partial<QaDecisionRecord>).thresholds],
      ["policy reason on a card that failed the checks", (d) => Object.assign(d, { reasonCodes: ["approval_not_qualified"], findings: [{ code: "approval_not_qualified", field: "x", measured: null, threshold: null }] })],
    ];
    for (const [name, change] of damage) {
      const row = structuredClone(blurry);
      change(row);
      expect(isConsistentQaDecision(row), name).toBe(false);
    }
  });

  it("keeps rows of an older rules version readable, but their reasons must still match", () => {
    const older = { ...structuredClone(blurry), decisionVersion: 7 };
    older.measurements.pixels!.laplacianVariance = 500; // measured differently back then
    expect(isConsistentQaDecision(older)).toBe(true);
    expect(isConsistentQaDecision({ ...older, outcome: "auto_approve" })).toBe(false);
  });
});
