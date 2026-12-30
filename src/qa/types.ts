import { z } from "zod";
import type { QaThresholds } from "./config.js";
import { QA_REASON_CODES, type QaReasonCode } from "./reasons.js";

/** Opaque ids only. The pattern keeps emails, names with spaces and URLs out of records and logs. */
export const QaOpaqueIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const QaSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

/** A box in fractions of the full image, bleed included, origin top left. */
export const QaBoxSchema = z
  .object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().gt(0).max(1),
    height: z.number().gt(0).max(1),
  })
  .strict()
  .refine((b) => b.x + b.width <= 1.000001 && b.y + b.height <= 1.000001, "box leaves the image");
export type QaBox = z.infer<typeof QaBoxSchema>;

export const QaCriticalRegionSchema = z
  .object({ kind: z.enum(["face", "text", "qr", "logo"]), box: QaBoxSchema })
  .strict();
export type QaCriticalRegion = z.infer<typeof QaCriticalRegionSchema>;

const FaceCountSchema = z
  .object({ min: z.number().int().min(0).max(50), max: z.number().int().min(0).max(50) })
  .strict()
  .refine((c) => c.min <= c.max, "min exceeds max");

const key = {
  orderId: QaOpaqueIdSchema,
  orderGeneration: z.number().int().positive(),
  assetSha256: QaSha256Schema,
};

export const QaEvaluateInputSchema = z
  .discriminatedUnion("assetKind", [
    z
      .object({
        ...key,
        assetKind: z.literal("print_composite"),
        sku: z.string().min(1).max(80),
        printArea: z.string().min(1).max(40),
        orientation: z.enum(["landscape", "portrait"]),
        personalized: z.boolean(),
        /** Required when personalized. */
        expectedFaces: FaceCountSchema.optional(),
        /** Every face, text, QR and logo box the compositor placed. Pass [] only if there are none. */
        criticalRegions: z.array(QaCriticalRegionSchema).max(100),
        /** Result of scanning the QR back from the finished composite. Required if a qr region is declared. */
        qrReadabilityScore: z.number().min(0).max(1).optional(),
      })
      .strict(),
    z.object({ ...key, assetKind: z.literal("customer_image"), expectedFaces: FaceCountSchema }).strict(),
  ])
  .superRefine((input, ctx) => {
    if (input.assetKind === "print_composite" && input.personalized && !input.expectedFaces) {
      ctx.addIssue({ code: "custom", path: ["expectedFaces"], message: "required for a personalized composite" });
    }
  });
export type QaEvaluateInput = z.infer<typeof QaEvaluateInputSchema>;
export type QaAssetKind = QaEvaluateInput["assetKind"];
export const QA_ASSET_KINDS = ["print_composite", "customer_image"] as const;

const measured = z.number().finite().nullable();

export const QaVisionMeasurementsSchema = z
  .object({
    /** "skipped" means the pixels were already rejected, so nothing was sent to the model. */
    status: z.enum(["ok", "skipped", "unavailable", "timeout", "error", "invalid_response"]),
    safetyVerdict: z.enum(["safe", "unsafe", "uncertain"]).nullable(),
    safetyConfidence: measured,
    faceCount: measured,
    faceConfidence: measured,
    /** Smallest face: its shorter side over the image's shorter side. Null when there are no faces. */
    minFaceShortSideFraction: measured,
    textLegibility: measured,
    textLegibilityConfidence: measured,
    trackability: measured,
    trackabilityConfidence: measured,
  })
  .strict();
export type QaVisionMeasurements = z.infer<typeof QaVisionMeasurementsSchema>;

export const QaPixelMeasurementsSchema = z
  .object({
    /** print_composite only; null for a customer image. */
    effectiveDpi: measured,
    aspectDeviation: measured,
    flatBandIn: measured,
    safeZoneContentFraction: measured,
    shortSidePx: measured,
    transparentFraction: measured,
    laplacianVariance: measured,
    meanLuma: measured,
    lumaStdDev: measured,
    shadowClipFraction: measured,
    highlightClipFraction: measured,
    dominantColorFraction: measured,
  })
  .strict();
export type QaPixelMeasurements = z.infer<typeof QaPixelMeasurementsSchema>;

export const QaRegionMeasurementsSchema = z
  .object({
    /** Declared regions plus the faces the model found. */
    count: z.number().int().min(0),
    /** Smallest distance to the safe line in inches; negative is outside. Null for a customer image. */
    minSafeMarginIn: measured,
    minLaplacianVariance: measured,
  })
  .strict();
export type QaRegionMeasurements = z.infer<typeof QaRegionMeasurementsSchema>;

/**
 * Everything the rules look at, and nothing that identifies a person: numbers and enums only.
 * The same record is stored with the decision, shown in the console and fed to calibration.
 */
export const QaMeasurementsSchema = z
  .object({
    assetKind: z.enum(QA_ASSET_KINDS),
    file: z
      .object({
        format: z.enum(["png", "jpeg"]).nullable(),
        byteLength: z.number().int().min(0),
        widthPx: z.number().int().positive().nullable(),
        heightPx: z.number().int().positive().nullable(),
        exifOrientation: z.number().int().min(1).max(8).nullable(),
        /** Set when the file could not be read into pixels; every later check is then skipped. */
        fault: z.enum(QA_REASON_CODES).nullable(),
      })
      .strict(),
    pixels: QaPixelMeasurementsSchema.nullable(),
    regions: QaRegionMeasurementsSchema.nullable(),
    vision: QaVisionMeasurementsSchema,
    expectedFaces: FaceCountSchema.nullable(),
    qrDeclared: z.boolean(),
    qrReadabilityScore: measured,
  })
  .strict();
export type QaMeasurements = z.infer<typeof QaMeasurementsSchema>;

export type QaOutcome = "auto_approve" | "exception" | "reject";

export interface QaFinding {
  code: QaReasonCode;
  /** The measured field the finding is about. */
  field: string;
  measured: number | string | null;
  threshold: number | string | null;
}

/** One row of `qa_decisions`. Unique on (orderId, orderGeneration, assetSha256). */
export interface QaDecisionRecord {
  decisionId: string;
  orderId: string;
  orderGeneration: number;
  assetSha256: string;
  assetKind: QaAssetKind;
  /** Hash of the full evaluate input, so one key can never answer for a different question. */
  inputFingerprint: string;
  outcome: QaOutcome;
  reasonCodes: QaReasonCode[];
  findings: QaFinding[];
  measurements: QaMeasurements;
  thresholds: QaThresholds;
  configVersion: string;
  visionModelId: string | null;
  visionModelVersion: string | null;
  /** ISO 8601 UTC. */
  decidedAt: string;
}

export function qaDecisionKey(k: { orderId: string; orderGeneration: number; assetSha256: string }): string {
  return `${k.orderId}:${k.orderGeneration}:${k.assetSha256}`;
}
