import { describe, expect, it } from "vitest";
import {
  QA_DEFAULT_APPROVAL_POLICY,
  QaApprovalPolicySchema,
  isConsistentQaDecision,
  qaAssetDisposition,
  unmetQaApprovalConditions,
} from "../../src/qa/approval.js";
import { QA_DEFAULT_CONFIG } from "../../src/qa/config.js";
import { InMemoryExceptionQueue } from "../../src/qa/memory.js";
import { QaExceptionRecordSchema, type QaExceptionRecord, type QaResolution } from "../../src/qa/ports.js";
import type { QaDecisionRecord } from "../../src/qa/types.js";
import { decisionFor, evidenceFor, testPolicy } from "./records.js";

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
    expect(unmetQaApprovalConditions(approved, QA_DEFAULT_APPROVAL_POLICY).map((f) => f.field)).toEqual(["approval.enabled", "approval.evidence"]);
  });

  const evidence = evidenceFor(QA_DEFAULT_CONFIG, "print_composite");
  it.each([
    ["another asset kind", [evidenceFor(QA_DEFAULT_CONFIG, "customer_image")]],
    ["another configuration", [{ ...evidence, configVersion: "other+000000000000" }]],
    ["another rules version", [{ ...evidence, decisionVersion: 2 }]],
    ["another adapter", [{ ...evidence, visionAdapterId: "x" }]],
    ["another adapter version", [{ ...evidence, visionAdapterVersion: "x" }]],
    ["another model", [{ ...evidence, visionModelId: "x" }]],
    ["another model version", [{ ...evidence, visionModelVersion: "x" }]],
    ["another QR verifier", [{ ...evidence, qrVerifierId: "x" }]],
    ["no QR verifier", [{ ...evidence, qrVerifierId: null }]],
    ["only parts of the binding in each record", [{ ...evidence, visionModelId: "x" }, { ...evidence, configVersion: "x" }]],
  ])("evidence for %s: a stored approval may not print", (_name, records) => {
    const changed = QaApprovalPolicySchema.parse({ enabled: true, evidence: records });
    expect(unmetQaApprovalConditions(approved, changed)).toMatchObject([{ field: "approval.evidence", code: "approval_not_qualified" }]);
    expect(qaAssetDisposition(approved, null, changed)).toBe("needs_reevaluation");
  });

  it("switched off: evidence alone approves nothing", () => {
    const off = QaApprovalPolicySchema.parse({ ...policy, enabled: false });
    expect(unmetQaApprovalConditions(approved, off).map((f) => f.field)).toEqual(["approval.enabled"]);
    expect(qaAssetDisposition(approved, null, off)).toBe("needs_reevaluation");
  });

  it("never matches a check that did not run with evidence that names nothing", () => {
    const uncheckedCode = { ...approved, qrVerifierId: null };
    const changed = QaApprovalPolicySchema.parse({ enabled: true, evidence: [{ ...evidence, qrVerifierId: null }] });
    expect(unmetQaApprovalConditions(uncheckedCode, changed).map((f) => f.field)).toEqual(["approval.evidence"]);
    const noCode = structuredClone(uncheckedCode);
    noCode.measurements.qr = { requiredCount: 0, declaredCount: 0, suppliedCount: null, outcomes: [] };
    expect(unmetQaApprovalConditions(noCode, changed)).toEqual([]);
    expect(unmetQaApprovalConditions(noCode, policy)).toEqual([]);
  });

  it("needs a verified print template", () => {
    const provisional = decisionFor(1, (m) => (m.print!.vendorVerified = false));
    expect(provisional.outcome).toBe("auto_approve");
    expect(qaAssetDisposition(provisional, null, policy)).toBe("needs_reevaluation");
  });

  it("refuses an incomplete or misspelled policy", () => {
    for (const bad of [{ enabled: true }, { ...policy, extra: 1 }, { ...policy, evidence: [{ assetKind: "print_composite" }] }]) {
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
    const before = new Date(Date.parse(row.createdAt) - 1).toISOString();
    const damage: [string, Record<string, unknown>][] = [
      ["no resolution", { resolution: null }],
      ["unknown resolution", { resolution: "approved" }],
      ["no reviewer", { resolvedBy: null }],
      ["an email as reviewer", { claimedBy: "someone@example.com", resolvedBy: "someone@example.com" }],
      ["no time", { resolvedAt: null }],
      ["a missing time", { resolvedAt: undefined }],
      ["an empty time", { resolvedAt: "" }],
      ["a time that is not one", { resolvedAt: "yesterday" }],
      ["claimed by someone else", { claimedBy: "rev-2" }],
      ["never claimed", { claimedBy: null, claimedAt: null, claimExpiresAt: null }],
      ["a missing claim", { claimedBy: undefined }],
      ["a claim without a start", { claimedAt: null }],
      ["a claim without an end", { claimExpiresAt: null }],
      ["resolved before the claim", { createdAt: before, resolvedAt: before }],
      ["resolved when the claim had run out", { resolvedAt: row.claimExpiresAt }],
      ["claimed before it existed", { claimedAt: before }],
      ["no creation time", { createdAt: undefined }],
      ["resolved but still open", { status: "open" }],
      ["resolved but still claimed", { status: "claimed" }],
      ["an empty exception id", { exceptionId: "" }],
      ["another decision id", { decisionId: "qad_other" }],
      ["another decision", { decision: { ...blurry, reasonCodes: [] } }],
      ["an unknown field", { overridden: true }],
    ];
    expect(qaAssetDisposition(blurry, row, policy)).toBe("printable");
    for (const [name, change] of damage) {
      expect(qaAssetDisposition(blurry, { ...row, ...change } as QaExceptionRecord, policy), name).toBe("needs_reevaluation");
    }
  });

  it("accepts a review row whose times leave out the seconds", async () => {
    const row = {
      ...(await reviewed(blurry, "approve")),
      createdAt: "2026-12-31T10:00Z",
      claimedAt: "2026-12-31T10:00Z",
      resolvedAt: "2026-12-31T10:05Z",
      claimExpiresAt: "2026-12-31T10:15Z",
    };
    expect(QaExceptionRecordSchema.parse(row)).toEqual(row);
    expect(qaAssetDisposition(blurry, row, policy)).toBe("printable");
  });

  it("waits for a row that is open or claimed, and accepts every row the queue writes", async () => {
    const queue = new InMemoryExceptionQueue();
    const open = await queue.enqueue(blurry);
    const claimed = await queue.claim(open.exceptionId, "rev-1");
    for (const row of [open, claimed]) {
      expect(QaExceptionRecordSchema.parse(row)).toEqual(row);
      expect(qaAssetDisposition(blurry, row, policy)).toBe("awaiting_review");
    }
    expect(qaAssetDisposition(blurry, { ...open, claimedBy: "rev-1" }, policy)).toBe("needs_reevaluation");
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
