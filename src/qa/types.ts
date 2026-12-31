import { createHash } from "node:crypto";
import { z } from "zod";
import { QaThresholdsSchema } from "./config.js";
import { QA_REASON_CODES } from "./reasons.js";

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

const SkuSchema = z.string().min(1).max(80);
const PrintAreaNameSchema = z.string().min(1).max(40);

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
        sku: SkuSchema,
        printArea: PrintAreaNameSchema,
        orientation: z.enum(["landscape", "portrait"]),
        /** True when the card promises a picture of a person. */
        personalized: z.boolean(),
        /** Required when personalized, and then at least one. */
        expectedFaces: FaceCountSchema.optional(),
        /**
         * Every face, text, QR and logo box the compositor placed. The qr boxes must be in the order in
         * which QrPayloadPort returns the payloads. Never put a payload in this input.
         */
        criticalRegions: z.array(QaCriticalRegionSchema).max(100),
      })
      .strict(),
    z.object({ ...key, assetKind: z.literal("customer_image"), expectedFaces: FaceCountSchema }).strict(),
  ])
  .superRefine((input, ctx) => {
    const picturesPerson = input.assetKind === "customer_image" || input.personalized;
    if (picturesPerson && !(input.expectedFaces && input.expectedFaces.min >= 1)) {
      ctx.addIssue({ code: "custom", path: ["expectedFaces"], message: "at least one face when a person is pictured" });
    }
  });
export type QaEvaluateInput = z.infer<typeof QaEvaluateInputSchema>;
export type QaAssetKind = QaEvaluateInput["assetKind"];
export const QA_ASSET_KINDS = ["print_composite", "customer_image"] as const;

/** Null means "not measured", which the rules never read as good. */
const measured = <T extends z.ZodNumber>(domain: T): z.ZodNullable<T> => domain.nullable();
const fraction = z.number().min(0).max(1);
const nonNegative = z.number().finite().min(0);
const positive = z.number().finite().positive();
const count = z.number().int().min(0);

export const QaVisionMeasurementsSchema = z
  .object({
    /** "skipped" means the pixels were already rejected, so nothing was sent to the model. */
    status: z.enum(["ok", "skipped", "unavailable", "timeout", "error", "invalid_response"]),
    safetyVerdict: z.enum(["safe", "unsafe", "uncertain"]).nullable(),
    safetyConfidence: measured(fraction),
    faceCount: measured(count),
    faceConfidence: measured(fraction),
    /** Smallest face: its shorter side over the image's shorter side. Null when there are no faces. */
    minFaceShortSideFraction: measured(fraction),
    textLegibility: measured(fraction),
    textLegibilityConfidence: measured(fraction),
    trackability: measured(fraction),
    trackabilityConfidence: measured(fraction),
  })
  .strict();
export type QaVisionMeasurements = z.infer<typeof QaVisionMeasurementsSchema>;

export const QaPixelMeasurementsSchema = z
  .object({
    /** print_composite only; null for a customer image. */
    effectiveDpi: measured(nonNegative),
    aspectDeviation: measured(nonNegative),
    flatBandIn: measured(nonNegative),
    safeZoneContentFraction: measured(fraction),
    shortSidePx: measured(count),
    transparentFraction: measured(fraction),
    laplacianVariance: measured(nonNegative),
    meanLuma: measured(nonNegative.max(255)),
    lumaStdDev: measured(nonNegative.max(127.5)),
    shadowClipFraction: measured(fraction),
    highlightClipFraction: measured(fraction),
    dominantColorFraction: measured(fraction),
  })
  .strict();
export type QaPixelMeasurements = z.infer<typeof QaPixelMeasurementsSchema>;

export const QaRegionMeasurementsSchema = z
  .object({
    /** Boxes the compositor declared, and faces the model found. */
    declaredCount: count,
    faceCount: count,
    /** Smallest distance to the safe line in inches; negative is outside. Null for a customer image. */
    minSafeMarginIn: measured(z.number().finite()),
    /** Null when there are no regions, or when one is too small to judge. */
    minLaplacianVariance: measured(nonNegative),
  })
  .strict();
export type QaRegionMeasurements = z.infer<typeof QaRegionMeasurementsSchema>;

export const QA_QR_OUTCOMES = ["verified", "unreadable", "mismatch", "error"] as const;
export type QaQrOutcome = (typeof QA_QR_OUTCOMES)[number];

/** Results only. The payload is a key to the card: neither it nor any hash of it may appear here. */
export const QaQrMeasurementsSchema = z
  .object({
    /** From the product configuration. */
    requiredCount: count,
    /** qr boxes in the evaluate input. */
    declaredCount: count,
    /** Expected payloads the order supplied; null when they were not looked up or the lookup failed. */
    suppliedCount: measured(count),
    /** One per declared code, in order; empty when the codes could not be checked. */
    outcomes: z.array(z.enum(QA_QR_OUTCOMES)).max(100),
  })
  .strict();
export type QaQrMeasurements = z.infer<typeof QaQrMeasurementsSchema>;

/**
 * Everything the rules look at, and nothing that identifies a person: numbers, enums and product names.
 * The same record is stored with the decision, shown in the console and fed to calibration.
 */
export const QaMeasurementsSchema = z
  .object({
    assetKind: z.enum(QA_ASSET_KINDS),
    file: z
      .object({
        format: z.enum(["png", "jpeg"]).nullable(),
        byteLength: count,
        widthPx: z.number().int().positive().nullable(),
        heightPx: z.number().int().positive().nullable(),
        exifOrientation: z.number().int().min(1).max(8).nullable(),
        /** Set when the file could not be read into pixels; every later check is then skipped. */
        fault: z.enum(QA_REASON_CODES).nullable(),
      })
      .strict(),
    /**
     * Which product face was measured, and its settings at the time. The number of QR codes is
     * `qr.requiredCount`. Null for a customer image.
     */
    print: z
      .object({
        sku: SkuSchema,
        printArea: PrintAreaNameSchema,
        trimWidthIn: positive,
        trimHeightIn: positive,
        bleedIn: nonNegative,
        safeInsetIn: nonNegative,
        requiredDpi: positive,
        rejectBelowDpi: positive,
        minQrModuleIn: positive,
        vendorVerified: z.boolean(),
      })
      .strict()
      .nullable(),
    /** The size a customer photo was scaled down to before the blur check. Null for a composite. */
    blurReferenceLongSidePx: count.positive().nullable(),
    pixels: QaPixelMeasurementsSchema.nullable(),
    regions: QaRegionMeasurementsSchema.nullable(),
    vision: QaVisionMeasurementsSchema,
    /** True when the asset has to show a person: every customer image and every personalized composite. */
    picturesPerson: z.boolean(),
    expectedFaces: FaceCountSchema.nullable(),
    /** Null for a customer image. */
    qr: QaQrMeasurementsSchema.nullable(),
  })
  .strict();
export type QaMeasurements = z.infer<typeof QaMeasurementsSchema>;

/** Fields that are impossible, or that contradict another field. Empty means the record can be ruled on. */
export function qaMeasurementProblems(value: unknown): string[] {
  const parsed = QaMeasurementsSchema.safeParse(value);
  if (!parsed.success) return [...new Set(parsed.error.issues.map((i) => i.path.join(".") || "measurements"))];
  return qaMeasurementContradictions(parsed.data);
}

/** The second half of {@link qaMeasurementProblems}, for values that already went through the schema. */
export function qaMeasurementContradictions(measurements: QaMeasurements): string[] {
  const { assetKind, file, print, blurReferenceLongSidePx, pixels, regions, vision, picturesPerson, expectedFaces, qr } = measurements;
  const composite = assetKind === "print_composite";
  const problems: string[] = [];
  const expect = (ok: boolean, field: string): void => {
    if (!ok) problems.push(field);
  };

  expect((print !== null) === composite, "print");
  expect((blurReferenceLongSidePx === null) === composite, "blurReferenceLongSidePx");
  expect((qr !== null) === composite, "qr");
  expect(composite || picturesPerson, "picturesPerson");
  expect(!picturesPerson || (expectedFaces !== null && expectedFaces.min >= 1), "expectedFaces");
  expect(file.fault === null || (pixels === null && regions === null), "file.fault");
  if (pixels) {
    expect(file.widthPx === null || file.heightPx === null || pixels.shortSidePx === null || pixels.shortSidePx === Math.min(file.widthPx, file.heightPx), "pixels.shortSidePx");
    if (!composite) {
      for (const field of ["effectiveDpi", "aspectDeviation", "flatBandIn", "safeZoneContentFraction"] as const) expect(pixels[field] === null, `pixels.${field}`);
    }
  }

  const { status, ...answers } = vision;
  expect(status === "ok" || Object.values(answers).every((v) => v === null), "vision");
  expect(expectedFaces !== null || vision.faceCount === null, "vision.faceCount");
  expect(vision.faceCount !== 0 || vision.minFaceShortSideFraction === null, "vision.minFaceShortSideFraction");
  if (regions) {
    expect(regions.faceCount === (vision.faceCount ?? 0), "regions.faceCount");
    expect(regions.declaredCount >= (qr?.declaredCount ?? 0) && (composite || regions.declaredCount === 0), "regions.declaredCount");
    const none = regions.declaredCount + regions.faceCount === 0;
    expect(!none || (regions.minSafeMarginIn === null && regions.minLaplacianVariance === null), "regions");
    expect(composite || regions.minSafeMarginIn === null, "regions.minSafeMarginIn");
  }
  expect(!qr || qr.outcomes.length === 0 || qr.outcomes.length === qr.declaredCount, "qr.outcomes");
  return problems;
}

export const QA_OUTCOMES = ["auto_approve", "exception", "reject"] as const;
export type QaOutcome = (typeof QA_OUTCOMES)[number];

const FindingSchema = z
  .object({
    code: z.enum(QA_REASON_CODES),
    /** The measured field the finding is about. */
    field: z.string(),
    measured: z.union([z.number(), z.string()]).nullable(),
    threshold: z.union([z.number(), z.string()]).nullable(),
  })
  .strict();
export type QaFinding = z.infer<typeof FindingSchema>;

/**
 * Version of the rules in rules.ts and measure.ts. Raise it whenever the same file and configuration
 * could get another answer. Approvals name the versions they accept, so old ones do not carry over.
 */
export const QA_DECISION_VERSION = 1;

/** Name or version of an adapter or model, never free text. */
export const QaComponentNameSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,80}$/);

/** What produced a set of measurements: the configuration, the rules and the adapters that ran. */
const measuredBy = {
  /** Full version from `qaConfigVersion`, hash included. */
  configVersion: z.string().min(1),
  decisionVersion: z.number().int().positive(),
  /** All four are null when the model did not run or gave no usable answer. */
  visionAdapterId: QaComponentNameSchema.nullable(),
  visionAdapterVersion: QaComponentNameSchema.nullable(),
  visionModelId: QaComponentNameSchema.nullable(),
  visionModelVersion: QaComponentNameSchema.nullable(),
  /** Set when the QR codes were checked. */
  qrVerifierId: QaComponentNameSchema.nullable(),
};
export const QaMeasuredBySchema = z.object(measuredBy).strict();
export type QaMeasuredBy = z.infer<typeof QaMeasuredBySchema>;

/** One row of `qa_decisions`. Unique on (orderId, orderGeneration, assetSha256). */
export const QaDecisionRecordSchema = z
  .object({
    decisionId: z.string(),
    ...key,
    assetKind: z.enum(QA_ASSET_KINDS),
    /** Hash of the full evaluate input, so one key can never answer for a different question. */
    inputFingerprint: z.string(),
    outcome: z.enum(QA_OUTCOMES),
    reasonCodes: z.array(z.enum(QA_REASON_CODES)),
    findings: z.array(FindingSchema),
    measurements: QaMeasurementsSchema,
    thresholds: QaThresholdsSchema,
    ...measuredBy,
    /** ISO 8601 UTC. */
    decidedAt: z.string(),
  })
  .strict();
export type QaDecisionRecord = z.infer<typeof QaDecisionRecordSchema>;

export interface QaAssetKey {
  orderId: string;
  orderGeneration: number;
  assetSha256: string;
}

/** What fulfilment asks about. Unknown fields are refused, so a misspelled condition cannot be lost. */
export const QaDispositionRequestSchema = z.object({ ...key, assetKind: z.enum(QA_ASSET_KINDS) }).strict();
export type QaDispositionRequest = z.infer<typeof QaDispositionRequestSchema>;

export function qaDecisionKey(k: QaAssetKey): string {
  return `${k.orderId}:${k.orderGeneration}:${k.assetSha256}`;
}

export function qaDecisionId(k: QaAssetKey): string {
  return `qad_${createHash("sha256").update(qaDecisionKey(k)).digest("hex").slice(0, 32)}`;
}
