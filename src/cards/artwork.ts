import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { PNG } from "pngjs";
import encodeQR from "qr";
import type { QaRaster } from "../qa/decode.js";
import type { QaCriticalRegion, QaEvaluateInput } from "../qa/types.js";
import type { CardKeys } from "./keys.js";

/** Raise it when the same front would give another file, so that refused artwork is drawn again. */
export const ARTWORK_RENDERER = "rapt-artwork-1";

type Composite = Extract<QaEvaluateInput, { assetKind: "print_composite" }>;
/** What the quality check has to know about a file besides its bytes. */
export type ArtworkPlacement = Pick<Composite, "printArea" | "orientation" | "criticalRegions">;

/** The printed side of a design for one product, without the code. The same for every card of it. */
export interface CardFront extends Pick<ArtworkPlacement, "printArea" | "orientation"> {
  /** With bleed, in the size that the product needs. Every pixel opaque. */
  image: QaRaster;
  /** Faces, text and logos. */
  regions: readonly QaCriticalRegion[];
  /** A square in pixels for the code and the white border around it. */
  codeArea: { x: number; y: number; side: number };
}

export interface CardArtworkPort {
  /** Another one as soon as any front changes. Cards that were refused are then drawn again. */
  readonly version: string;
  front(product: { sku: string; editionId: string }, options: { signal: AbortSignal }): Promise<CardFront>;
}

/** A fixed code for the log. The message never holds a link. */
export class ArtworkError extends Error {
  override readonly name = "ArtworkError";
  constructor(
    readonly code:
      /** The card was made with another master key, so this worker cannot make its link. */
      | "card_key_unknown"
      /** The front does not fit its own numbers, or its code area is too small for a link. */
      | "card_front_invalid"
      /** The deletion fence did not let the file in. */
      | "artwork_not_stored"
      /** The gate does not accept what it has just checked itself. */
      | "artwork_not_settled"
      /** The answer about the file does not count with these settings, and the card has had them before. */
      | "artwork_outdated"
      /** The card has had as many revisions as it can have. */
      | "artwork_exhausted",
  ) {
    super(`Artwork: ${code}`);
  }
}

export interface LinkedCard {
  copyId: string;
  keyId: string;
  secretHash: string;
  editionId: string;
  designId: string;
}

/** `https://raptcards.com/c`, for example. The part after `#` never reaches a server. */
export function createCardLinks(base: string, keys: CardKeys): (card: LinkedCard) => string {
  const url = URL.canParse(base) ? new URL(base) : null;
  if (!url || url.protocol !== "https:" || url.href !== base || base.endsWith("/") || /[?#]/.test(base) || url.username || url.password) {
    throw new Error("The base of the card links must be an https address without a slash at the end");
  }
  return ({ copyId, keyId, secretHash, editionId, designId }) => {
    const secret = keys.secretOf(copyId);
    // With the wrong key the link would be valid in form and dead on paper.
    if (keyId !== keys.keyId || keys.hashOf(secret) !== secretHash) throw new ArtworkError("card_key_unknown");
    return `${base}/${designId}/${editionId}#v1.${keyId}.${secret}`;
  };
}

const QUIET_MODULES = 4; // what the QR standard asks for on every side

/**
 * Prints a link on a front. The same input gives the same bytes, and another revision always gives others, because the
 * quality check answers once for each file.
 */
export function drawArtwork(front: CardFront, link: string, revision: number): { png: Uint8Array; sha256: string; placement: ArtworkPlacement } {
  const { image: { widthPx, heightPx, rgba }, codeArea: { x, y, side }, regions, printArea, orientation } = front;
  // Its border cannot be zero, so it is taken off here and drawn with the modules in whole pixels.
  const grid = encodeQR(link, "raw", { ecc: "medium", border: 1 }).slice(1, -1).map((row) => row.slice(1, -1));
  const module = Math.floor(side / (grid.length + 2 * QUIET_MODULES));
  const fits = [x, y, side].every((n) => Number.isSafeInteger(n) && n >= 0) && x + side <= widthPx && y + side <= heightPx;
  if (!fits || module < 1 || ![widthPx, heightPx].every((n) => Number.isSafeInteger(n) && n > 0) || rgba.length !== widthPx * heightPx * 4) throw new ArtworkError("card_front_invalid");

  const size = grid.length * module;
  const margin = Math.floor((side - size) / 2);
  const png = new PNG({ width: widthPx, height: heightPx });
  png.data = Buffer.from(rgba);
  for (let row = 0; row < side; row++) {
    for (let column = 0; column < side; column++) {
      const dark = grid[Math.floor((row - margin) / module)]?.[Math.floor((column - margin) / module)];
      png.data.writeUInt32BE(dark ? 0x000000ff : 0xffffffff, ((y + row) * widthPx + x + column) * 4);
    }
  }
  const bytes = withRevision(PNG.sync.write(png, { colorType: 2, deflateLevel: 6 }), revision);
  return {
    png: bytes, sha256: createHash("sha256").update(bytes).digest("hex"),
    placement: {
      printArea, orientation,
      criticalRegions: [...regions, { kind: "qr", box: {
        x: (x + margin) / widthPx, y: (y + margin) / heightPx, width: size / widthPx, height: size / heightPx,
      } }],
    },
  };
}

const AFTER_HEADER = 8 + 25; // the signature, then IHDR, which has a fixed length and comes first

/** As a text chunk, which no picture shows. */
function withRevision(png: Buffer, revision: number): Uint8Array {
  const body = Buffer.from(`tEXtRevision\0${revision}`, "latin1");
  const [length, check] = [Buffer.alloc(4), Buffer.alloc(4)];
  length.writeUInt32BE(body.length - 4);
  check.writeUInt32BE(crc32(body));
  return Buffer.concat([png.subarray(0, AFTER_HEADER), length, body, check, png.subarray(AFTER_HEADER)]);
}
