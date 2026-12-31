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
  cardDeliveredFixture,
  cardShippedFixture,
  deletionRequestFixture,
  giftReceivedFixture,
  orderCancelledFixture,
  orderConfirmationFixture,
  playbackTurnedOffFixture,
  printDelayedFixture,
  provisionalReceiptFixture,
  refundIssuedFixture,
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
    "refund_issued customerName",
    (v) => renderEmail({ template: "refund_issued", data: { ...refundIssuedFixture, customerName: v } }, TEST_CONFIG),
  ],
  [
    "order_cancelled customerName",
    (v) =>
      renderEmail({ template: "order_cancelled", data: { ...orderCancelledFixture, customerName: v } }, TEST_CONFIG),
  ],
  [
    "print_delayed customerName",
    (v) => renderEmail({ template: "print_delayed", data: { ...printDelayedFixture, customerName: v } }, TEST_CONFIG),
  ],
  [
    "card_delivered customerName",
    (v) => renderEmail({ template: "card_delivered", data: { ...cardDeliveredFixture, customerName: v } }, TEST_CONFIG),
  ],
  [
    "deletion_request_received customerName",
    (v) =>
      renderEmail(
        { template: "deletion_request_received", data: { ...deletionRequestFixture, customerName: v } },
        TEST_CONFIG,
      ),
  ],
  [
    "playback_turned_off customerName",
    (v) =>
      renderEmail(
        { template: "playback_turned_off", data: { ...playbackTurnedOffFixture, customerName: v } },
        TEST_CONFIG,
      ),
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
      expect(namesStoreHost(value)).toBe(true);
      // Operator text is one line, like customer text, so this is refused before the address is looked for.
      for (const [, render] of FREE_TEXT.slice(-2)) {
        expect(refusal(() => render(value))).toEqual(["must be a single line without control characters"]);
      }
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

  it("refuses an encoded word whose charset carries a language", () => {
    const senderName = "=?utf-8*en?q?x?=";
    expect(refusal(() => gift({ senderName }))).toEqual(["must not contain an encoded mail header word"]);
  });

  it.each(["2 + 2 = ?", "Are we =?", "a=?b", "Score =? (A?B?)", "x =? y ?q? z", "Wait =? Really?B? Yes"])("still allows %j", (senderName) => {
    expect(() => gift({ senderName })).not.toThrow();
  });

  it("holds a receipt id to the same rule", () => {
    expect(refusal(() => receipt({ receiptId: "raptcards.com" }))).toEqual([STORE]);
  });

  it("checks the From name after punctuation is removed from it", () => {
    expect(refusal(() => gift({}, { ...TEST_CONFIG, brandName: "rapt,cards.com" }))).toEqual([STORE]);
  });
});

const CARRIER_AND_NUMBER = { carrier: "Example Post", trackingNumber: "TEST0000000001" };

/** A shipping email that went out with the carrier and number as text and no tracking link at all. */
function expectSentWithoutLink(email: ReturnType<typeof shipped>): void {
  const hrefs = [...email.html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]);
  expect(hrefs.filter((href) => !href?.startsWith("https://raptcards.com"))).toEqual([]);
  for (const body of [email.html, email.text]) {
    expect(body).not.toMatch(/Track your package|tracking page|tracking link/i);
    expect(body).toContain(cardShippedFixture.carrier);
    expect(body).toContain(cardShippedFixture.trackingNumber);
  }
}

describe("a shipping email with no usable tracking link is still sent", () => {
  const byDefault: EmailSendConfig = { ...TEST_CONFIG, trackingHosts: undefined };
  const estimates = [undefined, { earliest: "2027-01-18T00:00:00.000Z" }];

  it.each([
    undefined,
    "https://vendor.example.net/t/TEST0000000001",
    "https://wwwapps.ups.com/t/TEST0000000001",
    "https://tracking.example.com/t/TEST0000000001",
  ])("sends it for the tracking link %s", (trackingUrl) => {
    for (const estimatedDelivery of estimates) {
      const email = shipped({ ...CARRIER_AND_NUMBER, trackingUrl, estimatedDelivery }, byDefault);
      expectSentWithoutLink(shipped({ trackingUrl, estimatedDelivery }, byDefault));
      expect(email.text).toContain("Carrier: Example Post");
      expect(email.text).toContain("Tracking number: TEST0000000001");
      expect(email.text).toContain("Tracking can take up to a day to show the first scan.");
      expect(email.html).not.toContain("vendor.example.net");
    }
  });

  it("says nothing about tracking when there is neither a link nor a number", () => {
    const nothing = { trackingUrl: undefined, trackingNumber: undefined, carrier: undefined, estimatedDelivery: undefined };
    const email = shipped(nothing, byDefault);
    expect(email.text).not.toMatch(/tracking/i);
    expect(email.html).toContain("Your card is printed and on its way.");
  });

  it.each([
    ["https://raptcards.com/c/TESTCODE", SCAN],
    ["https://vendor.example.net/r?u=https://raptcards.com/c/TESTCODE", SCAN],
    ["https://vendor.example.net/r?u=raptcards.com", STORE],
    ["https://vendor.example.net/raptcards.com", STORE],
  ])("still refuses %s on a host that is not listed", (trackingUrl, message) => {
    expect(refusal(() => shipped({ trackingUrl }, byDefault))).toEqual([message]);
  });

  it.each(["http://www.ups.com/track", "not a link", "", "javascript:alert(1)"])(
    "still refuses the unusable value %j",
    (trackingUrl) => {
      expect(refusal(() => shipped({ trackingUrl }, byDefault))).not.toBeNull();
    },
  );
});

describe("product titles that end a word in www", () => {
  it.each(["Awww.", "Awww. Happy Birthday!", "Ewww. Gross Card", "Awww.\u{1f60d}", "www."])("accepts %j", (title) => {
    expect(() => order({ items: [{ description: title, quantity: 1, unitAmountCents: 2400 }], totalCents: 3114 })).not.toThrow();
    expect(() => gift({ cardName: title, senderName: title })).not.toThrow();
  });

  it.each([
    "www.example.com",
    "see www.example",
    "Awww.so",
    "WWW.EXAMPLE.ORG",
    "\uff57\uff57\uff57\uff0eexample.com",
    "www\u3002example.com",
    "www.%65xample.com",
    "www.\u200bexample.com",
    "www.\u4f8b\u3048.jp",
    "www.\u{1f355}.ws",
    "www.-example.com",
    "www.\u{1f600}.t.co",
    "www.\u2603.x.com",
    "www.\u{1f355}.x1.com",
    "www.\u2603.s3.amazonaws.com",
    "www.\u00a9.x.com",
    "www.\u2603.\u092d\u093e\u0930\u0924",
    "Visit www.\u{1f49c}.a1.example.com/win",
  ])("still refuses %j", (value) => {
    expect(refusal(() => gift({ cardName: value }))).toEqual(["must not contain a web address"]);
  });
});

describe("an over-long value is refused before the costly checks read it", () => {
  const long = "raptcards.com/".repeat(20);

  it.each([
    ["customer text", () => gift({ senderName: long })],
    ["brand name", () => gift({}, { ...TEST_CONFIG, brandName: long })],
    ["footer line", () => gift({}, { ...TEST_CONFIG, footerLine: long })],
    ["receipt id", () => receipt({ receiptId: long })],
  ])("reports only the %s limit", (_name, attempt) => {
    const messages = refusal(attempt);
    expect(messages).toHaveLength(1);
    expect(messages).not.toContain(SCAN);
    expect(messages).not.toContain(STORE);
  });
});

describe("text that is not well formed, and a brand name with nothing to show", () => {
  it.each(["Sam\ud800", "\udc00Sam"])("refuses %j", (value) => {
    expect(refusal(() => gift({ senderName: value }))).toEqual(["must be well-formed Unicode"]);
  });

  it("keeps a whole surrogate pair", () => {
    expect(() => gift({ senderName: "Sam \u{1f49c}" })).not.toThrow();
  });

  it.each(["@", '<">'])("gives the From name the default brand when %j leaves none", (brandName) => {
    expect(gift({}, { ...TEST_CONFIG, brandName }).from).toBe(`Rapt Cards <${TEST_CONFIG.fromAddress}>`);
  });
});

describe("card paths that a router or a redirect could still open", () => {
  it.each([
    "https://raptcards.com/c;x=1/TESTCODE",
    "https://raptcards.com/e;x=1/TESTCODE",
    "https://raptcards.com/watch;v=1/TESTCODE",
    "https://raptcards.com/c;/TESTCODE",
    "https://raptcards.com/x/..;/c/TESTCODE",
    "https://raptcards.com/help?next=/c;x=1/TESTCODE",
    "https://raptcards.com/help?next=watch?id=TESTCODE",
    "https://raptcards.com/help?next=c?id=TESTCODE",
    "https://raptcards.com/help?next=c#TESTCODE",
    "https://raptcards.com/help?next=watch#TESTCODE",
    "https://raptcards.com/help?next=watch%23TESTCODE",
  ])("refuses %s", (url) => {
    expect(refusal(() => order({ orderUrl: url }))).toEqual([SCAN]);
    expect(refusal(() => gift({}, { ...TEST_CONFIG, helpUrl: url }))).toEqual([SCAN]);
  });

  it.each([
    "https://raptcards.com/orders;ref=1/2",
    "https://raptcards.com/help?lang=e",
    "https://raptcards.com/help?q=why?",
    "https://raptcards.com/help?ref=mail#contact",
  ])(
    "still accepts %s",
    (url) => {
      expect(() => order({ orderUrl: url })).not.toThrow();
    },
  );
});

/** Each of these was the only thing wrong when one rule was taken out, so each rule has a test of its own. */
describe("single rules of the detector", () => {
  it.each([
    ["a path read from the site root", "https://raptcards.com/help?next=c/TESTCODE/../.."],
    ["a reference decoded before the redirect is read", "https://raptcards.com/help?next=%26%2399%3B%2FTESTCODE"],
  ])("refuses a redirect by %s", (_rule, url) => {
    expect(refusal(() => order({ orderUrl: url }))).toEqual([SCAN]);
  });

  it("reads the whole query string, not only its keys and values", () => {
    expect(refusal(() => shipped({ trackingUrl: "https://tracking.example.com/t?raptcards&period;com" }))).toEqual([STORE]);
  });

  it("knows the store's host with a trailing dot", () => {
    expect(refusal(() => shipped({ trackingUrl: "https://raptcards.com./help?next=c/TESTCODE" }))).toEqual([SCAN]);
  });

  it("reads the normalised URL for a card link, not only the raw one", () => {
    const trackingUrl = "https://tracking.example.com/rapt\tcards.com/c/TESTCODE";
    expect(refusal(() => shipped({ trackingUrl }))).toEqual([SCAN]);
  });

  it.each([
    ["a mark inside the name", "raptcards.c\u0301om"],
    ["an accented letter", "r\u00e1ptcards.com"],
    ["an Arabic format character", "rapt\u0600cards.com"],
    ["an annotation anchor", "rapt\ufff9cards.com"],
    ["a soft hyphen reference with no semicolon", "rapt&shycards.com"],
    ["an ampersand reference with no semicolon", "raptcards&amp#46;com"],
    ["a percent sign reference", "raptcards&percnt;2ecom"],
  ])("sees the name through %s", (_rule, value) => {
    expect(namesStoreHost(value)).toBe(true);
  });
});

describe("a link field is held to its allow-list and carries no store address", () => {
  const byDefault: EmailSendConfig = { ...TEST_CONFIG, trackingHosts: undefined };

  // Written out, so that a change to the default list has to be made here as well.
  const CARRIERS = ["tools.usps.com", "www.ups.com", "www.fedex.com", "www.dhl.com"];

  it("knows these carriers by default and no others", () => {
    expect(DEFAULT_TRACKING_HOSTS).toEqual(CARRIERS);
  });

  it.each(CARRIERS)("shows a tracking link on %s by default", (host) => {
    const trackingUrl = `https://${host}/track?tracknum=TEST0000000001`;
    const email = shipped({ trackingUrl }, byDefault);
    expect(email.text).toContain(trackingUrl);
    expect(email.html).toContain(trackingUrl);
  });

  it.each([
    "https://tracking.example.com/t/1",
    "https://www.ups.com.example.net/track",
    "https://ups.com/track",
    "https://www.ups.com:8443/track",
    "https://www.ups.com./track",
  ])("leaves a link to %s out when no carrier list is configured", (trackingUrl) => {
    expectSentWithoutLink(shipped({ trackingUrl }, byDefault));
  });

  it("lets the send config replace the carrier list", () => {
    const config = { ...TEST_CONFIG, trackingHosts: ["Parcels.Example.NET"] };
    const listed = shipped({ trackingUrl: "https://parcels.example.net/1" }, config);
    expect(listed.text).toContain("Track your package: https://parcels.example.net/1");
    expectSentWithoutLink(shipped({ trackingUrl: "https://www.ups.com/track" }, config));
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
  ])("still allows %s on our own host", (siteUrl) => {
    expect(isScanLink(siteUrl)).toBe(false);
    expect(() => gift({}, { ...TEST_CONFIG, siteUrl })).not.toThrow();
  });
});
