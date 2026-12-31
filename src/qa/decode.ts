import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import type { QaReasonCode } from "./reasons.js";

export interface QaImageHeader {
  format: "png" | "jpeg";
  widthPx: number;
  heightPx: number;
  /** 1 to 8, or null when the file carries no orientation tag. */
  exifOrientation: number | null;
}

export type QaHeaderResult =
  | { ok: true; header: QaImageHeader }
  | { ok: false; fault: QaReasonCode; header: QaImageHeader | null };

export interface QaRaster {
  widthPx: number;
  heightPx: number;
  /** RGBA, 8 bits per channel, not premultiplied. */
  rgba: Uint8Array;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * Reads format and dimensions from the header bytes alone, before any decoder runs. This is the
 * decompression-bomb guard: an image that declares too many pixels is refused here, having cost
 * nothing but a walk over the bytes we already hold.
 */
export function inspectQaImage(bytes: Uint8Array, limits: { maxPixels: number; maxJpegScans: number }): QaHeaderResult {
  if (bytes.length === 0) return { ok: false, fault: "decode_failed", header: null };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let result: QaHeaderResult;
  try {
    if (PNG_SIGNATURE.every((b, i) => bytes[i] === b)) result = inspectPng(view);
    else if (bytes[0] === 0xff && bytes[1] === 0xd8) result = inspectJpeg(view, limits.maxJpegScans);
    else return { ok: false, fault: "unsupported_format", header: null };
  } catch {
    // Every DataView read past the end throws, which is exactly a file that stops too early.
    return { ok: false, fault: "file_truncated", header: null };
  }
  const { header } = result;
  if (header && header.widthPx * header.heightPx > limits.maxPixels) {
    return { ok: false, fault: "too_many_pixels", header };
  }
  return result;
}

function inspectPng(view: DataView): QaHeaderResult {
  if (view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return { ok: false, fault: "decode_failed", header: null };
  const widthPx = view.getUint32(16);
  const heightPx = view.getUint32(20);
  if (widthPx === 0 || heightPx === 0) return { ok: false, fault: "decode_failed", header: null };
  const header: QaImageHeader = { format: "png", widthPx, heightPx, exifOrientation: null };
  // pngjs inflates interlaced data with no output limit, so interlaced files are never decoded.
  if (view.getUint8(28) !== 0) return { ok: false, fault: "unsupported_encoding", header };

  let offset = 8;
  for (;;) {
    if (offset + 12 > view.byteLength) return { ok: false, fault: "file_truncated", header };
    const length = view.getUint32(offset);
    const type = view.getUint32(offset + 4);
    if (offset + 12 + length > view.byteLength) return { ok: false, fault: "file_truncated", header };
    if (type === 0x6163544c) return { ok: false, fault: "unsupported_encoding", header }; // acTL: animated
    if (type === 0x65584966) header.exifOrientation = readTiffOrientation(view, offset + 8, length); // eXIf
    if (type === 0x49454e44) return { ok: true, header }; // IEND
    offset += 12 + length;
  }
}

function inspectJpeg(view: DataView, maxScans: number): QaHeaderResult {
  let header: QaImageHeader | null = null;
  let exifOrientation: number | null = null;
  let scans = 0;
  let offset = 2;
  for (;;) {
    if (view.getUint8(offset) !== 0xff) return { ok: false, fault: "decode_failed", header };
    while (view.getUint8(offset + 1) === 0xff) offset++; // fill bytes
    const marker = view.getUint8(offset + 1);
    offset += 2;
    if (marker === 0xd9) {
      if (!header || scans === 0) return { ok: false, fault: "decode_failed", header };
      return { ok: true, header: { ...header, exifOrientation } };
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // no payload
    const length = view.getUint16(offset);
    if (length < 2) return { ok: false, fault: "decode_failed", header };

    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      const precision = view.getUint8(offset + 2);
      const heightPx = view.getUint16(offset + 3);
      const widthPx = view.getUint16(offset + 5);
      const components = view.getUint8(offset + 7);
      if (header || widthPx === 0 || heightPx === 0) return { ok: false, fault: "decode_failed", header };
      header = { format: "jpeg", widthPx, heightPx, exifOrientation };
      if (marker > 0xc2 || precision !== 8 || (components !== 1 && components !== 3)) {
        return { ok: false, fault: "unsupported_encoding", header };
      }
    } else if (marker === 0xe1 && length >= 16 && view.getUint32(offset + 2) === 0x45786966) {
      exifOrientation ??= readTiffOrientation(view, offset + 8, length - 8); // after "Exif\0\0"
    }

    offset += length;
    if (marker !== 0xda) continue;
    // A progressive file may hold thousands of tiny scans, each of which costs a full pass to decode.
    if (++scans > maxScans) return { ok: false, fault: "unsupported_encoding", header };
    for (;;) {
      if (offset + 1 >= view.byteLength) return { ok: false, fault: "file_truncated", header };
      if (view.getUint8(offset) === 0xff) {
        const next = view.getUint8(offset + 1);
        if (next !== 0x00 && next !== 0xff && !(next >= 0xd0 && next <= 0xd7)) break;
      }
      offset++;
    }
  }
}

function readTiffOrientation(view: DataView, start: number, length: number): number | null {
  if (length < 14 || start + length > view.byteLength) return null;
  const order = view.getUint16(start);
  if (order !== 0x4949 && order !== 0x4d4d) return null;
  const little = order === 0x4949;
  const ifd = view.getUint32(start + 4, little);
  if (ifd + 2 > length) return null;
  const count = view.getUint16(start + ifd, little);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > length) return null;
    if (view.getUint16(start + entry, little) === 0x0112) {
      const value = view.getUint16(start + entry + 8, little);
      return value >= 1 && value <= 8 ? value : null;
    }
  }
  return null;
}

/** Strict on purpose: a damaged file must be refused, not filled in with grey and judged. */
export const QA_DECODER_OPTIONS = {
  jpeg: { useTArray: true, formatAsRGBA: true, tolerantDecoding: false },
  png: { checkCRC: true },
} as const;

/**
 * Runs in a worker thread with an empty environment. Both decoders are synchronous, so a thread we
 * can terminate is the only real time limit. It is a source string because the worker has to start
 * the same way from TypeScript under vitest and from compiled JavaScript. Library errors are turned
 * into codes here and their text never leaves the worker.
 */
const DECODE_WORKER = `
const { parentPort, workerData: w } = require("node:worker_threads");
try {
  const lib = require(w.libPath);
  const out = w.format === "jpeg"
    ? lib.decode(w.bytes, {
        ...w.options, maxResolutionInMP: w.maxPixels / 1e6, maxMemoryUsageInMB: w.maxMemoryMb,
      })
    : lib.PNG.sync.read(Buffer.from(w.bytes.buffer, w.bytes.byteOffset, w.bytes.byteLength), w.options);
  let data = out.data;
  if (data.byteLength !== data.buffer.byteLength) data = new Uint8Array(data);
  const rgba = new Uint8Array(data.buffer);
  parentPort.postMessage({ ok: true, width: out.width, height: out.height, rgba }, [rgba.buffer]);
} catch (error) {
  const text = String(error && error.message);
  parentPort.postMessage({ ok: false, fault: /limit exceeded|allocation failed/i.test(text) ? "decode_resource_limit" : "decode_failed" });
}
`;

const require = createRequire(import.meta.url);
type WorkerReply =
  | { ok: true; width: number; height: number; rgba: Uint8Array }
  | { ok: false; fault: "decode_resource_limit" | "decode_failed" };

export type QaDecodeResult = { ok: true; raster: QaRaster } | { ok: false; fault: QaReasonCode };

/** Decodes a file that {@link inspectQaImage} accepted. Never rejects; every failure is a reason code. */
export async function decodeQaImage(
  bytes: Uint8Array,
  header: QaImageHeader,
  limits: { maxPixels: number; maxDecodeMemoryMb: number; decodeTimeoutMs: number },
): Promise<QaDecodeResult> {
  const reply = await new Promise<WorkerReply | { ok: false; fault: QaReasonCode }>((resolve) => {
    let worker: Worker;
    try {
      worker = new Worker(DECODE_WORKER, {
        eval: true,
        env: {},
        execArgv: [],
        stdout: true,
        stderr: true,
        resourceLimits: { maxOldGenerationSizeMb: limits.maxDecodeMemoryMb },
        workerData: {
          bytes,
          format: header.format,
          options: QA_DECODER_OPTIONS[header.format],
          libPath: require.resolve(header.format === "jpeg" ? "jpeg-js" : "pngjs"),
          maxPixels: limits.maxPixels,
          maxMemoryMb: limits.maxDecodeMemoryMb,
        },
      });
    } catch {
      resolve({ ok: false, fault: "decode_resource_limit" });
      return;
    }
    let finished = false;
    /** Answers only once the thread is gone: the caller gives its memory reservation back after this. */
    const finish = (value: WorkerReply | { ok: false; fault: QaReasonCode }): void => {
      if (finished) return; // terminating raises "exit" too
      finished = true;
      clearTimeout(timer);
      const answer = (): void => resolve(value);
      worker.terminate().then(answer, answer);
    };
    const timer = setTimeout(() => finish({ ok: false, fault: "decode_timeout" }), limits.decodeTimeoutMs);
    worker.once("message", (message: WorkerReply) => finish(message));
    // The library throws are caught inside, so an "error" or early exit means the thread itself died.
    worker.once("error", () => finish({ ok: false, fault: "decode_resource_limit" }));
    worker.once("exit", () => finish({ ok: false, fault: "decode_resource_limit" }));
  });
  if (!reply.ok) return reply;
  const { width, height, rgba } = reply;
  if (width !== header.widthPx || height !== header.heightPx || rgba.length !== width * height * 4) {
    return { ok: false, fault: "decode_failed" };
  }
  return { ok: true, raster: { widthPx: width, heightPx: height, rgba } };
}
