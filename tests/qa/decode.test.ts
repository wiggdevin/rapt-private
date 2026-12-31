import { Worker } from "node:worker_threads";
import { crc32, deflateSync } from "node:zlib";
import jpegJs from "jpeg-js";
import { PNG } from "pngjs";
import { describe, expect, it, vi } from "vitest";
import { QA_DEFAULT_CONFIG } from "../../src/qa/config.js";
import { QA_DECODER_OPTIONS, decodeQaImage, inspectQaImage, type QaImageHeader } from "../../src/qa/decode.js";
import { gradient, mosaic, sofOffset, toJpeg, toPng, withExifOrientation } from "./images.js";

const limits = { maxPixels: 16_000_000, maxJpegScans: 32 };
const decodeLimits = { maxPixels: 16_000_000, maxDecodeMemoryMb: 512, decodeTimeoutMs: 15_000 };
const image = mosaic(96, 64);
const png = toPng(image);
const jpg = toJpeg(image);

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}
function rawPng(width: number, height: number, idat: Uint8Array, options: { interlace?: number; extra?: Buffer } = {}): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, options.interlace ?? 0], 8);
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return new Uint8Array(
    Buffer.concat([signature, chunk("IHDR", ihdr), options.extra ?? Buffer.alloc(0), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]),
  );
}
function fault(bytes: Uint8Array, over = limits): string | null {
  const result = inspectQaImage(bytes, over);
  return result.ok ? null : result.fault;
}
async function decode(bytes: Uint8Array, over: Partial<typeof decodeLimits> = {}): Promise<string> {
  const inspected = inspectQaImage(bytes, limits);
  if (!inspected.ok) return inspected.fault;
  const result = await decodeQaImage(bytes, inspected.header, { ...decodeLimits, ...over });
  return result.ok ? "ok" : result.fault;
}
/**
 * A decode during which `ms` pass before its worker can answer. A real limit of 1 ms does not promise that:
 * when the process is held up, the finished image can be waiting before the timer gets its turn.
 */
function decodeWhile(ms: number, bytes: Uint8Array): Promise<string> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const answer = decode(bytes);
    vi.advanceTimersByTime(ms);
    return answer;
  } finally {
    vi.useRealTimers();
  }
}

describe("header inspection", () => {
  it("reads format and size of PNG and JPEG", () => {
    expect(inspectQaImage(png, limits)).toEqual({ ok: true, header: { format: "png", widthPx: 96, heightPx: 64, exifOrientation: null } });
    expect(inspectQaImage(jpg, limits)).toEqual({ ok: true, header: { format: "jpeg", widthPx: 96, heightPx: 64, exifOrientation: null } });
  });

  it("refuses other formats and empty files", () => {
    expect(fault(new Uint8Array())).toBe("decode_failed");
    for (const text of ["GIF89a........", "RIFF....WEBPVP8 ", "%PDF-1.7", "<svg xmlns='x'/>", "....ftypheic...."]) {
      expect(fault(new TextEncoder().encode(text))).toBe("unsupported_format");
    }
  });

  it("refuses a decompression bomb from its header alone, and accepts exactly the pixel limit", () => {
    const bomb = rawPng(60_000, 60_000, deflateSync(Buffer.alloc(100)));
    expect(bomb.length).toBeLessThan(200);
    expect(fault(bomb)).toBe("too_many_pixels");

    const jpegBomb = jpg.slice();
    jpegBomb.set([0xff, 0xff, 0xff, 0xff], sofOffset(jpg) + 5);
    expect(fault(jpegBomb)).toBe("too_many_pixels");

    expect(fault(png, { ...limits, maxPixels: 96 * 64 })).toBeNull();
    expect(fault(png, { ...limits, maxPixels: 96 * 64 - 1 })).toBe("too_many_pixels");
  });

  it("refuses encodings the decoders cannot bound or read faithfully", () => {
    const data = deflateSync(Buffer.alloc(64 * (1 + 96 * 3)));
    expect(fault(rawPng(96, 64, data))).toBeNull();
    expect(fault(rawPng(96, 64, data, { interlace: 1 }))).toBe("unsupported_encoding");
    expect(fault(rawPng(96, 64, data, { extra: chunk("acTL", Buffer.alloc(8)) }))).toBe("unsupported_encoding");

    const sof = sofOffset(jpg);
    const cmyk = jpg.slice();
    cmyk[sof + 9] = 4;
    expect(fault(cmyk)).toBe("unsupported_encoding");
    const twelveBit = jpg.slice();
    twelveBit[sof + 4] = 12;
    expect(fault(twelveBit)).toBe("unsupported_encoding");
    const lossless = jpg.slice();
    lossless[sof + 1] = 0xc3;
    expect(fault(lossless)).toBe("unsupported_encoding");
  });

  it("limits the number of JPEG scans", () => {
    const scan = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0x12, 0x34];
    const many = (n: number): Uint8Array => Uint8Array.from([...jpg.subarray(0, -2), ...Array.from({ length: n }, () => scan).flat(), 0xff, 0xd9]);
    expect(fault(many(31))).toBeNull();
    expect(fault(many(32))).toBe("unsupported_encoding");
  });

  it("notices files that stop early, at any length", () => {
    for (const bytes of [png, jpg]) {
      for (const share of [0.1, 0.5, 0.9]) expect(fault(bytes.subarray(0, Math.floor(bytes.length * share)))).toBe("file_truncated");
      expect(fault(bytes.subarray(0, bytes.length - 1))).toBe("file_truncated");
    }
  });

  it("reads the EXIF orientation", () => {
    const result = inspectQaImage(withExifOrientation(jpg, 6), limits);
    expect(result.header?.exifOrientation).toBe(6);
  });
});

describe("decoding", () => {
  it("returns the pixels of a PNG exactly and of a JPEG closely", async () => {
    const header = (format: "png" | "jpeg"): QaImageHeader => ({ format, widthPx: 96, heightPx: 64, exifOrientation: null });
    const fromPng = await decodeQaImage(png, header("png"), decodeLimits);
    expect(fromPng.ok && Buffer.compare(fromPng.raster.rgba, image.rgba)).toBe(0);

    const smooth = gradient(96, 64);
    const fromJpeg = await decodeQaImage(toJpeg(smooth), header("jpeg"), decodeLimits);
    if (!fromJpeg.ok) throw new Error(fromJpeg.fault);
    const worst = fromJpeg.raster.rgba.reduce((max, v, i) => Math.max(max, Math.abs(v - smooth.rgba[i]!)), 0);
    expect(worst).toBeLessThan(12);
  });

  it("refuses corrupt data instead of filling it in", async () => {
    const badCrc = png.slice();
    badCrc[60]! ^= 0xff;
    expect(await decode(badCrc)).toBe("decode_failed");
    // Valid container, too little image data.
    expect(await decode(rawPng(96, 64, deflateSync(Buffer.alloc(500))))).toBe("decode_failed");
    // A cut-off JPEG with an end marker glued on gets past the header walk but not the decoder.
    const cut = Uint8Array.from([...jpg.subarray(0, Math.floor(jpg.length * 0.7)), 0xff, 0xd9]);
    expect(await decode(cut)).toBe("decode_failed");
  });

  it("runs both decoders in their strict mode", async () => {
    expect(QA_DECODER_OPTIONS.jpeg.tolerantDecoding).toBe(false);
    expect(QA_DECODER_OPTIONS.png.checkCRC).toBe(true);

    // Only the stored checksum of the pixel data is wrong, so nothing but the CRC check can notice.
    const badCrc = png.slice();
    badCrc[badCrc.length - 12 - 1]! ^= 0xff; // the 12 bytes after it are the IEND chunk
    expect(PNG.sync.read(Buffer.from(badCrc), { checkCRC: false }).width).toBe(96);
    expect(await decode(badCrc)).toBe("decode_failed");

    // An 8x8 grey JPEG whose restart interval claims one block more than the image has.
    const segment = (marker: number, ...data: number[]) => [0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 255, ...data];
    const oneCode = [1, ...Array<number>(15).fill(0), 0];
    const damaged = Uint8Array.from([
      0xff, 0xd8,
      ...segment(0xdb, 0, ...Array<number>(64).fill(1)),
      ...segment(0xc0, 8, 0, 8, 0, 8, 1, 1, 0x11, 0),
      ...segment(0xc4, 0x00, ...oneCode),
      ...segment(0xc4, 0x10, ...oneCode),
      ...segment(0xdd, 0, 2),
      ...segment(0xda, 1, 1, 0, 0, 63, 0),
      0x0f, 0xff, 0xd9,
    ]);
    expect(jpegJs.decode(damaged, { tolerantDecoding: true }).width).toBe(8);
    expect(await decode(damaged)).toBe("decode_failed");
  });

  it("refuses pixels whose size is not what the header said", async () => {
    for (const size of [{ widthPx: 64, heightPx: 96 }, { widthPx: 96, heightPx: 63 }, { widthPx: 95, heightPx: 64 }]) {
      expect(await decodeQaImage(png, { format: "png", exifOrientation: null, ...size }, decodeLimits)).toEqual({ ok: false, fault: "decode_failed" });
    }
  });

  it("does not inflate more than the header allows", async () => {
    const hidden = rawPng(8, 8, deflateSync(Buffer.alloc(300_000_000)));
    const before = process.memoryUsage().rss;
    await decode(hidden);
    expect(process.memoryUsage().rss - before).toBeLessThan(150_000_000);
  });

  it("has room for a full 24 MP phone photo at the shipped limits", async () => {
    const bytes = toJpeg(gradient(5712, 4284));
    const { maxPixels } = QA_DEFAULT_CONFIG.limits.customer_image;
    const inspected = inspectQaImage(bytes, { maxPixels, maxJpegScans: QA_DEFAULT_CONFIG.maxJpegScans });
    if (!inspected.ok) throw new Error(inspected.fault);
    const result = await decodeQaImage(bytes, inspected.header, { ...QA_DEFAULT_CONFIG, maxPixels });
    expect(result.ok || result.fault).toBe(true);
  }, 60_000); // encoding the test image is slow on a small CI runner

  it("answers only after the worker thread has ended, on success and on a timeout", async () => {
    const terminate = Worker.prototype.terminate;
    const realSetTimeout = setTimeout;
    let ended = 0;
    vi.spyOn(Worker.prototype, "terminate").mockImplementation(async function (this: Worker) {
      await new Promise((resolve) => realSetTimeout(resolve, 30));
      const code = await terminate.call(this);
      ended++;
      return code;
    });
    try {
      expect(await decode(png)).toBe("ok");
      expect(ended).toBe(1);
      expect(await decodeWhile(decodeLimits.decodeTimeoutMs, png)).toBe("decode_timeout");
      expect(ended).toBe(2);
      vi.mocked(Worker.prototype.terminate).mockRejectedValueOnce(new Error("already gone"));
      expect(await decode(png)).toBe("ok");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("stops at the time and memory limits", async () => {
    expect(await decodeWhile(decodeLimits.decodeTimeoutMs - 1, png)).toBe("ok");
    expect(await decodeWhile(decodeLimits.decodeTimeoutMs, png)).toBe("decode_timeout");
    expect(await decode(toJpeg(mosaic(1200, 900)), { maxDecodeMemoryMb: 5 })).toBe("decode_resource_limit");
  });
});
