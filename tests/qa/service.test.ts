import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QaAdmission } from "../../src/qa/admission.js";
import { isConsistentQaDecision } from "../../src/qa/approval.js";
import { evaluateQaCalibration, sweepEachQaThreshold, sweepQaThresholds, withQaThresholds, type QaCalibrationRecord } from "../../src/qa/calibration.js";
import { QA_DEFAULT_CONFIG, QaConfigSchema, qaConfigVersion, type QaConfig, type QaPrintArea } from "../../src/qa/config.js";
import { measureQaPixels } from "../../src/qa/measure.js";
import { qaMeasuredAsConfigured } from "../../src/qa/measured-against.js";
import { InMemoryExceptionQueue, InMemoryQaDecisionStore, InMemoryQaOrderState } from "../../src/qa/memory.js";
import type { MediaReadPort, QaLogEvent, QaMediaSource, QaOrderState, QaOrderStatePort, QrVerifier, VisionModelPort } from "../../src/qa/ports.js";
import { PixelQrVerifier } from "../../src/qa/qr.js";
import { decideQa } from "../../src/qa/rules.js";
import { QaGateError, QaGateService, fetchQaSignedUrl, type QaGateServiceDeps } from "../../src/qa/service.js";
import { FakeVisionModel, goodVisionResult } from "../../src/qa/testing.js";
import { qaMeasurementProblems, type QaDecisionRecord, type QaEvaluateInput, type QaOutcome } from "../../src/qa/types.js";
import type { QaRaster } from "../../src/qa/decode.js";
import { flat, mosaic, overlay, sha256, toJpeg, toPng, withExifOrientation, withQr } from "./images.js";
import { evidenceFor, testPolicy } from "./records.js";

const SKU = "GLOBAL-GRE-MOH-7X5-BLA";
/** Same rules at 40 dpi, so most tests decode a 290 x 210 image instead of a 2175 x 1575 one. */
const SMALL: QaConfig = QaConfigSchema.parse({
  ...QA_DEFAULT_CONFIG,
  label: "test-small",
  products: { [SKU]: { front: { ...QA_DEFAULT_CONFIG.products[SKU]!.front, requiredDpi: 40, rejectBelowDpi: 20, vendorVerified: true } } },
  thresholds: {
    print_composite: QA_DEFAULT_CONFIG.thresholds.print_composite,
    customer_image: { ...QA_DEFAULT_CONFIG.thresholds.customer_image, minShortSidePx: 200, rejectBelowShortSidePx: 100 },
  },
});
/** Only for tests that hang on purpose, so a slow machine cannot time out the others. */
const IMPATIENT: QaConfig = { ...SMALL, visionTimeoutMs: 40, mediaReadTimeoutMs: 40, persistenceTimeoutMs: 40 };
/** Made up. A payload is a key to a card, so the privacy tests look for it everywhere. */
const CARD_KEY = "TEST-CARD-KEY-0001";
const QR_AT = { x: 200, y: 120, module: 3 };
const withCode = withQr(mosaic(290, 210), CARD_KEY, QR_AT);
const good = toPng(withCode.image);
const QR_REGION = { kind: "qr" as const, box: withCode.box };
const TEXT_REGION = { kind: "text" as const, box: { x: 0.1, y: 0.7, width: 0.4, height: 0.15 } };
const FACE = { x: 0.35, y: 0.3, width: 0.25, height: 0.35 };

type Composite = Extract<QaEvaluateInput, { assetKind: "print_composite" }>;
type Photo = Extract<QaEvaluateInput, { assetKind: "customer_image" }>;
const composite = (bytes: Uint8Array, over: Partial<Composite> = {}): Composite => ({
  orderId: "ord-1",
  orderGeneration: 1,
  assetSha256: sha256(bytes),
  assetKind: "print_composite",
  sku: SKU,
  printArea: "front",
  orientation: "landscape",
  personalized: true,
  expectedFaces: { min: 1, max: 1 },
  criticalRegions: [TEXT_REGION, QR_REGION],
  ...over,
});
const photo = (bytes: Uint8Array, over: Partial<Photo> = {}): Photo => ({
  orderId: "ord-1",
  orderGeneration: 1,
  assetSha256: sha256(bytes),
  assetKind: "customer_image",
  expectedFaces: { min: 1, max: 1 },
  ...over,
});

async function* chunks(bytes: Uint8Array, size = 4096): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
}
class FakeMedia implements MediaReadPort {
  reads = 0;
  constructor(private readonly source: (signal: AbortSignal) => QaMediaSource | Promise<QaMediaSource>) {}
  async open(_ref: unknown, options: { signal: AbortSignal }): Promise<QaMediaSource> {
    this.reads++;
    return this.source(options.signal);
  }
}

const qrWith = (...payloads: string[]) => ({ payloads: { expectedPayloads: async () => payloads }, verifier: new PixelQrVerifier() });

function setup(bytes: Uint8Array, over: Partial<QaGateServiceDeps> = {}) {
  const logs: QaLogEvent[] = [];
  const media = new FakeMedia(() => ({ kind: "stream", stream: chunks(bytes) }));
  const vision = new FakeVisionModel();
  const decisions = new InMemoryQaDecisionStore();
  const exceptions = new InMemoryExceptionQueue();
  const orderState = new InMemoryQaOrderState();
  for (let i = 0; i < 10; i++) orderState.set(`ord-${i}`, { state: "ACTIVE", generation: 1 });
  const deps: QaGateServiceDeps = {
    media,
    mediaOrigins: ["https://media.invalid"],
    vision,
    qr: qrWith(CARD_KEY),
    decisions,
    exceptions,
    orderState,
    config: SMALL,
    approvalPolicy: testPolicy(over.config ?? SMALL),
    logger: (e) => void logs.push(e),
    ...over,
  };
  return { service: new QaGateService(deps), media, vision, decisions, exceptions, orderState, logs, deps };
}
const gateError = (code: string) => expect.objectContaining({ name: "QaGateError", code });
const never = () => new Promise<never>(() => {});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("evaluate", () => {
  it("auto-approves a clean composite with measured values, thresholds and config version", async () => {
    const { service, exceptions, vision } = setup(good);
    const { decision, ...evaluation } = await service.evaluate(composite(good));
    expect(evaluation).toEqual({ outcome: "auto_approve", reasonCodes: [], replayed: false });
    expect(decision).toMatchObject({
      outcome: "auto_approve",
      reasonCodes: [],
      thresholds: SMALL.thresholds.print_composite,
      configVersion: qaConfigVersion(SMALL),
      decisionVersion: 1,
      visionAdapterId: "fake-adapter",
      visionAdapterVersion: "test-1",
      visionModelId: "fake-vision",
      qrVerifierId: "qr-0.7.2-pixel-v1",
      measurements: { file: { format: "png", widthPx: 290, heightPx: 210 }, pixels: { effectiveDpi: 40 }, regions: { declaredCount: 2, faceCount: 1 }, qr: { requiredCount: 1, declaredCount: 1, suppliedCount: 1, outcomes: ["verified"] } },
    });
    expect(await exceptions.list()).toEqual([]);
    expect(vision.requests[0]!.checks).toEqual(["safety", "faces", "text_legibility", "trackability"]);
  });

  it("works at real print size with the shipped config, for PNG and JPEG", async () => {
    const { image, box } = withQr(mosaic(2175, 1575), CARD_KEY, { x: 1500, y: 900, module: 12 });
    const config = structuredClone(QA_DEFAULT_CONFIG);
    config.products[SKU]!.front!.vendorVerified = true;
    for (const bytes of [toPng(image), toJpeg(image)]) {
      const { service } = setup(bytes, { config });
      expect(await service.evaluate(composite(bytes, { criticalRegions: [TEXT_REGION, { kind: "qr", box }] }))).toMatchObject({ outcome: "auto_approve", reasonCodes: [] });
    }
  });

  it("asks a customer photo only about safety and faces", async () => {
    const bytes = toJpeg(mosaic(400, 300));
    const { service, vision } = setup(bytes);
    expect((await service.evaluate(photo(bytes))).outcome).toBe("auto_approve");
    expect(vision.requests[0]!.checks).toEqual(["safety", "faces"]);
  });

  it("finds faces in the stored pixels of a rotated photo", async () => {
    // Sharp only in the stored top right corner, which orientation 6 shows at the bottom right.
    const image = mosaic(400, 300);
    for (let i = 0; i < image.rgba.length; i += 4) {
      const p = i / 4;
      if (!(p % 400 >= 240 && Math.floor(p / 400) < 120)) image.rgba.set([120, 120, 120, 255], i);
    }
    const bytes = withExifOrientation(toJpeg(image), 6);
    const at = async (x: number, y: number) => {
      const faces = { confidence: 0.99, boxes: [{ box: { x, y, width: 0.3, height: 0.3 }, confidence: 0.99 }] };
      const { decision } = await setup(bytes, { vision: new FakeVisionModel(goodVisionResult({ faces })) }).service.evaluate(photo(bytes));
      return decision.measurements.regions!.minLaplacianVariance!;
    };
    expect(await at(0.65, 0.65)).toBeGreaterThan(100);
    expect(await at(0.05, 0.05)).toBeLessThan(5);
    expect(await at(0.05, 0.65)).toBeLessThan(5);
  });

  it("rejects blank art without sending it to the model", async () => {
    const blank = toPng(flat(290, 210, [255, 255, 255]));
    const { service, vision, exceptions } = setup(blank);
    expect(await service.evaluate(composite(blank))).toMatchObject({ outcome: "reject", decision: { measurements: { vision: { status: "skipped" }, qr: { outcomes: [] } } } });
    expect(vision.requests).toEqual([]);
    expect(await exceptions.list()).toEqual([]);
  });

  it("escalates bytes that do not match the expected SHA-256 and does not look further", async () => {
    const { service, vision, exceptions } = setup(good);
    const decision = await service.evaluate(composite(good, { assetSha256: "b".repeat(64) }));
    expect(decision).toMatchObject({ outcome: "exception", reasonCodes: ["asset_hash_mismatch"] });
    expect(vision.requests).toEqual([]);
    expect(await exceptions.list()).toHaveLength(1);
  });

  it("stops reading a stream at the byte limit", async () => {
    let sent = 0;
    let closed = false;
    async function* endless(): AsyncGenerator<Uint8Array> {
      try {
        for (;;) {
          sent += 1000;
          yield new Uint8Array(1000);
        }
      } finally {
        closed = true;
      }
    }
    const config = structuredClone(SMALL);
    config.limits.print_composite.maxBytes = 10_000;
    const { service } = setup(good, { config, media: new FakeMedia(() => ({ kind: "stream", stream: endless() })) });
    expect(await service.evaluate(composite(good))).toMatchObject({ outcome: "reject", reasonCodes: ["file_too_large"] });
    expect([sent, closed]).toEqual([11_000, true]);
  });

  it("accepts a file of exactly the byte limit", async () => {
    const config = structuredClone(SMALL);
    config.limits.print_composite.maxBytes = good.length;
    expect((await setup(good, { config }).service.evaluate(composite(good))).outcome).toBe("auto_approve");
    config.limits.print_composite.maxBytes = good.length - 1;
    expect((await setup(good, { config }).service.evaluate(composite(good))).reasonCodes).toEqual(["file_too_large"]);
  });

  it("refuses bad input by field name, without repeating the value", async () => {
    const { service, media } = setup(good);
    const error = await service.evaluate(composite(good, { orderId: "jane@example.com" })).catch((e: unknown) => e);
    expect(error).toEqual(gateError("invalid_input"));
    expect(String(error)).toContain("orderId");
    expect(String(error)).not.toContain("jane");
    await expect(service.evaluate(composite(good, { expectedFaces: undefined }))).rejects.toEqual(gateError("invalid_input"));
    for (const min of [0, undefined]) {
      const expectedFaces = min === undefined ? undefined : { min, max: 2 };
      await expect(service.evaluate(composite(good, { expectedFaces }))).rejects.toEqual(gateError("invalid_input"));
      await expect(service.evaluate({ ...photo(good), expectedFaces } as QaEvaluateInput)).rejects.toEqual(gateError("invalid_input"));
    }
    await expect(service.evaluate({ ...composite(good), qrReadabilityScore: 1 } as QaEvaluateInput)).rejects.toEqual(gateError("invalid_input"));
    for (const unknown of [{ sku: "constructor" }, { sku: "TEST-OTHER" }, { sku: "constructor", printArea: "name" }, { printArea: "constructor" }, { printArea: "back" }]) {
      await expect(service.evaluate(composite(good, unknown)), JSON.stringify(unknown)).rejects.toEqual(gateError("unknown_print_area"));
    }
    expect(media.reads).toBe(0);
  });
});

describe("vision model failures always reach a human", () => {
  const low = (over: Parameters<typeof goodVisionResult>[0]) => goodVisionResult(over);
  const faces = (list: number, face: number) => ({ confidence: list, boxes: [{ box: FACE, confidence: face }] });
  const cases: [string, VisionModelPort | null, string][] = [
    ["no model configured", null, "model_unavailable"],
    ["hangs and ignores the abort signal", new FakeVisionModel(never), "model_timeout"],
    ["rejects", new FakeVisionModel(async () => Promise.reject(new Error("boom"))), "model_error"],
    ["throws synchronously", { adapterId: "fake-adapter", adapterVersion: "test-1", analyze: () => { throw new Error("boom"); } }, "model_error"],
    ["returns nothing", new FakeVisionModel(() => undefined), "model_invalid_response"],
    ["returns NaN", new FakeVisionModel(low({ trackability: { score: Number.NaN, confidence: 1 } })), "model_invalid_response"],
    ["adds free text", new FakeVisionModel({ ...goodVisionResult(), caption: "a person" }), "model_invalid_response"],
    ["leaves out a requested check", new FakeVisionModel(low({ faces: undefined })), "model_invalid_response"],
    ["is unsure about safety", new FakeVisionModel(low({ safety: { verdict: "safe", confidence: 0.5 } })), "model_low_confidence"],
    ["is unsure whether it found every face", new FakeVisionModel(low({ faces: faces(0.5, 0.99) })), "model_low_confidence"],
    ["is unsure about one face", new FakeVisionModel(low({ faces: faces(0.99, 0.5) })), "model_low_confidence"],
    ["is unsure about text", new FakeVisionModel(low({ textLegibility: { score: 1, confidence: 0.2 } })), "model_low_confidence"],
    ["is unsure about tracking", new FakeVisionModel(low({ trackability: { score: 1, confidence: 0.2 } })), "model_low_confidence"],
  ];
  it.each(cases)("%s", async (_name, vision, code) => {
    const config = code === "model_timeout" ? IMPATIENT : SMALL;
    const { service, exceptions } = setup(good, { vision, config });
    const { decision } = await service.evaluate(composite(good));
    expect(decision).toMatchObject({ outcome: "exception", reasonCodes: [code] });
    const [row] = await exceptions.list();
    expect(row).toMatchObject({ decisionId: decision.decisionId, status: "open", decision: { reasonCodes: [code] } });
  });

  it("aborts the model call at the deadline", async () => {
    let aborted = false;
    const vision = new FakeVisionModel((_: unknown, signal: AbortSignal) => {
      signal.addEventListener("abort", () => (aborted = true));
      return never();
    });
    await setup(good, { vision, config: IMPATIENT }).service.evaluate(composite(good));
    expect(aborted).toBe(true);
  });
});

describe("a model that answers after its deadline", () => {
  it("cannot approve, even when it blocked the event loop so the timer never fired", async () => {
    const vision = new FakeVisionModel(() => {
      const end = performance.now() + 50;
      while (performance.now() < end); // synchronous work, as the port forbids
      return goodVisionResult();
    });
    const { service } = setup(good, { vision, config: { ...SMALL, visionTimeoutMs: 10 } });
    expect(await service.evaluate(composite(good))).toMatchObject({ outcome: "exception", reasonCodes: ["model_timeout"], decision: { visionModelId: null } });
  });
});

describe("QR codes", () => {
  const run = async (over: Partial<QaGateServiceDeps>, input: Partial<Composite> = {}, bytes = good) => {
    const context = setup(bytes, over);
    const evaluation = await context.service.evaluate(composite(bytes, input));
    return { ...context, evaluation, qr: evaluation.decision.measurements.qr! };
  };
  const answering = (verify: () => unknown): QaGateServiceDeps["qr"] => ({
    ...qrWith(CARD_KEY),
    verifier: { verifierId: "qr-0.7.2-pixel-v1", verify: async () => verify() } as unknown as QrVerifier,
  });

  it("a card without a working code never passes, whatever the caller declares", async () => {
    const plain = toPng(mosaic(290, 210));
    const absent = await run({}, {}, plain);
    expect(absent.evaluation).toMatchObject({ outcome: "exception", reasonCodes: ["qr_unreadable"] });
    for (const criticalRegions of [[], [TEXT_REGION]]) {
      const undeclared = await run({}, { criticalRegions }, plain);
      expect(undeclared.evaluation).toMatchObject({ outcome: "exception", reasonCodes: ["qr_count_mismatch"] });
      expect((await run({}, { criticalRegions })).evaluation.reasonCodes).toEqual(["qr_count_mismatch"]);
    }
  });

  it("a code for another card is rejected before the model sees the image", async () => {
    const wrong = toPng(withQr(mosaic(290, 210), "TEST-CARD-KEY-0002", QR_AT).image);
    const { evaluation, vision, exceptions } = await run({}, {}, wrong);
    expect(evaluation).toMatchObject({ outcome: "reject", reasonCodes: ["qr_mismatch"] });
    expect(vision.requests).toEqual([]);
    expect(await exceptions.list()).toEqual([]);
  });

  it.each([
    ["no verifier configured", null, "qr_unverified", []],
    ["the verifier throws", answering(() => { throw new Error(CARD_KEY); }), "qr_verifier_error", ["error"]],
    ["the verifier hangs", answering(never), "qr_verifier_error", ["error"]],
    ["the verifier returns something else", answering(() => true), "qr_verifier_error", ["error"]],
    ["the order has no payload", qrWith(), "qr_count_mismatch", []],
    ["the order has a payload too many", qrWith(CARD_KEY, CARD_KEY), "qr_count_mismatch", []],
    ["the payload is empty", qrWith(""), "qr_verifier_error", ["error"]],
    ["the payload lookup fails", { ...qrWith(), payloads: { expectedPayloads: () => Promise.reject(new Error("down")) } }, "qr_verifier_error", ["error"]],
    ["the payload lookup hangs", { ...qrWith(), payloads: { expectedPayloads: never } }, "qr_verifier_error", ["error"]],
  ] as const)("escalates when %s", async (_name, qr, code, outcomes) => {
    const result = await run({ qr, config: { ...SMALL, qrTimeoutMs: 100 } });
    expect(result.evaluation).toMatchObject({ outcome: "exception", reasonCodes: [code] });
    expect(result.qr.outcomes).toEqual(outcomes);
  });

  it("checks every code of a product that carries several, each against its own payload", async () => {
    const config = structuredClone(SMALL);
    config.products[SKU]!.front!.qrCodes = 2;
    const second = withQr(withCode.image, "TEST-CARD-KEY-0002", { x: 30, y: 30, module: 3 });
    const bytes = toPng(second.image);
    const criticalRegions = [QR_REGION, { kind: "qr" as const, box: second.box }];
    const outcome = async (qr: QaGateServiceDeps["qr"], regions = criticalRegions) => {
      const { evaluation, qr: result } = await run({ config, qr }, { criticalRegions: regions }, bytes);
      return [evaluation.outcome, evaluation.reasonCodes, result.outcomes];
    };
    expect(await outcome(qrWith(CARD_KEY, "TEST-CARD-KEY-0002"))).toEqual(["auto_approve", [], ["verified", "verified"]]);
    expect(await outcome(qrWith(CARD_KEY, "TEST-CARD-KEY-0003"))).toEqual(["reject", ["qr_mismatch"], ["verified", "mismatch"]]);
    expect(await outcome(qrWith("TEST-CARD-KEY-0002", CARD_KEY))).toEqual(["reject", ["qr_mismatch"], ["mismatch", "mismatch"]]);
    expect(await outcome(qrWith(CARD_KEY), [QR_REGION])).toEqual(["exception", ["qr_count_mismatch"], []]);
  });

  it("asks for the payloads of exactly this order and print area, and skips products without a code", async () => {
    const asked: unknown[] = [];
    const qr = { ...qrWith(), payloads: { expectedPayloads: async (ref: unknown) => (asked.push(ref), [CARD_KEY]) } };
    await run({ qr });
    expect(asked).toEqual([{ orderId: "ord-1", orderGeneration: 1, assetSha256: sha256(good), sku: SKU, printArea: "front" }]);
    const config = structuredClone(SMALL);
    config.products[SKU]!.front!.qrCodes = 0;
    expect((await run({ qr, config }, { criticalRegions: [TEXT_REGION] })).evaluation.outcome).toBe("auto_approve");
    expect(asked).toHaveLength(1);
  });

  it("tells the verifier the resolution of the crop it gets, not that of the file", async () => {
    // 200 dpi. With its margin the box covers all 1450 pixels, so the crop is averaged down by two.
    const bytes = toPng(mosaic(1450, 1050));
    const asked: number[] = [];
    const verifier = { verifierId: "qr-0.7.2-pixel-v1", verify: async ({ image, pixelsPerInch }: { image: QaRaster; pixelsPerInch: number }) => (asked.push(image.widthPx, pixelsPerInch), "verified" as const) };
    await run({ qr: { ...qrWith(CARD_KEY), verifier } }, { criticalRegions: [{ kind: "qr", box: { x: 0.1, y: 0.1, width: 0.8, height: 0.8 } }] }, bytes);
    expect(asked).toEqual([725, 100]);
  });

  it("stores and logs the result only, never the payload or a hash of it", async () => {
    const wrong = toPng(withQr(mosaic(290, 210), "TEST-CARD-KEY-0002", QR_AT).image);
    for (const [bytes, qr] of [[good, qrWith(CARD_KEY)], [wrong, qrWith(CARD_KEY)], [good, answering(() => { throw new Error(CARD_KEY); })]] as const) {
      const { evaluation, logs, exceptions } = await run({ qr }, {}, bytes);
      const everything = JSON.stringify([evaluation, logs, await exceptions.list()]);
      for (const key of [CARD_KEY, "TEST-CARD-KEY-0002"]) {
        expect(everything).not.toContain(key);
        for (const algorithm of ["sha256", "sha1", "md5"]) expect(everything).not.toContain(createHash(algorithm).update(key).digest("hex").slice(0, 12));
      }
    }
  });
});

describe("a blank critical region", () => {
  it.each(["face", "text", "qr", "logo"] as const)("is noticed for a %s box, with and without blank surroundings", async (kind) => {
    const box = { x: 100 / 290, y: 40 / 210, width: 40 / 290, height: 40 / 210 };
    for (const padding of [0, 2]) {
      const inside = (x: number, y: number) => x >= 100 - padding && x < 140 + padding && y >= 40 - padding && y < 80 + padding;
      const image: QaRaster = overlay(withCode.image, inside, [255, 255, 255, 255]);
      const bytes = toPng(image);
      const criticalRegions = kind === "qr" ? [{ kind, box }] : [{ kind, box }, QR_REGION];
      const { outcome, reasonCodes, decision } = await setup(bytes).service.evaluate(composite(bytes, { criticalRegions }));
      expect(outcome).toBe("exception");
      expect(reasonCodes).toEqual(kind === "qr" ? ["qr_unreadable", "region_blurry"] : ["region_blurry"]);
      expect(decision.measurements.regions!.minLaplacianVariance).toBe(0);
    }
  });

  it("escalates a region that is too small to judge", async () => {
    const tiny = { kind: "logo" as const, box: { x: 0.3, y: 0.3, width: 0.03, height: 0.03 } };
    expect((await setup(good).service.evaluate(composite(good, { criticalRegions: [tiny, QR_REGION] }))).reasonCodes).toEqual(["measurement_missing"]);
  });
});

describe("memory admission", () => {
  /** One of these images reserves 69 MB before it is read, 65 MB while it decodes and 49 MB after. */
  const tight = structuredClone(SMALL);
  tight.limits.print_composite = { maxBytes: 200_000, maxPixels: 100_000 };
  tight.limits.customer_image = { maxBytes: 200_000, maxPixels: 100_000 };

  function tracked(admission: QaAdmission, config: QaConfig, open: () => Promise<void> = async () => {}) {
    const seen = { active: 0, peak: 0, opened: 0 };
    const media = new FakeMedia(async () => {
      seen.opened++;
      seen.active++;
      seen.peak = Math.max(seen.peak, seen.active);
      expect(admission.reservedMb).toBeLessThanOrEqual(admission.budgetMb);
      await open();
      return { kind: "stream", stream: chunks(good) };
    });
    const vision = new FakeVisionModel(() => {
      seen.active--;
      return goodVisionResult();
    });
    const service = () => setup(good, { admission, config, media, vision, approvalPolicy: testPolicy(config) }).service;
    return { seen, service };
  }

  it("bounds several services in one process together, before any image is opened", async () => {
    const admission = new QaAdmission({ budgetMb: 140, maxQueued: 32 });
    const { seen, service } = tracked(admission, tight, () => new Promise((resolve) => setTimeout(resolve, 5)));
    const services = [service(), service(), service()];
    const orders = Array.from({ length: 9 }, (_, i) => services[i % 3]!.evaluate(composite(good, { orderId: `ord-${i}` })));
    expect((await Promise.all(orders)).map((e) => e.outcome)).toEqual(Array(9).fill("auto_approve"));
    expect(seen).toMatchObject({ peak: 2, opened: 9 });
    expect(admission.reservedMb).toBe(0);
  });

  it("answers busy, without reading or storing anything, when the queue is full or the wait is too long", async () => {
    let finish = () => {};
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const admission = new QaAdmission({ budgetMb: 70, maxQueued: 1 });
    const { seen, service } = tracked(admission, { ...tight, admissionWaitMs: 50 }, () => gate);
    const one = service();
    const first = one.evaluate(composite(good, { orderId: "ord-1" }));
    const waiting = one.evaluate(composite(good, { orderId: "ord-2" }));
    const busy = expect.objectContaining({ code: "busy", retryable: true });
    await vi.waitFor(() => expect(seen.opened).toBe(1));
    await expect(service().evaluate(composite(good, { orderId: "ord-3" }))).rejects.toEqual(busy);
    await expect(waiting).rejects.toEqual(busy);
    expect(seen.opened).toBe(1);
    finish();
    expect((await first).outcome).toBe("auto_approve");
    expect((await one.evaluate(composite(good, { orderId: "ord-2" }))).outcome).toBe("auto_approve");
  });

  it("gives the memory back after every kind of failure", async () => {
    const admission = new QaAdmission({ budgetMb: 140, maxQueued: 0 });
    const broken = good.slice(0, 500);
    for (const [bytes, over] of [
      [good, { media: new FakeMedia(() => { throw new Error("down"); }) }],
      [broken, {}],
      [good, { vision: new FakeVisionModel(() => { throw new Error("boom"); }) }],
    ] as const) {
      await setup(bytes, { admission, config: tight, ...over }).service.evaluate(composite(bytes)).catch(() => {});
      expect(admission.reservedMb).toBe(0);
    }
  });

  it("replays need no memory, and a budget too small for one image fails at start-up", async () => {
    const admission = new QaAdmission({ budgetMb: 70, maxQueued: 0 });
    const { service } = setup(good, { admission, config: tight });
    await service.evaluate(composite(good));
    const hold = await admission.acquire(70, 1);
    expect((await service.evaluate(composite(good))).replayed).toBe(true);
    hold.release();
    expect(() => setup(good, { admission: new QaAdmission({ budgetMb: 68, maxQueued: 0 }), config: tight })).toThrow(RangeError);
  });
});

describe("stores that hang", () => {
  const hung = async (over: Partial<QaGateServiceDeps>) => {
    const { service } = setup(good, { config: IMPATIENT, ...over });
    const both = await Promise.allSettled([service.evaluate(composite(good)), service.evaluate(composite(good))]);
    for (const result of both) expect(result).toMatchObject({ status: "rejected", reason: { code: "persistence_failed", retryable: true } });
    return service;
  };

  it.each(["find", "insertIfAbsent", "enqueue"] as const)("%s: every caller gets an error in time and the call is aborted", async (method) => {
    const decisions = new InMemoryQaDecisionStore();
    const exceptions = new InMemoryExceptionQueue();
    let aborted = false;
    const hang = (_: unknown, options?: { signal?: AbortSignal }) => {
      options!.signal!.addEventListener("abort", () => (aborted = true));
      return never();
    };
    const target = method === "enqueue" ? exceptions : decisions;
    const spy = vi.spyOn(target, method as never).mockImplementation(hang as never);
    // An exception, so that all three calls are made. No limit here is tight except the stores'.
    const service = await hung({ decisions, exceptions, vision: null, config: { ...SMALL, persistenceTimeoutMs: 40 } });
    expect(aborted).toBe(true);
    spy.mockRestore();
    const retry = await service.evaluate(composite(good));
    expect(retry).toMatchObject({ outcome: "exception", reasonCodes: ["model_unavailable"], replayed: method === "enqueue" });
    expect(await exceptions.list()).toHaveLength(1);
  });

  it("a write that lands after its timeout is found by the retry and not repeated", async () => {
    const decisions = new InMemoryQaDecisionStore();
    const insert = decisions.insertIfAbsent.bind(decisions);
    vi.spyOn(decisions, "insertIfAbsent").mockImplementationOnce(async (record) => {
      await insert(record);
      return never();
    });
    const service = await hung({ decisions, config: { ...SMALL, persistenceTimeoutMs: 40 } });
    expect(await service.evaluate(composite(good))).toMatchObject({ outcome: "auto_approve", replayed: true });
  });

  it("disposition() is bounded as well", async () => {
    const { service, decisions } = setup(good, { config: IMPATIENT });
    vi.spyOn(decisions, "find").mockImplementation(never);
    await expect(service.disposition({ orderId: "ord-1", orderGeneration: 1, assetSha256: sha256(good), assetKind: "print_composite" })).rejects.toEqual(gateError("persistence_failed"));
  });
});

describe("approval policy", () => {
  const KEY = { orderId: "ord-1", orderGeneration: 1, assetSha256: sha256(good), assetKind: "print_composite" as const };
  const approvedBy = async (service: QaGateService, exceptions: InMemoryExceptionQueue) => {
    const [row] = await exceptions.list();
    await exceptions.claim(row!.exceptionId, "rev-1");
    await exceptions.resolve(row!.exceptionId, "rev-1", "approve");
    return service.disposition(KEY);
  };

  it("is off by default: a perfect card goes to a person, who can release it", async () => {
    const { service, exceptions, logs } = setup(good, { approvalPolicy: undefined });
    expect(await service.disposition(KEY)).toBe("not_evaluated");
    expect(await service.evaluate(composite(good))).toMatchObject({ outcome: "exception", reasonCodes: ["approval_not_qualified"] });
    expect(logs.at(-1)).toMatchObject({ outcome: "exception", reasonCodes: ["approval_not_qualified"] });
    expect(await service.disposition(KEY)).toBe("awaiting_review");
    expect(await approvedBy(service, exceptions)).toBe("printable");
  });

  it("still rejects what is unusable", async () => {
    const blank = toPng(flat(290, 210, [255, 255, 255]));
    expect((await setup(blank, { approvalPolicy: undefined }).service.evaluate(composite(blank))).outcome).toBe("reject");
  });

  it("blocks a provisional print template", async () => {
    const config = structuredClone(SMALL);
    config.products[SKU]!.front!.vendorVerified = false;
    const { decision } = await setup(good, { config }).service.evaluate(composite(good));
    expect(decision).toMatchObject({ outcome: "exception", reasonCodes: ["approval_not_qualified"], findings: [{ field: "approval.printTemplate" }] });
  });

  it("does not print, or report as approved, an approval that the policy no longer covers", async () => {
    const { service, deps, decisions, logs } = setup(good);
    const first = await service.evaluate(composite(good));
    expect(first.outcome).toBe("auto_approve");
    expect(await service.disposition(KEY)).toBe("printable");

    const stricter = structuredClone(SMALL);
    stricter.thresholds.print_composite.minLaplacianVariance = 1e6;
    for (const over of [{ approvalPolicy: undefined }, { config: stricter, approvalPolicy: testPolicy(stricter), vision: null }]) {
      const later = new QaGateService({ ...deps, ...over });
      expect(await later.disposition(KEY)).toBe("needs_reevaluation");
      expect(await later.evaluate(composite(good))).toMatchObject({ outcome: "needs_reevaluation", replayed: true, decision: first.decision });
      expect(logs.at(-1)).toMatchObject({ event: "qa_decision_replayed", outcome: "needs_reevaluation" });
    }
    expect(await decisions.find(KEY)).toEqual(first.decision); // history is kept as it was

    // The way out: render the file again. Other bytes are another asset and are judged from scratch.
    const again = toJpeg(withCode.image);
    const media = new FakeMedia(() => ({ kind: "stream", stream: chunks(again) }));
    const later = new QaGateService({ ...deps, media, config: stricter, approvalPolicy: testPolicy(stricter) });
    expect(await later.evaluate(composite(again))).toMatchObject({ outcome: "exception", replayed: false });
  });

  it("does not trust a stored approval that contradicts itself", async () => {
    const { service, decisions } = setup(good);
    await service.evaluate(composite(good));
    const row = (await decisions.find(KEY))!;
    for (const damage of [
      (r: typeof row) => (r.measurements.pixels = null),
      (r: typeof row) => (r.measurements.pixels!.effectiveDpi = 10),
      (r: typeof row) => (r.measurements.qr!.outcomes = ["unreadable"]),
      (r: typeof row) => (r.decisionVersion = 99),
      (r: typeof row) => (r.configVersion = "unknown"),
      (r: typeof row) => (r.assetSha256 = "b".repeat(64)),
      (r: typeof row) => (r.visionModelVersion = "test-2"),
      (r: typeof row) => (r.thresholds.minSafeMarginIn = -1),
      (r: typeof row) => (r.thresholds.rejectBelowShortSidePx = r.thresholds.minShortSidePx + 1),
      (r: typeof row) => (r.visionModelId = null),
      (r: typeof row) => (r.qrVerifierId = "another"),
      (r: typeof row) => (r.qrVerifierId = null),
    ]) {
      const damaged = structuredClone(row);
      damage(damaged);
      vi.spyOn(decisions, "find").mockResolvedValue(damaged);
      expect(await service.disposition(KEY)).toBe("needs_reevaluation");
      expect((await service.evaluate(composite(good))).outcome).toBe("needs_reevaluation");
    }
  });

  it("counts a stored approval only while the setup that made it is running, whatever evidence is left", async () => {
    const { service, deps, decisions } = setup(good);
    const { decision } = await service.evaluate(composite(good));
    const edited = structuredClone(SMALL);
    edited.label = "test-2";
    const model = (adapterId: string, adapterVersion: string) => ({ adapterId, adapterVersion, analyze: async () => goodVisionResult() });
    const again: [boolean, Partial<QaGateServiceDeps>][] = [
      [true, { vision: model("fake-adapter", "test-1") }],
      [false, { vision: model("fake-adapter", "test-2") }],
      [false, { vision: model("other-adapter", "test-1") }],
      [false, { vision: null }],
      [false, { qr: { ...deps.qr!, verifier: { verifierId: "other", verify: async () => "verified" } } }],
      [false, { qr: null }],
      [false, { config: edited, approvalPolicy: testPolicy(SMALL, edited) }],
    ];
    for (const [counts, over] of again) {
      const later = new QaGateService({ ...deps, ...over });
      expect(await later.disposition(KEY)).toBe(counts ? "printable" : "needs_reevaluation");
      expect((await later.evaluate(composite(good))).outcome).toBe(counts ? "auto_approve" : "needs_reevaluation");
    }
    // Rules of another version cannot be worked out again, so evidence for them does not help either.
    vi.spyOn(decisions, "find").mockResolvedValue({ ...decision, decisionVersion: 2 });
    const approvalPolicy = { enabled: true, evidence: [evidenceFor(SMALL, "print_composite", { decisionVersion: 2 })] };
    const later = new QaGateService({ ...deps, approvalPolicy });
    expect(await later.disposition(KEY)).toBe("needs_reevaluation");
    expect((await later.evaluate(composite(good))).outcome).toBe("needs_reevaluation");
  });

  it("does not take a valid row that belongs to another order", async () => {
    const { service, decisions } = setup(good);
    const { decision: own } = await service.evaluate(composite(good));
    const { decision: foreign } = await service.evaluate(composite(good, { orderId: "ord-2" }));
    expect(foreign.outcome).toBe("auto_approve");
    vi.spyOn(decisions, "find").mockResolvedValue({ ...foreign, inputFingerprint: own.inputFingerprint });
    expect(await service.disposition(KEY)).toBe("needs_reevaluation");
    expect(await service.evaluate(composite(good))).toMatchObject({ outcome: "needs_reevaluation", replayed: true });
  });

  it("cannot be switched on without evidence, and evidence for photos does not release a composite", async () => {
    for (const evidence of [[], [evidenceFor(SMALL, "print_composite", { badProofs: 0 })]]) {
      expect(() => setup(good, { approvalPolicy: { enabled: true, evidence } })).toThrow("evidence");
    }
    const approvalPolicy = { enabled: true, evidence: [evidenceFor(SMALL, "customer_image")] };
    const { service } = setup(good, { approvalPolicy });
    expect(await service.evaluate(composite(good))).toMatchObject({
      outcome: "exception",
      reasonCodes: ["approval_not_qualified"],
      decision: { findings: [{ field: "approval.evidence" }] },
    });
    expect((await setup(good, { approvalPolicy }).service.evaluate(photo(good))).outcome).toBe("auto_approve");
    const composites = { enabled: true, evidence: [evidenceFor(SMALL, "print_composite")] };
    expect((await setup(good, { approvalPolicy: composites }).service.evaluate(photo(good))).reasonCodes).toEqual(["approval_not_qualified"]);
  });

  it("answers only for the asset kind that was asked about", async () => {
    const asPhoto = { ...KEY, assetKind: "customer_image" as const };
    const one = setup(good);
    await one.service.evaluate(photo(good));
    expect(await one.service.disposition(asPhoto)).toBe("printable");
    expect(await one.service.disposition(KEY)).toBe("needs_reevaluation");
    const other = setup(good, { approvalPolicy: undefined });
    await other.service.evaluate(composite(good));
    expect(await approvedBy(other.service, other.exceptions)).toBe("printable");
    expect(await other.service.disposition(asPhoto)).toBe("needs_reevaluation");
  });

  it("refuses a request with a missing or an unknown field instead of ignoring it", async () => {
    const { service } = setup(good);
    await service.evaluate(composite(good));
    const { assetKind: _, ...withoutKind } = KEY;
    for (const bad of [withoutKind, { ...KEY, assetKind: "poster" }, { ...KEY, printArea: "back" }, { ...KEY, orderGeneration: "1" }]) {
      await expect(service.disposition(bad as typeof KEY)).rejects.toEqual(gateError("invalid_input"));
    }
  });

  it("refuses bad keys, and adapters without a usable name", async () => {
    await expect(setup(good).service.disposition({ ...KEY, orderId: "jane@example.com" })).rejects.toEqual(gateError("invalid_input"));
    const nameless = Object.assign(new FakeVisionModel(), { adapterId: "" });
    expect(() => setup(good, { vision: nameless })).toThrow();
  });
});

describe("order state", () => {
  const KEY = { orderId: "ord-1", orderGeneration: 1, assetSha256: sha256(good), assetKind: "print_composite" as const };
  const notCurrent = expect.objectContaining({ code: "order_not_current", retryable: false });
  const states: [string, QaOrderState | null][] = [
    ["deleting", { state: "DELETING", generation: 2 }],
    ["deleting, generation not raised yet", { state: "DELETING", generation: 1 }],
    ["deleted", { state: "DELETED", generation: 1 }],
    ["at a later generation", { state: "ACTIVE", generation: 2 }],
    ["unknown", null],
  ];
  const fixed = (order: unknown): QaOrderStatePort => ({ read: async () => order as QaOrderState | null });

  it.each(states)("%s: nothing is read, sent to a model, stored or queued", async (_name, order) => {
    const { service, media, vision, decisions, exceptions, logs } = setup(good, { orderState: fixed(order) });
    await expect(service.evaluate(composite(good))).rejects.toEqual(notCurrent);
    expect([media.reads, vision.requests.length]).toEqual([0, 0]);
    expect(await decisions.find(KEY)).toBeNull();
    expect(await exceptions.list()).toEqual([]);
    expect(logs).toMatchObject([{ event: "qa_failure", failure: "order_not_current" }]);
  });

  it.each(states)("%s: neither the gate's approval nor a person's still prints", async (_name, order) => {
    const byGate = setup(good);
    await byGate.service.evaluate(composite(good));
    const byPerson = setup(good, { approvalPolicy: undefined });
    await byPerson.service.evaluate(composite(good));
    const [row] = await byPerson.exceptions.list();
    await byPerson.exceptions.claim(row!.exceptionId, "rev-1");
    await byPerson.exceptions.resolve(row!.exceptionId, "rev-1", "approve");
    for (const { service, deps } of [byGate, byPerson]) {
      expect(await service.disposition(KEY)).toBe("printable");
      const later = new QaGateService({ ...deps, orderState: fixed(order) });
      expect(await later.disposition(KEY)).toBe("order_not_current");
      await expect(later.evaluate(composite(good))).rejects.toEqual(notCurrent); // a replay does not report it either
    }
  });

  it("an order that starts deleting while the model works gets no decision", async () => {
    for (const approve of [true, false]) {
      const orderState = new InMemoryQaOrderState();
      orderState.set("ord-1", { state: "ACTIVE", generation: 1 });
      const vision = new FakeVisionModel(() => {
        orderState.set("ord-1", { state: "DELETING", generation: 2 });
        return goodVisionResult();
      });
      const { service, decisions, exceptions } = setup(good, { orderState, vision, ...(!approve && { approvalPolicy: undefined }) });
      await expect(service.evaluate(composite(good))).rejects.toEqual(notCurrent);
      expect(vision.requests).toHaveLength(1);
      expect(await decisions.find(KEY)).toBeNull();
      expect(await exceptions.list()).toEqual([]);
      expect(await service.disposition(KEY)).toBe("not_evaluated");
    }
  });

  it("disposition() reads the order after the rows, so a deletion in between is seen", async () => {
    const { service, decisions, exceptions, orderState } = setup(good, { approvalPolicy: undefined });
    await service.evaluate(composite(good));
    const [row] = await exceptions.list();
    await exceptions.claim(row!.exceptionId, "rev-1");
    const resolved = await exceptions.resolve(row!.exceptionId, "rev-1", "approve");
    expect(await decisions.find(KEY)).not.toBeNull();
    vi.spyOn(exceptions, "findByDecision").mockImplementation(async () => {
      orderState.set("ord-1", { state: "DELETING", generation: 2 });
      return resolved;
    });
    expect(await service.disposition(KEY)).toBe("order_not_current");
  });

  it("an order state that fails, hangs or makes no sense stops everything and can be retried", async () => {
    const { service, deps } = setup(good, { config: IMPATIENT });
    await service.evaluate(composite(good));
    const failing: QaOrderStatePort[] = [
      { read: () => Promise.reject(new Error("down")) }, { read: () => never() }, fixed(undefined), fixed("ACTIVE"),
      fixed({ state: "active", generation: 1 }), fixed({ state: "ACTIVE" }), fixed({ state: "ACTIVE", generation: 1, deletedAt: "x" }),
    ];
    const failed = expect.objectContaining({ code: "persistence_failed", retryable: true });
    for (const orderState of failing) {
      const later = new QaGateService({ ...deps, orderState });
      await expect(later.disposition(KEY)).rejects.toEqual(failed);
      await expect(later.evaluate(composite(good))).rejects.toEqual(failed);
    }
  });
});

describe("idempotency", () => {
  it("decides once per order, generation and SHA-256", async () => {
    const { service, media, vision, deps } = setup(good);
    const first = await service.evaluate(composite(good));
    expect(await service.evaluate(composite(good))).toEqual({ ...first, replayed: true });
    expect([media.reads, vision.requests.length]).toEqual([1, 1]);

    // A later deploy with other thresholds still returns the decision that was made, as it was made.
    const stricter = structuredClone(SMALL);
    stricter.thresholds.print_composite.minLaplacianVariance = 1e9;
    const later = new QaGateService({ ...deps, config: stricter, approvalPolicy: testPolicy(SMALL, stricter) });
    // The row stays as it was, but an approval by another configuration does not count any more.
    expect(await later.evaluate(composite(good))).toEqual({ ...first, outcome: "needs_reevaluation", replayed: true });
    expect((await later.evaluate(composite(good, { orderId: "ord-2" }))).reasonCodes).toEqual(["image_blurry"]);
  });

  it("shares one evaluation between simultaneous calls", async () => {
    const { service, media, exceptions } = setup(good, { vision: null });
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => service.evaluate(composite(good))));
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    expect(media.reads).toBe(1);
    expect(await exceptions.list()).toHaveLength(1);
  });

  it("lets the first writer win between two workers", async () => {
    const one = setup(good);
    const other = new QaGateService({ ...one.deps, vision: null });
    const [a, b] = await Promise.all([one.service.evaluate(composite(good)), other.evaluate(composite(good))]);
    expect(b!.decision).toEqual(a!.decision);
    expect(await one.exceptions.list()).toHaveLength(a!.decision.outcome === "exception" ? 1 : 0);
  });

  it("will not reuse a customer-photo decision to approve the same bytes as a composite", async () => {
    const { service } = setup(good);
    expect((await service.evaluate(photo(good))).outcome).toBe("auto_approve");
    await expect(service.evaluate(composite(good))).rejects.toEqual(gateError("idempotency_conflict"));
    const fresh = setup(good).service;
    const [, conflict] = await Promise.allSettled([fresh.evaluate(photo(good)), fresh.evaluate(composite(good))]);
    expect(conflict).toMatchObject({ status: "rejected", reason: { code: "idempotency_conflict" } });
  });

  it("puts a stored exception in the queue on retry if queueing failed the first time", async () => {
    const { service, exceptions, vision } = setup(good, { vision: null });
    vi.spyOn(exceptions, "enqueue").mockRejectedValueOnce(new Error("database down"));
    await expect(service.evaluate(composite(good))).rejects.toEqual(expect.objectContaining({ code: "persistence_failed", retryable: true }));
    expect(await exceptions.list()).toHaveLength(0);
    expect((await service.evaluate(composite(good))).outcome).toBe("exception");
    expect(await exceptions.list()).toHaveLength(1);
    expect(vision.requests).toEqual([]);
  });
});

describe("media reads", () => {
  it("decides nothing when storage is down or hangs, so the job can retry", async () => {
    let healthy = false;
    const media = new FakeMedia(() => {
      if (!healthy) throw new Error("storage down");
      return { kind: "stream", stream: chunks(good) };
    });
    const { service, exceptions } = setup(good, { media });
    await expect(service.evaluate(composite(good))).rejects.toEqual(expect.objectContaining({ code: "media_unavailable", retryable: true }));
    expect(await exceptions.list()).toEqual([]);
    healthy = true;
    expect((await service.evaluate(composite(good))).outcome).toBe("auto_approve");
    await expect(setup(good, { media: new FakeMedia(never), config: IMPATIENT }).service.evaluate(composite(good))).rejects.toEqual(gateError("media_unavailable"));
  });

  it("reads through a signed URL, https only and without redirects", async () => {
    const calls: [string, RequestInit][] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push([url, init]);
      return url.includes("missing") ? new Response("gone", { status: 404 }) : new Response(Buffer.from(good));
    });
    const via = (url: string) =>
      setup(good, { media: new FakeMedia(() => ({ kind: "signed_url", url })) }).service.evaluate(composite(good));
    expect((await via("https://media.invalid/a?sig=x")).outcome).toBe("auto_approve");
    expect(calls[0]![1]).toMatchObject({ redirect: "error" });
    await expect(via("https://media.invalid/missing?sig=x")).rejects.toEqual(gateError("media_unavailable"));
    expect(calls).toHaveLength(2);
  });

  it("follows a signed URL only to the configured storage origins, whichever fetcher is used", async () => {
    const fetched: string[] = [];
    const fetchSignedUrl = async (url: string) => (fetched.push(url), chunks(good));
    const run = (url: string, mediaOrigins = ["https://media.invalid"]) => {
      const context = setup(good, { fetchSignedUrl, mediaOrigins, media: new FakeMedia(() => ({ kind: "signed_url", url })) });
      return context.service.evaluate(composite(good)).then((e) => e.outcome, (e: unknown) => e);
    };
    for (const url of [
      "https://elsewhere.invalid/a", "https://media.invalid.elsewhere.invalid/a", "https://sub.media.invalid/a", "https://media.invalid:8443/a",
      "http://media.invalid/a", "https://user@media.invalid/a", "https://user:pass@media.invalid/a", "https://media.invalid@elsewhere.invalid/a", "file:///etc/hosts", "nonsense",
    ]) {
      expect(await run(url), url).toEqual(expect.objectContaining({ code: "media_origin_refused", retryable: false }));
    }
    expect(await run("https://media.invalid/a", [])).toEqual(gateError("media_origin_refused"));
    expect(fetched).toEqual([]);
    expect(await run("https://MEDIA.invalid:443/a?sig=x")).toBe("auto_approve");
    for (const origin of ["http://media.invalid", "https://media.invalid/", "https://media.invalid/path", "media.invalid", "*"]) {
      expect(() => setup(good, { mediaOrigins: [origin] }), origin).toThrow(TypeError);
    }
  });
});

describe("privacy", () => {
  const URL_WITH_QUERY = "https://media.invalid/ord-1.png?X-Test-Signature=not-a-real-signature";

  /** Query strings, image signatures, base64 of an image, long base64 or hex runs, and byte arrays. */
  function leaks(text: string): string[] {
    const withoutHash = text.replace(/"assetSha256":"[0-9a-f]{64}"/g, "");
    const patterns = [/https?:/i, /\?[\w-]+=/, /signature/i, /data:image/i, /iVBORw0KGgo|\/9j\//, /\u0089PNG|JFIF/, /[A-Za-z0-9+/]{65,}/, /(\d{1,3},){16,}/, /"type":"Buffer"/];
    return patterns.filter((p) => p.test(withoutHash)).map(String);
  }

  it("the detector itself notices URLs and image data", () => {
    const base64 = Buffer.from(good).toString("base64");
    for (const bad of [URL_WITH_QUERY, "a?sig=1", base64, JSON.stringify(good.slice(0, 40)), JSON.stringify(Buffer.from(good)), Buffer.from(good).toString("latin1")]) {
      expect(leaks(bad.replace(/"\d+":/g, ""))).not.toEqual([]);
    }
  });

  it("no log line, console output, error, decision or queue row holds a URL or image data", async () => {
    const output: string[] = [];
    for (const stream of [process.stdout, process.stderr]) {
      vi.spyOn(stream, "write").mockImplementation((chunk) => (output.push(String(chunk)), true));
    }
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => void output.push(args.map(String).join(" ")));
    }
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("down")) throw new Error(`connect failed: ${url}`);
      return new Response(Buffer.from(good));
    });
    const leakyError = () => Promise.reject(new Error(`failed on ${URL_WITH_QUERY} ${Buffer.from(good).toString("base64")}`));
    const signed = (url: string) => new FakeMedia(() => ({ kind: "signed_url", url }));
    const corrupt = good.slice();
    corrupt[60]! ^= 0xff;
    const runs: [Uint8Array, Partial<QaGateServiceDeps>, Partial<Composite>?][] = [
      [good, { media: signed(URL_WITH_QUERY) }],
      [good, { media: signed(URL_WITH_QUERY.replace("ord-1", "down")) }],
      [good, { media: new FakeMedia(leakyError) }],
      [good, { vision: new FakeVisionModel(leakyError) }],
      [good, { vision: new FakeVisionModel({ caption: URL_WITH_QUERY }) }],
      [good, { vision: null }],
      [good, { decisions: { find: leakyError, insertIfAbsent: leakyError } }],
      [corrupt, {}],
      [good.slice(0, 500), {}],
      [good, {}, { assetSha256: "c".repeat(64) }],
    ];
    for (const [bytes, deps, input] of runs) {
      const { service, logs, exceptions } = setup(bytes, deps);
      const result = await service.evaluate(composite(bytes, input)).catch((e: unknown) => {
        expect(e).toBeInstanceOf(QaGateError);
        expect((e as Error).cause).toBeUndefined();
        return `${String(e)} ${(e as Error).stack}`.replace(/file:\/\/\S+|\(?\/\S+/g, "");
      });
      expect(logs.length).toBeGreaterThan(0);
      output.push(...logs.map((l) => JSON.stringify(l)));
      const rows = JSON.stringify([result, await exceptions.list()]).replace(/"(inputFingerprint|assetSha256)":"[0-9a-f]{64}"/g, "");
      expect(leaks(rows)).toEqual([]);
    }
    vi.restoreAllMocks();
    expect(output.length).toBeGreaterThanOrEqual(runs.length);
    for (const line of output) expect(leaks(line), line.slice(0, 200)).toEqual([]);
  });

  it("the signed URL fetcher never puts the URL in its error", async () => {
    vi.stubGlobal("fetch", async (url: string) => Promise.reject(new Error(url)));
    for (const url of [URL_WITH_QUERY, "http://x.invalid/?a=b", "not a url?a=b"]) {
      const error = await fetchQaSignedUrl(url, { signal: new AbortController().signal }).catch((e: unknown) => e as Error);
      expect(error).toBeInstanceOf(Error);
      expect(leaks(String(error))).toEqual([]);
    }
  });

  it("no gate module can write to disk", () => {
    const dir = new URL("../../src/qa/", import.meta.url);
    const usesFs = readdirSync(dir).filter((name) => /["'](node:)?fs(\/promises)?["']|createWriteStream|writeFile/.test(readFileSync(new URL(name, dir), "utf8")));
    expect(usesFs).toEqual(["calibrate.ts"]); // the command-line report, which only reads
    expect(readFileSync(new URL("calibrate.ts", dir), "utf8")).toContain('import { readFileSync, realpathSync } from "node:fs";');
  });

  it("a logger that throws does not lose the decision", async () => {
    const { service } = setup(good, { logger: () => { throw new Error("sink down"); } });
    expect((await service.evaluate(composite(good))).outcome).toBe("auto_approve");
  });
});

/** Every setting of a print area that changes a measurement, with another value that is also valid. */
const PRINT_CHANGES: [keyof QaPrintArea, number][] = [
  ["trimWidthIn", 14],
  ["trimHeightIn", 6],
  ["bleedIn", 0.25],
  ["safeInsetIn", 0.25],
  ["requiredDpi", 41],
  ["rejectBelowDpi", 21],
  ["qrCodes", 2],
  ["minQrModuleIn", 0.02],
];
const keyOf = ({ orderId, orderGeneration, assetSha256, assetKind }: QaEvaluateInput) => ({ orderId, orderGeneration, assetSha256, assetKind });
const approveIn = async (exceptions: InMemoryExceptionQueue): Promise<void> => {
  const [row] = await exceptions.list();
  await exceptions.claim(row!.exceptionId, "rev-1");
  await exceptions.resolve(row!.exceptionId, "rev-1", "approve");
};

describe("what a result was measured against", () => {
  it("stores every setting of the print area under its own name", async () => {
    const front: QaPrintArea = {
      trimWidthIn: 7, trimHeightIn: 5, bleedIn: 0.125, safeInsetIn: 0.25, requiredDpi: 40, rejectBelowDpi: 20, qrCodes: 1, minQrModuleIn: 0.02, vendorVerified: true,
    };
    const { service } = setup(good, { config: { ...SMALL, products: { [SKU]: { front } } } });
    const { measurements } = (await service.evaluate(composite(good))).decision;
    const { qrCodes, ...settings } = front;
    expect(measurements.print).toEqual({ sku: SKU, printArea: "front", ...settings });
    expect(measurements.qr!.requiredCount).toBe(qrCodes);
    expect(measurements.blurReferenceLongSidePx).toBeNull();
  });

  const at = (blurReferenceLongSidePx: number): QaConfig => ({ ...SMALL, blurReferenceLongSidePx });
  const photoOf = (image: QaRaster) => {
    const bytes = toPng(image);
    const { orderId, orderGeneration, assetSha256, assetKind } = photo(bytes);
    return { bytes, input: photo(bytes), key: { orderId, orderGeneration, assetSha256, assetKind } };
  };
  const sharp = photoOf(mosaic(400, 300));
  const blank = photoOf(flat(400, 300, [255, 255, 255]));

  it.each([
    ["approved by the gate", sharp, {}, false, "auto_approve", "printable"],
    ["approved by a person", sharp, { vision: null }, true, "exception", "printable"],
    ["waiting for a person", sharp, { vision: null }, false, "exception", "awaiting_review"],
    ["rejected", blank, {}, false, "reject", "blocked"],
  ] as const)("does not reuse a photo at another blur reference: %s", async (_name, { bytes, input, key }, over, approve, outcome, disposition) => {
    const { service, deps, exceptions } = setup(bytes, { config: at(1200), ...over });
    const { decision } = await service.evaluate(input);
    expect(decision).toMatchObject({ outcome, measurements: { blurReferenceLongSidePx: 1200 } });
    if (approve) {
      const [row] = await exceptions.list();
      await exceptions.claim(row!.exceptionId, "rev-1");
      await exceptions.resolve(row!.exceptionId, "rev-1", "approve");
    }
    for (const [reference, counts] of [[1200, true], [1600, false], [1199, false]] as const) {
      const later = new QaGateService({ ...deps, config: at(reference), approvalPolicy: testPolicy(at(1200), at(reference)) });
      expect(await later.disposition(key), `${reference}`).toBe(counts ? disposition : "needs_reevaluation");
      expect(await later.evaluate(input), `${reference}`).toMatchObject({ outcome: counts ? outcome : "needs_reevaluation", replayed: true, decision });
    }
  });

  it("does not touch a composite, which is measured at its own print size", async () => {
    const { service, deps, exceptions } = setup(good, { vision: null });
    const input = composite(good);
    await service.evaluate(input);
    const [row] = await exceptions.list();
    await exceptions.claim(row!.exceptionId, "rev-1");
    await exceptions.resolve(row!.exceptionId, "rev-1", "approve");
    const later = new QaGateService({ ...deps, config: at(1200) });
    expect(await later.disposition({ orderId: "ord-1", orderGeneration: 1, assetSha256: input.assetSha256, assetKind: "print_composite" })).toBe("printable");
  });

  it("asks for a new evaluation when a stored photo has no measurements", async () => {
    const { service, decisions } = setup(sharp.bytes);
    const { decision } = await service.evaluate(sharp.input);
    vi.spyOn(decisions, "find").mockResolvedValue({ ...decision, measurements: null } as never);
    expect(await service.disposition(sharp.key)).toBe("needs_reevaluation");
    expect((await service.evaluate(sharp.input)).outcome).toBe("needs_reevaluation");
  });

  it("measures a photo at the reference that it stores", async () => {
    const scores = await Promise.all([1600, 320, 240].map(async (reference) => {
      const { measurements } = (await setup(sharp.bytes, { config: at(reference) }).service.evaluate(sharp.input)).decision;
      expect(measurements.blurReferenceLongSidePx).toBe(reference);
      const expected = measureQaPixels(mosaic(400, 300), { geometry: null, blurReferenceLongSidePx: reference }).pixels.laplacianVariance;
      expect(measurements.pixels!.laplacianVariance, `${reference}`).toBe(expected);
      return expected;
    }));
    expect(new Set(scores).size).toBe(3);
  });

  it("does not reuse a photo that was refused before its pixels were read", async () => {
    const input = photo(sharp.bytes, { assetSha256: "a".repeat(64) });
    const { service, deps } = setup(sharp.bytes, { config: at(1200) });
    const { decision } = await service.evaluate(input);
    expect(decision).toMatchObject({ outcome: "exception", reasonCodes: ["asset_hash_mismatch"], measurements: { pixels: null, blurReferenceLongSidePx: 1200 } });
    const later = new QaGateService({ ...deps, config: at(1600) });
    expect(await later.disposition(keyOf(input))).toBe("needs_reevaluation");
    expect((await later.evaluate(input)).outcome).toBe("needs_reevaluation");
    expect(() => evaluateQaCalibration([{ source: "synthetic", label: "bad", measurements: decision.measurements }], at(1600))).toThrow("another blur reference");
  });

  it.each([
    ["photo", sharp.bytes, sharp.input, at(1600), at(1200)],
    ["composite", good, composite(good), SMALL, { ...SMALL, products: { [SKU]: { front: { ...SMALL.products[SKU]!.front!, trimWidthIn: 16 } } } }],
  ] as const)("leaves a waiting %s in the queue after a change, but approving it there does not print it", async (_name, bytes, input, before, after) => {
    const { service, deps, exceptions } = setup(bytes, { config: before, vision: null });
    await service.evaluate(input);
    const waiting = await exceptions.list();
    expect(waiting).toMatchObject([{ status: "open" }]);
    const later = new QaGateService({ ...deps, config: after });
    const expectWithdrawn = async () => {
      expect((await later.evaluate(input)).outcome).toBe("needs_reevaluation");
      expect(await later.disposition(keyOf(input))).toBe("needs_reevaluation");
    };
    await expectWithdrawn();
    expect(await exceptions.list()).toEqual(waiting);
    await approveIn(exceptions);
    await expectWithdrawn();
    expect(await exceptions.list()).toEqual([]);
    expect(await service.disposition(keyOf(input))).toBe("printable"); // the approval itself is intact

    // An exception row that was lost is not put back either.
    const empty = new InMemoryExceptionQueue();
    expect((await new QaGateService({ ...deps, config: after, exceptions: empty }).evaluate(input)).outcome).toBe("needs_reevaluation");
    expect(await empty.list()).toEqual([]);
  });

  /** Puts a changed decision in fresh stores, with a queue row and an approval that belong to it. */
  const storedAndApproved = async (bytes: Uint8Array, input: QaEvaluateInput, change: (d: QaDecisionRecord) => void) => {
    const decision = structuredClone((await setup(bytes, { vision: null }).service.evaluate(input)).decision);
    change(decision);
    const { service, decisions, exceptions } = setup(bytes);
    await decisions.insertIfAbsent(decision);
    if (decision.outcome === "exception") {
      await exceptions.enqueue(decision);
      await approveIn(exceptions);
    }
    return { decision, disposition: await service.disposition(keyOf(input)), outcome: (await service.evaluate(input)).outcome };
  };
  const otherRules = (d: QaDecisionRecord): void => void (d.decisionVersion = 7);
  const ruledAgain = (d: QaDecisionRecord): void => {
    Object.assign(d, decideQa(d.measurements, d.thresholds));
    expect(d.reasonCodes).toContain("measurement_invalid");
  };
  const withdrawn = { disposition: "needs_reevaluation", outcome: "needs_reevaluation" };

  it.each([
    ["composite", "of another rules version", good, composite(good), otherRules],
    ["composite", "with a ruling that says so", good, composite(good), ruledAgain],
    ["photo", "of another rules version", sharp.bytes, sharp.input, otherRules],
    ["photo", "with a ruling that says so", sharp.bytes, sharp.input, ruledAgain],
  ] as const)("does not print a stored %s with the reference of the other kind, %s, that a person approved", async (kind, _name, bytes, input, finish) => {
    const swap = (d: QaDecisionRecord) => {
      d.measurements.blurReferenceLongSidePx = kind === "composite" ? 1600 : null;
      finish(d);
    };
    expect(await storedAndApproved(bytes, input, swap)).toMatchObject(withdrawn);
    // The same row with its own reference prints, so nothing else about it stands in the way.
    expect(await storedAndApproved(bytes, input, (d) => (d.decisionVersion = 7))).toMatchObject({ disposition: "printable", outcome: "exception" });
  });

  it.each(["of another rules version", "with a ruling that says so"])("does not print a stored composite without a print area, %s, that a person approved", async (name) => {
    expect(await storedAndApproved(good, composite(good), (d) => {
      d.measurements.print = null;
      (name === "of another rules version" ? otherRules : ruledAgain)(d);
    })).toMatchObject(withdrawn);
  });

  const states: [string, Uint8Array, Partial<QaGateServiceDeps>, boolean, QaOutcome, string][] = [
    ["approved by the gate", good, {}, false, "auto_approve", "printable"],
    ["approved by a person", good, { vision: null }, true, "exception", "printable"],
    ["waiting for a person", good, { vision: null }, false, "exception", "awaiting_review"],
    ["rejected", toPng(flat(290, 210, [255, 255, 255])), {}, false, "reject", "blocked"],
  ];
  const withFront = (over: Partial<QaPrintArea>): QaConfig => ({ ...SMALL, products: { [SKU]: { front: { ...SMALL.products[SKU]!.front!, ...over } } } });

  it.each(states)("does not reuse a composite whose print area changed: %s", async (_name, bytes, over, approve, outcome, disposition) => {
    const { service, deps, exceptions } = setup(bytes, over);
    const input = composite(bytes);
    const { decision } = await service.evaluate(input);
    if (approve) await approveIn(exceptions);
    const under = (config: QaConfig) => new QaGateService({ ...deps, config, approvalPolicy: testPolicy(SMALL, config) });
    const counts = async (config: QaConfig) => {
      expect(await under(config).disposition(keyOf(input))).toBe(disposition);
      expect(await under(config).evaluate(input)).toMatchObject({ outcome, replayed: true, decision });
    };
    await counts(SMALL);
    for (const [setting, value] of [["trimWidthIn", 16], ...PRINT_CHANGES, ["vendorVerified", false]] as const) {
      const changed = withFront({ [setting]: value });
      expect(await under(changed).disposition(keyOf(input)), setting).toBe("needs_reevaluation");
      expect(await under(changed).evaluate(input), setting).toMatchObject({ outcome: "needs_reevaluation", replayed: true, decision });
    }
    // Another product may change. Only an automatic approval is bound to the whole configuration.
    const front = SMALL.products[SKU]!.front!;
    if (outcome !== "auto_approve") await counts({ ...SMALL, products: { ...SMALL.products, "TEST-OTHER": { front: { ...front, trimWidthIn: 16 } } } });

    for (const products of [{ "TEST-OTHER": { front } }, { [SKU]: { back: front } }] as QaConfig["products"][]) {
      const gone = under({ ...SMALL, products });
      expect(await gone.disposition(keyOf(input))).toBe("needs_reevaluation");
      await expect(gone.evaluate(input)).rejects.toEqual(gateError("unknown_print_area"));
    }
  });

  it.each([
    ["the smallest QR module after a trip through a 32-bit float", "minQrModuleIn", Math.fround(0.013)],
    ["another trim width", "trimWidthIn", 16],
  ] as const)("notices %s in the stored row, with the configuration unchanged", async (_name, setting, value) => {
    const change = (d: QaDecisionRecord) => void (d.measurements.print![setting] = value);
    const byPerson = await storedAndApproved(good, composite(good), change);
    expect(byPerson).toMatchObject(withdrawn);
    expect(byPerson.decision.configVersion).toBe(qaConfigVersion(SMALL));
    expect(await storedAndApproved(good, composite(good), () => {})).toMatchObject({ disposition: "printable", outcome: "exception" });

    const { service, decisions } = setup(good);
    const { decision } = await service.evaluate(composite(good));
    expect(decision).toMatchObject({ outcome: "auto_approve", configVersion: qaConfigVersion(SMALL) });
    change(decision);
    vi.spyOn(decisions, "find").mockResolvedValue(decision);
    expect(await service.disposition(keyOf(composite(good)))).toBe("needs_reevaluation");
    expect((await service.evaluate(composite(good))).outcome).toBe("needs_reevaluation");
  });

  it.each([["photo", sharp.bytes, sharp.input], ["composite", good, composite(good)]] as const)("does not accept a stored %s of the shape before the blur reference was kept", async (_name, bytes, input) => {
    const { service, decisions } = setup(bytes);
    const { decision } = await service.evaluate(input);
    const older = structuredClone(decision) as Omit<QaDecisionRecord, "measurements"> & { measurements: Partial<QaDecisionRecord["measurements"]> };
    expect(qaMeasuredAsConfigured(decision, SMALL)).toBe(true);
    delete older.measurements.blurReferenceLongSidePx;
    expect(qaMeasuredAsConfigured(older as QaDecisionRecord, SMALL)).toBe(false); // not only the schema refuses it
    vi.spyOn(decisions, "find").mockResolvedValue(older as never);
    expect(await service.disposition(keyOf(input))).toBe("needs_reevaluation");
    expect((await service.evaluate(input)).outcome).toBe("needs_reevaluation");
    expect(isConsistentQaDecision(older)).toBe(false);
    expect(qaMeasurementProblems(older.measurements)).toEqual(["blurReferenceLongSidePx"]);
    expect(() => evaluateQaCalibration([{ source: "synthetic", label: "good", measurements: older.measurements } as never], SMALL)).toThrow("invalid: measurements.blurReferenceLongSidePx");
  });

  it.each(["sku", "printArea"] as const)("refuses a stored composite whose %s is not a string, and does not throw", async (name) => {
    for (const value of [{ toString: null }, [SKU], ["front"], 7, null, undefined]) {
      const change = (d: QaDecisionRecord) => void Object.assign(d.measurements.print!, { [name]: value });
      expect(await storedAndApproved(good, composite(good), change), JSON.stringify(value)).toMatchObject(withdrawn);
      const { service, decisions } = setup(good);
      const { decision } = await service.evaluate(composite(good));
      change(decision);
      vi.spyOn(decisions, "find").mockResolvedValue(decision);
      expect(await service.disposition(keyOf(composite(good))), JSON.stringify(value)).toBe("needs_reevaluation");
    }
  });

  const sizeFields = ["file.widthPx", "file.heightPx", "pixels.shortSidePx"] as const;
  it.each([
    ...sizeFields.map((field) => ["composite", field, good, composite(good)] as const),
    ...sizeFields.map((field) => ["photo", field, sharp.bytes, sharp.input] as const),
  ])("does not reuse a stored %s that has pixels but no %s", async (_kind, field, bytes, input) => {
    const clear = (d: QaDecisionRecord): void => {
      const [group, name] = field.split(".") as ["file" | "pixels", string];
      expect(d.measurements[group]).toHaveProperty(name, expect.any(Number));
      Object.assign(d.measurements[group]!, { [name]: null });
    };
    const { service, decisions } = setup(bytes);
    const { decision } = await service.evaluate(input);
    expect(decision.outcome).toBe("auto_approve");
    expect(await service.disposition(keyOf(input))).toBe("printable");
    clear(decision);
    vi.spyOn(decisions, "find").mockResolvedValue(decision);
    expect(await service.disposition(keyOf(input))).toBe("needs_reevaluation");
    expect((await service.evaluate(input)).outcome).toBe("needs_reevaluation");

    expect(await storedAndApproved(bytes, input, clear)).toMatchObject(withdrawn);
    expect(await storedAndApproved(bytes, input, (d) => (clear(d), otherRules(d)))).toMatchObject(withdrawn);
  });

  it("sweeps under one reading of the configuration, also when it answers differently later", async () => {
    const { decision } = await setup(sharp.bytes, { config: at(1200) }).service.evaluate(sharp.input);
    const record: QaCalibrationRecord = { source: "synthetic", label: "good", measurements: decision.measurements };
    const changing = (): QaConfig => {
      let reads = 0;
      return Object.defineProperty({ ...at(1200) }, "blurReferenceLongSidePx", { enumerable: true, get: () => (reads++ === 0 ? 1200 : 1600) });
    };
    const [point] = sweepQaThresholds([record], changing(), "customer_image", { minLaplacianVariance: [40] });
    expect(point!.report).toMatchObject({ records: 1, configVersion: qaConfigVersion(withQaThresholds(at(1200), "customer_image", { minLaplacianVariance: 40 })) });
    expect(sweepEachQaThreshold([record], changing(), "customer_image")).toEqual(sweepEachQaThreshold([record], at(1200), "customer_image"));
  });

  it("does not count a photo at another blur reference in calibration", async () => {
    const { decision } = await setup(sharp.bytes, { config: at(1200) }).service.evaluate(sharp.input);
    const record: QaCalibrationRecord = { source: "synthetic", label: "good", measurements: decision.measurements };
    expect(evaluateQaCalibration([record], at(1200))).toMatchObject({ records: 1, autoApproved: 1 });
    expect(sweepEachQaThreshold([record], at(1200), "customer_image").length).toBeGreaterThan(50);
    const refused = "calibration record was measured at another blur reference";
    for (const other of [1600, 1199]) {
      expect(() => evaluateQaCalibration([record], at(other))).toThrow(refused);
      expect(() => sweepQaThresholds([record], at(other), "customer_image", { minLaplacianVariance: [10, 40] })).toThrow(refused);
      expect(() => sweepEachQaThreshold([record], at(other), "customer_image")).toThrow(refused);
    }
  });
});

describe("a stored composite as a calibration record", () => {
  const REFUSED = "calibration record was measured under another product configuration";
  /** Two products with the same settings, so only the name tells whose measurements a record holds. */
  const twoProducts = (config: QaConfig, a: Partial<QaPrintArea> = {}): QaConfig => {
    const front = { ...config.products[SKU]!.front!, vendorVerified: true };
    return QaConfigSchema.parse({ ...config, products: { [SKU]: { front: { ...front, ...a } }, "TEST-OTHER": { front } } });
  };
  const recordOf = async (bytes: Uint8Array, config: QaConfig, over: Partial<Composite> = {}): Promise<QaCalibrationRecord> => {
    const { decision } = await setup(bytes, { config }).service.evaluate(composite(bytes, over));
    expect(decision.outcome).toBe("auto_approve");
    return { source: "synthetic", label: "good", measurements: decision.measurements };
  };
  const expectRefused = (record: QaCalibrationRecord, config: QaConfig): void => {
    expect(() => evaluateQaCalibration([record], config)).toThrow(REFUSED);
    expect(() => sweepQaThresholds([record], config, "print_composite", { minTrackability: [0.5, 0.7] })).toThrow(REFUSED);
    expect(() => sweepEachQaThreshold([record], config, "print_composite")).toThrow(REFUSED);
  };

  it("counts for its own product only: A moves to 600 dpi while B stays at 300", async () => {
    const { image, box } = withQr(mosaic(2175, 1575), CARD_KEY, { x: 1500, y: 900, module: 12 });
    const bytes = toPng(image);
    const over = { criticalRegions: [TEXT_REGION, { kind: "qr" as const, box }] };
    const before = twoProducts(QA_DEFAULT_CONFIG);
    const after = twoProducts(QA_DEFAULT_CONFIG, { requiredDpi: 600 });
    const ofA = await recordOf(bytes, before, over);
    const ofB = await recordOf(bytes, before, { ...over, sku: "TEST-OTHER" });
    expect(evaluateQaCalibration([ofA, ofB], before)).toMatchObject({ records: 2, autoApproved: 2 });

    // The same file is no longer good enough for A, so its old result must not count.
    const { service } = setup(bytes, { config: after });
    expect(await service.evaluate(composite(bytes, over))).toMatchObject({ outcome: "exception", reasonCodes: ["dpi_below_minimum"] });
    expectRefused(ofA, after);
    expect(evaluateQaCalibration([ofB], after)).toMatchObject({ records: 1, autoApproved: 1 });
  });

  it.each(PRINT_CHANGES)("is refused after %s of its product changed to %d", async (setting, value) => {
    const record = await recordOf(good, twoProducts(SMALL));
    expectRefused(record, twoProducts(SMALL, { [setting]: value }));
  });

  it("the changes above cover every setting but vendorVerified, which measures nothing", async () => {
    expect([...PRINT_CHANGES.map(([setting]) => setting), "vendorVerified"].sort()).toEqual(Object.keys(SMALL.products[SKU]!.front!).sort());
    const record = await recordOf(good, twoProducts(SMALL));
    expect(evaluateQaCalibration([record], twoProducts(SMALL, { vendorVerified: false })).records).toBe(1);
  });

  it("is refused when its product or its print area is gone", async () => {
    const record = await recordOf(good, twoProducts(SMALL));
    const front = twoProducts(SMALL).products[SKU]!.front!;
    expectRefused(record, { ...SMALL, products: { "TEST-OTHER": { front } } });
    expectRefused(record, { ...SMALL, products: { [SKU]: { back: front } } });
    const builtIn = structuredClone(record);
    Object.assign(builtIn.measurements.print!, { sku: "constructor", printArea: "prototype" });
    expectRefused(builtIn, twoProducts(SMALL));
  });

  it("belongs to one print area of its product", async () => {
    const front = twoProducts(SMALL).products[SKU]!.front!;
    const wider = { ...front, trimWidthIn: 14 };
    const faces = (areas: Record<string, QaPrintArea>): QaConfig => ({ ...SMALL, products: { [SKU]: areas } });
    const record = await recordOf(good, faces({ front, back: front }), { printArea: "back" });
    expect(evaluateQaCalibration([record], faces({ front: wider, back: front })).records).toBe(1);
    expectRefused(record, faces({ front, back: wider }));
  });

  it("still counts when only a threshold changed", async () => {
    const config = twoProducts(SMALL);
    const record = await recordOf(good, config);
    const points = sweepQaThresholds([record], config, "print_composite", { minTrackability: [0.7, 1] });
    expect(points.map((p) => p.report.autoApproved)).toEqual([1, 0]);
    expect(sweepEachQaThreshold([record], config, "print_composite").length).toBeGreaterThan(50);
    expect(evaluateQaCalibration([record], withQaThresholds(config, "print_composite", { minTrackability: 1 }))).toMatchObject({ records: 1, autoApproved: 0 });
  });
});
