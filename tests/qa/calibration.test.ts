import { describe, expect, it } from "vitest";
import {
  QA_LOOSER_STEP,
  QaCalibrationRecordSchema,
  evaluateQaCalibration,
  qaReleaseEvidence,
  qaSweepableThresholds,
  sweepEachQaThreshold,
  sweepQaThresholds,
  withQaThresholds,
} from "../../src/qa/calibration.js";
import { formatQaCalibration, meetsQaRegressionTarget, meetsQaReleaseBound, parseQaCalibrationJsonl } from "../../src/qa/calibrate.js";
import { QA_DEFAULT_CONFIG, type QaConfig } from "../../src/qa/config.js";
import { decideQa } from "../../src/qa/rules.js";
import { syntheticQaCalibrationSet } from "../../src/qa/synthetic.js";
import { QA_ASSET_KINDS, type QaMeasuredBy } from "../../src/qa/types.js";
import { badProofs, measuredBy } from "./records.js";

const records = syntheticQaCalibrationSet();
const outcomeOf = ({ measurements: m }: (typeof records)[number]) => decideQa(m, QA_DEFAULT_CONFIG.thresholds[m.assetKind]).outcome;

describe("calibration", () => {
  it("regression target: at least 95% auto-approve, zero false approves on the synthetic set", () => {
    const report = evaluateQaCalibration(records, QA_DEFAULT_CONFIG);
    expect(report.records).toBe(4000);
    expect(report.bad).toBeGreaterThanOrEqual(50);
    expect(report.autoApproveRate).toBeGreaterThanOrEqual(0.95);
    expect(report.falseApproved).toBe(0);
    expect(report.falseApproveRate).toBe(0);
    expect(meetsQaRegressionTarget(report)).toBe(true);
  });

  it("the set has teeth: loosening any single default by one step lets a bad card through", () => {
    for (const assetKind of QA_ASSET_KINDS) {
      const names = qaSweepableThresholds(assetKind);
      expect(names.length).toBeGreaterThanOrEqual(10);
      for (const name of names) {
        const value = QA_DEFAULT_CONFIG.thresholds[assetKind][name] + QA_LOOSER_STEP[name]!;
        const report = evaluateQaCalibration(records, withQaThresholds(QA_DEFAULT_CONFIG, assetKind, { [name]: value }));
        expect(report.falseApproved, `${assetKind}.${name} = ${value}`).toBeGreaterThan(0);
      }
    }
  });

  it("is the same on every run, and every borderline-good card goes to a human rather than a reject", () => {
    expect(syntheticQaCalibrationSet()).toEqual(records);
    const flaggedGood = records.filter((r) => r.label === "good").map(outcomeOf).filter((o) => o !== "auto_approve");
    expect(flaggedGood).toHaveLength(40);
    expect(new Set(flaggedGood)).toEqual(new Set(["exception"]));
  });

  it("reports rates and an honest upper bound", () => {
    const good = records.find((r) => r.label === "good" && outcomeOf(r) === "auto_approve")!;
    const mislabelled = { ...good, label: "bad" as const, defect: "slipped_through" };
    const report = evaluateQaCalibration([good, good, good, mislabelled], QA_DEFAULT_CONFIG);
    expect(report).toMatchObject({ autoApproveRate: 1, falseApproved: 1, falseApproveRate: 1, falseApproveUpperBound95: 1, falseApprovedDefects: ["slipped_through"] });
    expect(meetsQaRegressionTarget(report)).toBe(false);

    const bad = records.find((r) => r.defect === "blank")!;
    const hundred = evaluateQaCalibration(Array.from({ length: 100 }, () => bad), QA_DEFAULT_CONFIG);
    expect(hundred.falseApproveUpperBound95).toBeCloseTo(1 - 0.05 ** (1 / 100), 6);
    const oneMiss = evaluateQaCalibration([mislabelled, ...Array.from({ length: 99 }, () => bad)], QA_DEFAULT_CONFIG);
    expect(oneMiss.falseApproveUpperBound95).toBeCloseTo(0.04656, 4); // textbook value for 1 in 100
    expect(evaluateQaCalibration([good], QA_DEFAULT_CONFIG).falseApproveUpperBound95).toBe(1);
    expect(meetsQaRegressionTarget(evaluateQaCalibration([good], QA_DEFAULT_CONFIG))).toBe(false); // no bad examples, no claim
  });

  it("sweeps a grid best first, skips contradictions and caps the size", () => {
    const points = sweepQaThresholds(records, QA_DEFAULT_CONFIG, "print_composite", {
      minLaplacianVariance: [10, 40, 200],
      minShortSidePx: [100, 1000], // 100 is below the hard reject limit of 480
    });
    expect(points).toHaveLength(3);
    expect(points[0]).toMatchObject({ thresholds: { minLaplacianVariance: 40, minShortSidePx: 1000 }, report: { falseApproved: 0 } });
    expect(points.at(-1)!.thresholds.minLaplacianVariance).toBe(10);
    const many = Array.from({ length: 101 }, (_, i) => i / 101);
    expect(() => sweepQaThresholds([], QA_DEFAULT_CONFIG, "print_composite", { minTrackability: many, minTextLegibility: many })).toThrow(RangeError);
  });

  it("gets no safer and approves no less as each threshold is loosened", () => {
    for (const assetKind of QA_ASSET_KINDS) {
      const points = sweepEachQaThreshold(records, QA_DEFAULT_CONFIG, assetKind);
      for (let i = 1; i < points.length; i++) {
        if (Object.keys(points[i]!.thresholds)[0] !== Object.keys(points[i - 1]!.thresholds)[0]) continue;
        expect(points[i]!.report.autoApproved).toBeGreaterThanOrEqual(points[i - 1]!.report.autoApproved);
        expect(points[i]!.report.falseApproved).toBeGreaterThanOrEqual(points[i - 1]!.report.falseApproved);
      }
    }
  });

  it("round-trips JSONL and never echoes a bad value", () => {
    const sample = records.slice(0, 5);
    expect(parseQaCalibrationJsonl(sample.map((r) => JSON.stringify(r)).join("\n") + "\n")).toEqual(sample);
    const leaky = JSON.stringify({ ...sample[0], customer: "jane@example.com" });
    let message = "";
    try {
      parseQaCalibrationJsonl(leaky);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/^line 1: invalid/);
    expect(message).not.toContain("jane");
    expect(() => parseQaCalibrationJsonl("jane@example.com")).toThrow(/^line 1: not valid JSON$/);
  });

  it("prints a readable report", () => {
    const text = formatQaCalibration(records);
    expect(text).toContain("false approves    0 of");
    expect(text).toContain("regression        passed (synthetic records: no evidence about real cards)");
    expect(text).toContain("release evidence  print_composite: bound under 1.00% NOT met, 0 of 0 distinct bad proofs");
  });

  it("refuses records that contradict themselves instead of ruling on them", () => {
    const [record] = structuredClone(records);
    record!.measurements.regions!.faceCount += 1;
    expect(() => evaluateQaCalibration([record!], QA_DEFAULT_CONFIG)).toThrow(/^calibration record contradicts itself: regions.faceCount$/);
  });
});

describe("what calibration accepts", () => {
  const sixHundred: QaConfig = structuredClone(QA_DEFAULT_CONFIG);
  Object.assign(sixHundred.products["GLOBAL-GRE-MOH-7X5-BLA"]!.front!, { requiredDpi: 600, rejectBelowDpi: 300 });

  it("refuses records that were measured under other product limits instead of counting them", () => {
    const refused = "measured under another product configuration";
    const composites = records.filter((r) => r.measurements.assetKind === "print_composite");
    expect(() => evaluateQaCalibration(composites, sixHundred)).toThrow(refused);
    expect(() => sweepEachQaThreshold(composites, sixHundred, "print_composite")).toThrow(refused);
    for (const change of [{ requiredDpi: 301 }, { rejectBelowDpi: 149 }]) {
      const record = structuredClone(composites[0]!);
      Object.assign(record.measurements.print!, change);
      expect(() => evaluateQaCalibration([record], QA_DEFAULT_CONFIG)).toThrow(refused);
    }
    const twoCodes = structuredClone(QA_DEFAULT_CONFIG);
    twoCodes.products["GLOBAL-GRE-MOH-7X5-BLA"]!.front!.qrCodes = 2;
    expect(() => evaluateQaCalibration(composites, twoCodes)).toThrow(refused);
    // A photo has no product.
    expect(evaluateQaCalibration(records.filter((r) => r.measurements.assetKind === "customer_image"), sixHundred).falseApproved).toBe(0);
  });

  it("checks a record again on every call, so it cannot be changed after it passed", () => {
    const record = structuredClone(records.at(-1)!);
    const before = evaluateQaCalibration([record], QA_DEFAULT_CONFIG);
    expect(before.records).toBe(1);
    record.measurements.pixels!.laplacianVariance = -1;
    expect(() => evaluateQaCalibration([record], QA_DEFAULT_CONFIG)).toThrow("measurements.pixels.laplacianVariance");
    expect(() => sweepEachQaThreshold([record], QA_DEFAULT_CONFIG, record.measurements.assetKind)).toThrow("measurements.pixels.laplacianVariance");
  });

  it("refuses a configuration that is not valid", () => {
    const broken = structuredClone(QA_DEFAULT_CONFIG);
    broken.thresholds.print_composite.minSafeMarginIn = -1;
    expect(() => evaluateQaCalibration([], broken)).toThrow("minSafeMarginIn");
  });

  it("wants to know what measured a physical proof, and that it fits the measurements", () => {
    const [proof] = badProofs(1, QA_DEFAULT_CONFIG);
    const by = proof!.measuredBy!;
    const parse = (measuredBy: unknown, change: (r: typeof proof) => void = () => {}) => {
      const record = { ...structuredClone(proof!), measuredBy } as typeof proof;
      change(record);
      return QaCalibrationRecordSchema.safeParse(record).success;
    };
    expect(parse(by)).toBe(true);
    expect(parse(undefined)).toBe(false);
    expect(parse({ ...by, visionModelId: null })).toBe(false);
    expect(parse({ ...by, qrVerifierId: null })).toBe(false);
    expect(parse(by, (r) => (r!.measurements.qr!.outcomes = []))).toBe(false);
    expect(parse({ ...by, note: "x" })).toBe(false);
  });
});

describe("release evidence", () => {
  const proofs = (n: number) => badProofs(n, QA_DEFAULT_CONFIG);

  it("needs an upper bound under 1%, not just zero misses", () => {
    const evidence = (n: number) => qaReleaseEvidence(proofs(n), QA_DEFAULT_CONFIG, "print_composite");
    expect(evidence(298)).toMatchObject({ meetsBound: false, report: { falseApproved: 0 } });
    expect(evidence(299)).toMatchObject({ meetsBound: true, report: { falseApproved: 0 } });
    expect(meetsQaReleaseBound(proofs(299))).toBe(true);
    // The review's example: a handful of passing records and one rejected bad one.
    const good = records.filter((r) => r.label === "good" && outcomeOf(r) === "auto_approve").slice(0, 19)
      .map((r) => ({ ...r, source: "physical_proof" as const, measuredBy: { ...measuredBy(QA_DEFAULT_CONFIG), ...(!r.measurements.qr && { qrVerifierId: null }) } }));
    expect(meetsQaReleaseBound([...good, ...proofs(1)])).toBe(false);
    expect(meetsQaReleaseBound([])).toBe(false);
  });

  it("does not count synthetic or repeated records", () => {
    const [one] = proofs(1);
    expect(qaReleaseEvidence(Array.from({ length: 400 }, () => one!), QA_DEFAULT_CONFIG, "print_composite")).toMatchObject({ meetsBound: false, ignored: 399, report: { bad: 1 } });
    const fake = proofs(400).map((r) => ({ ...r, source: "synthetic" as const }));
    expect(qaReleaseEvidence(fake, QA_DEFAULT_CONFIG, "print_composite")).toMatchObject({ meetsBound: false, ignored: 400, report: { bad: 0 } });
    expect(meetsQaReleaseBound(records)).toBe(false);
  });

  it("has to hold for every asset kind in the file", () => {
    const [photo] = badProofs(1, QA_DEFAULT_CONFIG, "customer_image");
    expect(meetsQaReleaseBound([...proofs(299), photo!])).toBe(false);
  });

  it("counts one card once, however its defect is described", () => {
    const [one, two] = [proofs(1)[0]!, proofs(1)[0]!];
    two.defect = "white_sheet";
    expect(qaReleaseEvidence([one, two], QA_DEFAULT_CONFIG, "print_composite")).toMatchObject({ ignored: 1, report: { bad: 1 } });
  });

  it("refuses the whole set when one proof was measured by something else", () => {
    const changes: [string, Partial<QaMeasuredBy>][] = [
      ["configVersion", { configVersion: "provisional-2026-12-30+000000000000" }],
      ["decisionVersion", { decisionVersion: 2 }],
      ["visionAdapterId", { visionAdapterId: "x" }],
      ["visionAdapterVersion", { visionAdapterVersion: "x" }],
      ["visionModelId", { visionModelId: "x" }],
      ["visionModelVersion", { visionModelVersion: "x" }],
      ["qrVerifierId", { qrVerifierId: "x" }],
    ];
    for (const [field, change] of changes) {
      const set = proofs(300);
      Object.assign(set[150]!.measuredBy!, change);
      expect(() => qaReleaseEvidence(set, QA_DEFAULT_CONFIG, "print_composite"), field).toThrow(`does not belong to this qualification: measuredBy.${field}`);
    }
  });

  it("does not need a name for a step that never ran on a proof", () => {
    const set = proofs(300);
    const rejectedEarly = set[0]!;
    rejectedEarly.measurements.vision = { ...rejectedEarly.measurements.vision, status: "skipped" };
    for (const key of Object.keys(rejectedEarly.measurements.vision)) if (key !== "status") Object.assign(rejectedEarly.measurements.vision, { [key]: null });
    rejectedEarly.measurements.regions!.faceCount = 0;
    Object.assign(rejectedEarly.measurements.qr!, { suppliedCount: null, outcomes: [] });
    Object.assign(rejectedEarly.measuredBy!, { visionAdapterId: null, visionAdapterVersion: null, visionModelId: null, visionModelVersion: null, qrVerifierId: null });
    expect(qaReleaseEvidence(set, QA_DEFAULT_CONFIG, "print_composite")).toMatchObject({ meetsBound: true, measuredBy: measuredBy(QA_DEFAULT_CONFIG) });
  });
});
