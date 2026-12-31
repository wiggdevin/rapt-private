/**
 * The store's address stays out of email: free text never names the hostname,
 * and a link field is on its own allow-list and carries no store address. The
 * inputs that led to these rules are in `reported-card-links.test.ts`.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_TRACKING_HOSTS,
  EmailValidationError,
  isScanLink,
  namesStoreHost,
  renderEmail,
} from "../../src/emails/index.js";
import type { EmailSendConfig } from "../../src/emails/index.js";
import {
  TEST_CONFIG,
  cardShippedFixture,
  giftReceivedFixture,
  orderConfirmationFixture,
  provisionalReceiptFixture,
} from "./fixtures.js";

const SCAN = "must not contain a card scan link";
const STORE = "must not name the store's web address";
const CARRIER = "must be on an allow-listed carrier host";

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

describe("free text never names the store's hostname", () => {
  const deep = (value: string, layers: number): string =>
    layers === 0 ? value : deep(value.replaceAll("%", "%25"), layers - 1);

  it.each([
    "raptcards.com",
    "Visit RAPTCARDS.COM today",
    "help@raptcards.com",
    "www.raptcards.com",
    "evil-raptcards.com",
    "raptcards.com.example.com",
    "raptcards.community",
    "raptcards\u3002com",
    "raptcards\uff0ecom",
    "\uff52\uff41\uff50\uff54\uff43\uff41\uff52\uff44\uff53.com",
    "\u{1d42b}aptcards.com",
    "rapt\u00adcards.com",
    "raptcards.co\u1e3f",
    "raptcards%2Ecom",
    "%72aptcards.com",
    "raptcards&#46;com",
    "raptcards&#x2e;com",
    "raptcards&#x0002E;com",
    "raptcards&period;com",
    "&ropf;aptcards.com",
    "rapt&shy;cards.com",
    "rapt&ZeroWidthSpace;cards.com",
    "raptcards%26%2346%3Bcom",
    "raptcards&#37;2Ecom",
    deep("raptcards%2Ecom", 4),
    deep("harmless%2E", 5),
    // A combining mark must not fuse with the hex digit of an escape.
    "raptcards.co%6d\u030c",
    "raptcards.co%6d\u0323",
  ])("refuses %j", (value) => {
    expect(namesStoreHost(value)).toBe(true);
    expect(lettingThrough(FREE_TEXT, value)).toEqual([]);
  });

  it("refuses a hostname split over two lines of operator text", () => {
    for (const value of ["rapt\ncards.com", "raptcards\t.com", "raptcards.\r\ncom"]) {
      expect(lettingThrough(FREE_TEXT.slice(-2), value)).toEqual([]);
    }
  });

  it.each([
    "Rapt Cards",
    "raptcards",
    "raptcards.co",
    "rapt-cards.com",
    "raptcards dot com",
    "raptcards .com",
    "example.com",
    "Tom & Jerry &amp; co",
    "100% cotton, 50%off",
    // A documented limit: a look-alike letter from another script, here Cyrillic a.
    "r\u0430ptcards.com",
  ])("still allows %j", (value) => {
    expect(namesStoreHost(value)).toBe(false);
    expect(() => gift({ senderName: value })).not.toThrow();
  });

  it.each(["&real;aptcards.com", "raptcar&dd;s.com", "raptcards.c&order;m", "r&aacute;ptcards.com", "&Cayleys;ards.co&Mellintrf;"])(
    "reads the named reference in %j",
    (value) => {
      expect(namesStoreHost(value)).toBe(value !== "&Cayleys;ards.co&Mellintrf;");
    },
  );

  it.each([
    "=?utf-8?q?raptcards=2Ecom=2Fc=2FTESTCODE?=",
    "=?utf-8?b?cmFwdGNhcmRzLmNvbS9jL1RFU1RDT0RF?=",
    "Hi =?UTF-8?B?eA==?=",
  ])("refuses the encoded mail header word %j", (value) => {
    expect(refusal(() => gift({ senderName: value }))).toEqual(["must not contain an encoded mail header word"]);
    expect(refusal(() => gift({}, { ...TEST_CONFIG, brandName: value }))).not.toBeNull();
  });

  it("refuses an encoded word that only removing punctuation would form", () => {
    const brandName = "=:?utf-8?q?x?=";
    expect(refusal(() => gift({}, { ...TEST_CONFIG, brandName }))).toEqual(["must not contain an encoded mail header word"]);
  });

  it.each(["2 + 2 = ?", "Are we =?", "a=?b"])("still allows %j", (senderName) => {
    expect(() => gift({ senderName })).not.toThrow();
  });

  it("holds a receipt id to the same rule", () => {
    expect(refusal(() => receipt({ receiptId: "raptcards.com" }))).toEqual([STORE]);
  });

  it("checks the From name after punctuation is removed from it", () => {
    expect(refusal(() => gift({}, { ...TEST_CONFIG, brandName: "rapt,cards.com" }))).toEqual([STORE]);
  });
});

describe("a link field is held to its allow-list and carries no store address", () => {
  const byDefault: EmailSendConfig = { ...TEST_CONFIG, trackingHosts: undefined };

  it.each(DEFAULT_TRACKING_HOSTS)("accepts a tracking link on %s by default", (host) => {
    expect(() => shipped({ trackingUrl: `https://${host}/track?tracknum=TEST0000000001` }, byDefault)).not.toThrow();
  });

  it.each([
    "https://tracking.example.com/t/1",
    "https://www.ups.com.example.net/track",
    "https://ups.com/track",
    "https://www.ups.com:8443/track",
    "https://www.ups.com./track",
  ])("refuses %s when no carrier list is configured", (trackingUrl) => {
    expect(refusal(() => shipped({ trackingUrl }, byDefault))).toEqual([CARRIER]);
  });

  it("lets the send config replace the carrier list", () => {
    const config = { ...TEST_CONFIG, trackingHosts: ["Parcels.Example.NET"] };
    expect(() => shipped({ trackingUrl: "https://parcels.example.net/1" }, config)).not.toThrow();
    expect(refusal(() => shipped({ trackingUrl: "https://www.ups.com/track" }, config))).toEqual([CARRIER]);
  });

  it.each(["", "https://www.ups.com", "ups", "www.ups.com/track", "*.ups.com"])(
    "refuses %j as a configured carrier host",
    (host) => {
      expect(refusal(() => shipped({}, { ...TEST_CONFIG, trackingHosts: [host] }))).not.toBeNull();
    },
  );

  it.each([
    "https://tracking.example.com/r?u=raptcards.com",
    "https://tracking.example.com/r?u=%2525252572aptcards.com",
    "https://tracking.example.com/r?raptcards.com=1",
    "https://tracking.example.com/r#raptcards&%2346;com",
    "https://tracking.example.com/raptcards.com/x",
    "https://tracking.example.com/r?u=https://raptcards.com/help",
    "https://raptcards.com/help?next=https%3A%2F%2Fraptcards.com%2Fhelp",
  ])("refuses %s for carrying the store's address", (value) => {
    expect(refusal(() => shipped({ trackingUrl: value }))).toEqual([STORE]);
  });

  it.each([
    "https://raptcards.com/%20%2F..%2Fc/TESTCODE",
    "https://raptcards.com/x%22%2F..%2Fe/TESTCODE",
    "https://www.raptcards.com/help?next=%2520%252F..%252Fc%252FTESTCODE",
    "https://raptcards.com/help?next=https:/c/TESTCODE",
    "https://raptcards.com/help?next=https:c/TESTCODE",
    "https://raptcards.com/help?next=%20/c/TESTCODE",
    "https://raptcards.com/help?next=+/c/TESTCODE",
    "https://raptcards.com/help?next=a%252Fb/../c/TESTCODE",
    "https://raptcards.com/orders/1?back=a%252Fb%2F..%2Fc%2FTESTCODE",
    "https://raptcards.com/help#a%2Fb/../c/TESTCODE",
    "https://raptcards.com/help?next=https:/e/TESTCODE",
    "https://raptcards.com/help?next=watch/TESTCODE",
  ])("refuses %s, a card path once decoded", (helpUrl) => {
    expect(refusal(() => gift({}, { ...TEST_CONFIG, helpUrl }))).toEqual(["must not contain a card scan link"]);
  });

  it.each([
    "https://raptcards.com/help?next=/orders",
    "https://raptcards.com/help#contact",
    "https://raptcards.com/order-status/?session_id=cs_test_1",
    "https://raptcards.com/help?lang=e",
  ])("still allows %s on our own host", (helpUrl) => {
    expect(isScanLink(helpUrl)).toBe(false);
    expect(() => gift({}, { ...TEST_CONFIG, helpUrl })).not.toThrow();
  });
});
