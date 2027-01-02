import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArtworkError } from "../../src/cards/artwork.js";
import { CatalogArtworkPort } from "../../src/cards/catalog-artwork.js";
import { QA_DEFAULT_CONFIG } from "../../src/qa/config.js";
import { ServerConfigError } from "../../src/server/config.js";

function makePng(width: number, height: number, alpha = 255): Buffer {
  const png = new PNG({ width, height });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = 120;
    png.data[i + 1] = 160;
    png.data[i + 2] = 200;
    png.data[i + 3] = alpha;
  }
  return PNG.sync.write(png);
}

/** Valid minimal PNG header claiming huge dimensions (10000x10000 = 100 MP > 16 MP limit) without real pixel data. */
function makeBombHeaderPng(width: number, height: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from("IHDR");
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // color type RGB
  const ihdrCrc = Buffer.alloc(4);
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, ihdrCrc, iend]);
}

const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

describe("CatalogArtworkPort", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rapt-artwork-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("loads verified opaque PNG fronts, maps qaProduct geometry, and prefers edition overrides", async () => {
    const globe = makePng(300, 220);
    const editionGlobe = makePng(320, 240);
    writeFileSync(join(dir, "snow-globe.png"), globe);
    writeFileSync(join(dir, "snow-globe-v2.png"), editionGlobe);
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        version: "catalog-2027-01-02",
        fronts: {
          "snow-globe": {
            file: "snow-globe.png",
            sha256: sha256(globe),
            printArea: "front",
            orientation: "landscape",
            codeArea: { x: 40, y: 20, side: 150 },
            qaProduct: "GLOBAL-GRE-MOH-7X5-BLA",
          },
          "snow-globe@ed_v2": {
            file: "snow-globe-v2.png",
            sha256: sha256(editionGlobe),
            printArea: "front",
            orientation: "landscape",
            codeArea: { x: 40, y: 20, side: 150 },
            qaProduct: "GLOBAL-GRE-MOH-7X5-BLA",
          },
        },
      }),
    );

    const port = new CatalogArtworkPort(dir);
    expect(port.version).toMatch(/^catalog-2027-01-02\+[0-9a-f]{12}$/);
    expect(() => port.verifyAll()).not.toThrow();
    expect(port.qaConfig.products["snow-globe"]?.front).toEqual(QA_DEFAULT_CONFIG.products["GLOBAL-GRE-MOH-7X5-BLA"]!.front);
    expect(QA_DEFAULT_CONFIG.products["snow-globe"]).toBeUndefined();

    const base = await port.front({ sku: "snow-globe", editionId: "ed_v1" }, { signal: new AbortController().signal });
    expect(base.image.widthPx).toBe(300);
    expect(base.image.heightPx).toBe(220);

    const overridden = await port.front({ sku: "snow-globe", editionId: "ed_v2" }, { signal: new AbortController().signal });
    expect(overridden.image.widthPx).toBe(320);
    expect(overridden.image.heightPx).toBe(240);

    // Inherited object prototype properties must fail closed as ArtworkError, not TypeError.
    await expect(port.front({ sku: "constructor", editionId: "ed_1" }, { signal: new AbortController().signal })).rejects.toThrow(ArtworkError);
  });

  it("rejects conflicting QA geometry across editions of one SKU and fails verifyAll on broken fronts", () => {
    const customQa = structuredClone(QA_DEFAULT_CONFIG);
    customQa.products["ALT-PRODUCT"] = {
      front: { ...QA_DEFAULT_CONFIG.products["GLOBAL-GRE-MOH-7X5-BLA"]!.front!, trimWidthIn: 6 },
    };
    const img = makePng(200, 200);
    writeFileSync(join(dir, "a.png"), img);
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        version: "v1",
        fronts: {
          "snow-globe@ed1": { file: "a.png", sha256: sha256(img), printArea: "front", orientation: "landscape", codeArea: { x: 10, y: 10, side: 50 }, qaProduct: "GLOBAL-GRE-MOH-7X5-BLA" },
          "snow-globe@ed2": { file: "a.png", sha256: sha256(img), printArea: "front", orientation: "landscape", codeArea: { x: 10, y: 10, side: 50 }, qaProduct: "ALT-PRODUCT" },
        },
      }),
    );
    expect(() => new CatalogArtworkPort(dir, customQa)).toThrow("Conflicting QA print geometry");

    // Missing file fails verifyAll() at startup
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        version: "v1",
        fronts: {
          "snow-globe": { file: "missing.png", sha256: "a".repeat(64), printArea: "front", orientation: "landscape", codeArea: { x: 10, y: 10, side: 50 }, qaProduct: "GLOBAL-GRE-MOH-7X5-BLA" },
        },
      }),
    );
    const port = new CatalogArtworkPort(dir);
    expect(() => port.verifyAll()).toThrow(ServerConfigError);

    // Order-independent two-pass resolution: edition without qaProduct listed BEFORE mapped base SKU succeeds
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        version: "v1",
        fronts: {
          "snow-globe@ed2": { file: "a.png", sha256: sha256(img), printArea: "front", orientation: "landscape", codeArea: { x: 10, y: 10, side: 50 } },
          "snow-globe": { file: "a.png", sha256: sha256(img), printArea: "front", orientation: "landscape", codeArea: { x: 10, y: 10, side: 50 }, qaProduct: "GLOBAL-GRE-MOH-7X5-BLA" },
        },
      }),
    );
    expect(new CatalogArtworkPort(dir).qaConfig.products["snow-globe"]?.front).toBeDefined();

    // 81-char SKU or prototype key ("constructor") rejected at startup
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        version: "v1",
        fronts: {
          ["s".repeat(81)]: { file: "a.png", sha256: sha256(img), printArea: "front", orientation: "landscape", codeArea: { x: 10, y: 10, side: 50 }, qaProduct: "GLOBAL-GRE-MOH-7X5-BLA" },
        },
      }),
    );
    expect(() => new CatalogArtworkPort(dir)).toThrow(ServerConfigError);
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        version: "v1",
        fronts: {
          constructor: { file: "a.png", sha256: sha256(img), printArea: "front", orientation: "landscape", codeArea: { x: 10, y: 10, side: 50 } },
        },
      }),
    );
    expect(() => new CatalogArtworkPort(dir)).toThrow(ServerConfigError);
  });

  it("rejects oversized PNG headers BEFORE invoking PNG.sync.read (decompression-bomb guard)", async () => {
    const bomb = makeBombHeaderPng(10_000, 10_000);
    writeFileSync(join(dir, "bomb.png"), bomb);
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        version: "v1",
        fronts: {
          bomb: {
            file: "bomb.png",
            sha256: sha256(bomb),
            printArea: "front",
            orientation: "landscape",
            codeArea: { x: 10, y: 10, side: 100 },
            qaProduct: "GLOBAL-GRE-MOH-7X5-BLA",
          },
        },
      }),
    );
    const readSpy = vi.spyOn(PNG.sync, "read");
    const port = new CatalogArtworkPort(dir);
    await expect(port.front({ sku: "bomb", editionId: "ed_1" }, { signal: new AbortController().signal })).rejects.toThrow(ArtworkError);
    expect(readSpy).not.toHaveBeenCalled();
  });

  it("bounds decoded RGBA cache by total bytes with LRU eviction", async () => {
    const a = makePng(100, 100); // 40,000 RGBA bytes
    const b = makePng(100, 100);
    writeFileSync(join(dir, "a.png"), a);
    writeFileSync(join(dir, "b.png"), b);
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        version: "v1",
        fronts: {
          a: { file: "a.png", sha256: sha256(a), printArea: "front", orientation: "landscape", codeArea: { x: 10, y: 10, side: 50 }, qaProduct: "GLOBAL-GRE-MOH-7X5-BLA" },
          b: { file: "b.png", sha256: sha256(b), printArea: "front", orientation: "landscape", codeArea: { x: 10, y: 10, side: 50 }, qaProduct: "GLOBAL-GRE-MOH-7X5-BLA" },
        },
      }),
    );
    const port = new CatalogArtworkPort(dir, QA_DEFAULT_CONFIG, 50_000); // Fits only 1 front
    const signal = new AbortController().signal;
    await port.front({ sku: "a", editionId: "ed_1" }, { signal });
    expect(port.cacheUsageBytes).toBe(40_000);
    await port.front({ sku: "b", editionId: "ed_1" }, { signal });
    expect(port.cacheUsageBytes).toBe(40_000);
  });

  it("rejects digest mismatch, transparent pixels, out-of-bounds codeArea, and symlink escape", async () => {
    const valid = makePng(200, 200);
    const transparent = makePng(200, 200, 128);
    const outsideDir = mkdtempSync(join(tmpdir(), "rapt-outside-"));
    try {
      const escaped = makePng(200, 200);
      writeFileSync(join(outsideDir, "escaped.png"), escaped);
      symlinkSync(join(outsideDir, "escaped.png"), join(dir, "link.png"));
      writeFileSync(join(dir, "bad-hash.png"), valid);
      writeFileSync(join(dir, "alpha.png"), transparent);
      writeFileSync(join(dir, "oob.png"), valid);
      writeFileSync(
        join(dir, "manifest.json"),
        JSON.stringify({
          version: "v1",
          fronts: {
            "bad-hash": { file: "bad-hash.png", sha256: "0".repeat(64), printArea: "front", orientation: "landscape", codeArea: { x: 10, y: 10, side: 100 }, qaProduct: "GLOBAL-GRE-MOH-7X5-BLA" },
            alpha: { file: "alpha.png", sha256: sha256(transparent), printArea: "front", orientation: "landscape", codeArea: { x: 10, y: 10, side: 100 }, qaProduct: "GLOBAL-GRE-MOH-7X5-BLA" },
            oob: { file: "oob.png", sha256: sha256(valid), printArea: "front", orientation: "landscape", codeArea: { x: 150, y: 10, side: 100 }, qaProduct: "GLOBAL-GRE-MOH-7X5-BLA" },
            link: { file: "link.png", sha256: sha256(escaped), printArea: "front", orientation: "landscape", codeArea: { x: 10, y: 10, side: 100 }, qaProduct: "GLOBAL-GRE-MOH-7X5-BLA" },
          },
        }),
      );

      const port = new CatalogArtworkPort(dir);
      const signal = new AbortController().signal;
      for (const sku of ["bad-hash", "alpha", "oob", "link", "missing-sku"]) {
        await expect(port.front({ sku, editionId: "ed_1" }, { signal })).rejects.toThrow(ArtworkError);
      }
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("fails closed on empty catalog, over-long printArea, missing QA geometry, traversal, and unknown qaProduct", () => {
    expect(() => new CatalogArtworkPort("relative/path")).toThrow(ServerConfigError);
    expect(() => new CatalogArtworkPort(join(dir, "missing"))).toThrow(ServerConfigError);

    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ version: "v1", fronts: {} }));
    expect(() => new CatalogArtworkPort(dir)).toThrow(ServerConfigError);

    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        version: "v1",
        fronts: {
          bad: { file: "ok.png", sha256: "a".repeat(64), printArea: "a".repeat(41), orientation: "landscape", codeArea: { x: 0, y: 0, side: 10 }, qaProduct: "GLOBAL-GRE-MOH-7X5-BLA" },
        },
      }),
    );
    expect(() => new CatalogArtworkPort(dir)).toThrow(ServerConfigError);

    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        version: "v1",
        fronts: {
          "unmapped-sku": { file: "ok.png", sha256: "a".repeat(64), printArea: "front", orientation: "landscape", codeArea: { x: 0, y: 0, side: 10 } },
        },
      }),
    );
    expect(() => new CatalogArtworkPort(dir)).toThrow("Missing QA print geometry");

    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        version: "v1",
        fronts: {
          bad: { file: "../escape.png", sha256: "a".repeat(64), printArea: "front", orientation: "landscape", codeArea: { x: 0, y: 0, side: 10 }, qaProduct: "GLOBAL-GRE-MOH-7X5-BLA" },
        },
      }),
    );
    expect(() => new CatalogArtworkPort(dir)).toThrow(ServerConfigError);

    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        version: "v1",
        fronts: {
          bad: { file: "ok.png", sha256: "a".repeat(64), printArea: "front", orientation: "landscape", codeArea: { x: 0, y: 0, side: 10 }, qaProduct: "NO-SUCH-PRODUCT" },
        },
      }),
    );
    expect(() => new CatalogArtworkPort(dir)).toThrow(ServerConfigError);
  });
});
