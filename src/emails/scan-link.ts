/**
 * The one detector for card scan links (`raptcards.com/c/...` and `/e/...`).
 * A card's code is its key, so no email may carry one. URL fields, free text and
 * the finished email all go through `isScanLink`.
 *
 * What it is for:
 *   1. one of our own systems passing a card link into any field by mistake;
 *   2. a customer-controlled field being used to put a clickable card link into
 *      mail sent under the store's name.
 *
 * Out of scope, on purpose: a customer disguising their own card link with
 * look-alike letters from another script. The card is theirs to share, and such
 * text is not a working link.
 */

const MAX_DECODE_PASSES = 5;

const utf8 = new TextDecoder("utf-8");

function percentDecodeOnce(value: string): string {
  return value.replace(/(?:%[0-9a-f]{2})+/gi, (run) =>
    utf8.decode(Uint8Array.from(run.slice(1).split("%"), (hex) => parseInt(hex, 16))),
  );
}

/**
 * Percent-decodes as UTF-8 until the text stops changing, applies NFKC, drops
 * default-ignorable code points, reads ideographic full stops as dots and
 * lowercases. Returns null when the decode limit is not enough.
 */
export function canonicalize(value: string): string | null {
  let current = value;
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass++) {
    const next = percentDecodeOnce(current);
    if (next === current) break;
    current = next;
  }
  if (percentDecodeOnce(current) !== current) return null;
  return current
    .normalize("NFKC")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .replace(/[\u3002\uff0e\uff61]/g, ".")
    .toLowerCase();
}

/**
 * The store hostname or any subdomain of it, on a hostname boundary, with an
 * optional trailing dot and port, followed by a path. The path is captured in a
 * lookahead so a second link nested inside the first is still examined.
 */
const STORE_HOST_AND_PATH = /(?<![\p{L}\p{M}\p{N}-])raptcards\.com\.*(?::\d*)?(?=[/\\]([^\s"'<>]*))/gu;

const isCardSegment = (segment: string): boolean => {
  const name = segment.split(/[?#]/)[0];
  return name === "c" || name === "e";
};

/**
 * True when `c` or `e` is ever the first segment of the path: as written, before
 * any later `..` removes it, or once empty and dot segments are resolved. A mail
 * client links the visible text and can stop short of trailing `..` segments.
 */
function reachesCardPath(path: string): boolean {
  const kept: string[] = [];
  for (const segment of path.split(/[/\\]/)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") kept.pop();
    else {
      kept.push(segment);
      if (kept.length === 1 && isCardSegment(segment)) return true;
    }
  }
  return false;
}

/**
 * True when the value holds a card scan link, with or without a scheme.
 * A value encoded too deeply to read is refused as well.
 */
export function isScanLink(value: string): boolean {
  const canonical = canonicalize(value);
  if (canonical === null) return true;
  for (const match of canonical.matchAll(STORE_HOST_AND_PATH)) {
    const captured = match[1] ?? "";
    // The pathname alone first: dot segments in a query or fragment must not
    // remove it. Then the whole capture, for a path split by an encoded delimiter.
    const pathname = captured.split(/[?#]/, 1)[0] ?? "";
    if (reachesCardPath(pathname) || reachesCardPath(captured)) return true;
  }
  return false;
}
