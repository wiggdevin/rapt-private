import { PNG } from "pngjs";
import { decodeQR } from "qr/decode.js";
import { describe, expect, it } from "vitest";
import { ArtworkError, createCardLinks, drawArtwork, type CardFront } from "../../src/cards/artwork.js";
import { createCardKeys } from "../../src/cards/keys.js";
import { mosaic, sha256 } from "../qa/images.js";

const keys = createCardKeys(Buffer.alloc(32, 7));
const secret = keys.secretOf("copy_1");
const card = { copyId: "copy_1", keyId: keys.keyId, secretHash: keys.hashOf(secret), editionId: "edition_1", designId: "design_1" };
const link = createCardLinks("https://raptcards.com/c", keys)(card);
const front: CardFront = {
  image: mosaic(290, 210), printArea: "front", orientation: "landscape",
  regions: [{ kind: "text", box: { x: 0, y: 0, width: 0.1, height: 0.1 } }], codeArea: { x: 60, y: 15, side: 180 },
};
const codeOf = (work: () => unknown) => {
  try {
    work();
  } catch (error) {
    return error instanceof ArtworkError ? error.code : error;
  }
  return null;
};

describe("the link of a card", () => {
  it("names the design, the edition and the key, and keeps the secret behind the #", () => {
    expect(link).toBe(`https://raptcards.com/c/design_1/edition_1#v1.${keys.keyId}.${secret}`);
    expect(new URL(link).pathname).toBe("/c/design_1/edition_1");
  });

  it("is not made for a card of another key, or when the stored hash is another one", () => {
    const links = createCardLinks("https://raptcards.com/c", keys);
    for (const over of [{ keyId: "00000000" }, { secretHash: "0".repeat(64) }, { copyId: "copy_2" }]) {
      expect(codeOf(() => links({ ...card, ...over }))).toBe("card_key_unknown");
    }
  });

  it("takes only a plain https address as its base", () => {
    for (const base of ["", "raptcards.com/c", "http://raptcards.com/c", "https://raptcards.com/", "https://raptcards.com/c/", "https://raptcards.com/c?a=1", "https://raptcards.com/c#a", "https://raptcards.com/c?", "https://raptcards.com/c#", "https://a@raptcards.com/c", "https://:b@raptcards.com/c"]) {
      expect(() => createCardLinks(base, keys)).toThrow("The base of the card links");
    }
  });
});

describe("the artwork of a card", () => {
  const first = drawArtwork(front, link, 1);
  const decoded = PNG.sync.read(Buffer.from(first.png));

  it("is the front with the code in its area, and says where the code is", () => {
    const { x, y, side } = front.codeArea;
    for (let row = 0; row < 210; row++) {
      for (let column = 0; column < 290; column++) {
        if (column >= x && column < x + side && row >= y && row < y + side) continue;
        const at = (row * 290 + column) * 4;
        if (!decoded.data.subarray(at, at + 4).equals(Buffer.from(front.image.rgba.subarray(at, at + 4)))) throw new Error(`changed at ${column},${row}`);
      }
    }
    expect(decodeQR(decoded)).toBe(link);
    expect(first.sha256).toBe(sha256(first.png));
    const { criticalRegions, ...rest } = first.placement;
    expect(rest).toEqual({ printArea: "front", orientation: "landscape" });
    expect(criticalRegions.slice(0, -1)).toEqual(front.regions);
    const { kind, box } = criticalRegions.at(-1)!;
    expect(kind).toBe("qr");
    // The dark edge of the code is exactly the box.
    const dark = (px: number, py: number) => decoded.data[(py * 290 + px) * 4] === 0;
    const [left, top, right, bottom] = [box.x * 290, box.y * 210, (box.x + box.width) * 290, (box.y + box.height) * 210].map(Math.round) as [number, number, number, number];
    expect([dark(left, top), dark(left - 1, top), dark(left, top - 1), dark(right - 1, top), dark(right, top), dark(left, bottom - 1), dark(left, bottom)])
      .toEqual([true, false, false, true, false, true, false]);
  });

  it("is the same file each time, and another one for another revision or link", () => {
    expect(drawArtwork(front, link, 1)).toEqual(first);
    const second = drawArtwork(front, link, 2);
    expect(second.sha256).not.toBe(first.sha256);
    expect(PNG.sync.read(Buffer.from(second.png)).data.equals(decoded.data)).toBe(true);
    expect(drawArtwork(front, `${link}x`, 1).sha256).not.toBe(first.sha256);
  });

  it("does not change the front it was given", () => {
    expect(front.image.rgba).toEqual(mosaic(290, 210).rgba);
  });

  it("refuses an area that is outside, not in whole pixels or too small, and a front that is not its size", () => {
    for (const codeArea of [{ x: 111, y: 15, side: 180 }, { x: 60, y: 31, side: 180 }, { x: -1, y: 15, side: 180 }, { x: 60.5, y: 15, side: 180 }, { x: 0, y: 0, side: 30 }, { x: 0, y: 0, side: NaN }]) {
      expect(codeOf(() => drawArtwork({ ...front, codeArea }, link, 1))).toBe("card_front_invalid");
    }
    expect(codeOf(() => drawArtwork({ ...front, image: { ...front.image, heightPx: 209 } }, link, 1))).toBe("card_front_invalid");
  });
});
