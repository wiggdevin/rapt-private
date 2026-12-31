import { createHash } from "node:crypto";
import { z } from "zod";

const positive = z.number().finite().positive();
const nonNegative = z.number().finite().min(0);
const fraction = z.number().finite().min(0).max(1);
const luma = z.number().finite().min(0).max(255);

/** One printable face of a product. Sizes are for landscape; the evaluate input says which way up. */
export const QaPrintAreaSchema = z
  .object({
    trimWidthIn: positive,
    trimHeightIn: positive,
    /** Artwork past the cut line on every side. The submitted file must include it. */
    bleedIn: nonNegative,
    /** Distance inside the cut line that critical content must keep. */
    safeInsetIn: nonNegative,
    /** The minimum for this product. Below it goes to a person, below `rejectBelowDpi` is refused. */
    requiredDpi: positive,
    rejectBelowDpi: positive,
    /** Exactly how many QR codes this face carries. The caller cannot talk the gate out of checking them. */
    qrCodes: z.number().int().min(0).max(8),
    /** Smallest printed size of one QR module (one little square) that a phone should have to read. */
    minQrModuleIn: positive,
    /** False until the numbers are confirmed against the printer's own template. */
    vendorVerified: z.boolean(),
  })
  .strict()
  .refine((a) => 2 * a.safeInsetIn < Math.min(a.trimWidthIn, a.trimHeightIn), "safe inset leaves no safe zone")
  .refine((a) => a.rejectBelowDpi <= a.requiredDpi, "rejectBelowDpi must not exceed requiredDpi");
export type QaPrintArea = z.infer<typeof QaPrintAreaSchema>;

export const QaThresholdsSchema = z
  .object({
    /** print_composite only. The minimum DPI is not here: each product sets its own. */
    maxAspectDeviation: nonNegative,
    maxFlatBandIn: nonNegative,
    minSafeZoneContentFraction: fraction,
    minSafeMarginIn: nonNegative,
    minTextLegibility: fraction,
    minTrackability: fraction,
    /** customer_image only. */
    minShortSidePx: positive,
    rejectBelowShortSidePx: positive,
    /** Both kinds. */
    maxTransparentFraction: fraction,
    minLaplacianVariance: nonNegative,
    minRegionLaplacianVariance: nonNegative,
    minMeanLuma: luma,
    maxMeanLuma: luma,
    maxShadowClipFraction: fraction,
    maxHighlightClipFraction: fraction,
    maxDominantColorFraction: fraction,
    rejectAboveDominantColorFraction: fraction,
    /** 127.5 is the largest spread that luma can have. */
    rejectBelowLumaStdDev: nonNegative.max(127.5),
    minFaceShortSideFraction: fraction,
    minModelConfidence: fraction,
  })
  .strict()
  .refine((t) => t.minMeanLuma < t.maxMeanLuma, "minMeanLuma must be below maxMeanLuma")
  .refine((t) => t.rejectBelowShortSidePx <= t.minShortSidePx, "rejectBelowShortSidePx must not exceed minShortSidePx")
  .refine(
    (t) => t.rejectAboveDominantColorFraction >= t.maxDominantColorFraction,
    "rejectAboveDominantColorFraction must not be below maxDominantColorFraction",
  );
export type QaThresholds = z.infer<typeof QaThresholdsSchema>;

export const QaLimitsSchema = z
  .object({ maxBytes: positive.int(), maxPixels: positive.int() })
  .strict();

export const QaConfigSchema = z
  .object({
    /** Human-readable label. The full version also carries a hash of every value below. */
    label: z.string().regex(/^[a-z0-9._-]{1,60}$/),
    /** SKU -> print area name -> geometry. The only place print sizes live. */
    products: z.record(z.string(), z.record(z.string(), QaPrintAreaSchema)),
    limits: z.object({ print_composite: QaLimitsSchema, customer_image: QaLimitsSchema }).strict(),
    thresholds: z.object({ print_composite: QaThresholdsSchema, customer_image: QaThresholdsSchema }).strict(),
    /** Customer photos are scaled down to this long side before the blur check. */
    blurReferenceLongSidePx: positive.int(),
    maxDecodeMemoryMb: positive.int(),
    maxJpegScans: positive.int(),
    maxConcurrentDecodes: positive.int(),
    mediaReadTimeoutMs: positive.int(),
    decodeTimeoutMs: positive.int(),
    visionTimeoutMs: positive.int(),
    /** Per QR code, and once for looking up the expected payloads. */
    qrTimeoutMs: positive.int(),
    /** Per call to the decision store or the exception queue. */
    persistenceTimeoutMs: positive.int(),
    /** How long an order may wait for memory before the call fails as "busy". */
    admissionWaitMs: positive.int(),
  })
  .strict();
export type QaConfig = z.infer<typeof QaConfigSchema>;

const SHARED_THRESHOLDS = {
  maxAspectDeviation: 0.005,
  maxFlatBandIn: 0.02,
  minSafeZoneContentFraction: 0.05,
  minSafeMarginIn: 0,
  minTextLegibility: 0.9,
  minTrackability: 0.7,
  minShortSidePx: 1000,
  rejectBelowShortSidePx: 480,
  maxTransparentFraction: 0,
  minLaplacianVariance: 40,
  minRegionLaplacianVariance: 25,
  minMeanLuma: 40,
  maxMeanLuma: 235,
  maxShadowClipFraction: 0.35,
  maxHighlightClipFraction: 0.5,
  maxDominantColorFraction: 0.85,
  rejectAboveDominantColorFraction: 0.985,
  rejectBelowLumaStdDev: 2,
  minFaceShortSideFraction: 0.08,
  minModelConfidence: 0.9,
} satisfies QaThresholds;

/** PROVISIONAL: chosen on synthetic data, not on real proof prints. See docs/qa/README.md. */
export const QA_DEFAULT_CONFIG: QaConfig = QaConfigSchema.parse({
  label: "provisional-2026-12-30",
  products: {
    "GLOBAL-GRE-MOH-7X5-BLA": {
      // 7x5 in and 300 dpi come from the print decision. The 1/8 in bleed and safe inset are the
      // usual trade values, NOT Prodigi's published template, hence vendorVerified: false.
      front: {
        trimWidthIn: 7,
        trimHeightIn: 5,
        bleedIn: 0.125,
        safeInsetIn: 0.125,
        requiredDpi: 300,
        rejectBelowDpi: 150,
        qrCodes: 1,
        minQrModuleIn: 0.013, // about a third of a millimetre, a common lower limit in print
        vendorVerified: false,
      },
    },
  },
  limits: {
    print_composite: { maxBytes: 40_000_000, maxPixels: 16_000_000 }, // 600 dpi with bleed is 13.7 MP
    customer_image: { maxBytes: 25_000_000, maxPixels: 25_000_000 }, // a 24 MP phone photo fits
  },
  thresholds: {
    print_composite: SHARED_THRESHOLDS,
    customer_image: { ...SHARED_THRESHOLDS, maxDominantColorFraction: 0.8 },
  },
  blurReferenceLongSidePx: 1600,
  maxDecodeMemoryMb: 640, // a 24.5 MP phone JPEG needs about 514 by the decoder's own count
  maxJpegScans: 32,
  maxConcurrentDecodes: 2,
  mediaReadTimeoutMs: 20_000,
  decodeTimeoutMs: 15_000,
  visionTimeoutMs: 20_000,
  qrTimeoutMs: 5_000,
  persistenceTimeoutMs: 10_000,
  admissionWaitMs: 60_000,
});

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Hash of the key-sorted JSON, used wherever two values must be compared for equality. */
export function qaContentHash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/** Label plus content hash, so a changed threshold can never hide behind an unchanged label. */
export function qaConfigVersion(config: QaConfig): string {
  return `${config.label}+${qaContentHash(config).slice(0, 12)}`;
}

export type QaOrientation = "landscape" | "portrait";

export interface QaPrintGeometry {
  /** Full size including bleed, already turned to the requested orientation. */
  fullWidthIn: number;
  fullHeightIn: number;
  requiredWidthPx: number;
  requiredHeightPx: number;
  bleedIn: number;
  safeInsetIn: number;
}

export function qaPrintGeometry(area: QaPrintArea, orientation: QaOrientation): QaPrintGeometry {
  const long = area.trimWidthIn + 2 * area.bleedIn;
  const short = area.trimHeightIn + 2 * area.bleedIn;
  const [fullWidthIn, fullHeightIn] = orientation === "landscape" ? [long, short] : [short, long];
  return {
    fullWidthIn,
    fullHeightIn,
    requiredWidthPx: Math.round(fullWidthIn * area.requiredDpi),
    requiredHeightPx: Math.round(fullHeightIn * area.requiredDpi),
    bleedIn: area.bleedIn,
    safeInsetIn: area.safeInsetIn,
  };
}
