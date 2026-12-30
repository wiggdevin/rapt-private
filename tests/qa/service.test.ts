import { readFileSync, readdirSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QA_DEFAULT_CONFIG, QaConfigSchema, qaConfigVersion, type QaConfig } from "../../src/qa/config.js";
import { InMemoryExceptionQueue, InMemoryQaDecisionStore } from "../../src/qa/memory.js";
import type { MediaReadPort, QaLogEvent, QaMediaSource, VisionModelPort } from "../../src/qa/ports.js";
import { QaGateError, QaGateService, fetchQaSignedUrl, type QaGateServiceDeps } from "../../src/qa/service.js";
import { FakeVisionModel, goodVisionResult } from "../../src/qa/testing.js";
import type { QaEvaluateInput } from "../../src/qa/types.js";
import { flat, mosaic, sha256, toJpeg, toPng, withExifOrientation } from "./images.js";

const SKU = "GLOBAL-GRE-MOH-7X5-BLA";
/** Same rules at 40 dpi, so most tests decode a 290 x 210 image instead of a 2175 x 1575 one. */
const SMALL: QaConfig = QaConfigSchema.parse({
  ...QA_DEFAULT_CONFIG,
  label: "test-small",
  products: { [SKU]: { front: { ...QA_DEFAULT_CONFIG.products[SKU]!.front, requiredDpi: 40 } } },
  thresholds: {
    print_composite: { ...QA_DEFAULT_CONFIG.thresholds.print_composite, minDpi: 40, rejectBelowDpi: 20 },
    customer_image: { ...QA_DEFAULT_CONFIG.thresholds.customer_image, minShortSidePx: 200, rejectBelowShortSidePx: 100 },
  },
});
/** Only for tests that hang on purpose, so a slow machine cannot time out the others. */
const IMPATIENT: QaConfig = { ...SMALL, visionTimeoutMs: 40, mediaReadTimeoutMs: 40 };
const good = toPng(mosaic(290, 210));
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
  criticalRegions: [{ kind: "text", box: { x: 0.2, y: 0.7, width: 0.5, height: 0.15 } }],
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

function setup(bytes: Uint8Array, over: Partial<QaGateServiceDeps> = {}) {
  const logs: QaLogEvent[] = [];
  const media = new FakeMedia(() => ({ kind: "stream", stream: chunks(bytes) }));
  const vision = new FakeVisionModel();
  const decisions = new InMemoryQaDecisionStore();
  const exceptions = new InMemoryExceptionQueue();
  const deps = { media, vision, decisions, exceptions, config: SMALL, logger: (e: QaLogEvent) => void logs.push(e), ...over };
  return { service: new QaGateService(deps), media, vision, decisions, exceptions, logs, deps };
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
    const decision = await service.evaluate(composite(good));
    expect(decision).toMatchObject({
      outcome: "auto_approve",
      reasonCodes: [],
      thresholds: SMALL.thresholds.print_composite,
      configVersion: qaConfigVersion(SMALL),
      visionModelId: "fake-vision",
      measurements: { file: { format: "png", widthPx: 290, heightPx: 210 }, pixels: { effectiveDpi: 40 }, regions: { count: 2 } },
    });
    expect(await exceptions.list()).toEqual([]);
    expect(vision.requests[0]!.checks).toEqual(["safety", "faces", "text_legibility", "trackability"]);
  });

  it("works at real print size with the shipped config, for PNG and JPEG", async () => {
    const image = mosaic(2175, 1575);
    for (const bytes of [toPng(image), toJpeg(image)]) {
      const { service } = setup(bytes, { config: QA_DEFAULT_CONFIG });
      expect(await service.evaluate(composite(bytes))).toMatchObject({ outcome: "auto_approve", reasonCodes: [] });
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
      const decision = await setup(bytes, { vision: new FakeVisionModel(goodVisionResult({ faces })) }).service.evaluate(photo(bytes));
      return decision.measurements.regions!.minLaplacianVariance!;
    };
    expect(await at(0.65, 0.65)).toBeGreaterThan(100);
    expect(await at(0.05, 0.05)).toBeLessThan(5);
    expect(await at(0.05, 0.65)).toBeLessThan(5);
  });

  it("rejects blank art without sending it to the model", async () => {
    const blank = toPng(flat(290, 210, [255, 255, 255]));
    const { service, vision, exceptions } = setup(blank);
    expect(await service.evaluate(composite(blank))).toMatchObject({ outcome: "reject", measurements: { vision: { status: "skipped" } } });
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

  it("needs a scan result when the composite has a QR", async () => {
    const criticalRegions = [{ kind: "qr" as const, box: { x: 0.7, y: 0.6, width: 0.15, height: 0.2 } }];
    expect((await setup(good).service.evaluate(composite(good, { criticalRegions }))).reasonCodes).toEqual(["qr_unverified"]);
    expect((await setup(good).service.evaluate(composite(good, { criticalRegions, qrReadabilityScore: 0.99 }))).outcome).toBe("auto_approve");
  });

  it("refuses bad input by field name, without repeating the value", async () => {
    const { service, media } = setup(good);
    const error = await service.evaluate(composite(good, { orderId: "jane@example.com" })).catch((e: unknown) => e);
    expect(error).toEqual(gateError("invalid_input"));
    expect(String(error)).toContain("orderId");
    expect(String(error)).not.toContain("jane");
    await expect(service.evaluate(composite(good, { expectedFaces: undefined }))).rejects.toEqual(gateError("invalid_input"));
    await expect(service.evaluate(composite(good, { sku: "constructor" }))).rejects.toEqual(gateError("unknown_print_area"));
    expect(media.reads).toBe(0);
  });
});

describe("vision model failures always reach a human", () => {
  const low = (over: Parameters<typeof goodVisionResult>[0]) => goodVisionResult(over);
  const faces = (confidence: number) => ({ confidence, boxes: [{ box: FACE, confidence }] });
  const cases: [string, VisionModelPort | null, string][] = [
    ["no model configured", null, "model_unavailable"],
    ["hangs and ignores the abort signal", new FakeVisionModel(never), "model_timeout"],
    ["rejects", new FakeVisionModel(async () => Promise.reject(new Error("boom"))), "model_error"],
    ["throws synchronously", { analyze: () => { throw new Error("boom"); } }, "model_error"],
    ["returns nothing", new FakeVisionModel(() => undefined), "model_invalid_response"],
    ["returns NaN", new FakeVisionModel(low({ trackability: { score: Number.NaN, confidence: 1 } })), "model_invalid_response"],
    ["adds free text", new FakeVisionModel({ ...goodVisionResult(), caption: "a person" }), "model_invalid_response"],
    ["leaves out a requested check", new FakeVisionModel(low({ faces: undefined })), "model_invalid_response"],
    ["is unsure about safety", new FakeVisionModel(low({ safety: { verdict: "safe", confidence: 0.5 } })), "model_low_confidence"],
    ["is unsure about a face", new FakeVisionModel(low({ faces: faces(0.5) })), "model_low_confidence"],
    ["is unsure about text", new FakeVisionModel(low({ textLegibility: { score: 1, confidence: 0.2 } })), "model_low_confidence"],
    ["is unsure about tracking", new FakeVisionModel(low({ trackability: { score: 1, confidence: 0.2 } })), "model_low_confidence"],
  ];
  it.each(cases)("%s", async (_name, vision, code) => {
    const config = code === "model_timeout" ? IMPATIENT : SMALL;
    const { service, exceptions } = setup(good, { vision, config });
    const decision = await service.evaluate(composite(good));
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

describe("idempotency", () => {
  it("decides once per order, generation and SHA-256", async () => {
    const { service, media, vision, deps } = setup(good);
    const first = await service.evaluate(composite(good));
    expect(await service.evaluate(composite(good))).toEqual(first);
    expect([media.reads, vision.requests.length]).toEqual([1, 1]);

    // A later deploy with other thresholds still returns the decision that was made, as it was made.
    const stricter = structuredClone(SMALL);
    stricter.thresholds.print_composite.minLaplacianVariance = 1e9;
    const later = new QaGateService({ ...deps, config: stricter });
    expect(await later.evaluate(composite(good))).toEqual(first);
    expect((await later.evaluate(composite(good, { orderGeneration: 2 }))).reasonCodes).toEqual(["image_blurry"]);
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
    expect(b).toEqual(a);
    expect(await one.exceptions.list()).toHaveLength(a.outcome === "exception" ? 1 : 0);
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
    await expect(via("http://media.invalid/a?sig=x")).rejects.toEqual(gateError("media_unavailable"));
    await expect(via("file:///etc/hosts")).rejects.toEqual(gateError("media_unavailable"));
    expect(calls).toHaveLength(2);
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
