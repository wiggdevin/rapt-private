import { describe, expect, it } from "vitest";
import { QA_DEFAULT_CONFIG, QaConfigSchema, qaConfigVersion } from "../../src/qa/config.js";
import { QA_REASONS, type QaReasonCode } from "../../src/qa/reasons.js";
import { decideQa } from "../../src/qa/rules.js";
import type { QaMeasurements } from "../../src/qa/types.js";
import { goodMeasurements } from "./records.js";

type Kind = QaMeasurements["assetKind"];
const rule = (m: QaMeasurements) => decideQa(m, QA_DEFAULT_CONFIG);

function changed(kind: Kind, path: string, value: unknown): QaMeasurements {
  const m = goodMeasurements(kind);
  const keys = path.split(".");
  const last = keys.pop()!;
  const target = keys.reduce<Record<string, unknown>>((o, k) => o[k] as Record<string, unknown>, m as unknown as Record<string, unknown>);
  if (value === undefined) delete target[last];
  else target[last] = value;
  return m;
}

const P: Kind = "print_composite";
const C: Kind = "customer_image";

/** [kind, field, value exactly on the limit, value just past it, expected code] */
const BOUNDARIES: [Kind, string, number, number, QaReasonCode][] = [
  [P, "pixels.effectiveDpi", 300, 299.99, "dpi_below_minimum"],
  [P, "pixels.aspectDeviation", 0.005, 0.005001, "aspect_ratio_mismatch"],
  [P, "pixels.flatBandIn", 0.02, 0.020001, "flat_band_at_edge"],
  [P, "pixels.safeZoneContentFraction", 0.05, 0.049999, "safe_zone_empty"],
  [P, "regions.minSafeMarginIn", 0, -0.000001, "critical_content_outside_safe_zone"],
  [P, "qrReadabilityScore", 0.95, 0.9499, "qr_low_readability"],
  [P, "vision.textLegibility", 0.9, 0.8999, "text_illegible"],
  [P, "vision.trackability", 0.7, 0.6999, "ar_trackability_low"],
  [P, "vision.textLegibilityConfidence", 0.9, 0.8999, "model_low_confidence"],
  [P, "vision.trackabilityConfidence", 0.9, 0.8999, "model_low_confidence"],
  [C, "pixels.shortSidePx", 1000, 999, "image_low_resolution"],
  ...[P, C].flatMap((kind): [Kind, string, number, number, QaReasonCode][] => [
    [kind, "pixels.transparentFraction", 0, 1e-9, "transparent_pixels"],
    [kind, "pixels.laplacianVariance", 40, 39.99, "image_blurry"],
    [kind, "regions.minLaplacianVariance", 25, 24.99, "region_blurry"],
    [kind, "pixels.meanLuma", 40, 39.99, "too_dark"],
    [kind, "pixels.meanLuma", 235, 235.01, "too_bright"],
    [kind, "pixels.shadowClipFraction", 0.35, 0.3501, "shadows_clipped"],
    [kind, "pixels.highlightClipFraction", 0.5, 0.5001, "highlights_clipped"],
    [kind, "vision.safetyConfidence", 0.9, 0.8999, "model_low_confidence"],
    [kind, "vision.faceConfidence", 0.9, 0.8999, "model_low_confidence"],
    [kind, "vision.minFaceShortSideFraction", 0.08, 0.0799, "face_too_small"],
  ]),
  [P, "pixels.dominantColorFraction", 0.85, 0.8501, "nearly_single_color"],
  [C, "pixels.dominantColorFraction", 0.8, 0.8001, "nearly_single_color"],
];

describe("decideQa", () => {
  it.each([P, C])("approves a clean %s", (kind) => {
    expect(rule(goodMeasurements(kind))).toEqual({ outcome: "auto_approve", reasonCodes: [], findings: [] });
  });

  it.each(BOUNDARIES)("%s %s: %d passes, %d does not", (kind, field, onLimit, past, code) => {
    expect(rule(changed(kind, field, onLimit)).outcome).toBe("auto_approve");
    const ruling = rule(changed(kind, field, past));
    expect(ruling.outcome).toBe("exception");
    expect(ruling.reasonCodes).toEqual([code]);
    expect(ruling.findings[0]).toMatchObject({ code, measured: past, threshold: onLimit });
  });

  it.each([...new Map(BOUNDARIES.map((b) => [`${b[0]} ${b[1]}`, b])).values()])(
    "%s %s: a missing, null or NaN value is never approved",
    (kind, field) => {
      for (const value of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(rule(changed(kind, field, value)).outcome).not.toBe("auto_approve");
      }
    },
  );

  it.each([
    [P, "pixels.effectiveDpi", 150, 149.99, "dpi_far_below_minimum"],
    [C, "pixels.shortSidePx", 480, 479, "image_too_small"],
    [P, "pixels.dominantColorFraction", 0.985, 0.9851, "image_blank"],
    [P, "pixels.lumaStdDev", 2, 1.99, "image_blank"],
  ] as const)("%s %s rejects only past the hard limit", (kind, field, onLimit, past, code) => {
    expect(rule(changed(kind, field, onLimit)).outcome).not.toBe("reject");
    expect(rule(changed(kind, field, past))).toMatchObject({ outcome: "reject", reasonCodes: [code] });
  });

  it("never approves without pixels, regions, format, face expectation or a QR score that is due", () => {
    for (const field of ["pixels", "regions", "file.format"]) expect(rule(changed(P, field, null)).reasonCodes).toContain("measurement_missing");
    expect(rule(changed(C, "expectedFaces", null)).reasonCodes).toEqual(["measurement_missing"]);
    expect(rule(changed(P, "qrReadabilityScore", null)).reasonCodes).toEqual(["qr_unverified"]);
  });

  it.each([
    ["unavailable", "model_unavailable"],
    ["skipped", "model_unavailable"],
    ["timeout", "model_timeout"],
    ["error", "model_error"],
    ["invalid_response", "model_invalid_response"],
  ])("vision status %s is an exception", (status, code) => {
    expect(rule(changed(P, "vision.status", status))).toMatchObject({ outcome: "exception", reasonCodes: [code] });
  });

  it("rejects unsafe content only when the model is sure", () => {
    expect(rule(changed(C, "vision.safetyVerdict", "unsafe"))).toMatchObject({ outcome: "reject", reasonCodes: ["policy_unsafe_content"] });
    const unsure = changed(C, "vision.safetyVerdict", "unsafe");
    unsure.vision.safetyConfidence = 0.5;
    expect(rule(unsure)).toMatchObject({ outcome: "exception", reasonCodes: ["policy_uncertain"] });
    for (const verdict of ["uncertain", null]) expect(rule(changed(C, "vision.safetyVerdict", verdict)).outcome).toBe("exception");
  });

  it("compares the face count with what the order expects", () => {
    const m = goodMeasurements(P);
    m.expectedFaces = { min: 1, max: 2 };
    const count = (faceCount: number) => rule({ ...m, vision: { ...m.vision, faceCount } });
    expect([1, 2].map((n) => count(n).outcome)).toEqual(["auto_approve", "auto_approve"]);
    expect([0, 3].map((n) => count(n).reasonCodes)).toEqual([["face_count_mismatch"], ["face_count_mismatch"]]);
  });

  it("escalates an EXIF rotation on a composite but not on a customer photo", () => {
    expect(rule(changed(P, "file.exifOrientation", 6)).reasonCodes).toEqual(["exif_orientation_ambiguous"]);
    expect(rule(changed(P, "file.exifOrientation", 1)).outcome).toBe("auto_approve");
    expect(rule(changed(C, "file.exifOrientation", 6)).outcome).toBe("auto_approve");
  });

  it("lets a reject win over exceptions, and reports a file fault alone", () => {
    const m = changed(P, "vision.safetyVerdict", "unsafe");
    m.pixels!.laplacianVariance = 1;
    expect(rule(m)).toMatchObject({ outcome: "reject", reasonCodes: ["image_blurry", "policy_unsafe_content"] });
    for (const code of ["file_truncated", "asset_hash_mismatch"] as const) {
      expect(rule(changed(P, "file.fault", code))).toMatchObject({ outcome: QA_REASONS[code].disposition, reasonCodes: [code] });
    }
  });
});

describe("config", () => {
  it("changes its version whenever any value changes, but not with key order", () => {
    const base = qaConfigVersion(QA_DEFAULT_CONFIG);
    const edited = structuredClone(QA_DEFAULT_CONFIG);
    edited.thresholds.customer_image.minMeanLuma += 1;
    expect(qaConfigVersion(edited)).not.toBe(base);
    expect(qaConfigVersion(Object.fromEntries(Object.entries(QA_DEFAULT_CONFIG).reverse()) as typeof QA_DEFAULT_CONFIG)).toBe(base);
  });

  it("refuses NaN and contradictory thresholds", () => {
    const withThreshold = (change: object) => ({
      ...QA_DEFAULT_CONFIG,
      thresholds: { ...QA_DEFAULT_CONFIG.thresholds, print_composite: { ...QA_DEFAULT_CONFIG.thresholds.print_composite, ...change } },
    });
    expect(QaConfigSchema.safeParse(withThreshold({})).success).toBe(true);
    for (const change of [{ minDpi: Number.NaN }, { minDpi: 100 }, { minShortSidePx: 10 }, { maxDominantColorFraction: 0.99 }, { typo: 1 }]) {
      expect(QaConfigSchema.safeParse(withThreshold(change)).success).toBe(false);
    }
  });
});
