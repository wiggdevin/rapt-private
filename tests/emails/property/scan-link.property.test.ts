/**
 * What `isScanLink` refuses, held as properties, and the fields' refusal of card
 * links. The wider rule, that no free text names the store at all, is in
 * `store-address.property.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { EmailValidationError, isScanLink } from "../../../src/emails/index.js";
import { TEXT_FIELDS, URL_FIELDS } from "./fields.js";
import type { Field } from "./fields.js";
import { SUITE, forAll, show } from "./harness.js";
import type { Source } from "./harness.js";
import {
  CODE,
  IGNORABLES,
  LEADS,
  SCHEMES,
  SEEDS,
  TAIL_PIECES,
  disguise,
  namedReferenceHosts,
  nearMiss,
  opensCardPage,
  pathLikeTail,
  percentEncode,
  plainCardLink,
  storeHost,
} from "./links.js";

const MESSAGE = "must not contain a card scan link";

/** The field must refuse the value, by the card-link check or a named one, without repeating it in the error. */
function expectRefused(field: Field, value: string, by: readonly string[] = [MESSAGE]): EmailValidationError {
  let error: unknown;
  try {
    field.render(value);
  } catch (caught) {
    error = caught;
  }
  expect(error, `${field.name} accepted a card link`).toBeInstanceOf(EmailValidationError);
  const failure = error as EmailValidationError;
  // Other rules could refuse a value too; that must not hide a gap in this one.
  expect(failure.issues.some((issue) => by.includes(issue.message)), `${field.name} refused it for something else`).toBe(true);
  expect(JSON.stringify([failure.message, failure.issues])).not.toContain(CODE);
  return failure;
}

/** A field and a value short enough that only its content can get it refused. */
function placed(s: Source, fields: readonly Field[], link: (s: Source) => string): [Field, string] {
  const field = s.pick(fields);
  const value = link(s);
  if (value.length <= field.max) return [field, value];
  return [field, `raptcards.com/c/${CODE}`];
}

/** Every byte of every character that is not a letter or digit, `depth` layers deep. */
const percentEncodeAll = (value: string, depth: number): string =>
  [...value].map((ch) => (/[A-Za-z0-9]/.test(ch) ? ch : percentEncode(ch, depth))).join("");

describe("isScanLink refuses every spelling of a card link", SUITE, () => {
  it("with any scheme, subdomain, port, dot segments, case and lead-in text", () => {
    forAll(
      (s) => `${s.pick(LEADS)}${s.pick(SCHEMES)}${plainCardLink(s)}`,
      (link) => expect(isScanLink(link)).toBe(true),
      3000,
    );
  });

  it("with characters respelled, percent-encoded up to five deep, or split by invisible ones", () => {
    forAll(
      (s) => s.pick(LEADS) + disguise(s, `${s.pick(["", "https://"])}${plainCardLink(s)}`, 8, 5),
      (link) => expect(isScanLink(link)).toBe(true),
      5000,
    );
  });

  it("when it is encoded too deeply to read", () => {
    forAll(
      (s) => {
        const link = [...plainCardLink(s)];
        const at = s.int(link.length - 1);
        link[at] = percentEncode(link[at] as string, s.between(6, 12), s.bool());
        return link.join("");
      },
      (link) => expect(isScanLink(link)).toBe(true),
    );
  });

  it("and reads exactly five layers: harmless text is refused only from the sixth", () => {
    forAll(
      (s) => ({ ch: s.pick(["a", " ", ".", "\u00e9", "\u4e2d"]), depth: s.between(1, 9) }),
      ({ ch, depth }) => expect(isScanLink(percentEncode(ch, depth))).toBe(depth > 5),
    );
  });

  it("whenever a browser would open a card page from its path", () => {
    // Paths without a query, a fragment or encoded slashes; those have their own tests.
    const pieces = ["/", "\\", "c", "e", "C", "x", "help", "..", "/..", ".", "%2e", "%2E", "%63", "%65", "-", CODE];
    forAll(
      (s) => `${s.pick(SCHEMES)}${storeHost(s)}/${s.string(pieces, 0, 10)}`,
      (link) => {
        if (opensCardPage(link)) expect(isScanLink(link)).toBe(true);
      },
      20000,
    );
  });

  it("when a query or fragment after it holds slashes and dot segments", () => {
    forAll(
      (s) => `${s.pick(["", "https://"])}raptcards.com/${s.pick(["c", "e"])}/${CODE}${pathLikeTail(s)}`,
      (link) => {
        expect(opensCardPage(link), "the generator must only make real card links").toBe(true);
        expect(isScanLink(link)).toBe(true);
      },
    );
  });

  it("whenever a link cut short anywhere would open a card page with the code", () => {
    // A mail client chooses where a link in plain text ends, so every cut has to be safe.
    // No piece here writes a segment that a browser drops as one and the check reads as two.
    const pieces = ["/", "/", "\\", "c", "e", "x", "help", "..", "/..", ".", "%2e", "?", "#", ")", "\u2014", CODE];
    let cards = 0;
    forAll(
      (s) => `raptcards.com/${s.pick(["", "c/", "e/", "x/../c/"])}${s.pick(["", CODE])}${s.string(pieces, 0, 10)}`,
      (value) => {
        for (let end = value.indexOf(CODE) + CODE.length; end >= CODE.length && end <= value.length; end++) {
          const cut = value.slice(0, end);
          // The cut link must still hold the code once a browser has resolved it.
          if (!opensCardPage(cut) || !new URL(`https://${cut}`).href.includes(CODE)) continue;
          cards++;
          expect(isScanLink(value)).toBe(true);
          return;
        }
      },
      5000,
    );
    expect(cards).toBeGreaterThan(1000);
  });

  it("whatever follows the card code, dot segments included", () => {
    // A mail client can end the link before a trailing `..`, so nothing later may undo the card path.
    forAll(
      (s) => `${s.pick(["", "https://"])}raptcards.com/${s.pick(["c", "e"])}/${CODE}${s.string(TAIL_PIECES, 0, 8)}`,
      (link) => expect(isScanLink(link)).toBe(true),
      5000,
    );
  });

  // The approval of the email templates named three rules that no test held. These hold them.
  it("when the card segment has no code after it, with one separator or two", () => {
    for (const card of ["c", "e"]) {
      for (const slash of ["/", "//"]) {
        expect(isScanLink(`raptcards.com${slash}${card}`)).toBe(true);
        expect(isScanLink(`https://raptcards.com${slash}${card}`)).toBe(true);
      }
    }
  });

  it("when the card segment ends at an encoded ? or #, past a split in the path", () => {
    forAll(
      (s) => {
        const [split, end] = [s.pick(["%3F", "%23"]), s.pick(["%3F", "%23"])];
        return `raptcards.com/x${split}/../${s.pick(["c", "e"])}${end}note`;
      },
      (link) => expect(isScanLink(link)).toBe(true),
      100,
    );
  });

  it("when the first slash is encoded, so only the decoded text shows the path", () => {
    forAll(
      (s) => {
        const path = s.pick([
          `c%2F${CODE}`,
          `c%2F${CODE}?a=/../..`,
          `c%2F${CODE}#/../..`,
          `%3F%2F..%2Fc%2F${CODE}`,
          `%23%2F..%2Fc%2F${CODE}`,
        ]);
        return `${storeHost(s)}%2F${path}`;
      },
      (link) => expect(isScanLink(link)).toBe(true),
    );
  });
});

describe("no email field lets a card link through", SUITE, () => {
  it.each(SEEDS.map((seed) => [show(seed), seed] as const))("seed %s, in every field", (_, seed) => {
    for (const value of [seed, `https://${seed}`]) {
      expect(isScanLink(value)).toBe(true);
      for (const field of TEXT_FIELDS) if (value.length <= field.max) expectRefused(field, value);
    }
    // Link fields refuse a value with no scheme before they look any further.
    for (const field of URL_FIELDS) expectRefused(field, `https://${seed}`);
  });

  it("with a letter of the name written as a named reference, in every field", () => {
    // Text that a mail client shows as the name is refused for naming the store.
    const refusals = [MESSAGE, "must not name the store's web address"];
    for (const host of namedReferenceHosts()) {
      const link = `${host}/c/${CODE}`;
      for (const field of TEXT_FIELDS) if (link.length <= field.max) expectRefused(field, link, refusals);
      const carried = `https://raptcards.com/help?next=${encodeURIComponent(link)}`;
      for (const field of URL_FIELDS) expectRefused(field, carried, refusals);
    }
  });

  it("in any field, whatever follows the card code", () => {
    forAll(
      (s) => {
        const url = s.bool();
        const link = `raptcards.com/${s.pick(["c", "e"])}/${CODE}${s.string(TAIL_PIECES, 0, 4)}`;
        const scheme = url || s.bool() ? "https://" : "";
        return [s.pick(url ? URL_FIELDS : TEXT_FIELDS), `${scheme}${link}`] as const;
      },
      ([field, value]) => {
        if (value.length <= field.max) expectRefused(field, value);
      },
      2000,
    );
  });

  it("in free text, wherever it sits in the value", () => {
    forAll(
      (s) =>
        placed(s, TEXT_FIELDS, () => {
          const around = s.pick(["", " please", " \u{1f381}", " (mine)"]);
          return s.pick(LEADS) + disguise(s, plainCardLink(s), 3, 2) + around;
        }),
      ([field, value]) => void expectRefused(field, value),
      3000,
    );
  });

  it("in free text, whenever a browser would open a card page from it", () => {
    const pieces = ["/", "c", "e", "x", "..", "/..", ".", "%2e", CODE];
    forAll(
      (s) => [s.pick(TEXT_FIELDS), `raptcards.com/${s.pick(["c", "e", "x/../c"])}${s.string(pieces, 0, 6)}`] as const,
      ([field, value]) => {
        if (value.length <= field.max && opensCardPage(value)) {
          expectRefused(field, value);
        }
      },
      3000,
    );
  });

  it("in a URL field, as the URL or nested in its query or fragment", () => {
    forAll(
      (s) => {
        const card = `https://${plainCardLink(s)}`;
        const nested = percentEncodeAll(card, s.between(1, 3));
        const host = s.pick(["tracking.example.com", "raptcards.com"]);
        const url = s.pick([
          card,
          `https://${host}/help?next=${nested}`,
          `https://${host}/help?a=1&u=${nested}&b=2`,
          `https://${host}/r#${nested}`,
          `https://${host}/r/${nested}`,
          `https://${host}/help?${nested}`,
        ]);
        return [s.pick(URL_FIELDS), url] as const;
      },
      ([field, url]) => void expectRefused(field, url),
      3000,
    );
  });

  it("in a URL field, as a path on the store's own host in the query or fragment", () => {
    forAll(
      (s) => {
        const path = `/${s.pick(["c", "e"])}/${CODE}`;
        const url = s.pick([
          `https://raptcards.com/help?next=${percentEncodeAll(path, 1)}`,
          `https://raptcards.com/help#${path}`,
          `https://www.raptcards.com/help?a=1&next=${path}`,
        ]);
        return [s.pick(URL_FIELDS), url] as const;
      },
      ([field, url]) => void expectRefused(field, url),
      200,
    );
  });

  it("in a URL field, at the input check and not only at the final gate", () => {
    // A browser drops tabs and line breaks, so only the normalised URL shows the host.
    forAll(
      (s) => {
        const link = [...`raptcards.com/c/${CODE}`];
        link.splice(s.between(1, 12), 0, s.pick(["\t", "\n", "\r"]));
        return [s.pick(URL_FIELDS), `https://${link.join("")}`] as const;
      },
      ([field, url]) => {
        const paths = expectRefused(field, url).issues.map((issue) => issue.path);
        expect(paths.filter((path) => path.startsWith("output"))).toEqual([]);
      },
      200,
    );
  });

  it("in a brand name whose punctuation the From name would drop", () => {
    const field = TEXT_FIELDS.find(({ name }) => name === "config brandName") as Field;
    forAll(
      (s) => {
        const link = [...`raptcards.com/c/${CODE}`];
        link.splice(s.between(1, 15), 0, s.pick(["<", ">", '"', ",", ";", ":", "@"]));
        return link.join("");
      },
      // Some of these leave no card path as written, and are refused for naming the store.
      (brandName) => expect(() => field.render(brandName)).toThrow(EmailValidationError),
      200,
    );
  });
});

describe("near misses are not card links", SUITE, () => {
  it("isScanLink allows look-alike hosts and our other pages, however they are wrapped", () => {
    forAll(
      (s) => `${s.pick(["", "see ", "(", "https://"])}${nearMiss(s)}${s.pick(["", " thanks", "?v=1", "#top"])}`,
      (link) => expect(isScanLink(link)).toBe(false),
      5000,
    );
  });

  it("isScanLink allows ordinary text with invisible characters, encodings and other scripts", () => {
    const pieces = [
      ...IGNORABLES,
      "Sam",
      " ",
      "c/o",
      "e.g.",
      "/",
      "..",
      "100%",
      "%20",
      "%C3%A9",
      "%FF",
      "raptcards",
      "raptcards.com",
      "raptcards.com/",
      "raptcards.com/cards/",
      "raptcards.com/help/",
      "\u05d0\u05d1",
      "\u{1f468}\u200d\u{1f469}",
      "\u4e2d",
      ". ",
      "?",
      "#",
      "&",
    ];
    let withStorePath = 0;
    // No piece ends in a card segment, so the only way to build one is host, slash, then "c/o".
    forAll(
      (s) => s.string(pieces, 0, 12),
      (value) => {
        const visible = value.replace(/\p{Default_Ignorable_Code_Point}/gu, "");
        if (/raptcards\.com[^ ]*c\/o/i.test(visible)) return;
        if (visible.includes("raptcards.com/")) withStorePath++;
        expect(isScanLink(value)).toBe(false);
      },
      5000,
    );
    expect(withStorePath).toBeGreaterThan(500);
  });
});

describe("every code point, one at a time", () => {
  /** Code points a browser folds into the store host: added to it, or in place of the `s` or the dot. */
  it("is seen by isScanLink wherever a browser would still reach the store", () => {
    const missed: string[] = [];
    let reached = 0;
    const host = "raptcards.com";
    for (let point = 0; point <= 0x10ffff; point++) {
      // Browsers strip tab, line feed and carriage return. URL fields check the normalised URL for that.
      if (point === 9 || point === 10 || point === 13 || (point >= 0xd800 && point <= 0xdfff)) continue;
      const ch = String.fromCodePoint(point);
      for (const spelled of [`rapt${ch}cards.com`, `raptcard${ch}.com`, `raptcards${ch}com`]) {
        const link = `https://${spelled}/c/${CODE}`;
        let url: URL;
        try {
          url = new URL(link);
        } catch {
          continue;
        }
        if (url.hostname !== host || !url.pathname.startsWith("/c/")) continue;
        reached++;
        if (!isScanLink(link)) missed.push(point.toString(16));
      }
    }
    expect(reached).toBeGreaterThan(200);
    expect(missed).toEqual([]);
  }, 120_000);
});
