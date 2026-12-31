import { z } from "zod";
import { QaConfigSchema, qaConfigVersion, qaContentHash, type QaConfig, type QaThresholds } from "./config.js";
import { ruleOnValidQa } from "./rules.js";
import {
  QA_DECISION_VERSION,
  QaMeasuredBySchema,
  QaMeasurementsSchema,
  qaMeasurementContradictions,
  type QaAssetKind,
  type QaMeasuredBy,
  type QaMeasurements,
} from "./types.js";

/** One labelled example. "bad" means a person would not have mailed this card. */
export const QaCalibrationRecordSchema = z
  .object({
    /** "physical_proof": a printed card that a person judged by hand. Only those count for a release. */
    source: z.enum(["synthetic", "physical_proof"]),
    label: z.enum(["good", "bad"]),
    /** Short slug naming the defect, for the report. Never a name or free text. */
    defect: z.string().regex(/^[a-z0-9_]{1,60}$/).optional(),
    /** Required for a physical proof: the fields of the same name on the stored decision. */
    measuredBy: QaMeasuredBySchema.optional(),
    measurements: QaMeasurementsSchema,
  })
  .strict()
  .superRefine(({ source, measuredBy: by, measurements: { vision, qr } }, ctx) => {
    const expect = (ok: boolean, ...path: string[]): void => {
      if (!ok) ctx.addIssue({ code: "custom", path, message: "does not agree with the measurements" });
    };
    expect(by !== undefined || source === "synthetic", "measuredBy");
    if (!by) return;
    const answered = vision.status === "ok";
    for (const field of ["visionAdapterId", "visionAdapterVersion", "visionModelId", "visionModelVersion"] as const) {
      expect((by[field] !== null) === answered, "measuredBy", field);
    }
    const outcomes = qr?.outcomes ?? [];
    const ran = outcomes.some((o) => o !== "error");
    expect(by.qrVerifierId !== null ? outcomes.length > 0 : !ran, "measuredBy", "qrVerifierId");
  });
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

/**
 * Whether a composite was measured on a face of this configuration, with every setting it has now.
 * vendorVerified is left out: it says who confirmed the numbers and changes none of them. A setting
 * that is added to the print area and not to the measurements makes every composite fail here.
 */
function measuredAsConfigured({ print, qr }: QaMeasurements, { products }: QaConfig): boolean {
  if (!print) return true; // a customer image has no product
  const product = Object.hasOwn(products, print.sku) ? products[print.sku] : undefined;
  const area = product && Object.hasOwn(product, print.printArea) ? product[print.printArea] : undefined;
  if (!area) return false;
  const { vendorVerified: _, ...settings } = area;
  const measured: Record<string, unknown> = { ...print, qrCodes: qr?.requiredCount };
  return Object.entries(settings).every(([name, value]) => measured[name] === value);
}

/**
 * Checks every record and returns private copies, so nothing the caller does afterwards can change a
 * record that already passed. Throws on the first one that is invalid, that contradicts itself, or
 * that was measured on a product face this configuration does not have or has set up differently, or
 * at another blur reference: its result would say nothing about this configuration.
 */
function checkedCopies(records: readonly QaCalibrationRecord[], config: QaConfig): QaCalibrationRecord[] {
  return records.map((record) => {
    const parsed = QaCalibrationRecordSchema.safeParse(record);
    if (!parsed.success) {
      throw new Error(`calibration record is invalid: ${[...new Set(parsed.error.issues.map((i) => i.path.join(".") || "record"))].join(", ")}`);
    }
    const problems = qaMeasurementContradictions(parsed.data.measurements);
    if (problems.length > 0) throw new Error(`calibration record contradicts itself: ${problems.join(", ")}`);
    if (!measuredAsConfigured(parsed.data.measurements, config)) throw new Error("calibration record was measured under another product configuration");
    const { assetKind, blurReferenceLongSidePx } = parsed.data.measurements;
    if (assetKind === "customer_image" && blurReferenceLongSidePx !== config.blurReferenceLongSidePx) {
      throw new Error("calibration record was measured at another blur reference");
    }
    return parsed.data;
  });
}

/** Judges the checks alone. The approval policy is a separate switch and plays no part here. */
export function evaluateQaCalibration(records: readonly QaCalibrationRecord[], rawConfig: QaConfig): QaCalibrationReport {
  const config = QaConfigSchema.parse(rawConfig);
  return tally(checkedCopies(records, config), config);
}

/** `records` must come from {@link checkedCopies}, with the same products and blur reference as `config`. */
function tally(records: readonly QaCalibrationRecord[], config: QaConfig): QaCalibrationReport {
  let bad = 0;
  let autoApproved = 0;
  const missed: string[] = [];
  for (const record of records) {
    const approved = ruleOnValidQa(record.measurements, config.thresholds[record.measurements.assetKind]).outcome === "auto_approve";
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
    falseApproveUpperBound95: qaFalseApproveUpperBound95(missed.length, bad),
    falseApprovedDefects: [...new Set(missed)].sort(),
  };
}

/** Exact one-sided binomial (Clopper-Pearson) bound, found by bisection. */
export function qaFalseApproveUpperBound95(misses: number, n: number): number {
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

/** The upper bound on the false-approve rate that a release has to show, per asset kind. */
export const QA_RELEASE_MAX_FALSE_APPROVE = 0.01;

export interface QaReleaseEvidence {
  assetKind: QaAssetKind;
  /** Physical proofs only, and each distinct set of measurements once. */
  report: QaCalibrationReport;
  /** Synthetic and repeated records that were left out. */
  ignored: number;
  /**
   * True when the bound is under the limit, which takes about 300 bad proofs without a miss. It is
   * necessary, not sufficient: see "Release qualification" in docs/qa/README.md.
   */
  meetsBound: boolean;
  /** What all counted proofs were measured by. A name is null when that step ran for none of them. */
  measuredBy: QaMeasuredBy;
  /** Hash over the counted proofs in any order, so an approval can be traced back to its records. */
  recordsSha256: string;
}

/**
 * Throws instead of leaving records out when a proof was measured by another configuration, rules
 * version, model or QR verifier than the rest: such a set cannot vouch for any of them.
 */
export function qaReleaseEvidence(records: readonly QaCalibrationRecord[], rawConfig: QaConfig, assetKind: QaAssetKind): QaReleaseEvidence {
  const config = QaConfigSchema.parse(rawConfig);
  const ofKind = checkedCopies(records.filter((r) => r.measurements.assetKind === assetKind), config);
  const proofs = ofKind.filter((r) => r.source === "physical_proof");
  const measuredBy: QaMeasuredBy = {
    configVersion: qaConfigVersion(config),
    decisionVersion: QA_DECISION_VERSION,
    visionAdapterId: null,
    visionAdapterVersion: null,
    visionModelId: null,
    visionModelVersion: null,
    qrVerifierId: null,
  };
  for (const { measuredBy: by } of proofs) {
    for (const [field, value] of Object.entries(by!) as [keyof QaMeasuredBy, never][]) {
      if (value === null) continue; // that step did not run for this proof
      if (measuredBy[field] === null) measuredBy[field] = value;
      else if (measuredBy[field] !== value) throw new Error(`calibration record does not belong to this qualification: measuredBy.${field}`);
    }
  }
  const distinct = new Map(proofs.map((r) => [`${r.label} ${qaContentHash(r.measurements)}`, r]));
  const report = tally([...distinct.values()], config);
  return {
    assetKind,
    report,
    ignored: ofKind.length - distinct.size,
    meetsBound: report.falseApproveUpperBound95 < QA_RELEASE_MAX_FALSE_APPROVE,
    measuredBy,
    recordsSha256: qaContentHash([...distinct.keys()].sort()),
  };
}

export type QaThresholdName = keyof QaThresholds;

/**
 * Thresholds that decide between approve and exception, with one step in the looser direction.
 * minSafeMarginIn is not here: at 0 it is already as loose as the configuration allows.
 */
export const QA_LOOSER_STEP: Partial<Record<QaThresholdName, number>> = {
  maxAspectDeviation: 0.002,
  maxFlatBandIn: 0.01,
  minSafeZoneContentFraction: -0.01,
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
  "maxAspectDeviation", "maxFlatBandIn", "minSafeZoneContentFraction", "minTextLegibility", "minTrackability",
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

  const subset = checkedCopies(records.filter((r) => r.measurements.assetKind === assetKind), QaConfigSchema.parse(config));
  const points: QaSweepPoint[] = [];
  for (const thresholds of combinations) {
    let candidate: QaConfig;
    try {
      candidate = withQaThresholds(config, assetKind, thresholds);
    } catch {
      continue;
    }
    points.push({ assetKind, thresholds, report: tally(subset, candidate) });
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
