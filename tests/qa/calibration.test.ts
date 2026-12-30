import { describe, expect, it } from "vitest";
import {
  QA_LOOSER_STEP,
  evaluateQaCalibration,
  qaSweepableThresholds,
  sweepEachQaThreshold,
  sweepQaThresholds,
  withQaThresholds,
} from "../../src/qa/calibration.js";
import { formatQaCalibration, meetsQaTarget, parseQaCalibrationJsonl } from "../../src/qa/calibrate.js";
import { QA_DEFAULT_CONFIG } from "../../src/qa/config.js";
import { decideQa } from "../../src/qa/rules.js";
import { syntheticQaCalibrationSet } from "../../src/qa/synthetic.js";
import { QA_ASSET_KINDS } from "../../src/qa/types.js";

const records = syntheticQaCalibrationSet();

describe("calibration", () => {
  it("shipped thresholds: at least 95% auto-approve, zero false approves on the synthetic set", () => {
    const report = evaluateQaCalibration(records, QA_DEFAULT_CONFIG);
    expect(report.records).toBe(4000);
    expect(report.bad).toBeGreaterThanOrEqual(50);
    expect(report.autoApproveRate).toBeGreaterThanOrEqual(0.95);
    expect(report.falseApproved).toBe(0);
    expect(report.falseApproveRate).toBe(0);
    expect(meetsQaTarget(report)).toBe(true);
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
    const flaggedGood = records.filter((r) => r.label === "good").map((r) => decideQa(r.measurements, QA_DEFAULT_CONFIG).outcome).filter((o) => o !== "auto_approve");
    expect(flaggedGood).toHaveLength(40);
    expect(new Set(flaggedGood)).toEqual(new Set(["exception"]));
  });

  it("reports rates and an honest upper bound", () => {
    const good = records.find((r) => r.label === "good" && decideQa(r.measurements, QA_DEFAULT_CONFIG).outcome === "auto_approve")!;
    const mislabelled = { ...good, label: "bad" as const, defect: "slipped_through" };
    const report = evaluateQaCalibration([good, good, good, mislabelled], QA_DEFAULT_CONFIG);
    expect(report).toMatchObject({ autoApproveRate: 1, falseApproved: 1, falseApproveRate: 1, falseApproveUpperBound95: 1, falseApprovedDefects: ["slipped_through"] });
    expect(meetsQaTarget(report)).toBe(false);

    const bad = records.find((r) => r.defect === "blank")!;
    const hundred = evaluateQaCalibration(Array.from({ length: 100 }, () => bad), QA_DEFAULT_CONFIG);
    expect(hundred.falseApproveUpperBound95).toBeCloseTo(1 - 0.05 ** (1 / 100), 6);
    const oneMiss = evaluateQaCalibration([mislabelled, ...Array.from({ length: 99 }, () => bad)], QA_DEFAULT_CONFIG);
    expect(oneMiss.falseApproveUpperBound95).toBeCloseTo(0.04656, 4); // textbook value for 1 in 100
    expect(evaluateQaCalibration([good], QA_DEFAULT_CONFIG).falseApproveUpperBound95).toBe(1);
    expect(meetsQaTarget(evaluateQaCalibration([good], QA_DEFAULT_CONFIG))).toBe(false); // no bad examples, no claim
  });

  it("sweeps a grid best first, skips contradictions and caps the size", () => {
    const points = sweepQaThresholds(records, QA_DEFAULT_CONFIG, "print_composite", {
      minLaplacianVariance: [10, 40, 200],
      minDpi: [100, 300], // 100 is below the hard reject limit of 150
    });
    expect(points).toHaveLength(3);
    expect(points[0]).toMatchObject({ thresholds: { minLaplacianVariance: 40, minDpi: 300 }, report: { falseApproved: 0 } });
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
    expect(text).toContain("target            met");
  });
});
