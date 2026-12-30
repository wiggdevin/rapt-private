import { z } from "zod";
import { QaConfigSchema, qaConfigVersion, type QaConfig, type QaThresholds } from "./config.js";
import { decideQa } from "./rules.js";
import { QaMeasurementsSchema, type QaAssetKind } from "./types.js";

/** One labelled example. "bad" means a person would not have mailed this card. */
export const QaCalibrationRecordSchema = z
  .object({
    label: z.enum(["good", "bad"]),
    /** Short slug naming the defect, for the report. Never a name or free text. */
    defect: z.string().regex(/^[a-z0-9_]{1,60}$/).optional(),
    measurements: QaMeasurementsSchema,
  })
  .strict();
export type QaCalibrationRecord = z.infer<typeof QaCalibrationRecordSchema>;

export interface QaCalibrationReport {
  configVersion: string;
  records: number;
  good: number;
  bad: number;
  autoApproved: number;
  falseApproved: number;
  /** Auto-approved over all records: the share of orders nobody has to look at. */
  autoApproveRate: number;
  /** Bad records that were auto-approved, over all bad records. */
  falseApproveRate: number;
  /**
   * 95% upper bound on the true false-approve rate. Zero misses in 80 bad examples still allows
   * about 3.7%, so this, not the raw rate, says whether a labelled set is big enough.
   */
  falseApproveUpperBound95: number;
  falseApprovedDefects: string[];
}

export function evaluateQaCalibration(records: readonly QaCalibrationRecord[], config: QaConfig): QaCalibrationReport {
  let bad = 0;
  let autoApproved = 0;
  const missed: string[] = [];
  for (const record of records) {
    const approved = decideQa(record.measurements, config).outcome === "auto_approve";
    if (approved) autoApproved++;
    if (record.label === "bad") {
      bad++;
      if (approved) missed.push(record.defect ?? "unlabelled");
    }
  }
  return {
    configVersion: qaConfigVersion(config),
    records: records.length,
    good: records.length - bad,
    bad,
    autoApproved,
    falseApproved: missed.length,
    autoApproveRate: records.length ? autoApproved / records.length : 0,
    falseApproveRate: bad ? missed.length / bad : 0,
    falseApproveUpperBound95: upperBound95(missed.length, bad),
    falseApprovedDefects: [...new Set(missed)].sort(),
  };
}

/** Exact one-sided binomial (Clopper-Pearson) bound, found by bisection. */
function upperBound95(misses: number, n: number): number {
  if (misses >= n) return 1; // also covers an empty set: no evidence, no claim
  const atMostMisses = (p: number): number => {
    let term = n * Math.log1p(-p);
    let total = Math.exp(term);
    for (let k = 1; k <= misses; k++) {
      term += Math.log((n - k + 1) / k) + Math.log(p) - Math.log1p(-p);
      total += Math.exp(term);
    }
    return total;
  };
  let low = 0;
  let high = 1;
  for (let i = 0; i < 60; i++) {
    const mid = (low + high) / 2;
    if (atMostMisses(mid) > 0.05) low = mid;
    else high = mid;
  }
  return high;
}

export type QaThresholdName = keyof QaThresholds;

/** Thresholds that decide between approve and exception, with one step in the looser direction. */
export const QA_LOOSER_STEP: Partial<Record<QaThresholdName, number>> = {
  minDpi: -10,
  maxAspectDeviation: 0.002,
  maxFlatBandIn: 0.01,
  minSafeZoneContentFraction: -0.01,
  minSafeMarginIn: -0.02,
  minQrReadability: -0.02,
  minTextLegibility: -0.02,
  minTrackability: -0.02,
  minShortSidePx: -40,
  maxTransparentFraction: 0.001,
  minLaplacianVariance: -5,
  minRegionLaplacianVariance: -3,
  minMeanLuma: -4,
  maxMeanLuma: 4,
  maxShadowClipFraction: 0.02,
  maxHighlightClipFraction: 0.02,
  maxDominantColorFraction: 0.02,
  minFaceShortSideFraction: -0.01,
  minModelConfidence: -0.02,
};

const COMPOSITE_ONLY: readonly QaThresholdName[] = [
  "minDpi", "maxAspectDeviation", "maxFlatBandIn", "minSafeZoneContentFraction", "minSafeMarginIn",
  "minQrReadability", "minTextLegibility", "minTrackability",
];

export function qaSweepableThresholds(assetKind: QaAssetKind): QaThresholdName[] {
  return (Object.keys(QA_LOOSER_STEP) as QaThresholdName[]).filter((name) =>
    assetKind === "print_composite" ? name !== "minShortSidePx" : !COMPOSITE_ONLY.includes(name),
  );
}

export function withQaThresholds(config: QaConfig, assetKind: QaAssetKind, changes: Partial<QaThresholds>): QaConfig {
  return QaConfigSchema.parse({
    ...config,
    thresholds: { ...config.thresholds, [assetKind]: { ...config.thresholds[assetKind], ...changes } },
  });
}

export interface QaSweepPoint {
  assetKind: QaAssetKind;
  thresholds: Partial<QaThresholds>;
  report: QaCalibrationReport;
}

const MAX_SWEEP_POINTS = 10_000;

/**
 * Tries every combination of the given values for one asset kind. Best first: fewest false
 * approves, then most auto-approves. Combinations that make no sense together are left out.
 */
export function sweepQaThresholds(
  records: readonly QaCalibrationRecord[],
  config: QaConfig,
  assetKind: QaAssetKind,
  grid: Partial<Record<QaThresholdName, readonly number[]>>,
): QaSweepPoint[] {
  const axes = Object.entries(grid) as [QaThresholdName, readonly number[]][];
  const size = axes.reduce((n, [, values]) => n * values.length, 1);
  if (size > MAX_SWEEP_POINTS) throw new RangeError(`sweep has ${size} combinations, the limit is ${MAX_SWEEP_POINTS}`);
  let combinations: Partial<QaThresholds>[] = [{}];
  for (const [name, values] of axes) combinations = combinations.flatMap((c) => values.map((v) => ({ ...c, [name]: v })));

  const subset = records.filter((r) => r.measurements.assetKind === assetKind);
  const points: QaSweepPoint[] = [];
  for (const thresholds of combinations) {
    let candidate: QaConfig;
    try {
      candidate = withQaThresholds(config, assetKind, thresholds);
    } catch {
      continue;
    }
    points.push({ assetKind, thresholds, report: evaluateQaCalibration(subset, candidate) });
  }
  return points.sort((a, b) => a.report.falseApproved - b.report.falseApproved || b.report.autoApproved - a.report.autoApproved);
}

/** One threshold at a time, from three steps tighter to three steps looser, for the report. */
export function sweepEachQaThreshold(records: readonly QaCalibrationRecord[], config: QaConfig, assetKind: QaAssetKind): QaSweepPoint[] {
  return qaSweepableThresholds(assetKind).flatMap((name) => {
    const current = config.thresholds[assetKind][name];
    const step = QA_LOOSER_STEP[name]!;
    const values = [-3, -2, -1, 0, 1, 2, 3].map((n) => Math.round((current + n * step) * 1e6) / 1e6);
    return sweepQaThresholds(records, config, assetKind, { [name]: values }).sort(
      (a, b) => (a.thresholds[name]! - b.thresholds[name]!) * Math.sign(step),
    );
  });
}
