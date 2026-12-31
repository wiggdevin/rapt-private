import { createHash } from "node:crypto";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import encodeQR from "qr";
import type { QaRaster } from "../../src/qa/decode.js";
import type { QaBox } from "../../src/qa/types.js";

/** Test images are built from numbers at run time. No photos, no drawings, nothing on disk. */
export type Rgb = [number, number, number];

export function paint(widthPx: number, heightPx: number, color: (x: number, y: number) => Rgb): QaRaster {
  const rgba = new Uint8Array(widthPx * heightPx * 4);
  for (let y = 0, o = 0; y < heightPx; y++) {
    for (let x = 0; x < widthPx; x++, o += 4) {
      const [r, g, b] = color(x, y);
      rgba[o] = r;
      rgba[o + 1] = g;
      rgba[o + 2] = b;
      rgba[o + 3] = 255;
    }
  }
  return { widthPx, heightPx, rgba };
}

export const flat = (w: number, h: number, color: Rgb): QaRaster => paint(w, h, () => color);
export const gradient = (w: number, h: number): QaRaster =>
  paint(w, h, (x) => {
    const v = 40 + Math.round((180 * x) / w);
    return [v, v, v];
  });

const hash = (x: number, y: number): number => {
  let t = Math.imul(x, 374761393) + Math.imul(y, 668265263);
  t = Math.imul(t ^ (t >>> 13), 1274126177);
  return ((t ^ (t >>> 16)) >>> 0) % 256;
};

/** Mosaic of hard-edged coloured blocks with light noise: sharp, well exposed, detail everywhere. */
export const mosaic = (w: number, h: number, block = Math.max(4, Math.round(w / 72))): QaRaster =>
  paint(w, h, (x, y) => {
    const bx = Math.floor(x / block);
    const by = Math.floor(y / block);
    const noise = hash(x, y) % 7;
    return [40 + (hash(bx, by) % 170) + noise, 40 + (hash(bx + 91, by) % 170) + noise, 40 + (hash(bx, by + 57) % 170) + noise];
  });

/** Three box blurs, close to a Gaussian. */
export function blur(image: QaRaster, radius: number): QaRaster {
  const { widthPx: w, heightPx: h } = image;
  let source = Float32Array.from(image.rgba);
  for (let pass = 0; pass < 3; pass++) {
    for (const [lines, length, lineStep, step] of [[h, w, w * 4, 4], [w, h, 4, w * 4]] as const) {
      const out = new Float32Array(source.length);
      for (let line = 0; line < lines; line++) {
        for (let c = 0; c < 4; c++) {
          const at = (i: number): number => source[line * lineStep + Math.min(length - 1, Math.max(0, i)) * step + c]!;
          let sum = 0;
          for (let i = -radius; i <= radius; i++) sum += at(i);
          for (let i = 0; i < length; i++) {
            out[line * lineStep + i * step + c] = sum / (2 * radius + 1);
            sum += at(i + radius + 1) - at(i - radius);
          }
        }
      }
      source = out;
    }
  }
  return { ...image, rgba: Uint8Array.from(source, (v) => Math.round(v)) };
}

/** Prints a real QR code on white and returns the box a compositor would declare for it. */
export function withQr(
  image: QaRaster,
  text: string,
  { x, y, module, quiet = 4, dark = [0, 0, 0], light = [255, 255, 255] }: { x: number; y: number; module: number; quiet?: number; dark?: Rgb; light?: Rgb },
): { image: QaRaster; box: QaBox } {
  const grid = encodeQR(text, "raw", { ecc: "medium", border: 1 }).slice(1, -1).map((row) => row.slice(1, -1));
  const size = grid.length * module;
  const rgba = image.rgba.slice();
  for (let py = y - quiet * module; py < y + size + quiet * module; py++) {
    for (let px = x - quiet * module; px < x + size + quiet * module; px++) {
      const color = grid[Math.floor((py - y) / module)]?.[Math.floor((px - x) / module)] ? dark : light;
      rgba.set([...color, 255], (py * image.widthPx + px) * 4);
    }
  }
  return {
    image: { ...image, rgba },
    box: { x: x / image.widthPx, y: y / image.heightPx, width: size / image.widthPx, height: size / image.heightPx },
  };
}

/** Replaces the pixels where `where` is true. */
export function overlay(image: QaRaster, where: (x: number, y: number) => boolean, rgba: [number, number, number, number]): QaRaster {
  const out = image.rgba.slice();
  for (let y = 0, o = 0; y < image.heightPx; y++) {
    for (let x = 0; x < image.widthPx; x++, o += 4) if (where(x, y)) out.set(rgba, o);
  }
  return { ...image, rgba: out };
}

export function toPng(image: QaRaster, options: { deflateLevel?: number } = { deflateLevel: 1 }): Uint8Array {
  const png = new PNG({ width: image.widthPx, height: image.heightPx });
  png.data = Buffer.from(image.rgba);
  return new Uint8Array(PNG.sync.write(png, { ...options, filterType: 0 }));
}

export function toJpeg(image: QaRaster, quality = 92): Uint8Array {
  return new Uint8Array(jpeg.encode({ width: image.widthPx, height: image.heightPx, data: image.rgba }, quality).data);
}

export const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Offset of the start-of-frame marker in a baseline JPEG made by jpeg-js. */
export function sofOffset(bytes: Uint8Array): number {
  for (let i = 2; i < bytes.length; i += 2 + ((bytes[i + 2]! << 8) | bytes[i + 3]!)) if (bytes[i + 1] === 0xc0) return i;
  throw new Error("no frame header");
}

/** Inserts an EXIF block holding only the orientation tag. */
export function withExifOrientation(bytes: Uint8Array, orientation: number): Uint8Array {
  const tiff = [0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0];
  const payload = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
  const length = payload.length + 2;
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, length >> 8, length & 255, ...payload, ...bytes.subarray(2)]);
}
