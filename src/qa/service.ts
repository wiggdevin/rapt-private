import { createHash } from "node:crypto";
import { QaBusyError, qaImageMemoryMb, sharedQaAdmission, type QaAdmission } from "./admission.js";
import {
  QA_DEFAULT_APPROVAL_POLICY,
  QaApprovalPolicySchema,
  applyQaApprovalPolicy,
  isConsistentQaDecision,
  qaAssetDisposition,
  unmetQaApprovalConditions,
  type QaApprovalPolicy,
  type QaAssetDisposition,
} from "./approval.js";
import {
  QA_DEFAULT_CONFIG,
  QaConfigSchema,
  qaConfigVersion,
  qaContentHash,
  qaPrintGeometry,
  type QaConfig,
  type QaPrintArea,
  type QaPrintGeometry,
} from "./config.js";
import { QaDeadlineError, withQaDeadline } from "./deadline.js";
import { decodeQaImage, inspectQaImage, type QaImageHeader, type QaRaster } from "./decode.js";
import { measureQaPixels, measureQaRegions } from "./measure.js";
import { qaChangedPrintSettings, qaPrintAreaOf } from "./measured-against.js";
import {
  QaOrderStateSchema,
  VisionModelResultSchema,
  type ExceptionQueuePort,
  type MediaReadPort,
  type QaDecisionStorePort,
  type QaLogEvent,
  type QaLogger,
  type QaOrderStatePort,
  type QaSignedUrlFetcher,
  type QaStoreOptions,
  type QaVisionCheck,
  type QrPayloadPort,
  type QrVerifier,
  type VisionModelPort,
  type VisionModelResult,
} from "./ports.js";
import { cropQrRegion } from "./qr.js";
import type { QaReasonCode } from "./reasons.js";
import { decideQa, qaRejectedByPixels } from "./rules.js";
import {
  QA_DECISION_VERSION,
  QaDispositionRequestSchema,
  QaComponentNameSchema,
  QaEvaluateInputSchema,
  qaDecisionId,
  qaDecisionKey,
  type QaBox,
  type QaDecisionRecord,
  type QaDispositionRequest,
  type QaEvaluateInput,
  type QaMeasurements,
  type QaOutcome,
  type QaQrMeasurements,
  type QaQrOutcome,
  type QaVisionMeasurements,
} from "./types.js";

export type QaGateErrorCode =
  | "invalid_input"
  | "unknown_print_area"
  /** No memory for another image in time. Nothing was read, decided or stored: retry later. */
  | "busy"
  /** Storage could not be read. Nothing was decided or stored: retry the job. */
  | "media_unavailable"
  /** The media adapter returned a URL outside `mediaOrigins`. Nothing was fetched. */
  | "media_origin_refused"
  /** This order, generation and SHA-256 were already evaluated with different inputs. */
  | "idempotency_conflict"
  /** The order is deleting, deleted, unknown or at another generation. No decision was stored. */
  | "order_not_current"
  /**
   * The order state, the decision or its exception row could not be read or written in time. The decision may already
   * be stored without its queue row: retry the job, which repairs that.
   */
  | "persistence_failed";

const RETRYABLE: readonly QaGateErrorCode[] = ["busy", "media_unavailable", "persistence_failed"];

/** Carries a code and, for bad input, field names. Never the cause, whose text may hold a signed URL. */
export class QaGateError extends Error {
  readonly retryable: boolean;
  constructor(readonly code: QaGateErrorCode, detail = "") {
    super(`QA gate: ${code}${detail && ` (${detail})`}`);
    this.name = "QaGateError";
    this.retryable = RETRYABLE.includes(code);
  }
}

export interface QaGateServiceDeps {
  media: MediaReadPort;
  /** Origins a signed URL may point at, such as "https://media.example.com". [] when media streams. */
  mediaOrigins: readonly string[];
  /** null until a vendor is approved. Every asset then goes to a human. */
  vision: VisionModelPort | null;
  /** null sends every card that carries a QR code to a human. The shipped verifier is `PixelQrVerifier`. */
  qr: { payloads: QrPayloadPort; verifier: QrVerifier } | null;
  decisions: QaDecisionStorePort;
  exceptions: ExceptionQueuePort;
  /** Read when a decision is stored and again in `disposition()`. */
  orderState: QaOrderStatePort;
  config?: QaConfig;
  /** Default: off, so nothing is approved without a person. */
  approvalPolicy?: QaApprovalPolicy;
  /** Default: the one admission control that all services in this process share. */
  admission?: QaAdmission;
  fetchSignedUrl?: QaSignedUrlFetcher;
  logger?: QaLogger;
  now?: () => Date;
}

export interface QaEvaluation {
  /**
   * "needs_reevaluation": a stored approval that the policy no longer allows, any stored result that was
   * measured against another print area or blur reference, or a damaged row.
   */
  outcome: QaOutcome | "needs_reevaluation";
  reasonCodes: QaReasonCode[];
  /** The stored row, unchanged. Its own `outcome` is history; act on the one above. */
  decision: QaDecisionRecord;
  /** True when the row was already there. */
  replayed: boolean;
}

export type QaDispositionAnswer =
  | QaAssetDisposition
  | "not_evaluated"
  /** The order is deleting, deleted, unknown or at another generation. Do not print. */
  | "order_not_current";

type Provenance = Pick<QaDecisionRecord, "visionAdapterId" | "visionAdapterVersion" | "visionModelId" | "visionModelVersion" | "qrVerifierId">;
type Measured = { measurements: QaMeasurements; provenance: Provenance };

const RASTER_FREE_MB = 48; // the small luma plane and the QR crops

export class QaGateService {
  private readonly config: QaConfig;
  private readonly configVersion: string;
  private readonly policy: QaApprovalPolicy;
  private readonly admission: QaAdmission;
  private readonly mediaOrigins: ReadonlySet<string>;
  private readonly fetchSignedUrl: QaSignedUrlFetcher;
  private readonly now: () => Date;
  private readonly decodeSlots: Semaphore;
  private readonly inFlight = new Map<string, { fingerprint: string; result: Promise<QaEvaluation> }>();

  /** Throws on a configuration that cannot work, so a mistake stops the deploy instead of an order. */
  constructor(private readonly deps: QaGateServiceDeps) {
    this.config = QaConfigSchema.parse(deps.config ?? QA_DEFAULT_CONFIG);
    this.configVersion = qaConfigVersion(this.config);
    this.policy = QaApprovalPolicySchema.parse(deps.approvalPolicy ?? QA_DEFAULT_APPROVAL_POLICY);
    this.mediaOrigins = new Set(deps.mediaOrigins);
    for (const origin of this.mediaOrigins) {
      if (!URL.canParse(origin) || new URL(origin).protocol !== "https:" || new URL(origin).origin !== origin) {
        throw new TypeError("QA gate: mediaOrigins must be exact https origins without a path");
      }
    }
    if (deps.vision) {
      QaComponentNameSchema.parse(deps.vision.adapterId);
      QaComponentNameSchema.parse(deps.vision.adapterVersion);
    }
    if (deps.qr) QaComponentNameSchema.parse(deps.qr.verifier.verifierId);
    this.admission = deps.admission ?? sharedQaAdmission();
    const largest = Math.max(...Object.values(this.config.limits).map(reservationMb));
    if (largest > this.admission.budgetMb) {
      throw new RangeError(`QA gate: one image may need ${largest} MB but the memory budget is ${this.admission.budgetMb} MB`);
    }
    this.fetchSignedUrl = deps.fetchSignedUrl ?? fetchQaSignedUrl;
    this.now = deps.now ?? (() => new Date());
    this.decodeSlots = new Semaphore(this.config.maxConcurrentDecodes);
  }

  /**
   * Idempotent per (orderId, orderGeneration, assetSha256): a replay returns the stored decision
   * with its original config version, and makes sure an exception really is in the queue. An approval
   * is checked against today's policy every time, and every result against today's print area or blur
   * reference.
   */
  async evaluate(rawInput: QaEvaluateInput): Promise<QaEvaluation> {
    const parsed = QaEvaluateInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new QaGateError("invalid_input", parsed.error.issues.map((i) => i.path.join(".") || "input").join(", "));
    }
    const input = parsed.data;
    const area = this.printAreaFor(input);
    const fingerprint = qaContentHash(input);
    const key = qaDecisionKey(input);

    const running = this.inFlight.get(key);
    if (running) {
      if (running.fingerprint !== fingerprint) throw this.fail(input, "idempotency_conflict");
      return structuredClone(await running.result);
    }
    const result = this.evaluateOnce(input, area, fingerprint);
    this.inFlight.set(key, { fingerprint, result });
    try {
      return await result;
    } finally {
      this.inFlight.delete(key);
    }
  }

  /**
   * The one question fulfilment asks, right before printing. Reads both rows and then the order from
   * the stores, and applies today's policy. Only "printable" may go to print, and only these exact
   * bytes. The answer can be out of date the moment it is given: it is not an authorization to print.
   */
  async disposition(request: QaDispositionRequest): Promise<QaDispositionAnswer> {
    const parsed = QaDispositionRequestSchema.safeParse(request);
    if (!parsed.success) throw new QaGateError("invalid_input", parsed.error.issues.map((i) => i.path.join(".") || "input").join(", "));
    const key = parsed.data;
    const decision = await this.persist(key, (options) => this.deps.decisions.find(key, options));
    if (!decision) return "not_evaluated";
    if (qaDecisionKey(decision) !== qaDecisionKey(key) || decision.assetKind !== key.assetKind) return "needs_reevaluation";
    const exception =
      decision.outcome === "exception"
        ? await this.persist(key, (options) => this.deps.exceptions.findByDecision(decision.decisionId, options))
        : null;
    if (!(await this.orderIsCurrent(key))) return "order_not_current"; // read last, so it is the freshest
    if (!this.approvedByThisSetup(decision) || !this.measuredAsConfigured(decision)) return "needs_reevaluation";
    return qaAssetDisposition(decision, exception, this.policy);
  }

  private async evaluateOnce(input: QaEvaluateInput, area: QaPrintArea | null, fingerprint: string): Promise<QaEvaluation> {
    const startedAt = performance.now();
    // First of all, so the photo of a deleted order is neither read nor sent to a model.
    if (!(await this.orderIsCurrent(input))) throw this.fail(input, "order_not_current");
    const stored = await this.persist(input, (options) => this.deps.decisions.find(input, options));
    if (stored) {
      const evaluation = await this.publish(input, stored, fingerprint, true);
      this.log(input, { event: "qa_decision_replayed", ...summary(evaluation) });
      return evaluation;
    }

    const { measurements, provenance } = await this.measure(input, area);
    const context = { measurements, ...provenance, configVersion: this.configVersion, decisionVersion: QA_DECISION_VERSION };
    const thresholds = this.config.thresholds[input.assetKind];
    const record: QaDecisionRecord = {
      decisionId: qaDecisionId(input),
      orderId: input.orderId,
      orderGeneration: input.orderGeneration,
      assetSha256: input.assetSha256,
      assetKind: input.assetKind,
      inputFingerprint: fingerprint,
      ...applyQaApprovalPolicy(decideQa(measurements, thresholds), context, this.policy),
      ...context,
      thresholds,
      decidedAt: this.now().toISOString(),
    };
    if (!(await this.orderIsCurrent(input))) throw this.fail(input, "order_not_current"); // it may have changed meanwhile
    const winner = await this.persist(input, (options) => this.deps.decisions.insertIfAbsent(record, options));
    const evaluation = await this.publish(input, winner, fingerprint, false);
    this.log(input, { event: "qa_decision", ...summary(evaluation), durationMs: Math.round(performance.now() - startedAt) });
    return evaluation;
  }

  /** The decision is stored first and queued second, so a crash in between heals on the next replay. */
  private async publish(input: QaEvaluateInput, decision: QaDecisionRecord, fingerprint: string, replayed: boolean): Promise<QaEvaluation> {
    if (decision.inputFingerprint !== fingerprint) throw this.fail(input, "idempotency_conflict");
    const trusted =
      isConsistentQaDecision(decision) &&
      qaDecisionKey(decision) === qaDecisionKey(input) &&
      this.approvedByThisSetup(decision) &&
      this.measuredAsConfigured(decision) &&
      (decision.outcome !== "auto_approve" || unmetQaApprovalConditions(decision, this.policy).length === 0);
    if (!trusted) return { outcome: "needs_reevaluation", reasonCodes: decision.reasonCodes, decision, replayed };
    if (decision.outcome === "exception") await this.persist(input, (options) => this.deps.exceptions.enqueue(decision, options));
    return { outcome: decision.outcome, reasonCodes: decision.reasonCodes, decision, replayed };
  }

  /**
   * A stored approval counts only while the gate still runs what made it: the same configuration, rules,
   * model adapter and QR verifier. Evidence for an older setup that was left in the policy does not
   * extend it. The model's own id and version come with each answer, so evidence alone covers those.
   */
  private approvedByThisSetup(decision: QaDecisionRecord): boolean {
    const { vision, qr } = this.deps;
    return (
      decision.outcome !== "auto_approve" ||
      (decision.configVersion === this.configVersion &&
        decision.decisionVersion === QA_DECISION_VERSION &&
        decision.visionAdapterId === vision?.adapterId &&
        decision.visionAdapterVersion === vision?.adapterVersion &&
        (decision.qrVerifierId === null || decision.qrVerifierId === qr?.verifier.verifierId))
    );
  }

  /**
   * A result means something only next to what it was measured against: the blur reference for a photo,
   * the print area for a composite. So nothing that was measured against other values is used again,
   * whatever the result was and whoever approved it. Both kinds need the exact value, because a person
   * can approve a row that contradicts itself. The row may not have been validated yet.
   */
  private measuredAsConfigured({ assetKind, measurements }: QaDecisionRecord): boolean {
    const composite = assetKind === "print_composite";
    if (measurements?.blurReferenceLongSidePx !== (composite ? null : this.config.blurReferenceLongSidePx)) return false;
    return !composite || qaChangedPrintSettings(measurements, this.config)?.length === 0;
  }

  /** Reserves memory for the largest allowed file before the first byte is read, then gives back what is not needed. */
  private async measure(input: QaEvaluateInput, area: QaPrintArea | null): Promise<Measured> {
    const limits = this.config.limits[input.assetKind];
    let lease;
    try {
      lease = await this.admission.acquire(reservationMb(limits), this.config.admissionWaitMs);
    } catch (error) {
      if (error instanceof QaBusyError) throw this.fail(input, "busy");
      throw error;
    }
    try {
      return await this.measureAdmitted(input, area, (mb) => lease.shrinkTo(mb));
    } finally {
      lease.release();
    }
  }

  private async measureAdmitted(input: QaEvaluateInput, area: QaPrintArea | null, needsOnly: (mb: number) => void): Promise<Measured> {
    const composite = input.assetKind === "print_composite" ? input : null;
    const geometry = composite && area ? qaPrintGeometry(area, composite.orientation) : null;
    const declared = composite?.criticalRegions.map((r) => r.box) ?? [];
    const qrBoxes = composite?.criticalRegions.filter((r) => r.kind === "qr").map((r) => r.box) ?? [];
    const measurements: QaMeasurements = {
      assetKind: input.assetKind,
      file: { format: null, byteLength: 0, widthPx: null, heightPx: null, exifOrientation: null, fault: null },
      print:
        composite && area
          ? {
              sku: composite.sku,
              printArea: composite.printArea,
              trimWidthIn: area.trimWidthIn,
              trimHeightIn: area.trimHeightIn,
              bleedIn: area.bleedIn,
              safeInsetIn: area.safeInsetIn,
              requiredDpi: area.requiredDpi,
              rejectBelowDpi: area.rejectBelowDpi,
              minQrModuleIn: area.minQrModuleIn,
              vendorVerified: area.vendorVerified,
            }
          : null,
      blurReferenceLongSidePx: composite ? null : this.config.blurReferenceLongSidePx,
      pixels: null,
      regions: null,
      vision: noVision("skipped"),
      picturesPerson: composite ? composite.personalized : true,
      expectedFaces: input.expectedFaces ?? null,
      qr: area ? { requiredCount: area.qrCodes, declaredCount: qrBoxes.length, suppliedCount: null, outcomes: [] } : null,
    };
    const provenance: Provenance = {
      visionAdapterId: null,
      visionAdapterVersion: null,
      visionModelId: null,
      visionModelVersion: null,
      qrVerifierId: null,
    };
    const measured = { measurements, provenance };
    const stop = (fault: QaReasonCode): Measured => {
      measurements.file.fault = fault;
      return measured;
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
    needsOnly(qaImageMemoryMb({ byteLength, pixels: header.widthPx * header.heightPx }));

    // The full raster lives only inside this slot. What follows holds the small plane and the QR crops.
    const decoded = await this.decodeSlots.run(async () => {
      const result = await decodeQaImage(bytes, header, {
        maxPixels: limits.maxPixels,
        maxDecodeMemoryMb: this.config.maxDecodeMemoryMb,
        decodeTimeoutMs: this.config.decodeTimeoutMs,
      });
      if (!result.ok) return result;
      // Cropped first: measuring flattens the raster onto white in place.
      const qrCrops = area && qrBoxes.length === area.qrCodes ? qrBoxes.map((box) => cropQrRegion(result.raster, box)) : [];
      return {
        ok: true as const,
        qrCrops,
        ...measureQaPixels(result.raster, { geometry, blurReferenceLongSidePx: this.config.blurReferenceLongSidePx }),
      };
    });
    needsOnly(Math.ceil((2 * byteLength) / 1e6) + RASTER_FREE_MB);
    if (!decoded.ok) return stop(decoded.fault);
    measurements.pixels = decoded.pixels;
    measurements.regions = measureQaRegions(decoded.blurPlane, { declared, faces: [] }, geometry);

    // A file that is rejected anyway is not worth a model call, nor a customer's face leaving us.
    const thresholds = this.config.thresholds[input.assetKind];
    if (qaRejectedByPixels(measurements, thresholds)) return measured;
    if (composite && area && geometry && measurements.qr) {
      const pixelsPerInch = Math.min(header.widthPx / geometry.fullWidthIn, header.heightPx / geometry.fullHeightIn);
      if (await this.checkQr(composite, area, measurements.qr, decoded.qrCrops, pixelsPerInch)) {
        provenance.qrVerifierId = this.deps.qr!.verifier.verifierId;
      }
      if (measurements.qr.outcomes.includes("mismatch")) return measured;
    }

    const { vision, model } = await this.askModel(input, header, bytes);
    measurements.vision = vision;
    if (!model) return measured;
    provenance.visionAdapterId = this.deps.vision!.adapterId;
    provenance.visionAdapterVersion = this.deps.vision!.adapterVersion;
    provenance.visionModelId = model.modelId;
    provenance.visionModelVersion = model.modelVersion;
    if (model.faces && input.expectedFaces) {
      const faces = model.faces.boxes.map((f) => unrotate(f.box, header));
      measurements.regions = measureQaRegions(decoded.blurPlane, { declared, faces }, geometry);
    }
    return measured;
  }

  /** Fills in the QR results. Returns whether the verifier ran. No payload leaves this method. */
  private async checkQr(
    input: Extract<QaEvaluateInput, { assetKind: "print_composite" }>,
    area: QaPrintArea,
    result: QaQrMeasurements,
    crops: readonly { image: QaRaster; scale: number }[],
    pixelsPerInch: number,
  ): Promise<boolean> {
    const qr = this.deps.qr;
    if (!qr || crops.length === 0) return false; // nothing to check, or already short of the required count
    const { orderId, orderGeneration, assetSha256, sku, printArea } = input;
    let payloads: readonly string[];
    try {
      payloads = await withQaDeadline(this.config.qrTimeoutMs, (signal) =>
        qr.payloads.expectedPayloads({ orderId, orderGeneration, assetSha256, sku, printArea }, { signal }),
      );
      if (!Array.isArray(payloads) || !payloads.every((p) => typeof p === "string" && p.length > 0)) throw new Error("unusable payloads");
    } catch {
      result.outcomes = crops.map(() => "error");
      return false;
    }
    result.suppliedCount = payloads.length;
    if (payloads.length !== crops.length) return false;

    const outcomes: QaQrOutcome[] = [];
    for (const [i, { image, scale }] of crops.entries()) {
      let outcome: QaQrOutcome = "error";
      try {
        const answer: unknown = await withQaDeadline(this.config.qrTimeoutMs, (signal) =>
          qr.verifier.verify(
            { image, pixelsPerInch: pixelsPerInch * scale, minModuleIn: area.minQrModuleIn, expectedPayload: payloads[i]! },
            { signal },
          ),
        );
        if (answer === "verified" || answer === "unreadable" || answer === "mismatch") outcome = answer;
      } catch {
        // The verifier's own error could quote the payload, so it is dropped.
      }
      outcomes.push(outcome);
    }
    result.outcomes = outcomes;
    return true;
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
      raw = await withQaDeadline(this.config.visionTimeoutMs, (signal) =>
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
      return { vision: noVision(error instanceof QaDeadlineError ? "timeout" : "error"), model: null };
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
    // Faces nobody asked for are not recorded: without an expectation there is nothing to judge.
    const asked = checks.includes("faces");
    const boxes = asked ? (result.faces?.boxes ?? []) : [];
    return {
      model: result,
      vision: {
        status: "ok",
        safetyVerdict: result.safety.verdict,
        safetyConfidence: result.safety.confidence,
        faceCount: asked ? boxes.length : null,
        faceConfidence: asked && result.faces ? Math.min(result.faces.confidence, ...boxes.map((b) => b.confidence)) : null,
        minFaceShortSideFraction: boxes.length
          ? Math.min(1, Math.min(...boxes.map(({ box }) => Math.min(box.width * uprightW, box.height * uprightH))) / shortSide)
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
      return await withQaDeadline(this.config.mediaReadTimeoutMs, async (signal) => {
        const source = await this.deps.media.open({ orderId, orderGeneration, assetKind, assetSha256 }, { signal });
        if (source.kind === "signed_url" && !this.isAllowedUrl(source.url)) throw new MediaOriginError();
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
    } catch (error) {
      throw this.fail(input, error instanceof MediaOriginError ? "media_origin_refused" : "media_unavailable");
    }
  }

  private isAllowedUrl(text: string): boolean {
    if (!URL.canParse(text)) return false;
    const url = new URL(text);
    return this.mediaOrigins.has(url.origin) && url.username === "" && url.password === "";
  }

  private printAreaFor(input: QaEvaluateInput): QaPrintArea | null {
    if (input.assetKind !== "print_composite") return null;
    const area = qaPrintAreaOf(this.config, input.sku, input.printArea);
    if (!area) throw new QaGateError("unknown_print_area");
    return area;
  }

  /** ACTIVE at exactly this generation. An answer that makes no sense counts as a failed read. */
  private async orderIsCurrent(ref: QaLogRef): Promise<boolean> {
    const order = await this.persist(ref, async (options) =>
      QaOrderStateSchema.nullable().parse(await this.deps.orderState.read(ref.orderId, options)),
    );
    return order?.state === "ACTIVE" && order.generation === ref.orderGeneration;
  }

  private async persist<T>(ref: QaLogRef, call: (options: QaStoreOptions) => Promise<T>): Promise<T> {
    try {
      return await withQaDeadline(this.config.persistenceTimeoutMs, (signal) => call({ signal }));
    } catch {
      throw this.fail(ref, "persistence_failed");
    }
  }

  private fail(ref: QaLogRef, failure: NonNullable<QaLogEvent["failure"]>): QaGateError {
    this.log(ref, { event: "qa_failure", failure });
    return new QaGateError(failure);
  }

  private log(ref: QaLogRef, event: Omit<QaLogEvent, keyof QaLogRef>): void {
    try {
      const { orderId, orderGeneration, assetKind, assetSha256 } = ref;
      this.deps.logger?.({ ...event, orderId, orderGeneration, ...(assetKind && { assetKind }), assetSha256 });
    } catch {
      // A broken log sink must not change or lose a decision.
    }
  }
}

type QaLogRef = Pick<QaLogEvent, "orderId" | "orderGeneration" | "assetKind" | "assetSha256">;

class MediaOriginError extends Error {}

const reservationMb = (limits: { maxBytes: number; maxPixels: number }): number =>
  qaImageMemoryMb({ byteLength: limits.maxBytes, pixels: limits.maxPixels });

function summary({ outcome, reasonCodes, decision }: QaEvaluation): Pick<QaLogEvent, "outcome" | "reasonCodes" | "configVersion"> {
  return { outcome, reasonCodes, configVersion: decision.configVersion };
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

/** The model sees the photo upright, while our pixels are as stored: map a face box back to them. */
function unrotate({ x, y, width, height }: QaBox, header: QaImageHeader): QaBox {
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
