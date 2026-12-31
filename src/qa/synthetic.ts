import type { QaCalibrationRecord } from "./calibration.js";
import type { QaMeasurements, QaPixelMeasurements, QaQrMeasurements, QaRegionMeasurements, QaVisionMeasurements } from "./types.js";

/**
 * The bundled regression set: invented measured values, no images and no people. It proves that the
 * rules and default thresholds are wired correctly. It says nothing about real proof prints, and its
 * records are marked "synthetic" so they can never count towards a release.
 *
 * The numbers below are written out on purpose instead of being derived from QA_DEFAULT_CONFIG, so
 * loosening a default makes a "just past the line" bad record pass and fails the calibration test.
 */
type Change = {
  file?: Partial<QaMeasurements["file"]>;
  pixels?: Partial<QaPixelMeasurements>;
  regions?: Partial<QaRegionMeasurements>;
  vision?: Partial<QaVisionMeasurements>;
  qr?: Partial<QaQrMeasurements>;
};

const COMPOSITE_DEFECTS: Record<string, Change> = {
  dpi_just_low: { pixels: { effectiveDpi: 296 } },
  dpi_low: { pixels: { effectiveDpi: 210 } },
  dpi_very_low: { pixels: { effectiveDpi: 90 } },
  aspect_just_off: { pixels: { aspectDeviation: 0.0065 } },
  aspect_missing_bleed: { pixels: { aspectDeviation: 0.01379 } },
  band_just_visible: { pixels: { flatBandIn: 0.026 } },
  band_letterbox: { pixels: { flatBandIn: 0.6 } },
  safe_zone_just_empty: { pixels: { safeZoneContentFraction: 0.045 } },
  safe_zone_empty: { pixels: { safeZoneContentFraction: 0 } },
  region_just_past_safe_line: { regions: { minSafeMarginIn: -0.01 } },
  region_in_bleed: { regions: { minSafeMarginIn: -0.2 } },
  qr_unreadable: { qr: { outcomes: ["unreadable"] } },
  qr_wrong_card: { qr: { outcomes: ["mismatch"] } },
  qr_check_failed: { qr: { outcomes: ["error"] } },
  qr_not_checked: { qr: { suppliedCount: null, outcomes: [] } },
  qr_missing: { qr: { declaredCount: 0, suppliedCount: null, outcomes: [] } },
  qr_one_too_many: { qr: { declaredCount: 2, suppliedCount: null, outcomes: [] } },
  text_just_illegible: { vision: { textLegibility: 0.89 } },
  text_illegible: { vision: { textLegibility: 0.4 } },
  tracking_just_weak: { vision: { trackability: 0.69 } },
  tracking_weak: { vision: { trackability: 0.2 } },
  text_unsure: { vision: { textLegibilityConfidence: 0.6 } },
  rotated_flag: { file: { exifOrientation: 6 } },
};

const CUSTOMER_DEFECTS: Record<string, Change> = {
  photo_just_small: { pixels: { shortSidePx: 980 } },
  photo_thumbnail: { pixels: { shortSidePx: 200 } },
};

const SHARED_DEFECTS: Record<string, Change> = {
  transparent_corner: { pixels: { transparentFraction: 0.0005 } },
  transparent_background: { pixels: { transparentFraction: 0.4 } },
  just_blurry: { pixels: { laplacianVariance: 38 } },
  very_blurry: { pixels: { laplacianVariance: 3 } },
  face_just_blurry: { regions: { minLaplacianVariance: 24 } },
  face_very_blurry: { regions: { minLaplacianVariance: 2 } },
  just_dark: { pixels: { meanLuma: 38 } },
  just_bright: { pixels: { meanLuma: 237 } },
  shadows_just_clipped: { pixels: { shadowClipFraction: 0.36 } },
  highlights_just_clipped: { pixels: { highlightClipFraction: 0.51 } },
  blank: { pixels: { dominantColorFraction: 1, lumaStdDev: 0 } },
  face_just_small: { vision: { minFaceShortSideFraction: 0.076 } },
  face_tiny: { vision: { minFaceShortSideFraction: 0.01 } },
  face_missing: { vision: { faceCount: 0, minFaceShortSideFraction: null } },
  face_extra: { vision: { faceCount: 4 } },
  safety_just_unsure: { vision: { safetyConfidence: 0.89 } },
  unsafe: { vision: { safetyVerdict: "unsafe" } },
  unsafe_unsure: { vision: { safetyVerdict: "unsafe", safetyConfidence: 0.5 } },
};
const COMPOSITE_COLOR: Record<string, Change> = { nearly_flat: { pixels: { dominantColorFraction: 0.86 } } };
const CUSTOMER_COLOR: Record<string, Change> = { nearly_flat: { pixels: { dominantColorFraction: 0.81 } } };

/** Small deterministic generator (mulberry32), so the set is identical on every machine. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** The product face the composites are made up for. */
const PRINT: NonNullable<QaMeasurements["print"]> = {
  sku: "GLOBAL-GRE-MOH-7X5-BLA",
  printArea: "front",
  trimWidthIn: 7,
  trimHeightIn: 5,
  bleedIn: 0.125,
  safeInsetIn: 0.125,
  requiredDpi: 300,
  rejectBelowDpi: 150,
  minQrModuleIn: 0.013,
  vendorVerified: true,
};

function goodRecord(random: () => number, assetKind: QaMeasurements["assetKind"]): QaMeasurements {
  const between = (min: number, max: number): number => min + random() * (max - min);
  const composite = assetKind === "print_composite";
  const dpi = random() < 0.8 ? 300 : 600;
  const [widthPx, heightPx] = composite ? [7.25 * dpi, 5.25 * dpi] : [4032, 3024];
  const faces = random() < 0.5 ? 1 : 2;
  return {
    assetKind,
    file: { format: random() < 0.5 ? "png" : "jpeg", byteLength: Math.round(between(1e6, 9e6)), widthPx, heightPx, exifOrientation: null, fault: null },
    pixels: {
      effectiveDpi: composite ? dpi : null,
      aspectDeviation: composite ? between(0, 0.0005) : null,
      flatBandIn: composite ? 0 : null,
      safeZoneContentFraction: composite ? between(0.3, 1) : null,
      shortSidePx: heightPx,
      transparentFraction: 0,
      laplacianVariance: between(70, 900),
      meanLuma: between(70, 210),
      lumaStdDev: between(25, 75),
      shadowClipFraction: between(0, 0.15),
      highlightClipFraction: between(0, 0.3),
      dominantColorFraction: between(0.05, 0.6),
    },
    print: composite ? { ...PRINT } : null,
    blurReferenceLongSidePx: composite ? null : 1600,
    regions: { declaredCount: composite ? 3 : 0, faceCount: faces, minSafeMarginIn: composite ? between(0.02, 1) : null, minLaplacianVariance: between(45, 700) },
    vision: {
      status: "ok",
      safetyVerdict: "safe",
      safetyConfidence: between(0.95, 1),
      faceCount: faces,
      faceConfidence: between(0.93, 1),
      minFaceShortSideFraction: between(0.12, 0.5),
      textLegibility: composite ? between(0.94, 1) : null,
      textLegibilityConfidence: composite ? between(0.93, 1) : null,
      trackability: composite ? between(0.78, 1) : null,
      trackabilityConfidence: composite ? between(0.93, 1) : null,
    },
    picturesPerson: true,
    expectedFaces: { min: faces, max: faces },
    qr: composite ? { requiredCount: 1, declaredCount: 1, suppliedCount: 1, outcomes: ["verified"] } : null,
  };
}

/** Keeps the counts and sizes that describe the same thing equal, or the rules would call the record invalid. */
function apply(record: QaMeasurements, change: Change): QaMeasurements {
  const vision = { ...record.vision, ...change.vision };
  const regions = { ...record.regions!, ...change.regions, faceCount: vision.faceCount ?? 0 };
  const noRegions = regions.declaredCount + regions.faceCount === 0;
  const shortSidePx = change.pixels?.shortSidePx;
  return {
    ...record,
    file: { ...record.file, ...(shortSidePx && { widthPx: shortSidePx * 2, heightPx: shortSidePx }), ...change.file },
    pixels: { ...record.pixels!, ...change.pixels },
    regions: noRegions ? { ...regions, minSafeMarginIn: null, minLaplacianVariance: null } : regions,
    vision,
    qr: record.qr && { ...record.qr, ...change.qr },
  };
}

/** Acceptable cards the gate still sends to a human: soft but usable photos and pale designs. */
const BORDERLINE_GOOD: Change[] = [
  { pixels: { laplacianVariance: 36 } },
  { pixels: { highlightClipFraction: 0.55 } },
  { vision: { safetyConfidence: 0.88 } },
];

/** 4,000 records: each defect once per matching asset kind, 40 borderline-good, the rest good. */
export function syntheticQaCalibrationSet(): QaCalibrationRecord[] {
  const random = seeded(20261230);
  const records: QaCalibrationRecord[] = [];
  const addBad = (assetKind: QaMeasurements["assetKind"], defects: Record<string, Change>): void => {
    for (const [defect, change] of Object.entries(defects)) {
      records.push({ source: "synthetic", label: "bad", defect, measurements: apply(goodRecord(random, assetKind), change) });
    }
  };
  addBad("print_composite", { ...COMPOSITE_DEFECTS, ...SHARED_DEFECTS, ...COMPOSITE_COLOR });
  addBad("customer_image", { ...CUSTOMER_DEFECTS, ...SHARED_DEFECTS, ...CUSTOMER_COLOR });
  for (let i = 0; i < 40; i++) {
    records.push({ source: "synthetic", label: "good", measurements: apply(goodRecord(random, "print_composite"), BORDERLINE_GOOD[i % BORDERLINE_GOOD.length]!) });
  }
  while (records.length < 4000) {
    records.push({ source: "synthetic", label: "good", measurements: goodRecord(random, records.length % 3 === 0 ? "customer_image" : "print_composite") });
  }
  return records;
}
