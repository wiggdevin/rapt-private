/**
 * Keeps card scan links (`raptcards.com/c/...`, `/e/...` and `/watch/...`) out of
 * email. A card's code is its key, so no email may carry one.
 *
 * Two checks live here:
 *   - `namesStoreHost`, for free text and for what a link carries: the store's
 *     hostname in any spelling, with or without a path;
 *   - `isScanLink`, for link fields and the finished email, which hold the
 *     store's own address for good reason: the hostname followed by a card path.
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

/** The store's own hostname. Free text never names it. */
export const STORE_HOST = "raptcards.com";

export const MAX_DECODE_PASSES = 5;

const utf8 = new TextDecoder("utf-8");

export function percentDecodeOnce(value: string): string {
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

/** Invisible, format and control characters. */
const UNSEEN = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}]/gu;

/**
 * Named HTML character references that can spell part of an address or draw
 * nothing. Every numeric reference is read as well, and so are accented letters
 * and the double-struck, script and fraktur alphabets (`&ropf;`, `&ascr;`).
 */
const NAMED_REFERENCES = new Map<string, string>(
  Object.entries({
    amp: "&", num: "#", semi: ";", percnt: "%", period: ".", sol: "/", bsol: "\\", colon: ":", quest: "?",
    equals: "=", tab: "\t", newline: "\n", nbsp: "\u00a0", shy: "\u00ad", zwj: "\u200d", zwnj: "\u200c",
    lrm: "\u200e", rlm: "\u200f", zerowidthspace: "\u200b", negativeverythinspace: "\u200b",
    negativethinspace: "\u200b", negativemediumspace: "\u200b", negativethickspace: "\u200b", nobreak: "\u2060",
    applyfunction: "\u2061", af: "\u2061", invisibletimes: "\u2062", it: "\u2062", invisiblecomma: "\u2063",
    ic: "\u2063", complexes: "c", primes: "p", reals: "r", real: "r", re: "r", realine: "r", order: "o",
    orderof: "o", ordm: "o", ordf: "a", cayleys: "c", mellintrf: "m", phmmat: "m", dd: "d", differentiald: "d",
    capitaldifferentiald: "d",
  }),
);

const REFERENCE =
  /&(?:#x0*([0-9a-f]{1,6});?|#0*([0-9]{1,7});?|([a-z])(?:opf|scr|fr|acute|grave|circ|uml|tilde|ring|cedil|caron);|(amp|nbsp|shy);?|([a-z]+);)/g;

/** Expects lower case, which `fold` gives. */
function decodeReferences(value: string): string {
  return value.replace(REFERENCE, (whole, hex, decimal, letter, legacy, name) => {
    if (letter !== undefined) return letter;
    const named = legacy ?? name;
    if (named !== undefined) return NAMED_REFERENCES.get(named) ?? whole;
    const point = hex !== undefined ? parseInt(hex, 16) : parseInt(decimal, 10);
    return point <= 0x10ffff ? String.fromCodePoint(point) : "\ufffd";
  });
}

/**
 * Compatibility forms opened up (NFKD, so that a combining mark cannot fuse with a
 * hex digit of an escape), case folded, unseen characters dropped.
 */
function fold(value: string): string {
  return value
    .normalize("NFKD")
    .toUpperCase()
    .toLowerCase()
    .replace(UNSEEN, "")
    .replace(/[\u3002\uff0e\uff61]/g, ".");
}

/**
 * The text as it could be read: Unicode compatibility forms and case folded,
 * invisible, format and control characters removed, and percent escapes and HTML
 * character references decoded until nothing changes. Returns null when five
 * rounds are not enough.
 */
export function normalise(value: string): string | null {
  let current = fold(value);
  for (let round = 0; round <= MAX_DECODE_PASSES; round++) {
    const next = fold(decodeReferences(percentDecodeOnce(current)));
    if (next === current) return current;
    current = next;
  }
  return null;
}

/**
 * True when the text names the store's hostname in any spelling, whatever stands
 * before or after it, or when the text is encoded too deeply to read. This is the
 * rule for free text, which never has a reason to name the store's address.
 */
export function namesStoreHost(value: string): boolean {
  const text = normalise(value);
  // Accents and other marks are ignored, so one inside the name cannot hide it.
  return text === null || text.replace(/\p{M}/gu, "").includes(STORE_HOST);
}

/** First path segments that open a card: the two scan routes and the web player's own. */
const CARD_SEGMENTS: ReadonlySet<string> = new Set(["c", "e", "watch"]);

/**
 * True when a card segment is ever the first segment of the path: as written, before
 * any later `..` removes it, or once empty and dot segments are resolved. A mail
 * client links the visible text and can stop short of trailing `..` segments.
 * Each segment is read without a query, fragment or `;` parameter, which a proxy
 * may strip before routing.
 */
export function reachesCardPath(path: string): boolean {
  const kept: string[] = [];
  for (const written of path.split(/[/\\]/)) {
    const segment = written.split(/[?#;]/, 1)[0] as string;
    if (segment === "" || segment === ".") continue;
    if (segment === "..") kept.pop();
    else {
      kept.push(segment);
      if (kept.length === 1 && CARD_SEGMENTS.has(segment)) return true;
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
