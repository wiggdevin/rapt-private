import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { PNG } from "pngjs";
import { z } from "zod";
import { QA_DEFAULT_CONFIG, QaConfigSchema, qaContentHash, type QaConfig } from "../qa/config.js";
import { inspectQaImage } from "../qa/decode.js";
import { qaPrintAreaOf } from "../qa/measured-against.js";
import { QaCriticalRegionSchema } from "../qa/types.js";
import { ServerConfigError } from "../server/config.js";
import { ArtworkError, type CardArtworkPort, type CardFront } from "./artwork.js";

const MAX_MANIFEST_BYTES = 256 * 1024;
const MANIFEST_FILENAME = "manifest.json";
const DEFAULT_MAX_CACHE_BYTES = 128 * 1024 * 1024;

const FrontEntrySchema = z.object({
  /** Relative file path inside the artwork directory. No traversal or leading slash. */
  file: z.string().min(1).max(256).refine(
    (value) => !value.startsWith("/") && !value.includes("\0") && !value.split(/[\\/]/).includes(".."),
    "Invalid front file path",
  ),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** Matches QaEvaluateInputSchema printArea max length (40). */
  printArea: z.string().regex(/^[a-z0-9._-]{1,40}$/),
  orientation: z.enum(["landscape", "portrait"]),
  codeArea: z.object({
    x: z.number().int().min(0),
    y: z.number().int().min(0),
    side: z.number().int().positive(),
  }).strict(),
  regions: z.array(QaCriticalRegionSchema).max(64).default([]),
  /** Optional SKU key in QA_DEFAULT_CONFIG whose verified print geometry applies to this catalog SKU. */
  qaProduct: z.string().min(1).max(128).optional(),
}).strict();

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype", "toString", "valueOf"]);
const SKU_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const EDITION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function splitFrontKey(key: string): { sku: string; editionId: string | null } | null {
  const at = key.indexOf("@");
  if (at === -1) {
    if (!SKU_RE.test(key) || FORBIDDEN_KEYS.has(key)) return null;
    return { sku: key, editionId: null };
  }
  if (key.indexOf("@", at + 1) !== -1) return null;
  const sku = key.slice(0, at);
  const editionId = key.slice(at + 1);
  if (!SKU_RE.test(sku) || !EDITION_RE.test(editionId) || FORBIDDEN_KEYS.has(sku) || FORBIDDEN_KEYS.has(editionId)) {
    return null;
  }
  return { sku, editionId };
}

export const CatalogArtworkManifestSchema = z.object({
  version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
  fronts: z.record(z.string().min(1).max(256), FrontEntrySchema).refine(
    (fronts) => Object.keys(fronts).length > 0 && Object.keys(fronts).every((key) => splitFrontKey(key) !== null),
    "Catalog must define at least one front with valid SKU/edition keys",
  ),
}).strict();

export type CatalogArtworkManifest = z.infer<typeof CatalogArtworkManifestSchema>;

function isContained(rootReal: string, targetReal: string): boolean {
  const rel = relative(rootReal, targetReal);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function loadManifest(dir: string): { rootReal: string; manifest: CatalogArtworkManifest; manifestHash: string } {
  if (!dir || !isAbsolute(dir) || /\p{Cc}/u.test(dir)) {
    throw new ServerConfigError("CARD_ARTWORK_DIR must be an absolute path");
  }
  let rootReal: string;
  try {
    rootReal = realpathSync(dir);
  } catch {
    throw new ServerConfigError("CARD_ARTWORK_DIR does not exist");
  }
  const manifestPath = resolve(rootReal, MANIFEST_FILENAME);
  let stats;
  try {
    const real = realpathSync(manifestPath);
    if (!isContained(rootReal, real)) throw new Error();
    stats = statSync(real);
  } catch {
    throw new ServerConfigError("CARD_ARTWORK_DIR is missing manifest.json");
  }
  if (!stats.isFile() || stats.size > MAX_MANIFEST_BYTES) {
    throw new ServerConfigError("CARD_ARTWORK_DIR manifest.json is invalid or too large");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    throw new ServerConfigError("CARD_ARTWORK_DIR manifest.json is not valid JSON");
  }
  const parsed = CatalogArtworkManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ServerConfigError("CARD_ARTWORK_DIR manifest.json failed schema validation");
  }
  return { rootReal, manifest: parsed.data, manifestHash: qaContentHash(parsed.data) };
}

/**
 * Builds a QA config extending `base` with catalog SKU geometry referenced by `qaProduct` in the manifest.
 * Validates independently of key order and rejects conflicting geometry for the same (sku, printArea).
 * Never mutates `QA_DEFAULT_CONFIG`.
 */
export function qaConfigForCatalog(
  manifest: CatalogArtworkManifest,
  base: QaConfig = QA_DEFAULT_CONFIG,
): QaConfig {
  const products: QaConfig["products"] = {};
  for (const [k, areas] of Object.entries(base.products)) {
    products[k] = { ...areas };
  }
  const assigned = new Map<string, string>();
  const entries = Object.entries(manifest.fronts).map(([key, entry]) => {
    const parsed = splitFrontKey(key);
    if (!parsed) throw new ServerConfigError("Invalid catalog front key");
    return { sku: parsed.sku, entry };
  });

  // Pass 1: apply explicit qaProduct mappings independently of entry order and check for conflicts.
  for (const { sku, entry } of entries) {
    if (!entry.qaProduct) continue;
    const resolved = qaPrintAreaOf(base, entry.qaProduct, entry.printArea);
    if (!resolved) {
      throw new ServerConfigError(`Unknown qaProduct geometry for ${sku}`);
    }
    const areaKey = `${sku}\0${entry.printArea}`;
    const digest = qaContentHash(resolved);
    const prior = assigned.get(areaKey);
    if (prior !== undefined && prior !== digest) {
      throw new ServerConfigError(`Conflicting QA print geometry for ${sku} (${entry.printArea})`);
    }
    assigned.set(areaKey, digest);
    products[sku] = { ...(products[sku] ?? {}), [entry.printArea]: resolved };
  }

  const effective = QaConfigSchema.parse({ ...base, products });

  // Pass 2: verify every entry (including those inheriting SKU geometry) resolves cleanly via qaPrintAreaOf.
  for (const { sku, entry } of entries) {
    if (!qaPrintAreaOf(effective, sku, entry.printArea)) {
      throw new ServerConfigError(`Missing QA print geometry for ${sku} (${entry.printArea})`);
    }
  }
  return effective;
}

/**
 * Content-addressed card-front catalog loader (`CardArtworkPort`).
 * Inspects PNG header limits before decoding, verifies SHA-256, PNG opacity, and codeArea bounds,
 * pins version to the manifest digest, and bounds in-memory RGBA cache by total bytes (LRU eviction).
 */
export class CatalogArtworkPort implements CardArtworkPort {
  readonly version: string;
  readonly qaConfig: QaConfig;
  private readonly rootReal: string;
  private readonly manifest: CatalogArtworkManifest;
  private readonly maxCacheBytes: number;
  private readonly cache = new Map<string, { front: CardFront; bytes: number }>();
  private cachedBytes = 0;

  constructor(dir: string, baseQaConfig: QaConfig = QA_DEFAULT_CONFIG, maxCacheBytes = DEFAULT_MAX_CACHE_BYTES) {
    if (!Number.isSafeInteger(maxCacheBytes) || maxCacheBytes < 0) {
      throw new ServerConfigError("Invalid artwork cache size");
    }
    const { rootReal, manifest, manifestHash } = loadManifest(dir);
    this.rootReal = rootReal;
    this.manifest = manifest;
    this.version = `${manifest.version}+${manifestHash.slice(0, 12)}`;
    this.qaConfig = qaConfigForCatalog(manifest, baseQaConfig);
    this.maxCacheBytes = maxCacheBytes;
  }

  /** Exposed for observability and deterministic cache eviction tests. */
  get cacheUsageBytes(): number {
    return this.cachedBytes;
  }

  /**
   * Validates every declared front on disk one at a time without retaining decoded pixels in cache.
   * Throws `ServerConfigError` on any missing, tampered, transparent, oversized, or out-of-bounds front.
   */
  verifyAll(): void {
    for (const key of Object.keys(this.manifest.fronts)) {
      try {
        this.loadEntry(key);
      } catch {
        throw new ServerConfigError(`Invalid catalog front for ${key}`);
      }
    }
  }

  async front(
    { sku, editionId }: { sku: string; editionId: string },
    { signal }: { signal: AbortSignal },
  ): Promise<CardFront> {
    if (signal.aborted) throw signal.reason ?? new Error("Aborted");
    const editionKey = `${sku}@${editionId}`;
    const cacheKey = Object.hasOwn(this.manifest.fronts, editionKey) ? editionKey : sku;
    if (!Object.hasOwn(this.manifest.fronts, cacheKey)) {
      throw new ArtworkError("card_front_invalid");
    }
    const cached = this.cache.get(cacheKey);
    if (cached) {
      // Refresh LRU position
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, cached);
      return cached.front;
    }

    const { front, bytes } = this.loadEntry(cacheKey);
    this.remember(cacheKey, front, bytes);
    return front;
  }

  private loadEntry(key: string): { front: CardFront; bytes: number } {
    const entry = Object.hasOwn(this.manifest.fronts, key) ? this.manifest.fronts[key] : undefined;
    if (!entry) throw new ArtworkError("card_front_invalid");

    const resolved = resolve(this.rootReal, entry.file);
    let realPath: string;
    let stats;
    try {
      realPath = realpathSync(resolved);
      if (!isContained(this.rootReal, realPath)) throw new Error();
      stats = statSync(realPath);
    } catch {
      throw new ArtworkError("card_front_invalid");
    }
    const limits = this.qaConfig.limits.print_composite;
    if (!stats.isFile() || stats.size === 0 || stats.size > limits.maxBytes) {
      throw new ArtworkError("card_front_invalid");
    }
    const raw = readFileSync(realPath);
    if (createHash("sha256").update(raw).digest("hex") !== entry.sha256) {
      throw new ArtworkError("card_front_invalid");
    }
    // Check PNG header & decompression-bomb pixel limit BEFORE invoking PNG.sync.read().
    const inspected = inspectQaImage(raw, {
      maxPixels: limits.maxPixels,
      maxJpegScans: this.qaConfig.maxJpegScans,
    });
    if (!inspected.ok || inspected.header.format !== "png") {
      throw new ArtworkError("card_front_invalid");
    }
    const { x, y, side } = entry.codeArea;
    if (x + side > inspected.header.widthPx || y + side > inspected.header.heightPx) {
      throw new ArtworkError("card_front_invalid");
    }

    let decoded: PNG;
    try {
      decoded = PNG.sync.read(raw);
    } catch {
      throw new ArtworkError("card_front_invalid");
    }
    const { width, height, data } = decoded;
    if (
      width !== inspected.header.widthPx ||
      height !== inspected.header.heightPx ||
      data.length !== width * height * 4
    ) {
      throw new ArtworkError("card_front_invalid");
    }
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] !== 255) throw new ArtworkError("card_front_invalid");
    }

    const front: CardFront = {
      image: { widthPx: width, heightPx: height, rgba: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) },
      printArea: entry.printArea,
      orientation: entry.orientation,
      regions: entry.regions,
      codeArea: entry.codeArea,
    };
    return { front, bytes: data.byteLength };
  }

  private remember(key: string, front: CardFront, bytes: number): void {
    if (bytes > this.maxCacheBytes) return;
    while (this.cachedBytes + bytes > this.maxCacheBytes) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      const entry = this.cache.get(oldest)!;
      this.cache.delete(oldest);
      this.cachedBytes -= entry.bytes;
    }
    this.cache.set(key, { front, bytes });
    this.cachedBytes += bytes;
  }
}
