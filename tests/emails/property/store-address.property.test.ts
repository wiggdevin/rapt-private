/**
 * The two rules as properties: free text never names the store's hostname, in
 * any spelling and whatever stands around it, and a link field carries no store
 * address and uses an allowed host.
 */
import { describe, expect, it } from "vitest";
import { EmailValidationError, isScanLink, namesStoreHost } from "../../../src/emails/index.js";
import { TEXT_FIELDS, URL_FIELDS } from "./fields.js";
import type { Field } from "./fields.js";
import { SUITE, forAll } from "./harness.js";
import type { Source } from "./harness.js";
import {
  BARE_SPELLINGS,
  CODE,
  IGNORABLES,
  LEADS,
  NAMED_SPELLINGS,
  UNSEEN_SPELLINGS,
  droppedSegment,
  namedReferenceHosts,
  percentEncode,
  plainCardLink,
  spellings,
} from "./links.js";

const HOST = "raptcards.com";
const REFUSALS = ["must not contain a card scan link", "must not name the store's web address"];

/** The field must refuse the value for naming the store or linking a card, without repeating it. */
function expectRefused(field: Field, value: string): void {
  let error: unknown;
  try {
    field.render(value);
  } catch (caught) {
    error = caught;
  }
  expect(error, `${field.name} accepted the store's address`).toBeInstanceOf(EmailValidationError);
  const failure = error as EmailValidationError;
  expect(failure.issues.some((issue) => REFUSALS.includes(issue.message))).toBe(true);
  expect(JSON.stringify([failure.message, failure.issues])).not.toContain(CODE);
}

/** One way to write one character of the hostname: another form of it, an escape or a reference. */
function write(s: Source, ch: string): string {
  const spelled = s.pick(spellings(ch));
  const point = spelled.codePointAt(0) as number;
  const style = s.int(6);
  if (style === 0) return percentEncode(spelled, s.between(1, 2), s.bool());
  if (style === 1) return `&#${point};`;
  if (style === 2) return `&#${s.pick(["x", "X"])}${"0".repeat(s.int(3))}${point.toString(16)};`;
  if (style === 3) return `&${s.pick((NAMED_SPELLINGS[ch] as string).split(" "))};`;
  if (style === 4) return spelled + s.pick(IGNORABLES);
  return spelled;
}

/** The hostname with a few of its characters written some other way. */
function hostSpelling(s: Source): string {
  const chars = [...HOST];
  for (const at of s.list(0, 4, () => s.int(HOST.length - 1))) {
    // A second change at one position would rewrite an escape.
    if (chars[at] === HOST[at]) chars[at] = write(s, chars[at] as string);
  }
  return chars.join("");
}

/** Any character a customer field accepts on other grounds: no controls, line breaks or bidi controls. */
function anyCharacter(s: Source): string {
  const ranges: Array<[number, number]> = [
    [0x21, 0x7e],
    [0xa1, 0x24f],
    [0x300, 0x36f],
    [0x400, 0x6ff],
    [0x900, 0xe7f],
    [0x2010, 0x2027],
    [0x20d0, 0x2bff],
    [0x3000, 0x9fff],
    [0xff00, 0xffef],
    [0x1d400, 0x1d7ff],
    [0x1f300, 0x1faff],
  ];
  const [low, high] = s.pick(ranges);
  const ch = String.fromCodePoint(s.between(low, high));
  return /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(ch) ? "-" : ch;
}

/** A field, and the value if it fits the field's length limit, or else the plain host. */
function placed(s: Source, fields: readonly Field[], value: string): [Field, string] {
  const field = s.pick(fields);
  return [field, value.length <= field.max ? value : HOST];
}

const around = (s: Source): string =>
  s.pick(["", " today", "/", "/help", `/c/${CODE}`, `/e/${CODE}/../..`, `)/c/${CODE}`, ".", ",", ":443", "?v=1", "!"]);

describe("free text never names the store", SUITE, () => {
  it("whatever is written directly before or after the hostname, in any spelling", () => {
    forAll(
      (s) => {
        const before = s.bool() ? s.pick(LEADS) : anyCharacter(s).repeat(s.between(1, 2));
        return placed(s, TEXT_FIELDS, `${before}${hostSpelling(s)}${s.bool() ? around(s) : anyCharacter(s)}`);
      },
      ([field, value]) => expectRefused(field, value),
      4000,
    );
  });

  it("with any character written as any named reference that shows it", () => {
    for (const value of namedReferenceHosts()) {
      expect(namesStoreHost(value), value).toBe(true);
      for (const field of TEXT_FIELDS) if (value.length <= field.max) expectRefused(field, value);
    }
  });

  it("with a named reference that HTML reads without its semicolon", () => {
    for (const name of BARE_SPELLINGS.split(" ")) {
      const letter = Object.keys(NAMED_SPELLINGS).find((ch) => NAMED_SPELLINGS[ch]?.split(" ").includes(name));
      expect(letter, name).toBeDefined();
      for (const field of TEXT_FIELDS) expectRefused(field, HOST.replace(letter as string, `&${name}`));
    }
  });

  it("with a named reference that draws nothing inside the name", () => {
    for (const name of UNSEEN_SPELLINGS.split(" ")) {
      for (const field of TEXT_FIELDS) expectRefused(field, `rapt&${name};cards.com`);
    }
  });

  it("with a numeric reference that has no semicolon, before a letter that is no digit as written", () => {
    // Folding or decoding the letter first would make it part of the number.
    const after = (ch: string): string[] => [
      // The full width form, an accented letter, an unseen character first, and escapes.
      ...spellings(ch),
      `${ch}\u0327`.normalize("NFC"),
      `\u200b${ch}`,
      `\u00ad${ch}`,
      percentEncode(ch, 1),
      percentEncode(ch, 2),
    ].filter((form) => !/^[0-9a-f]/i.test(form));
    const chars = [...HOST];
    for (let at = 0; at < chars.length - 1; at++) {
      const point = (chars[at] as string).codePointAt(0) as number;
      for (const reference of [`&#x${point.toString(16)}`, `&#X${point.toString(16).toUpperCase()}`, `&#${point}`]) {
        for (const next of after(chars[at + 1] as string)) {
          const value = `${HOST.slice(0, at)}${reference}${next}${HOST.slice(at + 2)}`;
          expect(namesStoreHost(value), JSON.stringify(value)).toBe(true);
        }
      }
    }
    const layered = [
      "raptcards&#x2e\uff43om",
      "raptcards&#x2e%63om",
      "raptcards&amp;#x2e\u200bcom",
      "raptcards&amp;#x2e%63om",
      "rapt&#x63\u00e1rds.com",
      // The reference itself is percent encoded, once with an upper case X.
      "raptcards%26%23x2e\uff43om",
      "raptcards%26%23%582e\uff43om",
      // Each needs one of the two ways of reading names, in this reading too.
      "&macraptcards&#x2e%63om",
      "r&aacuteptcards&#x2e%63om",
    ];
    for (const value of layered) {
      for (const field of TEXT_FIELDS) expectRefused(field, value);
    }
  });

  it("when reading a reference sooner than needed would hide the name", () => {
    const bare = BARE_SPELLINGS.split(" ");
    const letterOf = (name: string): string =>
      Object.keys(NAMED_SPELLINGS).find((ch) => NAMED_SPELLINGS[ch]?.split(" ").includes(name)) as string;
    const values = [
      // `&macr` needs no semicolon, and would take the `r` of the name with it.
      "&macraptcards.com",
      "go to &MACRAPTCARDS.COM today",
      // Here the semicolon only appears once the percent encoding, or another reference, is read.
      ...bare.map((name) => HOST.replace(letterOf(name), `%26${name}%253b`)),
      "r&acirc&#x3b;ptcards.com",
      // References to the punctuation that another reference is made of.
      "raptcards&&num;46;com",
      "&ropf&semi;aptcards.com",
    ];
    for (const value of values) {
      for (const field of TEXT_FIELDS) if (value.length <= field.max) expectRefused(field, value);
    }
  });

  it("behind any segment a path reader might stop at or split differently", () => {
    forAll(
      (s) => {
        const odd = ["\u00b4", "\u00a8", "\uff1c", "\uff02", "%2F", "%3F", "%23", " ", "&sol;"];
        const segment = s.bool() ? droppedSegment(s) : `${s.pick(odd)}/../`;
        return placed(s, TEXT_FIELDS, `${HOST}/${segment}c/${CODE}`);
      },
      ([field, value]) => expectRefused(field, value),
    );
  });

  it("in every card link the detector knows", () => {
    forAll(
      (s) => placed(s, TEXT_FIELDS, `${s.pick(LEADS)}${plainCardLink(s)}`),
      ([field, value]) => {
        expect(namesStoreHost(value)).toBe(true);
        expectRefused(field, value);
      },
    );
  });

  it("even with the hostname split by line breaks or tabs, which operator text may hold", () => {
    forAll(
      (s) => {
        const chars = [...hostSpelling(s)];
        const host = [...HOST];
        // Split only between characters of the plain name, never inside an escape.
        host.splice(s.between(1, HOST.length - 1), 0, s.pick(["\n", "\t", "\r\n"]));
        return s.bool() ? host.join("") : `${chars.join("")}\n`;
      },
      (value) => expect(namesStoreHost(value)).toBe(true),
    );
  });

  it("allows text that only comes close to the name", () => {
    // No pieces join into the hostname: every ".co" is followed by a space or a letter.
    const pieces = [
      "rapt",
      "Rapt Cards",
      "raptcards",
      "raptcards.co ",
      "raptcards.cz",
      "rapt-cards.com",
      "cards",
      " ",
      "-",
      "/c/",
      "%20",
      "100%",
      "&amp;",
      "&#46; ",
      "\u00e9",
      "\u4e2d",
      "\u200b",
    ];
    let close = 0;
    forAll(
      (s) => s.string(pieces, 0, 12),
      (value) => {
        if (value.includes("raptcards")) close++;
        expect(namesStoreHost(value)).toBe(false);
      },
      5000,
    );
    expect(close).toBeGreaterThan(1000);
  });
});

describe("a link field carries no store address", SUITE, () => {
  const tracking = URL_FIELDS.find(({ name }) => name === "shipped trackingUrl") as Field;

  it("in a query key, a query value, a fragment or another host's path, however spelled", () => {
    forAll(
      (s) => {
        const carried = encodeURIComponent(`${s.pick(["", "https://", "//"])}${hostSpelling(s)}${around(s)}`);
        const url = `https://tracking.example.com/${s.pick(["r?u=", "r?", "r?a=1&", "r#", "r#x=", "r/", "help?next="])}`;
        return [s.pick(URL_FIELDS), url + carried] as const;
      },
      ([field, url]) => expectRefused(field, url),
      3000,
    );
  });

  it("as a relative card path on our own host, encoded up to three deep", () => {
    forAll(
      (s) => {
        const card = s.pick(["c", "e", "C"]);
        let path = s.pick([
          `${card}/${CODE}`,
          `./${card}/${CODE}`,
          `x/../${card}/${CODE}`,
          `${card}\\${CODE}`,
          `\\${card}\\${CODE}`,
          `%20/../${card}/${CODE}`,
          `a"/../${card}/${CODE}`,
          `watch/${CODE}`,
          `https:/${card}/${CODE}`,
          ` /${card}/${CODE}`,
          `a%2Fb/../${card}/${CODE}`,
        ]);
        for (let layer = s.between(1, 3); layer > 0; layer--) path = encodeURIComponent(path);
        const url = `https://${s.pick(["", "www."])}raptcards.com/${s.pick(["help?next=", "help?", "orders/1?back=", "help#"])}`;
        return [s.pick(URL_FIELDS), url + path] as const;
      },
      ([field, url]) => expectRefused(field, url),
    );
  });

  it("and a tracking link is shown only on an allowed host", () => {
    forAll(
      (s) => `${s.string([..."abcxyz019-"], 1, 8) || "a"}.${s.pick(["com", "example", "example.com", "ups.com"])}`,
      (host) => {
        if (host === "tracking.example.com" || host.startsWith("-")) return;
        const email = tracking.render(`https://${host}/t/1`);
        expect(email.html).not.toContain(`//${host}/`);
        expect(email.text).not.toContain(`//${host}/`);
        expect(email.text).not.toContain("Track your package");
      },
      300,
    );
  });
});

describe("every code point, next to the hostname", () => {
  it("cannot hide it from the free-text rule, before or after", () => {
    const missed: string[] = [];
    for (let point = 0; point <= 0x10ffff; point++) {
      if (point >= 0xd800 && point <= 0xdfff) continue;
      const ch = String.fromCodePoint(point);
      if (!namesStoreHost(`${ch}${HOST}`) || !namesStoreHost(`${HOST}${ch}`)) missed.push(point.toString(16));
    }
    expect(missed).toEqual([]);
  }, 120_000);

  /** Code points a browser folds into the store host: added to it, or in place of the `s` or the dot. */
  it("is seen wherever a browser would still reach the store", () => {
    const missed: string[] = [];
    let reached = 0;
    for (let point = 0; point <= 0x10ffff; point++) {
      if (point >= 0xd800 && point <= 0xdfff) continue;
      const ch = String.fromCodePoint(point);
      for (const spelled of [`rapt${ch}cards.com`, `raptcard${ch}.com`, `raptcards${ch}com`]) {
        let url: URL;
        try {
          url = new URL(`https://${spelled}/c/${CODE}`);
        } catch {
          continue;
        }
        if (url.hostname !== HOST) continue;
        reached++;
        if (!namesStoreHost(spelled)) missed.push(point.toString(16));
      }
    }
    expect(reached).toBeGreaterThan(200);
    expect(missed).toEqual([]);
  }, 120_000);

  it("and every card link the detector flags names the store", () => {
    forAll(
      (s) => `${s.pick(LEADS)}${plainCardLink(s)}`,
      (link) => {
        if (isScanLink(link)) expect(namesStoreHost(link)).toBe(true);
      },
    );
  });
});
