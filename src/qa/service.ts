import { createHash } from "node:crypto";
import {
  QA_DEFAULT_CONFIG,
  QaConfigSchema,
  qaConfigVersion,
  qaContentHash,
  qaPrintGeometry,
  type QaConfig,
  type QaPrintGeometry,
} from "./config.js";
import { decodeQaImage, inspectQaImage, type QaImageHeader } from "./decode.js";
import { measureQaPixels, measureQaRegions, type QaLumaPlane } from "./measure.js";
import {
  VisionModelResultSchema,
  type ExceptionQueuePort,
  type MediaReadPort,
  type QaDecisionStorePort,
  type QaExceptionRecord,
  type QaLogEvent,
  type QaLogger,
  type QaSignedUrlFetcher,
  type QaVisionCheck,
  type VisionModelPort,
  type VisionModelResult,
} from "./ports.js";
import type { QaReasonCode } from "./reasons.js";
import { decideQa, qaRejectedBeforeVision } from "./rules.js";
import {
  QaEvaluateInputSchema,
  qaDecisionKey,
  type QaDecisionRecord,
  type QaEvaluateInput,
  type QaMeasurements,
  type QaVisionMeasurements,
} from "./types.js";

export type QaGateErrorCode =
  | "invalid_input"
  | "unknown_print_area"
  /** Storage could not be read. Nothing was decided or stored: retry the job. */
  | "media_unavailable"
  /** This order, generation and SHA-256 were already evaluated with different inputs. */
  | "idempotency_conflict"
  /** The decision or its exception row could not be written. Retry the job. */
  | "persistence_failed";

/** Carries a code and, for bad input, field names. Never the cause, whose text may hold a signed URL. */
export class QaGateError extends Error {
  readonly retryable: boolean;
  constructor(readonly code: QaGateErrorCode, detail = "") {
    super(`QA gate: ${code}${detail && ` (${detail})`}`);
    this.name = "QaGateError";
    this.retryable = code === "media_unavailable" || code === "persistence_failed";
  }
}

export interface QaGateServiceDeps {
  media: MediaReadPort;
  /** null until a vendor is approved. Every asset then goes to a human. */
  vision: VisionModelPort | null;
  decisions: QaDecisionStorePort;
  exceptions: ExceptionQueuePort;
  config?: QaConfig;
  fetchSignedUrl?: QaSignedUrlFetcher;
  logger?: QaLogger;
  now?: () => Date;
}

export class QaGateService {
  private readonly config: QaConfig;
  private readonly configVersion: string;
  private readonly fetchSignedUrl: QaSignedUrlFetcher;
  private readonly now: () => Date;
  private readonly decodeSlots: Semaphore;
  private readonly inFlight = new Map<string, { fingerprint: string; result: Promise<QaDecisionRecord> }>();

  constructor(private readonly deps: QaGateServiceDeps) {
    this.config = QaConfigSchema.parse(deps.config ?? QA_DEFAULT_CONFIG);
    this.configVersion = qaConfigVersion(this.config);
    this.fetchSignedUrl = deps.fetchSignedUrl ?? fetchQaSignedUrl;
    this.now = deps.now ?? (() => new Date());
    this.decodeSlots = new Semaphore(this.config.maxConcurrentDecodes);
  }

  /**
   * Idempotent per (orderId, orderGeneration, assetSha256): a replay returns the stored decision
   * with its original config version, and makes sure an exception really is in the queue.
   */
  async evaluate(rawInput: QaEvaluateInput): Promise<QaDecisionRecord> {
    const parsed = QaEvaluateInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new QaGateError("invalid_input", parsed.error.issues.map((i) => i.path.join(".") || "input").join(", "));
    }
    const input = parsed.data;
    const geometry = this.geometryFor(input);
    const fingerprint = qaContentHash(input);
    const key = qaDecisionKey(input);

    const running = this.inFlight.get(key);
    if (running) {
      if (running.fingerprint !== fingerprint) throw this.fail(input, "idempotency_conflict");
      return structuredClone(await running.result);
    }
    const result = this.evaluateOnce(input, geometry, fingerprint);
    this.inFlight.set(key, { fingerprint, result });
    try {
      return await result;
    } finally {
      this.inFlight.delete(key);
    }
  }

  private async evaluateOnce(input: QaEvaluateInput, geometry: QaPrintGeometry | null, fingerprint: string): Promise<QaDecisionRecord> {
    const startedAt = performance.now();
    const stored = await this.persist(input, () => this.deps.decisions.find(input));
    if (stored) {
      const decision = await this.publish(input, stored, fingerprint);
      this.log(input, { event: "qa_decision_replayed", ...summary(decision) });
      return decision;
    }

    const { measurements, model } = await this.measure(input, geometry);
    const ruling = decideQa(measurements, this.config);
    const record: QaDecisionRecord = {
      decisionId: `qad_${createHash("sha256").update(qaDecisionKey(input)).digest("hex").slice(0, 32)}`,
      orderId: input.orderId,
      orderGeneration: input.orderGeneration,
      assetSha256: input.assetSha256,
      assetKind: input.assetKind,
      inputFingerprint: fingerprint,
      ...ruling,
      measurements,
      thresholds: this.config.thresholds[input.assetKind],
      configVersion: this.configVersion,
      visionModelId: model?.modelId ?? null,
      visionModelVersion: model?.modelVersion ?? null,
      decidedAt: this.now().toISOString(),
    };
    const winner = await this.persist(input, () => this.deps.decisions.insertIfAbsent(record));
    const decision = await this.publish(input, winner, fingerprint);
    this.log(input, { event: "qa_decision", ...summary(decision), durationMs: Math.round(performance.now() - startedAt) });
    return decision;
  }

  /** The decision is stored first and queued second, so a crash in between heals on the next replay. */
  private async publish(input: QaEvaluateInput, decision: QaDecisionRecord, fingerprint: string): Promise<QaDecisionRecord> {
    if (decision.inputFingerprint !== fingerprint) throw this.fail(input, "idempotency_conflict");
    if (decision.outcome === "exception") await this.persist(input, () => this.deps.exceptions.enqueue(decision));
    return decision;
  }

  private async measure(
    input: QaEvaluateInput,
    geometry: QaPrintGeometry | null,
  ): Promise<{ measurements: QaMeasurements; model: VisionModelResult | null }> {
    const composite = input.assetKind === "print_composite" ? input : null;
    const measurements: QaMeasurements = {
      assetKind: input.assetKind,
      file: { format: null, byteLength: 0, widthPx: null, heightPx: null, exifOrientation: null, fault: null },
      pixels: null,
      regions: null,
      vision: noVision("skipped"),
      expectedFaces: input.expectedFaces ?? null,
      qrDeclared: composite?.criticalRegions.some((r) => r.kind === "qr") ?? false,
      qrReadabilityScore: composite?.qrReadabilityScore ?? null,
    };
    const stop = (fault: QaReasonCode): { measurements: QaMeasurements; model: null } => {
      measurements.file.fault = fault;
      return { measurements, model: null };
    };

    const limits = this.config.limits[input.assetKind];
    const { bytes, byteLength } = await this.readMedia(input, limits.maxBytes);
    measurements.file.byteLength = byteLength;
    if (!bytes) return stop("file_too_large");
    if (createHash("sha256").update(bytes).digest("hex") !== input.assetSha256) return stop("asset_hash_mismatch");

    const inspected = inspectQaImage(bytes, { maxPixels: limits.maxPixels, maxJpegScans: this.config.maxJpegScans });
    if (inspected.header) Object.assign(measurements.file, inspected.header);
    if (!inspected.ok) return stop(inspected.fault);
    const header = inspected.header;

    // The full raster lives only inside this slot; the model call below holds just the small plane.
    const measured = await this.decodeSlots.run(async () => {
      const decoded = await decodeQaImage(bytes, header, {
        maxPixels: limits.maxPixels,
        maxDecodeMemoryMb: this.config.maxDecodeMemoryMb,
        decodeTimeoutMs: this.config.decodeTimeoutMs,
      });
      if (!decoded.ok) return decoded;
      return {
        ok: true as const,
        ...measureQaPixels(decoded.raster, { geometry, blurReferenceLongSidePx: this.config.blurReferenceLongSidePx }),
      };
    });
    if (!measured.ok) return stop(measured.fault);
    measurements.pixels = measured.pixels;

    const declared = composite?.criticalRegions.map((r) => r.box) ?? [];
    measurements.regions = measureQaRegions(measured.blurPlane, declared, geometry);
    // A photo that is rejected anyway is not worth a model call, nor a customer's face leaving us.
    if (qaRejectedBeforeVision(measurements, this.config)) return { measurements, model: null };

    const { vision, model } = await this.askModel(input, header, bytes);
    measurements.vision = vision;
    if (model?.faces && input.expectedFaces) {
      const faces = model.faces.boxes.map((f) => f.box);
      measurements.regions = measureQaRegions(measured.blurPlane, [...declared, ...faces.map((f) => unrotate(f, header))], geometry);
    }
    return { measurements, model };
  }

  private async askModel(
    input: QaEvaluateInput,
    header: QaImageHeader,
    bytes: Uint8Array,
  ): Promise<{ vision: QaVisionMeasurements; model: VisionModelResult | null }> {
    const model = this.deps.vision;
    if (!model) return { vision: noVision("unavailable"), model: null };
    const checks: QaVisionCheck[] = ["safety"];
    if (input.expectedFaces) checks.push("faces");
    if (input.assetKind === "print_composite") checks.push("text_legibility", "trackability");

    let raw: unknown;
    try {
      raw = await withDeadline(this.config.visionTimeoutMs, (signal) =>
        model.analyze(
          {
            assetKind: input.assetKind,
            mimeType: header.format === "png" ? "image/png" : "image/jpeg",
            bytes,
            widthPx: header.widthPx,
            heightPx: header.heightPx,
            checks,
          },
          { signal },
        ),
      );
    } catch (error) {
      return { vision: noVision(error instanceof DeadlineError ? "timeout" : "error"), model: null };
    }
    const parsed = VisionModelResultSchema.safeParse(raw);
    if (!parsed.success) return { vision: noVision("invalid_response"), model: null };
    const result = parsed.data;
    const missing =
      (checks.includes("faces") && !result.faces) ||
      (checks.includes("text_legibility") && !result.textLegibility) ||
      (checks.includes("trackability") && !result.trackability);
    if (missing) return { vision: noVision("invalid_response"), model: null };

    const shortSide = Math.min(header.widthPx, header.heightPx);
    const turned = (header.exifOrientation ?? 1) >= 5;
    const [uprightW, uprightH] = turned ? [header.heightPx, header.widthPx] : [header.widthPx, header.heightPx];
    const boxes = result.faces?.boxes ?? [];
    return {
      model: result,
      vision: {
        status: "ok",
        safetyVerdict: result.safety.verdict,
        safetyConfidence: result.safety.confidence,
        faceCount: result.faces ? boxes.length : null,
        faceConfidence: result.faces ? Math.min(result.faces.confidence, ...boxes.map((b) => b.confidence)) : null,
        minFaceShortSideFraction: boxes.length
          ? Math.min(...boxes.map(({ box }) => Math.min(box.width * uprightW, box.height * uprightH))) / shortSide
          : null,
        textLegibility: result.textLegibility?.score ?? null,
        textLegibilityConfidence: result.textLegibility?.confidence ?? null,
        trackability: result.trackability?.score ?? null,
        trackabilityConfidence: result.trackability?.confidence ?? null,
      },
    };
  }

  /** Bytes are held in memory only. `bytes` is null once the byte limit is passed; reading stops there. */
  private async readMedia(input: QaEvaluateInput, maxBytes: number): Promise<{ bytes: Uint8Array | null; byteLength: number }> {
    const { orderId, orderGeneration, assetKind, assetSha256 } = input;
    try {
      return await withDeadline(this.config.mediaReadTimeoutMs, async (signal) => {
        const source = await this.deps.media.open({ orderId, orderGeneration, assetKind, assetSha256 }, { signal });
        const stream = source.kind === "stream" ? source.stream : await this.fetchSignedUrl(source.url, { signal });
        const chunks: Uint8Array[] = [];
        let byteLength = 0;
        for await (const chunk of stream) {
          signal.throwIfAborted();
          byteLength += chunk.byteLength;
          if (byteLength > maxBytes) return { bytes: null, byteLength };
          chunks.push(chunk);
        }
        const bytes = new Uint8Array(byteLength);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return { bytes, byteLength };
      });
    } catch {
      throw this.fail(input, "media_unavailable");
    }
  }

  private geometryFor(input: QaEvaluateInput): QaPrintGeometry | null {
    if (input.assetKind !== "print_composite") return null;
    const product = Object.hasOwn(this.config.products, input.sku) ? this.config.products[input.sku] : undefined;
    const area = product && Object.hasOwn(product, input.printArea) ? product[input.printArea] : undefined;
    if (!area) throw new QaGateError("unknown_print_area");
    return qaPrintGeometry(area, input.orientation);
  }

  private async persist<T>(input: QaEvaluateInput, write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch {
      throw this.fail(input, "persistence_failed");
    }
  }

  private fail(input: QaEvaluateInput, failure: NonNullable<QaLogEvent["failure"]>): QaGateError {
    this.log(input, { event: "qa_failure", failure });
    return new QaGateError(failure);
  }

  private log(input: QaEvaluateInput, event: Omit<QaLogEvent, "orderId" | "orderGeneration" | "assetKind" | "assetSha256">): void {
    try {
      const { orderId, orderGeneration, assetKind, assetSha256 } = input;
      this.deps.logger?.({ ...event, orderId, orderGeneration, assetKind, assetSha256 });
    } catch {
      // A broken log sink must not change or lose a decision.
    }
  }
}

export type QaAssetDisposition = "printable" | "awaiting_review" | "needs_reupload" | "blocked";

/**
 * The one question fulfilment asks. Only "printable" may go to print, only for the exact SHA-256 on
 * the decision, and only while the order is still ACTIVE at that generation. A human approval stays
 * visible as an exception row and never rewrites the gate's own outcome.
 */
export function qaAssetDisposition(decision: QaDecisionRecord, exception: QaExceptionRecord | null): QaAssetDisposition {
  if (decision.outcome === "auto_approve") return "printable";
  if (decision.outcome === "reject") return "blocked";
  if (!exception || exception.decisionId !== decision.decisionId || exception.status !== "resolved") return "awaiting_review";
  if (exception.resolution === "approve") return "printable";
  return exception.resolution === "request_reupload" ? "needs_reupload" : "blocked";
}

function summary(decision: QaDecisionRecord): Pick<QaLogEvent, "outcome" | "reasonCodes" | "configVersion"> {
  return { outcome: decision.outcome, reasonCodes: decision.reasonCodes, configVersion: decision.configVersion };
}

function noVision(status: Exclude<QaVisionMeasurements["status"], "ok">): QaVisionMeasurements {
  return {
    status,
    safetyVerdict: null,
    safetyConfidence: null,
    faceCount: null,
    faceConfidence: null,
    minFaceShortSideFraction: null,
    textLegibility: null,
    textLegibilityConfidence: null,
    trackability: null,
    trackabilityConfidence: null,
  };
}

type Box = { x: number; y: number; width: number; height: number };

/** The model sees the photo upright, while our pixels are as stored: map a face box back to them. */
function unrotate({ x, y, width, height }: Box, header: QaImageHeader): Box {
  const right = 1 - x - width;
  const below = 1 - y - height;
  switch (header.exifOrientation) {
    case 2:
      return { x: right, y, width, height };
    case 3:
      return { x: right, y: below, width, height };
    case 4:
      return { x, y: below, width, height };
    case 5:
      return { x: y, y: x, width: height, height: width };
    case 6:
      return { x: y, y: right, width: height, height: width };
    case 7:
      return { x: below, y: right, width: height, height: width };
    case 8:
      return { x: below, y: x, width: height, height: width };
    default:
      return { x, y, width, height };
  }
}

/** https only, no redirects, and errors without the URL in them. */
export const fetchQaSignedUrl: QaSignedUrlFetcher = async (url, { signal }) => {
  if (!URL.canParse(url) || new URL(url).protocol !== "https:") throw new Error("signed URL must be https");
  let response: Response;
  try {
    response = await fetch(url, { signal, redirect: "error", cache: "no-store" });
  } catch {
    throw new Error("signed URL fetch failed");
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("signed URL fetch failed");
  }
  return response.body;
};

class DeadlineError extends Error {}

/** Rejects at the deadline even if the work ignores the abort signal. */
async function withDeadline<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new DeadlineError());
      controller.abort();
    }, ms);
  });
  try {
    return await Promise.race([(async () => work(controller.signal))(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

class Semaphore {
  private readonly waiting: (() => void)[] = [];
  constructor(private free: number) {}

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.free++;
    }
  }
}
