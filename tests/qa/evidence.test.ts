import { describe, expect, it } from "vitest";
import { QaApprovalPolicySchema, qaAssetDisposition, unmetQaApprovalConditions, type QaApprovalPolicy } from "../../src/qa/approval.js";
import { qaReleaseEvidence } from "../../src/qa/calibration.js";
import { QA_DEFAULT_CONFIG } from "../../src/qa/config.js";
import { QA_APPROVAL_CHECKLIST_REVISION, qaApprovalEvidence } from "../../src/qa/evidence.js";
import * as qa from "../../src/qa/index.js";
import { badProofs, decisionFor, evidenceFor } from "./records.js";

const evidence = evidenceFor(QA_DEFAULT_CONFIG, "print_composite");
const approval = { approvedBy: "rev-1", approvedAt: "2027-01-10T12:00:00.000Z", checklistRevision: QA_APPROVAL_CHECKLIST_REVISION };

describe("approval cannot be switched on without evidence", () => {
  const useless: [string, unknown[]][] = [
    ["no evidence record", []],
    ["zero proofs", [{ ...evidence, badProofs: 0 }]],
    ["one proof too few", [{ ...evidence, badProofs: 298 }]],
    ["more proofs than anybody prints", [{ ...evidence, badProofs: 100_001 }]],
    ["one bad card approved", [{ ...evidence, falseApproved: 1 }]],
    ["more misses than proofs", [{ ...evidence, falseApproved: 300 }]],
    ["an older checklist", [{ ...evidence, checklistRevision: QA_APPROVAL_CHECKLIST_REVISION - 1 }]],
    ["a later checklist", [{ ...evidence, checklistRevision: QA_APPROVAL_CHECKLIST_REVISION + 1 }]],
    ["no checklist", [{ ...evidence, checklistRevision: undefined }]],
    ["no model", [{ ...evidence, visionModelId: null }]],
    ["nobody who approved it", [{ ...evidence, approvedBy: "" }]],
    ["no approval time", [{ ...evidence, approvedAt: "soon" }]],
    ["no trace of the records", [{ ...evidence, recordsSha256: "" }]],
    ["a trace that is not a SHA-256", [{ ...evidence, recordsSha256: "a" }]],
    ["a QR verifier for photos", [{ ...evidenceFor(QA_DEFAULT_CONFIG, "customer_image"), qrVerifierId: "x" }]],
    ["an unknown field", [{ ...evidence, meetsBound: true }]],
    ["one good and one bad record", [evidence, { ...evidence, badProofs: 0 }]],
  ];
  it.each(useless)("%s", (_name, records) => {
    const policy = { enabled: true, evidence: records } as QaApprovalPolicy;
    expect(QaApprovalPolicySchema.safeParse(policy).success).toBe(false);
    // Somebody who skips the schema gets a policy that is off, not one that is open.
    expect(unmetQaApprovalConditions(decisionFor(1), policy).map((f) => f.field)).toEqual(["approval.enabled", "approval.evidence"]);
    expect(qaAssetDisposition(decisionFor(1), null, policy)).toBe("needs_reevaluation");
  });

  it("an approval time may leave out the seconds", () => {
    const policy = (approvedAt: string) => ({ enabled: true, evidence: [{ ...evidence, approvedAt }] });
    expect(QaApprovalPolicySchema.parse(policy("2026-12-31T10:00Z"))).toEqual(policy("2026-12-31T10:00Z"));
    for (const time of ["2026-12-31T10Z", "2026-12-31T10:00", "2026-12-31T10:00+01:00", "2026-12-31"]) {
      expect(QaApprovalPolicySchema.safeParse(policy(time)).success, time).toBe(false);
    }
  });

  it("the same record with 299 proofs and no miss is enough", () => {
    expect(QaApprovalPolicySchema.safeParse({ enabled: true, evidence: [evidence] }).success).toBe(true);
    expect(QaApprovalPolicySchema.safeParse({ enabled: true, evidence: [{ ...evidence, badProofs: 473, falseApproved: 1 }] }).success).toBe(true);
    expect(QaApprovalPolicySchema.safeParse({ enabled: true, evidence: [{ ...evidence, badProofs: 472, falseApproved: 1 }] }).success).toBe(false);
    expect(QaApprovalPolicySchema.safeParse({ enabled: true, evidence: [{ ...evidence, badProofs: 100_000 }] }).success).toBe(true);
  });
});

describe("qaApprovalEvidence", () => {
  const make = (n: number, over = {}) => qaApprovalEvidence(badProofs(n, QA_DEFAULT_CONFIG), QA_DEFAULT_CONFIG, "print_composite", { ...approval, ...over });

  it("turns enough proofs into evidence that covers exactly what measured them", () => {
    const made = make(299);
    expect(made).toEqual({ ...evidence, recordsSha256: made.recordsSha256 });
    expect(unmetQaApprovalConditions(decisionFor(1), { enabled: true, evidence: [made] })).toEqual([]);
  });

  it("refuses too few proofs, synthetic ones, and an approval against another checklist", () => {
    expect(() => make(298)).toThrow("the proofs do not show");
    const synthetic = badProofs(400, QA_DEFAULT_CONFIG).map((r) => ({ ...r, source: "synthetic" as const }));
    expect(() => qaApprovalEvidence(synthetic, QA_DEFAULT_CONFIG, "print_composite", approval)).toThrow();
    expect(() => qaApprovalEvidence([], QA_DEFAULT_CONFIG, "print_composite", approval)).toThrow();
    expect(() => make(299, { checklistRevision: QA_APPROVAL_CHECKLIST_REVISION + 1 })).toThrow("another revision of the checklist");
  });

  it("identifies the records whatever their order, and notices a changed one", () => {
    const hash = (records: ReturnType<typeof badProofs>) => qaReleaseEvidence(records, QA_DEFAULT_CONFIG, "print_composite").recordsSha256;
    const set = badProofs(5, QA_DEFAULT_CONFIG);
    expect(hash([...set].reverse())).toBe(hash(set));
    set[2]!.measurements.file.byteLength += 1000;
    expect(hash(set)).not.toBe(hash(badProofs(5, QA_DEFAULT_CONFIG)));
  });
});

it("the package does not export the shortcuts that skip a check", () => {
  for (const name of ["ruleOnValidQa", "qaRejectedByPixels", "qaAssetDisposition", "applyQaApprovalPolicy"]) expect(qa).not.toHaveProperty(name);
  for (const name of ["QaGateService", "decideQa", "qaApprovalEvidence", "QaApprovalPolicySchema", "evaluateAutomatedQaGate"]) expect(qa).toHaveProperty(name);
});
