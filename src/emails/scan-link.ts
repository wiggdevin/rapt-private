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
 * Every named HTML character reference that reads as ASCII or as nothing, listed
 * under what it reads as once folded, accents and other marks aside. Taken from the
 * HTML standard's list, with names in lower case. Every numeric reference is read too.
 */
const NAMED_READINGS: ReadonlyArray<readonly [reading: string, names: string]> = [
  [
    "",
    "af applyfunction dotdot downbreve ic invisiblecomma invisibletimes it lrm negativemediumspace " +
    "negativethickspace negativethinspace negativeverythinspace newline nobreak rlm shy tab tdot tripledot " +
    "zerowidthspace zwj zwnj",
  ],
  [
    " ",
    "acute breve cedil cedilla dblac diacriticalacute diacriticaldot diacriticaldoubleacute diacriticaltilde die " +
    "dot doubledot emsp emsp13 emsp14 ensp hairsp macr mediumspace nbsp nonbreakingspace numsp ogon oline overbar " +
    "puncsp ring strns thinsp thinspace tilde uml verythinspace",
  ],
  ["  ", "thickspace"],
  ["!", "excl"],
  ["\"", "quot"],
  ["#", "num"],
  ["$", "dollar"],
  ["%", "percnt"],
  ["&", "amp"],
  ["'", "apos"],
  ["(", "lpar"],
  [")", "rpar"],
  ["*", "ast midast"],
  ["+", "plus"],
  [",", "comma"],
  [".", "period"],
  ["..", "nldr"],
  ["...", "hellip mldr"],
  ["/", "sol"],
  ["1", "sup1"],
  ["2", "sup2"],
  ["3", "sup3"],
  [":", "colon"],
  ["::=", "colone"],
  [";", "semi"],
  ["<", "lt nless nlt notless nvlt"],
  ["=", "bne equals ne notequal"],
  ["==", "equal"],
  [">", "gt ngt ngtr notgreater nvgt"],
  ["?", "quest"],
  ["@", "commat"],
  ["[", "lbrack lsqb"],
  ["\\", "bsol"],
  ["]", "rbrack rsqb"],
  ["^", "hat"],
  ["_", "lowbar underbar"],
  ["`", "diacriticalgrave grave"],
  ["a", "aacute abreve acirc afr agrave amacr angst aogon aopf aring ascr atilde auml ordf"],
  ["b", "bernou bernoullis bfr bopf bscr"],
  ["c", "cacute cayleys ccaron ccedil ccirc cdot cfr complexes copf cscr"],
  ["c/o", "incare"],
  ["d", "capitaldifferentiald dcaron dd dfr differentiald dopf dscr"],
  ["e", "eacute ecaron ecirc edot ee efr egrave emacr eogon eopf escr euml expectation exponentiale"],
  ["f", "ffr fopf fouriertrf fscr"],
  ["ff", "fflig"],
  ["ffi", "ffilig"],
  ["ffl", "ffllig"],
  ["fi", "filig"],
  ["fj", "fjlig"],
  ["fl", "fllig"],
  ["g", "gacute gbreve gcedil gcirc gdot gfr gopf gscr"],
  ["h", "hamilt hcirc hfr hilbertspace hopf hscr planckh poincareplane quaternions"],
  [
    "i",
    "iacute icirc idot ifr igrave ii im imacr image imaginaryi imagline imagpart imath inodot iogon iopf iscr " +
    "itilde iuml",
  ],
  ["ij", "ijlig"],
  ["j", "jcirc jfr jopf jscr"],
  ["k", "kcedil kfr kopf kscr"],
  ["l", "ell lacute lagran laplacetrf lcaron lcedil lfr lopf lscr"],
  ["m", "mellintrf mfr mopf mscr phmmat"],
  ["n", "nacute naturals ncaron ncedil nfr nopf nscr ntilde"],
  ["no", "numero"],
  ["o", "oacute ocirc odblac ofr ograve omacr oopf order orderof ordm oscr otilde ouml"],
  ["p", "pfr popf primes pscr"],
  ["q", "qfr qopf qscr rationals"],
  ["r", "racute rcaron rcedil re real realine realpart reals rfr ropf rscr"],
  ["s", "circleds os sacute scaron scedil scirc sfr sopf sscr"],
  ["ss", "szlig"],
  ["t", "tcaron tcedil tfr topf tscr"],
  ["tm", "trade"],
  ["u", "uacute ubreve ucirc udblac ufr ugrave umacr uogon uopf uring uscr utilde uuml"],
  ["v", "vfr vopf vscr"],
  ["w", "wcirc wfr wopf wscr"],
  ["x", "xfr xopf xscr"],
  ["y", "yacute ycirc yfr yopf yscr yuml"],
  ["z", "integers zacute zcaron zdot zeetrf zfr zopf zscr"],
  ["{", "lbrace lcub"],
  ["|", "verbar vert verticalline"],
  ["}", "rbrace rcub"],
];

const NAMED_REFERENCES: ReadonlyMap<string, string> = new Map(
  NAMED_READINGS.flatMap(([reading, names]) => names.split(" ").map((name) => [name, reading] as const)),
);

/** Names read with no semicolon after them in every reading. */
const USUAL_BARE_NAMES: ReadonlySet<string> = new Set(["amp", "nbsp", "shy"]);

/** All the names above that HTML also reads with no semicolon after them. */
const ALL_BARE_NAMES: ReadonlySet<string> = new Set((
  "aacute acirc acute agrave amp aring atilde auml ccedil cedil eacute ecirc egrave euml gt iacute icirc igrave " +
  "iuml lt macr nbsp ntilde oacute ocirc ograve ordf ordm otilde ouml quot shy sup1 sup2 sup3 szlig uacute " +
  "ucirc ugrave uml uuml yacute yuml"
).split(" "));

const LONGEST_BARE_NAME = 6;

const REFERENCE = /&(?:#x0*([0-9a-f]{1,6});?|#0*([0-9]{1,7});?|([a-z][a-z0-9]*)(;?))/g;

/** A name as HTML reads it: whole before a semicolon, or else by the longest bare name it starts with. */
function readNamed(name: string, semicolon: string, bare: ReadonlySet<string>): string | undefined {
  const whole = semicolon === "" ? undefined : NAMED_REFERENCES.get(name);
  if (whole !== undefined) return whole;
  for (let end = Math.min(name.length, LONGEST_BARE_NAME); end > 1; end--) {
    const start = name.slice(0, end);
    if (bare.has(start)) return `${NAMED_REFERENCES.get(start)}${name.slice(end)}${semicolon}`;
  }
  return undefined;
}

/** Expects lower case, which `fold` gives. */
function decodeReferences(value: string, bare: ReadonlySet<string>): string {
  return value.replace(REFERENCE, (whole, hex, decimal, name, semicolon) => {
    if (name !== undefined) return readNamed(name, semicolon, bare) ?? whole;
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
export function normalise(value: string, bare = USUAL_BARE_NAMES): string | null {
  let current = fold(value);
  for (let round = 0; round <= MAX_DECODE_PASSES; round++) {
    const next = fold(decodeReferences(percentDecodeOnce(current), bare));
    if (next === current) return current;
    current = next;
  }
  return null;
}

/**
 * The text with its escapes read as it was written: lower-cased but not otherwise
 * folded, and every reference there is to read before the next percent decoding,
 * for up to 11 steps. `namesStoreHost` then applies the usual five rounds. HTML
 * ends a numeric reference with no semicolon at its last digit, decimal or
 * hexadecimal as the reference is, so a full width, accented, unseen or
 * percent-encoded letter after it is not part of the number, though it would be
 * once folded or decoded.
 */
function readAsWritten(value: string, bare: ReadonlySet<string>): string {
  let current = value.toLowerCase();
  // Each layer of either kind takes a step of its own here.
  for (let step = 0; step <= 2 * MAX_DECODE_PASSES; step++) {
    let next = decodeReferences(current, bare);
    if (next === current) next = percentDecodeOnce(current).toLowerCase();
    if (next === current) break;
    current = next;
  }
  return current;
}

/**
 * True when the text names the store's hostname in any spelling, whatever stands
 * before or after it, or when the text is encoded too deeply to read. This is the
 * rule for free text, which never has a reason to name the store's address.
 *
 * The text is read in more than one way, and any reading can refuse it: with and
 * without the older names that HTML reads with no semicolon, since reading one can
 * hide the address (`&macraptcards.com` would lose its `r`), and both folded first
 * and as written.
 */
export function namesStoreHost(value: string): boolean {
  return [USUAL_BARE_NAMES, ALL_BARE_NAMES].some((bare) =>
    [value, readAsWritten(value, bare)].some((start) => {
      const text = normalise(start, bare);
      // Accents and other marks are ignored, so one inside the name cannot hide it.
      return text === null || text.replace(/\p{M}/gu, "").includes(STORE_HOST);
    }),
  );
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
