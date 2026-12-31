import { describe, expect, it } from "vitest";
import { QA_DEFAULT_CONFIG, qaPrintGeometry } from "../../src/qa/config.js";
import type { QaRaster } from "../../src/qa/decode.js";
import { measureQaPixels, measureQaRegions } from "../../src/qa/measure.js";
import { decideQa } from "../../src/qa/rules.js";
import type { QaBox, QaMeasurements } from "../../src/qa/types.js";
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
  return rule(image, pixels(image, assetKind === "print_composite" ? geometry : null), assetKind).reasonCodes;
}
function rule(image: QaRaster, measured: QaMeasurements["pixels"], assetKind: QaMeasurements["assetKind"] = "print_composite") {
  const base = goodMeasurements(assetKind);
  const file = { ...base.file, widthPx: image.widthPx, heightPx: image.heightPx };
  return decideQa({ ...base, file, pixels: measured }, QA_DEFAULT_CONFIG.thresholds[assetKind]);
}
const declared = (...boxes: QaBox[]) => ({ declared: boxes, faces: [] });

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
    const box = (x: number) => declared({ x, y: 0.4, width: 0.2, height: 0.2 });
    expect(measureQaRegions(blurPlane, box(0.25 / 7.25), geometry).minSafeMarginIn).toBeCloseTo(0, 6);
    expect(measureQaRegions(blurPlane, box(0), geometry).minSafeMarginIn).toBe(-0.25);
    expect(measureQaRegions(blurPlane, box(0.8), geometry).minSafeMarginIn).toBe(-0.25);
    expect(measureQaRegions(blurPlane, declared(), geometry)).toEqual({ declaredCount: 0, faceCount: 0, minSafeMarginIn: null, minLaplacianVariance: null });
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
      return rule(image, measured).reasonCodes;
    };
    expect(ruling(sharp)).toEqual([]);
    expect(ruling(soft)).toEqual(["image_blurry"]);

    const halfSoft = { ...sharp, rgba: sharp.rgba.map((v, i) => ((i >> 2) % w < w / 2 ? soft.rgba[i]! : v)) };
    const { blurPlane } = measureQaPixels(halfSoft, context);
    const at = (x: number) => measureQaRegions(blurPlane, declared({ x, y: 0.4, width: 0.2, height: 0.2 }), small).minLaplacianVariance!;
    expect(at(0.1)).toBeLessThan(25);
    expect(at(0.7)).toBeGreaterThan(75);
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
      const blank = flat(W, H, [...color]);
      expect(rule(blank, pixels(blank)).outcome).toBe("reject");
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

describe("sharpness of a region", () => {
  const context = { geometry, blurReferenceLongSidePx: 1600 };
  const box: QaBox = { x: 1280 / W, y: 800 / H, width: 150 / W, height: 150 / H };

  it("looks only inside the box: a blank box in sharp surroundings has no detail", () => {
    for (const padding of [0, 2]) {
      const inside = (x: number, y: number) => x >= 1280 - padding && x < 1430 + padding && y >= 800 - padding && y < 950 + padding;
      const { blurPlane } = measureQaPixels(overlay(good, inside, [255, 255, 255, 255]), context);
      expect(measureQaRegions(blurPlane, declared(box), geometry).minLaplacianVariance).toBe(0);
      expect(measureQaRegions(blurPlane, { declared: [], faces: [box] }, geometry).minLaplacianVariance).toBe(0);
    }
  });

  it("holds after scaling down and for boxes that do not end on a pixel", () => {
    const small = qaPrintGeometry({ ...area, requiredDpi: 40 }, "landscape"); // 290 x 210
    for (const [w, h] of [[290, 210], [391, 283], [580, 420], [1013, 734]] as const) {
      const blank: QaBox = { x: 0.3003, y: 0.4007, width: 0.1511, height: 0.2203 };
      const inside = (x: number, y: number) =>
        x + 0.5 >= blank.x * w && x + 0.5 <= (blank.x + blank.width) * w && y + 0.5 >= blank.y * h && y + 0.5 <= (blank.y + blank.height) * h;
      const { blurPlane } = measureQaPixels(overlay(mosaic(w, h), inside, [255, 255, 255, 255]), { ...context, geometry: small });
      expect(measureQaRegions(blurPlane, declared(blank), small).minLaplacianVariance, `${w}x${h}`).toBe(0);
    }
  });

  it("does not judge a box with too few pixels, and one such box is enough to leave the result open", () => {
    const { blurPlane } = measureQaPixels(good, context);
    const sized = (px: number): QaBox => ({ x: 600 / W, y: 600 / H, width: px / W, height: px / H });
    expect(measureQaRegions(blurPlane, declared(sized(13)), geometry).minLaplacianVariance).toBeNull(); // 7 x 7 samples
    expect(measureQaRegions(blurPlane, declared(sized(14)), geometry).minLaplacianVariance).not.toBeNull(); // 8 x 8 = 64
    expect(measureQaRegions(blurPlane, declared(box, sized(5)), geometry).minLaplacianVariance).toBeNull();
    expect(measureQaRegions(blurPlane, declared(sized(5), box), geometry)).toMatchObject({ declaredCount: 2, minLaplacianVariance: null });
  });
});

describe("blur score across sizes", () => {
  const small = qaPrintGeometry({ ...area, requiredDpi: 40 }, "landscape"); // reference 290 x 210
  /** The same picture cut to size, as in the review: only a column or two of content differs. */
  const crop = (image: QaRaster, w: number, h: number) => paint(w, h, (x, y) => {
    const o = (y * image.widthPx + x) * 4;
    return [image.rgba[o]!, image.rgba[o + 1]!, image.rgba[o + 2]!];
  });
  /** Ratios between neighbours. A picture with finer detail than these takes a larger step: see the tests below. */
  const steps = (values: number[]) => values.slice(1).map((v, i) => Math.max(v, values[i]!) / Math.min(v, values[i]!));

  it.each([
    ["1x", 290, 210, 0],
    ["2x, blurred", 580, 420, 3],
    ["3x", 870, 630, 0],
  ])("print composite: no large step around %s", (_name, w, h, radius) => {
    const full = mosaic(w + 3, h + 3, 12);
    const picture = radius ? blur(full, radius) : full;
    const score = (dw: number, dh: number) =>
      measureQaPixels(crop(picture, w + dw, h + dh), { geometry: small, blurReferenceLongSidePx: 1600 }).pixels.laplacianVariance!;
    for (const values of [[-3, -2, -1, 0, 1, 2, 3].map((d) => score(d, 0)), [-3, -2, -1, 0, 1, 2, 3].map((d) => score(d, d))]) {
      expect(Math.max(...steps(values)), values.join(" ")).toBeLessThan(1.2);
    }
  });

  it("customer photo: no large step around the reference size and its double", () => {
    for (const size of [240, 480]) {
      const picture = mosaic(size + 3, 180, 10);
      const values = [-3, -2, -1, 0, 1, 2, 3].map((d) =>
        measureQaPixels(crop(picture, size + d, 180), { geometry: null, blurReferenceLongSidePx: 240 }).pixels.laplacianVariance!);
      expect(Math.max(...steps(values)), values.join(" ")).toBeLessThan(1.2);
    }
  });
});

describe("blur score one pixel apart, at the limit", () => {
  // Pinned on purpose: the spline runs at both sizes, but at 1:1 every output pixel sits on an input pixel
  // and one pixel larger most of them fall between two, which softens fine grain more. So the same grain
  // passes at one size and not at the next. A change of the filter shows up here.
  const limit = QA_DEFAULT_CONFIG.thresholds.print_composite.minLaplacianVariance;
  const grain = (w: number, h: number) => paint(w, h, (x, y) => {
    const v = 120 + Math.round((hash2(x, y) / 99 - 0.5) * 16);
    return [v, v, v];
  });

  it("print composite: 290 x 210 passes, 291 x 211 does not", () => {
    const geometry = qaPrintGeometry({ ...area, requiredDpi: 40 }, "landscape");
    const at = (d: number) => measureQaPixels(grain(290 + d, 210 + d), { geometry, blurReferenceLongSidePx: 1600 });
    const [exact, larger] = [at(0), at(1)];
    expect([exact, larger].map(({ blurPlane: { width, height } }) => [width, height])).toEqual([[290, 210], [290, 210]]);
    const scores = [exact, larger].map((m) => m.pixels.laplacianVariance!);
    expect(scores).toEqual([43.378725, 33.706263]);
    expect(scores.map((v) => v >= limit)).toEqual([true, false]);
  });

  it("customer photo: 1600 x 200 passes, 1601 x 200 does not", () => {
    const scores = [1600, 1601].map((w) => measureQaPixels(grain(w, 200), { geometry: null, blurReferenceLongSidePx: 1600 }).pixels.laplacianVariance!);
    expect(scores).toEqual([43.454526, 38.469251]);
    expect(scores.map((v) => v >= limit)).toEqual([true, false]);
  });
});

describe("exact pixel limits", () => {
  const grey = (v: number): [number, number, number] => [v, v, v];
  /** Every other column has the first value. */
  const stripes = (a: number, b: number) => pixels(paint(100, 80, (x) => grey(x % 2 ? b : a)), null);

  it("clips at 3 and 252", () => {
    expect([stripes(3, 128).shadowClipFraction, stripes(4, 128).shadowClipFraction]).toEqual([0.5, 0]);
    expect([stripes(252, 128).highlightClipFraction, stripes(251, 128).highlightClipFraction]).toEqual([0.5, 0]);
  });

  it("counts a colour as the same up to a distance of 12", () => {
    // Columns: two thirds 100, one third 100 + d. The most common colour is exactly 100.
    const share = (d: number) => pixels(paint(99, 80, (x) => grey(x % 3 ? 100 : 100 + d)), null).dominantColorFraction;
    expect([share(12), share(13)]).toEqual([1, 0.666667]);
  });

  it("ends a flat band only where the content differs by more than 24", () => {
    const band = (d: number) => pixels(paint(W / 5, H / 5, (x, y) => grey(y < 30 ? 100 : 100 + d + (x % 2) * 30))).flatBandIn;
    expect([band(24), band(25)]).toEqual([0, 0.5]);
  });

  it("ends a flat band where 70 percent of the line changes", () => {
    const image = paint(W / 5, H / 5, (x, y) => grey(y < 5 || x % 10 >= 7 ? 100 : 160));
    expect(pixels(image).flatBandIn).toBeCloseTo(5 / 60, 5);
  });

  it("calls a tile empty below a spread of 3", () => {
    const share = (spread: number) => pixels(paint(W / 5, H / 5, (x) => grey(x % 2 ? 100 + 2 * spread : 100))).safeZoneContentFraction;
    // Tiles are 25 pixels wide, so stripes 6 apart spread 2.998 and stripes 7 apart 3.497.
    expect([share(3), share(3.5)]).toEqual([0, 1]);
  });
});

function hash2(x: number, y: number): number {
  return (Math.imul(x * 73856093 ^ y * 19349663, 2654435761) >>> 8) % 100;
}
