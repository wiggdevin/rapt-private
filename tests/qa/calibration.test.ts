import { describe, expect, it } from "vitest";
import {
  QA_LOOSER_STEP,
  evaluateQaCalibration,
  qaReleaseEvidence,
  qaSweepableThresholds,
  sweepEachQaThreshold,
  sweepQaThresholds,
  withQaThresholds,
} from "../../src/qa/calibration.js";
import { formatQaCalibration, meetsQaRegressionTarget, meetsQaReleaseBound, parseQaCalibrationJsonl } from "../../src/qa/calibrate.js";
import { QA_DEFAULT_CONFIG } from "../../src/qa/config.js";
import { decideQa } from "../../src/qa/rules.js";
import { syntheticQaCalibrationSet } from "../../src/qa/synthetic.js";
import { QA_ASSET_KINDS } from "../../src/qa/types.js";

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

describe("release evidence", () => {
  const blank = records.find((r) => r.defect === "blank" && r.measurements.assetKind === "print_composite")!;
  const proofs = (n: number) =>
    Array.from({ length: n }, (_, i) => {
      const copy = structuredClone(blank);
      copy.source = "physical_proof";
      copy.measurements.file.byteLength = 1000 + i;
      return copy;
    });

  it("needs an upper bound under 1%, not just zero misses", () => {
    const evidence = (n: number) => qaReleaseEvidence(proofs(n), QA_DEFAULT_CONFIG, "print_composite");
    expect(evidence(298)).toMatchObject({ meetsBound: false, report: { falseApproved: 0 } });
    expect(evidence(299)).toMatchObject({ meetsBound: true, report: { falseApproved: 0 } });
    expect(meetsQaReleaseBound(proofs(299))).toBe(true);
    // The review's example: a handful of passing records and one rejected bad one.
    const good = records.filter((r) => r.label === "good" && outcomeOf(r) === "auto_approve").slice(0, 19).map((r) => ({ ...r, source: "physical_proof" as const }));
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
    const photo = { ...records.find((r) => r.defect === "blank" && r.measurements.assetKind === "customer_image")!, source: "physical_proof" as const };
    expect(meetsQaReleaseBound([...proofs(299), photo])).toBe(false);
  });
});
