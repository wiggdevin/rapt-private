import { QA_DEFAULT_CONFIG, QaConfigSchema, type QaConfig } from "../../src/qa/config.js";
import { InMemoryExceptionQueue, InMemoryQaDecisionStore, InMemoryQaOrderState } from "../../src/qa/memory.js";
import type { MediaReadPort, QaLogEvent, QaMediaSource } from "../../src/qa/ports.js";
import { PixelQrVerifier } from "../../src/qa/qr.js";
import { QaGateService, type QaGateServiceDeps } from "../../src/qa/service.js";
import { FakeVisionModel } from "../../src/qa/testing.js";
import type { QaEvaluateInput } from "../../src/qa/types.js";
import { mosaic, sha256, toPng, withQr } from "./images.js";
import { testPolicy } from "./records.js";

export const SKU = "GLOBAL-GRE-MOH-7X5-BLA";
/** Same rules at 40 dpi, so most tests decode a 290 x 210 image instead of a 2175 x 1575 one. */
export const SMALL: QaConfig = QaConfigSchema.parse({
  ...QA_DEFAULT_CONFIG,
  label: "test-small",
  products: { [SKU]: { front: { ...QA_DEFAULT_CONFIG.products[SKU]!.front, requiredDpi: 40, rejectBelowDpi: 20, vendorVerified: true } } },
  thresholds: {
    print_composite: QA_DEFAULT_CONFIG.thresholds.print_composite,
    customer_image: { ...QA_DEFAULT_CONFIG.thresholds.customer_image, minShortSidePx: 200, rejectBelowShortSidePx: 100 },
  },
});
/** Only for tests that hang on purpose, so a slow machine cannot time out the others. */
export const IMPATIENT: QaConfig = { ...SMALL, visionTimeoutMs: 40, mediaReadTimeoutMs: 40, persistenceTimeoutMs: 40 };
/** Made up. A payload is a key to a card, so the privacy tests look for it everywhere. */
export const CARD_KEY = "TEST-CARD-KEY-0001";
export const QR_AT = { x: 200, y: 120, module: 3 };
export const withCode = withQr(mosaic(290, 210), CARD_KEY, QR_AT);
export const good = toPng(withCode.image);
export const QR_REGION = { kind: "qr" as const, box: withCode.box };
export const TEXT_REGION = { kind: "text" as const, box: { x: 0.1, y: 0.7, width: 0.4, height: 0.15 } };
export const FACE = { x: 0.35, y: 0.3, width: 0.25, height: 0.35 };

export type Composite = Extract<QaEvaluateInput, { assetKind: "print_composite" }>;
export type Photo = Extract<QaEvaluateInput, { assetKind: "customer_image" }>;
export const composite = (bytes: Uint8Array, over: Partial<Composite> = {}): Composite => ({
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
export const photo = (bytes: Uint8Array, over: Partial<Photo> = {}): Photo => ({
  orderId: "ord-1",
  orderGeneration: 1,
  assetSha256: sha256(bytes),
  assetKind: "customer_image",
  expectedFaces: { min: 1, max: 1 },
  ...over,
});

export async function* chunks(bytes: Uint8Array, size = 4096): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
}
export class FakeMedia implements MediaReadPort {
  reads = 0;
  constructor(private readonly source: (signal: AbortSignal) => QaMediaSource | Promise<QaMediaSource>) {}
  async open(_ref: unknown, options: { signal: AbortSignal }): Promise<QaMediaSource> {
    this.reads++;
    return this.source(options.signal);
  }
}

export const qrWith = (...payloads: string[]) => ({ payloads: { expectedPayloads: async () => payloads }, verifier: new PixelQrVerifier() });

export function setup(bytes: Uint8Array, over: Partial<QaGateServiceDeps> = {}) {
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
