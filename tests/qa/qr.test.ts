import { describe, expect, it } from "vitest";
import type { QaRaster } from "../../src/qa/decode.js";
import { PixelQrVerifier, cropQrRegion, qrPayloadsEqual } from "../../src/qa/qr.js";
import { mosaic, overlay, withQr, type Rgb } from "./images.js";

/** Made-up card keys. Nothing real, and long enough for a typical version 2 code. */
const KEY = "TEST-CARD-KEY-0001";
const OTHER = "TEST-CARD-KEY-0002";
const art = mosaic(400, 300);
const verifier = new PixelQrVerifier();

function check(image: QaRaster, box: Parameters<typeof cropQrRegion>[1], over: { expected?: string; ppi?: number; minModuleIn?: number } = {}) {
  const crop = cropQrRegion(image, box);
  return verifier.verify(
    { image: crop.image, pixelsPerInch: (over.ppi ?? 300) * crop.scale, minModuleIn: over.minModuleIn ?? 0.013, expectedPayload: over.expected ?? KEY },
  );
}
const printed = (options: Partial<Parameters<typeof withQr>[2]> = {}, text = KEY) => withQr(art, text, { x: 100, y: 80, module: 4, ...options });

describe("PixelQrVerifier", () => {
  it("reads the code back from the finished picture and compares it", async () => {
    const { image, box } = printed();
    expect(await check(image, box)).toBe("verified");
    expect(await check(image, box, { expected: OTHER })).toBe("mismatch");
    expect(await check(image, box, { expected: KEY + " " })).toBe("mismatch");
  });

  it("gives the same answer every time", async () => {
    const { image, box } = printed();
    for (let i = 0; i < 3; i++) expect(await check(image, box)).toBe("verified");
  });

  it("finds nothing in artwork, and nothing where the code was painted over", async () => {
    const { image, box } = printed();
    expect(await check(art, box)).toBe("unreadable");
    const covered = overlay(image, (x, y) => x >= 100 && x < 150 && y >= 80 && y < 130, [255, 255, 255, 255]);
    expect(await check(covered, box)).toBe("unreadable");
    expect(await check(image, { x: 0.7, y: 0.7, width: 0.2, height: 0.2 })).toBe("unreadable"); // box in the wrong place
  });

  it("does not pass what the decoder can read but a phone may not", async () => {
    const at = async (options: Parameters<typeof printed>[0], ppi?: number) => {
      const { image, box } = printed(options);
      return check(image, box, { ppi });
    };
    expect(await at({ quiet: 0 })).toBe("unreadable"); // artwork right up to the code
    expect(await at({ quiet: 1 })).toBe("unreadable");
    expect(await at({ quiet: 2 })).toBe("verified");
    expect(await at({ dark: [255, 255, 255], light: [0, 0, 0] })).toBe("unreadable"); // inverted
    const pale: Rgb = [190, 190, 190];
    expect(await at({ dark: pale })).toBe("unreadable");
    expect(await at({ module: 3 }, 300)).toBe("unreadable"); // 0.01 in per module
    expect(await at({ module: 3 }, 200)).toBe("verified"); // 0.015 in per module
  });

  it("puts neither the payload nor the content of the code into an error", async () => {
    const { image, box } = printed({}, OTHER);
    const broken = { ...cropQrRegion(image, box).image, rgba: new Uint8Array(3) };
    const answer = await verifier.verify({ image: broken, pixelsPerInch: 300, minModuleIn: 0.013, expectedPayload: KEY }).catch((e: unknown) => String(e));
    expect(answer).not.toMatch(/TEST-CARD-KEY/);
    expect(answer).not.toBe("verified");
  });
});

describe("cropping", () => {
  it("keeps a margin, stays inside the image and scales large boxes down", async () => {
    expect(cropQrRegion(art, { x: 0.5, y: 0.5, width: 0.1, height: 0.1 })).toMatchObject({ scale: 1, image: { widthPx: 56, heightPx: 42 } });
    expect(cropQrRegion(art, { x: 0, y: 0, width: 1, height: 1 })).toMatchObject({ scale: 1, image: { widthPx: 400, heightPx: 300 } });

    const big = withQr(mosaic(1500, 1500, 20), KEY, { x: 250, y: 250, module: 40 });
    const crop = cropQrRegion(big.image, big.box);
    expect(crop.scale).toBe(0.5);
    expect(Math.max(crop.image.widthPx, crop.image.heightPx)).toBeLessThanOrEqual(1024);
    expect(await check(big.image, big.box)).toBe("verified");
  });

  it("treats transparency as white paper", async () => {
    const { image, box } = printed();
    const clear = { ...image, rgba: image.rgba.slice() };
    for (let i = 0; i < clear.rgba.length; i += 4) if (clear.rgba[i] === 255 && clear.rgba[i + 1] === 255) clear.rgba.set([0, 0, 0, 0], i);
    expect(await check(clear, box)).toBe("verified");
    expect(cropQrRegion(clear, box).image.rgba.every((v, i) => i % 4 !== 3 || v === 255)).toBe(true);
  });
});

it("compares payloads of any length", () => {
  expect(qrPayloadsEqual("a", "a")).toBe(true);
  for (const [a, b] of [["a", "b"], ["a", "aa"], ["", "a"], ["\u00e9", "e\u0301"]] as const) expect(qrPayloadsEqual(a, b)).toBe(false);
});

