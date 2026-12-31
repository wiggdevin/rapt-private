/**
 * Every input that got a card link into an email after the templates first
 * merged, each held in every field it was reported for. They fail on that code.
 */
import { describe, expect, it } from "vitest";
import { EmailValidationError, renderEmail } from "../../src/emails/index.js";
import {
  TEST_CONFIG,
  cardShippedFixture,
  giftReceivedFixture,
  orderConfirmationFixture,
  provisionalReceiptFixture,
} from "./fixtures.js";

const SCAN = "must not contain a card scan link";
const STORE = "must not name the store's web address";

type Attempt = [field: string, render: (value: string) => unknown];

const order = (patch: object, config = TEST_CONFIG) =>
  renderEmail({ template: "order_confirmation", data: { ...orderConfirmationFixture, ...patch } }, config);
const shipped = (patch: object, config = TEST_CONFIG) =>
  renderEmail({ template: "card_shipped", data: { ...cardShippedFixture, ...patch } }, config);
const gift = (patch: object, config = TEST_CONFIG) =>
  renderEmail({ template: "gift_received", data: { ...giftReceivedFixture, ...patch } }, config);
const receipt = (patch: object) =>
  renderEmail({ template: "deletion_receipt", data: { ...provisionalReceiptFixture, ...patch } }, TEST_CONFIG);

const FREE_TEXT: Attempt[] = [
  ["customerName", (v) => order({ customerName: v })],
  ["item description", (v) => order({ items: [{ description: v, quantity: 1, unitAmountCents: 1 }], totalCents: 715 })],
  ["order shipTo", (v) => order({ shipTo: [v] })],
  ["shipped customerName", (v) => shipped({ customerName: v })],
  ["carrier", (v) => shipped({ carrier: v })],
  ["trackingNumber", (v) => shipped({ trackingNumber: v })],
  ["shipped shipTo", (v) => shipped({ shipTo: [v] })],
  ["recipientName", (v) => gift({ recipientName: v })],
  ["senderName", (v) => gift({ senderName: v })],
  ["cardName", (v) => gift({ cardName: v })],
  ["receipt customerName", (v) => receipt({ customerName: v })],
  [
    "refund destination",
    (v) => receipt({ refund: { amountCents: 100, paidCents: 100, currency: "USD", destination: v } }),
  ],
  ["brandName", (v) => gift({}, { ...TEST_CONFIG, brandName: v })],
  ["footerLine", (v) => gift({}, { ...TEST_CONFIG, footerLine: v })],
];

const LINKS: Attempt[] = [
  ["orderUrl", (v) => order({ orderUrl: v })],
  ["trackingUrl", (v) => shipped({ trackingUrl: v })],
  ["helpUrl", (v) => gift({}, { ...TEST_CONFIG, helpUrl: v })],
  ["siteUrl", (v) => gift({}, { ...TEST_CONFIG, siteUrl: v })],
];

/** The messages a render was refused with, or null when it went through. */
function refusal(render: () => unknown): string[] | null {
  try {
    render();
    return null;
  } catch (error) {
    expect(error).toBeInstanceOf(EmailValidationError);
    expect((error as EmailValidationError).message).not.toContain("TESTCODE");
    return (error as EmailValidationError).issues.map((issue) => issue.message);
  }
}

/** The fields that did not refuse the value for naming the store or linking a card. */
const lettingThrough = (fields: Attempt[], value: string): string[] =>
  fields
    .filter(([, render]) => !(refusal(() => render(value)) ?? []).some((m) => m === SCAN || m === STORE))
    .map(([field]) => field);

describe("free text: inputs that got through", () => {
  const card = "raptcards.com/c/TESTCODE";

  // A segment the path reading stopped at or split differently, then dot-dot.
  it.each(["%20", "a%2Fb", "%22", "%27", "%3C", "%3E", "%09", "a%20b", "'", "\u00b4", "\u00a8", "\uff1c", "\uff02", '"', "<", ">"])(
    "refuses a card path behind the segment %j and dot-dot",
    (segment) => {
      expect(lettingThrough(FREE_TEXT, `raptcards.com/${segment}/../c/TESTCODE`)).toEqual([]);
    },
  );

  it.each([
    ["zero-width space", "see\u200b"],
    ["soft hyphen", "see\u00ad"],
    ["grapheme joiner", "see\u034f"],
    ["vowel separator", "see\u180e"],
    ["zero-width joiner", "see\u200d"],
    ["word joiner", "see\u2060"],
    ["invisible plus", "see\u2064"],
    ["variation selector", "see\ufe0f"],
    ["byte order mark", "see\ufeff"],
    ["telephone sign", "\u2121"],
    ["care of sign", "\u2105"],
    ["hyphen after a word", "Dad -"],
    ["hyphen", "-"],
    ["two hyphens", "--"],
    ["fullwidth hyphen", "\uff0d"],
    ["Thai text", "\u0e14\u0e39\u0e17\u0e35\u0e48"],
    ["Hindi text", "\u0926\u0947\u0916\u0947\u0902"],
    ["keycap emoji", "1\ufe0f\u20e3"],
    ["lone combining mark", "go \u0301"],
    ["circled digit bullet", "\u2776"],
    ["Arabic-Indic digit", "\u0661"],
    ["Japanese text", "\u8a73\u3057\u304f\u306f"],
    ["Chinese character", "\u770b"],
    ["Cyrillic word", "\u043d\u0430"],
    ["acute accent", "\u00b4"],
    ["diaeresis", "\u00a8"],
    ["macron", "\u00af"],
  ])("refuses a card link written directly after a %s", (_name, before) => {
    expect(lettingThrough(FREE_TEXT, `${before}${card}`)).toEqual([]);
  });
});

describe("link fields: inputs that got through", () => {
  it.each(["c/TESTCODE", "%5Cc%5CTESTCODE", "c%2FTESTCODE"])("refuses the relative redirect next=%s", (next) => {
    expect(lettingThrough(LINKS, `https://raptcards.com/help?next=${next}`)).toEqual([]);
  });

  it.each([
    "https://rapt\tcards.com/c/TESTCODE",
    "https://raptcards\n.com/c/TESTCODE",
    "https://raptcards.com/%20/../c/TESTCODE",
  ])("refuses a tracking link that carries %j", (nested) => {
    const url = `https://tracking.example.com/r?u=${encodeURIComponent(nested)}`;
    expect(refusal(() => shipped({ trackingUrl: url }))).toEqual([STORE]);
  });
});
