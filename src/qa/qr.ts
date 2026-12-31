import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { decodeQR, type FinderPoints } from "qr/decode.js";
import type { QaRaster } from "./decode.js";
import type { QrVerifier, QrVerifyRequest } from "./ports.js";
import type { QaBox } from "./types.js";

/** Kept around the declared box, so a box drawn tightly around the code still shows its quiet zone. */
const CROP_MARGIN = 0.2;
/** Longest side handed to the decoder, which is synchronous: about 20 ms of work at this size. */
const MAX_CROP_PX = 1024;
/** Difference in luma between the code and the paper around it. */
const MIN_CONTRAST = 80;

const compareKey = randomBytes(32);

/** Constant time, also for different lengths. The digests use a per-process key and are never kept. */
export function qrPayloadsEqual(a: string, b: string): boolean {
  const digest = (value: string): Buffer => createHmac("sha256", compareKey).update(value, "utf8").digest();
  return timingSafeEqual(digest(a), digest(b));
}

/** Copies one declared box out of the raster, on white, averaged down if it is very large. */
export function cropQrRegion(raster: QaRaster, box: QaBox): { image: QaRaster; scale: number } {
  const { widthPx, heightPx, rgba } = raster;
  const x0 = Math.max(0, Math.floor((box.x - box.width * CROP_MARGIN) * widthPx));
  const y0 = Math.max(0, Math.floor((box.y - box.height * CROP_MARGIN) * heightPx));
  const x1 = Math.min(widthPx, Math.ceil((box.x + box.width * (1 + CROP_MARGIN)) * widthPx));
  const y1 = Math.min(heightPx, Math.ceil((box.y + box.height * (1 + CROP_MARGIN)) * heightPx));
  const factor = Math.ceil(Math.max(x1 - x0, y1 - y0) / MAX_CROP_PX);
  const width = Math.max(1, Math.floor((x1 - x0) / factor));
  const height = Math.max(1, Math.floor((y1 - y0) / factor));
  const out = new Uint8Array(width * height * 4);
  for (let y = 0, o = 0; y < height; y++) {
    for (let x = 0; x < width; x++, o += 4) {
      const sum = [0, 0, 0];
      let n = 0;
      for (let sy = y0 + y * factor; sy < Math.min(y1, y0 + (y + 1) * factor); sy++) {
        for (let sx = x0 + x * factor; sx < Math.min(x1, x0 + (x + 1) * factor); sx++, n++) {
          const i = (sy * widthPx + sx) * 4;
          const alpha = rgba[i + 3]! / 255;
          for (let c = 0; c < 3; c++) sum[c]! += rgba[i + c]! * alpha + 255 * (1 - alpha);
        }
      }
      for (let c = 0; c < 3; c++) out[o + c] = Math.round(sum[c]! / n);
      out[o + 3] = 255;
    }
  }
  return { image: { widthPx: width, heightPx: height, rgba: out }, scale: 1 / factor };
}

/**
 * Reads the code back from the finished pixels with the pure-JavaScript `qr` package. That decoder is
 * more forgiving than a phone (it reads codes with no margin, inverted codes and one-pixel modules),
 * so a code that decodes must also be large enough, dark on light and clear of the artwork.
 */
export class PixelQrVerifier implements QrVerifier {
  readonly verifierId = "qr-0.7.2-pixel-v1";

  async verify({ image, pixelsPerInch, minModuleIn, expectedPayload }: QrVerifyRequest): Promise<"verified" | "unreadable" | "mismatch"> {
    let points: FinderPoints | undefined;
    let text: string;
    try {
      text = decodeQR(
        { width: image.widthPx, height: image.heightPx, data: image.rgba },
        // A fixed effort and no time limit: the same pixels always get the same answer.
        { format: "RGBA", effort: 4, timeLimit: Infinity, pointsOnDetect: (found) => (points = found) },
      );
    } catch {
      return "unreadable"; // the library's message is dropped on purpose
    }
    if (!qrPayloadsEqual(text, expectedPayload)) return "mismatch";
    if (!points) return "unreadable";
    const modulePx = Math.min(points.tl.moduleSize, points.tr.moduleSize, points.bl.moduleSize);
    if (!(modulePx / pixelsPerInch >= minModuleIn)) return "unreadable";
    return hasQuietZone(image, points, modulePx) ? "verified" : "unreadable";
  }
}

/** The first two modules around the code must be plain and clearly lighter than the code itself. */
function hasQuietZone(image: QaRaster, points: FinderPoints, modulePx: number): boolean {
  const lumaAt = (x: number, y: number): number => {
    const px = Math.round(x);
    const py = Math.round(y);
    if (px < 0 || py < 0 || px >= image.widthPx || py >= image.heightPx) return Number.NaN; // no margin to look at
    const i = (py * image.widthPx + px) * 4;
    return (77 * image.rgba[i]! + 150 * image.rgba[i + 1]! + 29 * image.rgba[i + 2]!) / 256;
  };
  const dark = Math.max(...[points.tl, points.tr, points.bl].map((p) => lumaAt(p.x, p.y)));
  const corners = points.bounds;
  const cx = corners.reduce((sum, p) => sum + p.x, 0) / 4;
  const cy = corners.reduce((sum, p) => sum + p.y, 0) / 4;
  const side = Math.hypot(corners[1].x - corners[0].x, corners[1].y - corners[0].y);
  for (const modules of [0.5, 1.5]) {
    const grow = 1 + (2 * modules * modulePx) / side;
    for (let edge = 0; edge < 4; edge++) {
      const from = corners[edge]!;
      const to = corners[(edge + 1) % 4]!;
      for (let i = 0; i < 64; i++) {
        const x = cx + (from.x + ((to.x - from.x) * i) / 64 - cx) * grow;
        const y = cy + (from.y + ((to.y - from.y) * i) / 64 - cy) * grow;
        if (!(lumaAt(x, y) - dark >= MIN_CONTRAST)) return false;
      }
    }
  }
  return true;
}
