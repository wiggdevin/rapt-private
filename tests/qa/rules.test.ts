import { describe, expect, it } from "vitest";
import { QA_DEFAULT_CONFIG, QaConfigSchema, qaConfigVersion } from "../../src/qa/config.js";
import { QA_REASONS, type QaReasonCode } from "../../src/qa/reasons.js";
import { decideQa } from "../../src/qa/rules.js";
import { QaBoxSchema, qaMeasurementProblems, type QaMeasurements } from "../../src/qa/types.js";
import { goodMeasurements } from "./records.js";

type Kind = QaMeasurements["assetKind"];
const rule = (m: QaMeasurements) => decideQa(m, QA_DEFAULT_CONFIG.thresholds[m.assetKind]);

function changed(kind: Kind, path: string, value: unknown): QaMeasurements {
  const m = goodMeasurements(kind);
  const keys = path.split(".");
  const last = keys.pop()!;
  const target = keys.reduce<Record<string, unknown>>((o, k) => o[k] as Record<string, unknown>, m as unknown as Record<string, unknown>);
  if (value === undefined) delete target[last];
  else target[last] = value;
  // The same fact is stored in two places. Keep them equal, so a test looks at one rule at a time.
  if (path === "pixels.shortSidePx" && typeof value === "number") Object.assign(m.file, { widthPx: value * 2, heightPx: value });
  if (path === "vision.status") {
    for (const key of Object.keys(m.vision)) if (key !== "status") (m.vision as Record<string, unknown>)[key] = null;
    m.regions!.faceCount = 0;
  }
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

  it("never approves without pixels, regions, format, print limits, face expectation or QR results", () => {
    for (const field of ["pixels", "regions", "file.format"]) expect(rule(changed(P, field, null)).reasonCodes).toContain("measurement_missing");
    for (const kind of [P, C]) expect(rule(changed(kind, "expectedFaces", null)).reasonCodes).toEqual(["measurement_invalid"]);
    for (const field of ["print", "qr"]) expect(rule(changed(P, field, null)).reasonCodes).toEqual(["measurement_invalid"]);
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
    const unsafeAt = (confidence: number) => {
      const m = changed(C, "vision.safetyVerdict", "unsafe");
      m.vision.safetyConfidence = confidence;
      return rule(m);
    };
    expect(unsafeAt(0.9)).toMatchObject({ outcome: "reject", reasonCodes: ["policy_unsafe_content"] }); // exactly the limit is sure
    for (const confidence of [0.8999, 0.5, 0]) expect(unsafeAt(confidence)).toMatchObject({ outcome: "exception", reasonCodes: ["policy_uncertain"] });
    for (const verdict of ["uncertain", null]) expect(rule(changed(C, "vision.safetyVerdict", verdict)).outcome).toBe("exception");
  });

  it("compares the face count with what the order expects", () => {
    const m = goodMeasurements(P);
    m.expectedFaces = { min: 1, max: 2 };
    const count = (faceCount: number) =>
      rule({
        ...m,
        regions: { ...m.regions!, faceCount },
        vision: { ...m.vision, faceCount, minFaceShortSideFraction: faceCount === 0 ? null : 0.3 },
      });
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
      const faulty = changed(P, "vision.status", "skipped");
      expect(rule({ ...faulty, file: { ...faulty.file, fault: code }, pixels: null, regions: null })).toMatchObject({ outcome: QA_REASONS[code].disposition, reasonCodes: [code] });
    }
  });
});

describe("QR codes", () => {
  const withQrResult = (change: Partial<NonNullable<QaMeasurements["qr"]>>) => {
    const m = goodMeasurements(P);
    return rule({ ...m, qr: { ...m.qr!, ...change } });
  };
  const three = { requiredCount: 3, declaredCount: 3, suppliedCount: 3 };

  it.each([
    ["not checked at all", { suppliedCount: null, outcomes: [] }, "qr_unverified"],
    ["payload known but never compared", { outcomes: [] }, "qr_unverified"],
    ["unreadable", { outcomes: ["unreadable"] }, "qr_unreadable"],
    ["verifier error", { outcomes: ["error"] }, "qr_verifier_error"],
    ["none declared", { declaredCount: 0, suppliedCount: null, outcomes: [] }, "qr_count_mismatch"],
    ["one more declared than the product carries", { declaredCount: 2, suppliedCount: null, outcomes: [] }, "qr_count_mismatch"],
    ["declared on a product without one", { requiredCount: 0, suppliedCount: null, outcomes: [] }, "qr_count_mismatch"],
    ["one payload short", { ...three, suppliedCount: 2, outcomes: [] }, "qr_count_mismatch"],
    ["one of three unreadable", { ...three, outcomes: ["verified", "unreadable", "verified"] }, "qr_unreadable"],
  ] as const)("%s escalates", (_name, change, code) => {
    expect(withQrResult(change as unknown as Parameters<typeof withQrResult>[0])).toMatchObject({ outcome: "exception", reasonCodes: [code] });
  });

  it("rejects when any code belongs to another card, and a person cannot approve it", () => {
    expect(withQrResult({ ...three, outcomes: ["verified", "mismatch", "unreadable"] })).toMatchObject({ outcome: "reject", reasonCodes: ["qr_mismatch", "qr_unreadable"] });
    expect(QA_REASONS.qr_mismatch).toMatchObject({ disposition: "reject", humanMayApprove: false });
  });

  it("passes when every expected code was verified, or when the product has none", () => {
    expect(withQrResult({ ...three, outcomes: ["verified", "verified", "verified"] }).outcome).toBe("auto_approve");
    expect(withQrResult({ requiredCount: 0, declaredCount: 0, suppliedCount: null, outcomes: [] }).outcome).toBe("auto_approve");
  });
});

describe("impossible and contradictory measurements", () => {
  const invalid = (m: QaMeasurements, field: string) => {
    expect(qaMeasurementProblems(m)).toContain(field);
    expect(rule(m)).toMatchObject({ outcome: "exception", reasonCodes: ["measurement_invalid"] });
  };

  it.each([
    ...(["aspectDeviation", "flatBandIn", "transparentFraction", "shadowClipFraction", "highlightClipFraction", "dominantColorFraction"] as const).map((f) => [f, -1] as const),
    ...(["safeZoneContentFraction", "transparentFraction", "shadowClipFraction", "highlightClipFraction", "dominantColorFraction"] as const).map((f) => [f, 1.01] as const),
    ["effectiveDpi", -300],
    ["laplacianVariance", -1],
    ["meanLuma", 256],
    ["lumaStdDev", 128],
  ] as const)("pixels.%s = %d never passes", (field, value) => invalid(changed(P, `pixels.${field}`, value), `pixels.${field}`));

  it.each([
    ["a confidence above one", P, "vision.trackabilityConfidence", 1.5, "vision.trackabilityConfidence"],
    ["regions that miss the face the model found", P, "regions.faceCount", 0, "regions.faceCount"],
    ["fewer regions than QR codes", P, "regions.declaredCount", 0, "regions.declaredCount"],
    ["declared regions on a customer photo", C, "regions.declaredCount", 1, "regions.declaredCount"],
    ["no faces, yet a face size", P, "vision.faceCount", 0, "vision.minFaceShortSideFraction"],
    ["a pictured person but zero faces expected", P, "expectedFaces", { min: 0, max: 2 }, "expectedFaces"],
    ["a photo that need not show anyone", C, "picturesPerson", false, "picturesPerson"],
    ["more QR results than codes", P, "qr.outcomes", ["verified", "verified"], "qr.outcomes"],
    ["a photo without its blur reference", C, "blurReferenceLongSidePx", null, "blurReferenceLongSidePx"],
    ["a blur reference on a composite", P, "blurReferenceLongSidePx", 1600, "blurReferenceLongSidePx"],
    ["a blur reference of zero", C, "blurReferenceLongSidePx", 0, "blurReferenceLongSidePx"],
    ["a blur reference in half pixels", C, "blurReferenceLongSidePx", 1600.5, "blurReferenceLongSidePx"],
    ["a composite of no product", P, "print.sku", "", "print.sku"],
    ["a composite without a width", P, "print.trimWidthIn", 0, "print.trimWidthIn"],
    ["a file fault next to pixel values", P, "file.fault", "decode_failed", "file.fault"],
    ["a print size on a customer photo", C, "pixels.effectiveDpi", 300, "pixels.effectiveDpi"],
    ["a short side that is not the file's", P, "file.heightPx", 9999, "pixels.shortSidePx"],
  ] as const)("%s", (_name, kind, path, value, field) => invalid(changed(kind, path, value), field));

  it("model values without a model answer", () => {
    const m = goodMeasurements(P);
    m.vision.status = "timeout";
    invalid(m, "vision");
  });

  it("sharpness or margins of regions that do not exist", () => {
    const m = goodMeasurements(P);
    Object.assign(m, { picturesPerson: false, expectedFaces: null, qr: { requiredCount: 0, declaredCount: 0, suppliedCount: null, outcomes: [] } });
    Object.assign(m.vision, { faceCount: null, faceConfidence: null, minFaceShortSideFraction: null });
    m.regions = { declaredCount: 0, faceCount: 0, minSafeMarginIn: null, minLaplacianVariance: null };
    expect(rule(m)).toMatchObject({ outcome: "auto_approve" }); // plain art, nothing declared
    invalid({ ...m, regions: { ...m.regions, minLaplacianVariance: 100 } }, "regions");
    // One region that was too small to judge.
    expect(rule({ ...m, regions: { declaredCount: 1, faceCount: 0, minSafeMarginIn: 1, minLaplacianVariance: null } }).reasonCodes).toEqual(["measurement_missing"]);
  });

  it("boxes must have a size and stay inside the image", () => {
    const ok = (x: number, y: number, width: number, height: number) => QaBoxSchema.safeParse({ x, y, width, height }).success;
    expect([ok(0, 0, 1, 1), ok(0.9, 0.9, 0.1, 0.1)]).toEqual([true, true]);
    for (const [x, y, w, h] of [[0, 0, 0, 0.5], [0, 0, 0.5, 0], [-0.01, 0, 0.5, 0.5], [0, -0.01, 0.5, 0.5], [0.6, 0, 0.41, 0.5], [0, 0.6, 0.5, 0.41], [0, 0, 1.01, 1], [0, 0, 1, 1.01]] as const) {
      expect(ok(x, y, w, h), `${x},${y},${w},${h}`).toBe(false);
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
    for (const change of [
      { minTrackability: Number.NaN }, { minShortSidePx: 10 }, { maxDominantColorFraction: 0.99 }, { typo: 1 },
      { minMeanLuma: 236 }, { minMeanLuma: 235 }, { minMeanLuma: -1 }, { maxMeanLuma: 500 }, { minSafeMarginIn: -0.01 },
    ]) {
      expect(QaConfigSchema.safeParse(withThreshold(change)).success, JSON.stringify(change)).toBe(false);
    }
    // At the edges: the two colour limits may be equal, and 127.5 is the largest spread an 8-bit picture can have.
    expect(QaConfigSchema.safeParse(withThreshold({ maxDominantColorFraction: 0.85, rejectAboveDominantColorFraction: 0.85 })).success).toBe(true);
    expect(QaConfigSchema.safeParse(withThreshold({ rejectBelowLumaStdDev: 127.5 })).success).toBe(true);
    expect(QaConfigSchema.safeParse(withThreshold({ rejectBelowLumaStdDev: 128 })).success).toBe(false);
    const front = QA_DEFAULT_CONFIG.products["GLOBAL-GRE-MOH-7X5-BLA"]!.front!;
    const withArea = (change: object) => QaConfigSchema.safeParse({ ...QA_DEFAULT_CONFIG, products: { sku: { front: { ...front, ...change } } } }).success;
    expect(withArea({})).toBe(true);
    for (const change of [{ rejectBelowDpi: 301 }, { bleedIn: -0.1 }, { safeInsetIn: -0.1 }, { safeInsetIn: 2.5 }, { qrCodes: undefined }, { qrCodes: -1 }, { minQrModuleIn: 0 }]) {
      expect(withArea(change), JSON.stringify(change)).toBe(false);
    }
  });

  it("decideQa refuses thresholds that are not valid instead of judging by them", () => {
    const thresholds = QA_DEFAULT_CONFIG.thresholds.print_composite;
    const m = goodMeasurements(P);
    expect(decideQa(m, thresholds).outcome).toBe("auto_approve");
    for (const change of [{ minSafeMarginIn: -1 }, { rejectBelowShortSidePx: thresholds.minShortSidePx + 1 }, { minTrackability: Number.NaN }, { minFaceBoxHeight: undefined }]) {
      expect(() => decideQa(m, { ...thresholds, ...change } as typeof thresholds), JSON.stringify(change)).toThrow();
    }
  });

  it("judges DPI by the product's own minimum", () => {
    const m = goodMeasurements(P);
    m.pixels!.effectiveDpi = 300;
    const at = (requiredDpi: number, rejectBelowDpi: number) => rule({ ...m, print: { ...m.print!, requiredDpi, rejectBelowDpi } });
    expect(at(300, 150).outcome).toBe("auto_approve");
    expect(at(600, 150)).toMatchObject({ outcome: "exception", reasonCodes: ["dpi_below_minimum"], findings: [{ measured: 300, threshold: 600 }] });
    expect(at(600, 400)).toMatchObject({ outcome: "reject", reasonCodes: ["dpi_far_below_minimum"] });
  });
});
