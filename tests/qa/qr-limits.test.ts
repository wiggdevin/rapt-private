import { expect, it, vi } from "vitest";
import type { FinderPoints } from "qr/decode.js";
import { PixelQrVerifier } from "../../src/qa/qr.js";
import { overlay, paint } from "./images.js";

/** The decoder is replaced, so that each of our own limits can be tested at its exact edge. */
const found = vi.hoisted(() => ({ points: undefined as unknown }));
vi.mock("qr/decode.js", () => ({
  decodeQR: (_image: unknown, options: { pointsOnDetect: (points: unknown) => void }) => {
    options.pointsOnDetect(found.points);
    return "TEST-CARD-KEY-0001";
  },
}));

/** A "code" of 60 x 60 pixels at (30, 30): black, on paper of the given luma. */
const onPaper = (luma: number) =>
  paint(120, 120, (x, y) => (x >= 30 && x < 90 && y >= 30 && y < 90 ? [0, 0, 0] : [luma, luma, luma]));

function verify(options: { image?: ReturnType<typeof onPaper>; modules?: [number, number, number]; pixelsPerInch?: number; minModuleIn?: number } = {}) {
  const [tl, tr, bl] = options.modules ?? [3, 3, 3];
  found.points = {
    tl: { x: 40, y: 40, moduleSize: tl },
    tr: { x: 80, y: 40, moduleSize: tr },
    bl: { x: 40, y: 80, moduleSize: bl },
    bounds: [{ x: 30, y: 30 }, { x: 90, y: 30 }, { x: 90, y: 90 }, { x: 30, y: 90 }],
  } as unknown as FinderPoints;
  return new PixelQrVerifier().verify({
    image: options.image ?? onPaper(255),
    pixelsPerInch: options.pixelsPerInch ?? 100,
    minModuleIn: options.minModuleIn ?? 0.013,
    expectedPayload: "TEST-CARD-KEY-0001",
  });
}

it("needs both modules of the quiet zone", async () => {
  expect(await verify()).toBe("verified");
  // Modules are 3 pixels: the first is looked at around x = 28.5 and the second around x = 25.5.
  // The stripe is no taller than the code, so that each ring meets only its own.
  const stripe = (from: number, to: number) => overlay(onPaper(255), (x, y) => x >= from && x <= to && y >= 35 && y < 85, [0, 0, 0, 255]);
  expect(await verify({ image: stripe(28, 29) })).toBe("unreadable");
  expect(await verify({ image: stripe(25, 26) })).toBe("unreadable");
});

it("judges the size by the smallest of the three finder patterns", async () => {
  const at = (...modules: [number, number, number]) => verify({ modules, pixelsPerInch: 300 }); // 0.013 in is 3.9 pixels
  expect(await at(4, 4, 4)).toBe("verified");
  for (const modules of [[3, 4, 4], [4, 3, 4], [4, 4, 3]] as [number, number, number][]) expect(await at(...modules)).toBe("unreadable");
});

it("accepts a module of exactly the minimum size", async () => {
  expect(await verify({ modules: [4, 4, 4], pixelsPerInch: 400, minModuleIn: 0.01 })).toBe("verified");
  expect(await verify({ modules: [4, 4, 4], pixelsPerInch: 401, minModuleIn: 0.01 })).toBe("unreadable");
});

it("needs a contrast of 80 between the code and the paper", async () => {
  expect(await verify({ image: onPaper(80) })).toBe("verified");
  expect(await verify({ image: onPaper(79) })).toBe("unreadable");
  expect(await verify({ image: onPaper(70) })).toBe("unreadable");
});
