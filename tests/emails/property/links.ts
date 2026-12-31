/**
 * Generators for card links and near misses, and a browser's view of a link.
 *
 * Nothing here calls the code under test. The card-link spellings follow the
 * rule the detector must meet: percent-decode as UTF-8 up to five times, apply
 * NFKC, drop default-ignorable characters, read ideographic full stops as dots,
 * lowercase, then look for a store host followed by a path that starts `/c/` or
 * `/e/` once dot segments are resolved, with or without a scheme.
 */
import type { Source } from "./harness.js";

/** A synthetic card code. No real code appears anywhere in this repository. */
export const CODE = "TESTCODE";

/**
 * Card links that have mattered in review, always tried whatever the seed, both
 * as written and with `https://` in front. The first two were asked for in the
 * seventh review of the email templates.
 */
export const SEEDS: readonly string[] = [
  `raptcards.com/c/${CODE}/../..`,
  `raptcards.com/e/${CODE}/../..`,
  `raptcards.com/c/${CODE}?/../..`,
  `raptcards.com/e/${CODE}?/../..`,
  `raptcards.com/c/${CODE}#/../..`,
  `raptcards.com/x%3F/../c/${CODE}?/../..`,
  `raptcards.com/x/../c/${CODE}/../..`,
  `raptcards.com/c//../${CODE}`,
  `raptcards.com/c/%252e/../${CODE}`,
  `raptcards.com/c/\uff0e/../${CODE}`,
  `raptcards.com/c/.\u200b/../${CODE}`,
  `raptcards.com/c/${CODE})/../../x`,
  `raptcards.com/c/${CODE}\u2014/../../x`,
  `raptcards.com/c/${CODE}%2F..%2F..%2Fhelp`,
];

/** Pieces that may follow a card code. None of them can stop the path being a card path. */
export const TAIL_PIECES: readonly string[] = [
  "/..",
  "/..",
  "\\..",
  "/.",
  "/",
  "//",
  "x",
  "?",
  "#",
  ")",
  "%2F",
  "%2e%2e",
  "%252e",
  "\uff0e",
  ".",
  "\u3002",
  "\uff0f",
  "\u2014",
  "\u200b",
];

const LOWER = "abcdefghijklmnopqrstuvwxyz";

/** Printable ASCII has a fullwidth twin that NFKC folds back. */
const fullwidth = (ch: string): string => {
  const point = ch.codePointAt(0) ?? 0;
  return point > 0x20 && point < 0x7f ? String.fromCodePoint(point + 0xfee0) : ch;
};

/** Other spellings of one character that the canonical form folds back to it. */
export function spellings(ch: string): string[] {
  if (ch === ".") return [".", "\u3002", "\uff0e", "\uff61", "\u2024", "\ufe52"];
  const out = [ch, fullwidth(ch)];
  const index = LOWER.indexOf(ch.toLowerCase());
  if (index >= 0) {
    out.push(ch.toUpperCase(), fullwidth(ch.toUpperCase()));
    out.push(String.fromCodePoint(0x1d41a + index), String.fromCodePoint(0x24d0 + index));
  }
  if (ch === "c") out.push("\u217d");
  if (ch === "s") out.push("\u017f");
  return out;
}

/** Characters that draw nothing and must not split a host or a path segment. */
export const IGNORABLES: readonly string[] = [
  "\u00ad",
  "\u034f",
  "\u180e",
  "\u200b",
  "\u200d",
  "\u2060",
  "\u2064",
  "\ufe0f",
  "\ufeff",
  "\u{1d173}",
  "\u{e0061}",
];

/** Percent-encodes a character's UTF-8 bytes, then re-encodes the `%` signs until `depth` layers deep. */
export function percentEncode(ch: string, depth: number, upperHex = true): string {
  if (depth === 0) return ch;
  const bytes = [...Buffer.from(ch, "utf8")].map((b) => {
    const hex = b.toString(16).padStart(2, "0");
    return `%${"25".repeat(depth - 1)}${upperHex ? hex.toUpperCase() : hex}`;
  });
  return bytes.join("");
}

/** Rewrites a few characters of `link` in ways that do not change what it canonicalizes to. */
export function disguise(s: Source, link: string, changes: number, maxDepth: number): string {
  const chars = [...link];
  for (const at of s.list(0, changes, () => s.int(chars.length - 1))) {
    const original = chars[at] as string;
    // A second change to the same position would encode the escape itself.
    if ([...original].length !== 1) continue;
    const spelled = s.pick(spellings(original));
    const encoded = percentEncode(spelled, s.rarely(3) ? s.between(1, maxDepth) : 0, s.bool());
    chars[at] = s.rarely(4) ? encoded + s.pick(IGNORABLES) : encoded;
  }
  return chars.join("");
}

const SUBDOMAINS = ["", "www.", "app.", "a1.b-2.", "send."] as const;
const PORTS = ["", ":", ":443", ":0443", ":65535"] as const;
const SEPARATORS = ["/", "/", "\\", "//", "/./"] as const;

/** Upper case here and there. */
const anyCase = (s: Source, value: string): string =>
  [...value].map((ch) => (s.rarely(5) ? ch.toUpperCase() : ch)).join("");

export function storeHost(s: Source): string {
  return `${anyCase(s, `${s.pick(SUBDOMAINS)}raptcards.com`)}${s.pick(["", ".", ".."])}${s.pick(PORTS)}`;
}

/** From the first path separator up to and including the card segment, dot segments and all. */
function cardPath(s: Source): string {
  const before = s.pick(["", "", "./", "x/../", "help/.././", "a/b/../../", "../", "/"]);
  return `${s.pick(SEPARATORS)}${before}${s.pick(["c", "e", "C", "E", "watch", "Watch"])}`;
}

/** What may follow the card segment without changing that it is one. */
function cardRest(s: Source): string {
  return s.pick([`/${CODE}`, "", `/${CODE}/`, `\\${CODE}`, `/${CODE}?v=1`, "?v=1", "#top", `/${CODE}#top`]);
}

/** A card link, undisguised, without a scheme. */
export function plainCardLink(s: Source): string {
  return `${storeHost(s)}${cardPath(s)}${cardRest(s)}`;
}

/** Text that may sit directly in front of a host without becoming part of it. */
export const LEADS = ["", "see ", "Go to ", "(", "[", "x=", "\u201c", "card:", "mail@", "\u00e9 "] as const;

export const SCHEMES = ["", "https://", "http://", "//", "HTTPS://", "https:\\\\", "https://user@", "https://u:p@"] as const;

/**
 * A query or fragment that holds slashes and dot segments. A browser never lets
 * it change which page the link opens.
 */
export function pathLikeTail(s: Source): string {
  const start = s.pick(["?", "#", "?a=1&next=", "?r=/", "#/"]);
  return start + s.string(["/..", "/..", "\\..", "..", "/", "a", "=", "&", ".", "c"], 1, 8);
}

/**
 * A segment that a browser treats as one opaque piece and then removes with
 * `..`. Decoded first, it holds a space, quote, angle bracket or slash.
 */
export function droppedSegment(s: Source): string {
  return `${s.pick(["%20", "%22", "%27", "%3C", "%3E", "%09", "a%20b", "\"", "'", "<", ">", "a%2Fb"])}/../`;
}

/**
 * What a browser does with a link: true when it lands on a store host, on a page
 * whose first path segment is `c` or `e`. This is the WHATWG URL parser, which
 * shares no code with the detector.
 */
export function opensCardPage(link: string): boolean {
  const absolute = /^https?:/i.test(link) ? link : link.startsWith("//") ? `https:${link}` : `https://${link}`;
  let url: URL;
  try {
    url = new URL(absolute);
  } catch {
    return false;
  }
  const host = url.hostname.replace(/\.+$/, "");
  if (host !== "raptcards.com" && !host.endsWith(".raptcards.com")) return false;
  const first = url.pathname.split("/").find((segment) => segment !== "") ?? "";
  const decoded = first.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return ["c", "e", "watch"].includes(decoded.toLowerCase());
}

/** A link that is not a card link: another host that looks like ours, or one of our own other pages. */
export function nearMiss(s: Source): string {
  if (s.bool()) {
    const host = s.pick([
      "evil-raptcards.com",
      "xraptcards.com",
      "raptcards.com.example.com",
      "raptcards.co",
      "raptcards.community",
      "rapt-cards.com",
      "tracking.example.com",
      "raptcards.example",
      // Letters, marks and numbers of any script are part of a host name, so to a
      // browser these are other hosts. Free text refuses them all the same, since
      // some link libraries start at the `r`.
      "1raptcards.com",
      "\u00e9raptcards.com",
      "\u4e2draptcards.com",
      "a\u0301raptcards.com",
      "\u0915\u093eraptcards.com",
      "\u0663raptcards.com",
    ]);
    return `${host}/${s.pick(["c", "e"])}/${CODE}`;
  }
  const page = s.pick([
    "cards",
    "editions",
    "cc",
    "ce",
    "c1",
    "e-gift",
    "help/c",
    "orders/e",
    "x/c",
    "",
  ]);
  return `${storeHost(s)}/${page}/${s.pick(["", "1", CODE])}`;
}
