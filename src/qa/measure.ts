import type { QaPrintGeometry } from "./config.js";
import type { QaRaster } from "./decode.js";
import type { QaBox, QaPixelMeasurements, QaRegionMeasurements } from "./types.js";

/** Values are rounded once here, so a stored record always reproduces its own decision. */
const round = (value: number): number => Math.round(value * 1e6) / 1e6;

export interface QaLumaPlane {
  width: number;
  height: number;
  data: Uint8Array;
}

/** A single colour is "the same" within this distance on every channel; it absorbs JPEG noise. */
const SAME_COLOR = 12;
/** Past an edge band, a pixel this far off clearly belongs to different content. */
const DIFFERENT_COLOR = 24;
const SAFE_ZONE_TILES = 16;
const TILE_DETAIL_STDDEV = 3;

/**
 * One pass over the pixels, composited on white the way ink meets paper. Returns the numbers plus a
 * small luma plane for region checks, so the full raster can be released before the model call.
 */
export function measureQaPixels(
  raster: QaRaster,
  context: { geometry: QaPrintGeometry | null; blurReferenceLongSidePx: number },
): { pixels: QaPixelMeasurements; blurPlane: QaLumaPlane } {
  const { widthPx: width, heightPx: height, rgba } = raster;
  const total = width * height;
  const luma = new Uint8Array(total);
  const histogram = new Uint32Array(4096);
  let transparent = 0;
  let sum = 0;
  let sumSquares = 0;
  let shadows = 0;
  let highlights = 0;

  for (let i = 0, o = 0; i < total; i++, o += 4) {
    const alpha = rgba[o + 3]!;
    if (alpha !== 255) {
      transparent++;
      for (let c = 0; c < 3; c++) rgba[o + c] = Math.round((rgba[o + c]! * alpha + 255 * (255 - alpha)) / 255);
    }
    const r = rgba[o]!;
    const g = rgba[o + 1]!;
    const b = rgba[o + 2]!;
    const y = (77 * r + 150 * g + 29 * b) >> 8;
    luma[i] = y;
    sum += y;
    sumSquares += y * y;
    if (y <= 3) shadows++;
    if (y >= 252) highlights++;
    histogram[((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4)]!++;
  }

  const mean = sum / total;
  const geometry = context.geometry;
  const plane: QaLumaPlane = { width, height, data: luma };
  const factor = geometry
    ? Math.min(width / geometry.requiredWidthPx, height / geometry.requiredHeightPx)
    : Math.max(width, height) / context.blurReferenceLongSidePx;
  const blurPlane = shrink(plane, Math.max(1, Math.floor(factor)));

  return {
    blurPlane,
    pixels: {
      effectiveDpi: geometry ? round(Math.min(width / geometry.fullWidthIn, height / geometry.fullHeightIn)) : null,
      aspectDeviation: geometry ? round(Math.abs(width / height / (geometry.fullWidthIn / geometry.fullHeightIn) - 1)) : null,
      flatBandIn: geometry
        ? round(
            Math.max(
              Math.max(edgeBand(raster, "top"), edgeBand(raster, "bottom")) / (height / geometry.fullHeightIn),
              Math.max(edgeBand(raster, "left"), edgeBand(raster, "right")) / (width / geometry.fullWidthIn),
            ),
          )
        : null,
      safeZoneContentFraction: geometry ? round(safeZoneContent(plane, geometry)) : null,
      shortSidePx: Math.min(width, height),
      transparentFraction: transparent / total, // unrounded: the limit is zero, so one pixel must count
      laplacianVariance: round(laplacianVariance(blurPlane, 0, 0, blurPlane.width, blurPlane.height)),
      meanLuma: round(mean),
      lumaStdDev: round(Math.sqrt(Math.max(0, sumSquares / total - mean * mean))),
      shadowClipFraction: round(shadows / total),
      highlightClipFraction: round(highlights / total),
      dominantColorFraction: round(dominantColor(rgba, histogram, total)),
    },
  };
}

/** Sharpness and distance to the safe line for each declared region and each face the model found. */
export function measureQaRegions(plane: QaLumaPlane, boxes: readonly QaBox[], geometry: QaPrintGeometry | null): QaRegionMeasurements {
  if (boxes.length === 0) return { count: 0, minSafeMarginIn: null, minLaplacianVariance: null };
  let minVariance = Infinity;
  let minMargin = Infinity;
  for (const box of boxes) {
    const x0 = Math.floor(box.x * plane.width);
    const y0 = Math.floor(box.y * plane.height);
    const x1 = Math.min(plane.width, Math.ceil((box.x + box.width) * plane.width));
    const y1 = Math.min(plane.height, Math.ceil((box.y + box.height) * plane.height));
    minVariance = Math.min(minVariance, laplacianVariance(plane, x0, y0, x1, y1));
    if (geometry) {
      const inset = geometry.bleedIn + geometry.safeInsetIn;
      minMargin = Math.min(
        minMargin,
        box.x * geometry.fullWidthIn - inset,
        box.y * geometry.fullHeightIn - inset,
        (1 - box.x - box.width) * geometry.fullWidthIn - inset,
        (1 - box.y - box.height) * geometry.fullHeightIn - inset,
      );
    }
  }
  return {
    count: boxes.length,
    minSafeMarginIn: geometry ? round(minMargin) : null,
    minLaplacianVariance: round(minVariance),
  };
}

/** Variance of the 4-neighbour Laplacian over [x0,x1) x [y0,y1). An area too small to judge gives 0. */
function laplacianVariance(plane: QaLumaPlane, x0: number, y0: number, x1: number, y1: number): number {
  const { width, height, data } = plane;
  let n = 0;
  let sum = 0;
  let sumSquares = 0;
  for (let y = Math.max(1, y0); y < Math.min(height - 1, y1); y++) {
    for (let x = Math.max(1, x0); x < Math.min(width - 1, x1); x++) {
      const i = y * width + x;
      const value = data[i - 1]! + data[i + 1]! + data[i - width]! + data[i + width]! - 4 * data[i]!;
      n++;
      sum += value;
      sumSquares += value * value;
    }
  }
  return n < 64 ? 0 : sumSquares / n - (sum / n) ** 2;
}

/** Box average by a whole factor, so the blur threshold means the same at 300 and 600 dpi. */
function shrink(plane: QaLumaPlane, factor: number): QaLumaPlane {
  if (factor === 1) return plane;
  const width = Math.floor(plane.width / factor);
  const height = Math.floor(plane.height / factor);
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let dy = 0; dy < factor; dy++) {
        const row = (y * factor + dy) * plane.width + x * factor;
        for (let dx = 0; dx < factor; dx++) sum += plane.data[row + dx]!;
      }
      data[y * width + x] = Math.round(sum / (factor * factor));
    }
  }
  return { width, height, data };
}

/** Share of pixels close to the most common colour. */
function dominantColor(rgba: Uint8Array, histogram: Uint32Array, total: number): number {
  let mode = 0;
  for (let i = 1; i < histogram.length; i++) if (histogram[i]! > histogram[mode]!) mode = i;
  let r = 0;
  let g = 0;
  let b = 0;
  for (let o = 0; o < total * 4; o += 4) {
    if ((((rgba[o]! >> 4) << 8) | ((rgba[o + 1]! >> 4) << 4) | (rgba[o + 2]! >> 4)) !== mode) continue;
    r += rgba[o]!;
    g += rgba[o + 1]!;
    b += rgba[o + 2]!;
  }
  const n = histogram[mode]!;
  r /= n;
  g /= n;
  b /= n;
  let close = 0;
  for (let o = 0; o < total * 4; o += 4) {
    if (Math.abs(rgba[o]! - r) <= SAME_COLOR && Math.abs(rgba[o + 1]! - g) <= SAME_COLOR && Math.abs(rgba[o + 2]! - b) <= SAME_COLOR) close++;
  }
  return close / total;
}

/**
 * Depth in pixels of a flat band that runs along a whole edge and stops at a straight line: a
 * letterbox bar, an unprinted strip or the empty half of a broken render. A plain background with
 * artwork on it does not count, because its flat area never ends along the full width at once.
 */
function edgeBand(raster: QaRaster, side: "top" | "bottom" | "left" | "right"): number {
  const { widthPx: width, heightPx: height, rgba } = raster;
  const alongRow = side === "top" || side === "bottom";
  const depth = alongRow ? height : width;
  const length = alongRow ? width : height;
  const offsetOf = (line: number, i: number): number => {
    const d = side === "top" || side === "left" ? line : depth - 1 - line;
    return (alongRow ? d * width + i : i * width + d) * 4;
  };
  const mean = [0, 0, 0];
  for (let i = 0; i < length; i++) {
    const o = offsetOf(0, i);
    for (let c = 0; c < 3; c++) mean[c]! += rgba[o + c]! / length;
  }
  const shareBeyond = (line: number, distance: number): number => {
    let count = 0;
    for (let i = 0; i < length; i++) {
      const o = offsetOf(line, i);
      if (
        Math.abs(rgba[o]! - mean[0]!) > distance ||
        Math.abs(rgba[o + 1]! - mean[1]!) > distance ||
        Math.abs(rgba[o + 2]! - mean[2]!) > distance
      ) count++;
    }
    return count / length;
  };
  let band = 0;
  while (band < depth && shareBeyond(band, SAME_COLOR) <= 0.01) band++;
  if (band === 0 || band === depth) return 0; // a fully flat image is caught as blank
  for (let line = band; line < Math.min(depth, band + 4); line++) {
    if (shareBeyond(line, DIFFERENT_COLOR) >= 0.6) return band;
  }
  return 0;
}

/** Share of tiles inside the safe zone that hold any detail at all. */
function safeZoneContent(plane: QaLumaPlane, geometry: QaPrintGeometry): number {
  const inset = geometry.bleedIn + geometry.safeInsetIn;
  const x0 = Math.ceil((inset / geometry.fullWidthIn) * plane.width);
  const y0 = Math.ceil((inset / geometry.fullHeightIn) * plane.height);
  const tileW = Math.floor((plane.width - 2 * x0) / SAFE_ZONE_TILES);
  const tileH = Math.floor((plane.height - 2 * y0) / SAFE_ZONE_TILES);
  if (tileW < 1 || tileH < 1) return 0;
  let detailed = 0;
  for (let ty = 0; ty < SAFE_ZONE_TILES; ty++) {
    for (let tx = 0; tx < SAFE_ZONE_TILES; tx++) {
      let sum = 0;
      let sumSquares = 0;
      for (let y = 0; y < tileH; y++) {
        const row = (y0 + ty * tileH + y) * plane.width + x0 + tx * tileW;
        for (let x = 0; x < tileW; x++) {
          const v = plane.data[row + x]!;
          sum += v;
          sumSquares += v * v;
        }
      }
      const n = tileW * tileH;
      if (Math.sqrt(Math.max(0, sumSquares / n - (sum / n) ** 2)) >= TILE_DETAIL_STDDEV) detailed++;
    }
  }
  return detailed / SAFE_ZONE_TILES ** 2;
}
