import { describe, expect, it } from "vitest";
import { QA_DEFAULT_CONFIG, qaPrintGeometry } from "../../src/qa/config.js";
import type { QaRaster } from "../../src/qa/decode.js";
import { measureQaPixels, measureQaRegions } from "../../src/qa/measure.js";
import { decideQa } from "../../src/qa/rules.js";
import type { QaMeasurements } from "../../src/qa/types.js";
import { blur, flat, gradient, mosaic, overlay, paint } from "./images.js";
import { goodMeasurements } from "./records.js";

const area = QA_DEFAULT_CONFIG.products["GLOBAL-GRE-MOH-7X5-BLA"]!.front!;
const geometry = qaPrintGeometry(area, "landscape");
const W = geometry.requiredWidthPx;
const H = geometry.requiredHeightPx;
const pixels = (image: QaRaster, g: typeof geometry | null = geometry) =>
  measureQaPixels(image, { geometry: g, blurReferenceLongSidePx: 1600 }).pixels;

/** Measures an image and rules on it with the shipped thresholds, everything else being fine. */
function codes(image: QaRaster, assetKind: QaMeasurements["assetKind"] = "print_composite"): string[] {
  const base = goodMeasurements(assetKind);
  return decideQa({ ...base, pixels: pixels(image, assetKind === "print_composite" ? geometry : null) }, QA_DEFAULT_CONFIG).reasonCodes;
}

const good = mosaic(W, H);

describe("print geometry", () => {
  it("derives the required pixels from the configured print area", () => {
    expect([W, H]).toEqual([2175, 1575]);
    expect(qaPrintGeometry(area, "portrait")).toMatchObject({ requiredWidthPx: 1575, requiredHeightPx: 2175 });
  });

  it("passes a sharp full-size composite", () => {
    expect(codes(good)).toEqual([]);
    expect(pixels(good)).toMatchObject({ effectiveDpi: 300, aspectDeviation: 0, flatBandIn: 0, transparentFraction: 0 });
  });

  it("flags low resolution in two bands", () => {
    expect(codes(mosaic(1160, 840))).toEqual(["dpi_below_minimum"]); // 160 dpi
    expect(codes(mosaic(580, 420))).toEqual(["dpi_far_below_minimum"]); // 80 dpi
  });

  it("flags a file without bleed and a file in the wrong orientation", () => {
    expect(codes(mosaic(2100, 1500))).toEqual(["dpi_below_minimum", "aspect_ratio_mismatch"]);
    expect(codes(mosaic(H, W))).toContain("aspect_ratio_mismatch");
  });
});

describe("bleed and safe zone", () => {
  it.each([
    ["white strip on the left", (x: number) => x < 30],
    ["black bars top and bottom", (_: number, y: number) => y < 120 || y >= H - 120],
    ["half-finished render", (_: number, y: number) => y > H / 2],
    ["white frame", (x: number, y: number) => x < 60 || y < 60 || x >= W - 60 || y >= H - 60],
  ])("flags a %s", (_name, where) => {
    expect(codes(overlay(good, where, [255, 255, 255, 255]))).toContain("flat_band_at_edge");
  });

  it("measures the depth of the band and allows one within tolerance", () => {
    expect(pixels(overlay(good, (x) => x < 30, [255, 255, 255, 255])).flatBandIn).toBeCloseTo(0.1, 3);
    expect(codes(overlay(good, (x) => x < 6, [255, 255, 255, 255]))).toEqual([]);
    expect(codes(overlay(good, (x) => x < 7, [255, 255, 255, 255]))).toEqual(["flat_band_at_edge"]);
  });

  it("does not mistake a plain background for a bar", () => {
    const art = overlay(good, (x, y) => (x - W / 2) ** 2 / (W * 0.42) ** 2 + (y - H / 2) ** 2 / (H * 0.42) ** 2 > 1, [235, 225, 210, 255]);
    expect(pixels(art).flatBandIn).toBe(0);
  });

  it("flags artwork that misses the safe zone", () => {
    const inset = 0.25 * 300;
    const onlyBorder = overlay(good, (x, y) => x >= inset && x < W - inset && y >= inset && y < H - inset, [120, 120, 120, 255]);
    expect(codes(onlyBorder)).toContain("safe_zone_empty");
  });

  it("flags any transparency, and measures it on white", () => {
    expect(codes(overlay(good, (x, y) => x === 900 && y === 900, [0, 0, 0, 254]))).toEqual(["transparent_pixels"]);
    expect(pixels(flat(W, H, [0, 0, 0])).meanLuma).toBe(0);
    expect(pixels(overlay(good, () => true, [0, 0, 0, 0])).meanLuma).toBe(255);
  });

  it("measures how far critical boxes are inside the safe line", () => {
    const { blurPlane } = measureQaPixels(mosaic(W, H), { geometry, blurReferenceLongSidePx: 1600 });
    const box = (x: number) => [{ x, y: 0.4, width: 0.2, height: 0.2 }];
    expect(measureQaRegions(blurPlane, box(0.25 / 7.25), geometry).minSafeMarginIn).toBeCloseTo(0, 6);
    expect(measureQaRegions(blurPlane, box(0), geometry).minSafeMarginIn).toBe(-0.25);
    expect(measureQaRegions(blurPlane, box(0.8), geometry).minSafeMarginIn).toBe(-0.25);
    expect(measureQaRegions(blurPlane, [], geometry)).toEqual({ count: 0, minSafeMarginIn: null, minLaplacianVariance: null });
  });
});

describe("blur, exposure and blank output", () => {
  it("separates sharp from blurred, and finds blur in one region only", () => {
    // Blur is judged at the required pixel size, so a 100 dpi print area gives the same answer faster.
    const small = qaPrintGeometry({ ...area, requiredDpi: 100 }, "landscape");
    const { requiredWidthPx: w, requiredHeightPx: h } = small;
    const context = { geometry: small, blurReferenceLongSidePx: 1600 };
    const sharp = mosaic(w, h, 30);
    const soft = blur(sharp, 4);
    const ruling = (image: QaRaster) => {
      const measured = { ...measureQaPixels(image, context).pixels, effectiveDpi: 300 };
      return decideQa({ ...goodMeasurements(), pixels: measured }, QA_DEFAULT_CONFIG).reasonCodes;
    };
    expect(ruling(sharp)).toEqual([]);
    expect(ruling(soft)).toEqual(["image_blurry"]);

    const halfSoft = { ...sharp, rgba: sharp.rgba.map((v, i) => ((i >> 2) % w < w / 2 ? soft.rgba[i]! : v)) };
    const { blurPlane } = measureQaPixels(halfSoft, context);
    const at = (x: number) => measureQaRegions(blurPlane, [{ x, y: 0.4, width: 0.2, height: 0.2 }], small).minLaplacianVariance!;
    expect(at(0.1)).toBeLessThan(25);
    expect(at(0.7)).toBeGreaterThan(100);
  });

  it("judges blur at print size, so 600 dpi is not called blurry", () => {
    const fine = mosaic(W * 2, H * 2);
    expect(codes(fine)).toEqual([]);
  });

  it("flags dark, bright and clipped images", () => {
    const scaled = (f: (v: number) => number): QaRaster => ({ ...good, rgba: good.rgba.map((v, i) => (i % 4 === 3 ? 255 : f(v))) });
    expect(codes(scaled((v) => v / 6))).toContain("too_dark");
    expect(codes(scaled((v) => 225 + v / 8))).toContain("too_bright");
    const checker = (dark: boolean) => paint(W, H, (x, y) => {
      const cell = hash2(x >> 4, y >> 4);
      const v = cell < 45 ? (dark ? 0 : 255) : 90 + cell;
      return [v, v, v];
    });
    expect(codes(checker(true))).toEqual(["shadows_clipped"]);
    const mostlyWhite = paint(W, H, (x, y) => {
      const cell = hash2(x >> 4, y >> 4);
      const v = cell < 60 ? 255 : 60 + cell;
      return [v, v, v];
    });
    expect(codes(mostlyWhite)).toEqual(["highlights_clipped"]);
  });

  it("rejects blank output and escalates nearly blank output", () => {
    for (const color of [[255, 255, 255], [0, 0, 0], [180, 40, 60]] as const) {
      expect(decideQa({ ...goodMeasurements(), pixels: pixels(flat(W, H, [...color])) }, QA_DEFAULT_CONFIG).outcome).toBe("reject");
    }
    const smallArt = overlay(good, (x, y) => Math.abs(x - W / 2) > W * 0.17 || Math.abs(y - H / 2) > H * 0.17, [200, 200, 200, 255]);
    expect(codes(smallArt)).toContain("nearly_single_color");
  });

  it("does not approve a bare gradient or a photo with too few pixels", () => {
    expect(codes(gradient(W, H))).toContain("image_blurry");
    expect(codes(mosaic(1600, 1200), "customer_image")).toEqual([]);
    expect(codes(mosaic(1200, 900), "customer_image")).toEqual(["image_low_resolution"]);
    expect(codes(mosaic(500, 400), "customer_image")).toEqual(["image_too_small"]);
  });
});

function hash2(x: number, y: number): number {
  return (Math.imul(x * 73856093 ^ y * 19349663, 2654435761) >>> 8) % 100;
}
