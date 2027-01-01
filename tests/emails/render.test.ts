import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  InMemoryDeletionStore,
  InMemoryMediaBucket,
  isSendableDeletionReceipt,
  RaceFreeDeletionFence,
} from "../../src/deletion/fence.js";
import type { DeletionReceiptRecord, SendableDeletionReceipt } from "../../src/deletion/fence.js";
import {
  EMAIL_TEMPLATE_NAMES,
  EmailValidationError,
  MAX_SUBJECT_LENGTH,
  SENDING_DOMAIN,
  isScanLink,
  SUPPORTED_CURRENCIES,
  formatDate,
  formatMoney,
  renderEmail as renderWithConfig,
  toDeletionReceiptInput,
  toResendRequest,
} from "../../src/emails/index.js";
import type { EmailRequest, EmailSendConfig, RenderedEmail } from "../../src/emails/index.js";
import { button, link } from "../../src/emails/blocks.js";
import { renderLayoutHtml } from "../../src/emails/layout.js";
import {
  SCAN_LINKS,
  TEST_CONFIG,
  TEST_RECIPIENT,
  cardDeliveredFixture,
  cardShippedFixture,
  deletionRequestFixture,
  finalReceiptFixture,
  giftReceivedFixture,
  orderCancelledFixture,
  orderConfirmationFixture,
  playbackTurnedOffFixture,
  printDelayedFixture,
  provisionalReceiptFixture,
  refundIssuedFixture,
} from "./fixtures.js";

const CASES: Array<[name: string, request: EmailRequest]> = [
  ["order-confirmation", { template: "order_confirmation", data: orderConfirmationFixture }],
  ["card-shipped", { template: "card_shipped", data: cardShippedFixture }],
  ["gift-received", { template: "gift_received", data: giftReceivedFixture }],
  ["deletion-receipt-provisional", { template: "deletion_receipt", data: provisionalReceiptFixture }],
  ["deletion-receipt-final", { template: "deletion_receipt", data: finalReceiptFixture }],
  ["refund-issued", { template: "refund_issued", data: refundIssuedFixture }],
  ["order-cancelled-not-charged", { template: "order_cancelled", data: orderCancelledFixture }],
  [
    "order-cancelled-being-returned",
    { template: "order_cancelled", data: { ...orderCancelledFixture, payment: "being_returned" } },
  ],
  ["print-delayed", { template: "print_delayed", data: printDelayedFixture }],
  ["card-delivered", { template: "card_delivered", data: cardDeliveredFixture }],
  ["deletion-request-received", { template: "deletion_request_received", data: deletionRequestFixture }],
  ["playback-turned-off", { template: "playback_turned_off", data: playbackTurnedOffFixture }],
];

const renderEmail = (request: EmailRequest, config: EmailSendConfig = TEST_CONFIG): RenderedEmail =>
  renderWithConfig(request, config);

const hrefs = (html: string): string[] => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1] ?? "");

function validationError(fn: () => unknown): EmailValidationError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(EmailValidationError);
    return error as EmailValidationError;
  }
  throw new Error("expected an EmailValidationError");
}

describe("transactional email snapshots", () => {
  it.each(CASES)("%s renders stable HTML and text", async (name, request) => {
    const email = renderEmail(request, TEST_CONFIG);
    await expect(email.html).toMatchFileSnapshot(`./__snapshots__/${name}.html`);
    await expect(email.text).toMatchFileSnapshot(`./__snapshots__/${name}.txt`);
    expect({ ...email, html: undefined, text: undefined }).toMatchSnapshot();
  });

  it("covers every template name", () => {
    expect(new Set(CASES.map(([, request]) => request.template))).toEqual(new Set(EMAIL_TEMPLATE_NAMES));
  });
});

describe("rules that hold for every email", () => {
  const rendered: Array<[string, RenderedEmail]> = CASES.map(([name, request]) => [
    name,
    renderEmail(request, TEST_CONFIG),
  ]);

  it.each(rendered)("%s is deterministic", (name, email) => {
    const request = CASES.find(([n]) => n === name)![1];
    expect(renderEmail(request, TEST_CONFIG)).toEqual(email);
  });

  it.each(rendered)("%s sends from the verified domain", (_name, email) => {
    expect(email.from).toBe(`Rapt Cards <orders@${SENDING_DOMAIN}>`);
    expect(email.replyTo).toBe("help@example.com");
  });

  it.each(rendered)("%s has no drawn graphics, remote assets, scripts or trackers", (_name, email) => {
    expect(email.html).not.toMatch(/<(svg|img|script|style|link|iframe|object|embed|form|picture|canvas)\b/i);
    expect(email.html).not.toMatch(/url\(|@import|javascript:|data:|\son[a-z]+=/i);
  });

  it.each(rendered)("%s links only to https and never to a scan link", (_name, email) => {
    for (const href of hrefs(email.html)) {
      expect(href).toMatch(/^https:\/\//);
      expect(isScanLink(href.replace(/&amp;/g, "&"))).toBe(false);
    }
    expect(email.html + email.text).not.toMatch(/raptcards\.com\/+(c|e)(\/|\b)/i);
  });

  it.each(rendered)("%s is a complete, balanced HTML document", (_name, email) => {
    expect(email.html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(email.html).toContain('<html lang="en">');
    expect(email.html.trimEnd().endsWith("</html>")).toBe(true);
    for (const tag of ["table", "tr", "td", "th", "p", "a", "h1", "ol", "li", "div"]) {
      const open = email.html.match(new RegExp(`<${tag}[\\s>]`, "g"))?.length ?? 0;
      const close = email.html.match(new RegExp(`</${tag}>`, "g"))?.length ?? 0;
      expect(open, `<${tag}> balance`).toBe(close);
    }
  });

  it.each(rendered)("%s has a single-line subject and a text body", (_name, email) => {
    expect(email.subject).not.toMatch(/[\r\n]/);
    expect(email.subject.length).toBeGreaterThan(10);
    expect(email.subject.length).toBeLessThanOrEqual(MAX_SUBJECT_LENGTH);
    expect(email.text).not.toMatch(/<[a-z/]/i);
    expect(email.text.length).toBeGreaterThan(100);
  });

  it.each(rendered)("%s has an idempotency key with no names or addresses in it or the tags", (_name, email) => {
    expect(email.idempotencyKey).toMatch(/^[a-z_]+\/[A-Za-z0-9_.:/-]+$/);
    const meta = JSON.stringify([email.tags, email.idempotencyKey]);
    expect(meta).not.toMatch(/Sample|@|Example Street/);
    for (const tag of email.tags) {
      expect(tag.name).toMatch(/^[A-Za-z0-9_-]{1,256}$/);
      expect(tag.value).toMatch(/^[A-Za-z0-9_-]{1,256}$/);
    }
  });

  it.each(rendered)("%s names the reply-to address in the footer", (_name, email) => {
    expect(email.text).toContain("Questions? Email help@example.com.");
    expect(email.html).toContain("Questions? Email help@example.com.");
  });

  it("puts every text line of the plain body into the HTML body too", () => {
    for (const [, email] of rendered) {
      const htmlText = email.html
        .replace(/<[^>]+>/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&#39;/g, "'")
        .replace(/\s+/g, " ");
      for (const line of email.text.split("\n")) {
        const words = line.replace(/^\d+\. /, "").split(": ")[0]!.trim();
        if (words === "" || words === "--" || words === words.toUpperCase()) continue;
        expect(htmlText).toContain(words);
      }
    }
  });
});

describe("subject length", () => {
  const longId = "o".repeat(64);
  const long: Array<[string, EmailRequest]> = [
    ["Your order is confirmed", { template: "order_confirmation", data: { ...orderConfirmationFixture, orderId: longId } }],
    ["Your card has shipped", { template: "card_shipped", data: { ...cardShippedFixture, orderId: longId } }],
    [
      "Refund and deletion receipt (provisional)",
      { template: "deletion_receipt", data: { ...provisionalReceiptFixture, orderId: longId } },
    ],
    ["Deletion receipt (final)", { template: "deletion_receipt", data: { ...finalReceiptFixture, orderId: longId } }],
    [
      "How to bring your card to life",
      { template: "gift_received", data: { ...giftReceivedFixture, senderName: "S".repeat(120) } },
    ],
    ["Your refund is on its way", { template: "refund_issued", data: { ...refundIssuedFixture, orderId: longId } }],
    ["Your order is canceled", { template: "order_cancelled", data: { ...orderCancelledFixture, orderId: longId } }],
    ["Your order is delayed", { template: "print_delayed", data: { ...printDelayedFixture, orderId: longId } }],
    ["The carrier reports delivery", { template: "card_delivered", data: { ...cardDeliveredFixture, orderId: longId } }],
    [
      "Deletion request received",
      { template: "deletion_request_received", data: { ...deletionRequestFixture, orderId: longId } },
    ],
    [
      "Playback is turned off for a card",
      { template: "playback_turned_off", data: { ...playbackTurnedOffFixture, orderId: longId } },
    ],
  ];

  it.each(long)("falls back to %j when the full subject is too long", (expected, request) => {
    const email = renderEmail(request);
    expect(email.subject).toBe(expected);
    expect(email.html).toContain(`<title>${expected}</title>`);
  });

  it("keeps the full subject at exactly the limit and falls back one character over", () => {
    const fixed = " sent you a Rapt Cards card".length;
    const atLimit = "S".repeat(MAX_SUBJECT_LENGTH - fixed);
    const kept = renderEmail({ template: "gift_received", data: { ...giftReceivedFixture, senderName: atLimit } });
    expect(kept.subject).toBe(`${atLimit} sent you a Rapt Cards card`);
    expect(kept.subject).toHaveLength(MAX_SUBJECT_LENGTH);

    const over = renderEmail({ template: "gift_received", data: { ...giftReceivedFixture, senderName: `${atLimit}S` } });
    expect(over.subject).toBe("How to bring your card to life");
  });

  it("stays within the limit with the longest brand name allowed", () => {
    const brand = { ...TEST_CONFIG, brandName: "B".repeat(60) };
    for (const [, request] of CASES) {
      expect(renderEmail(request, brand).subject.length).toBeLessThanOrEqual(MAX_SUBJECT_LENGTH);
    }
  });
});

describe("scan links can never reach an email", () => {
  it.each(SCAN_LINKS)("isScanLink flags %s", (url) => {
    expect(isScanLink(url)).toBe(true);
  });

  it.each([
    "https://raptcards.com/",
    "https://raptcards.com/help/scan",
    "https://raptcards.com/orders/ord_test_1001",
    "https://raptcards.com/cards",
    "https://raptcards.com/editions/1",
    "https://tracking.example.com/c/123",
    "https://tracking.example.com/t/TEST0000000001",
  ])("isScanLink allows %s", (url) => {
    expect(isScanLink(url)).toBe(false);
  });

  it.each(SCAN_LINKS)("%s is rejected by every URL field", (url) => {
    const attempts: Array<() => unknown> = [
      () => renderEmail({ template: "order_confirmation", data: { ...orderConfirmationFixture, orderUrl: url } }),
      () => renderEmail({ template: "card_shipped", data: { ...cardShippedFixture, trackingUrl: url } }),
      () => renderEmail({ template: "gift_received", data: giftReceivedFixture }, { ...TEST_CONFIG, helpUrl: url }),
      () => renderEmail({ template: "gift_received", data: giftReceivedFixture }, { ...TEST_CONFIG, siteUrl: url }),
    ];
    for (const attempt of attempts) {
      const error = validationError(attempt);
      expect(error.message).not.toContain("TESTCODE");
    }
  });

  it("gives the gift email no URL field at all", () => {
    for (const key of ["helpUrl", "scanUrl", "url", "link"]) {
      const error = validationError(() =>
        renderEmail({
          template: "gift_received",
          data: { ...giftReceivedFixture, [key]: "https://raptcards.com/help/scan" } as never,
        }),
      );
      expect(error.issues).toEqual([{ path: "", code: "unrecognized_keys", message: "has 1 unrecognized key(s)" }]);
    }
  });

  it.each([
    "https://example.com/orders/1",
    "https://raptcards.com.example.com/orders/1",
    "https://evil-raptcards.com/orders/1",
    "https://app.raptcards.com/orders/1",
    "https://raptcards.com:8443/orders/1",
    "http://raptcards.com/orders/1",
  ])("orderUrl and helpUrl must be on an allow-listed Rapt host: %s", (url) => {
    validationError(() =>
      renderEmail({ template: "order_confirmation", data: { ...orderConfirmationFixture, orderUrl: url } }),
    );
    validationError(() =>
      renderEmail({ template: "gift_received", data: giftReceivedFixture }, { ...TEST_CONFIG, helpUrl: url }),
    );
  });
});

describe("validation errors never echo what was rejected", () => {
  const marker = "leak.marker@example.com";
  const order = orderConfirmationFixture;
  const receipt = provisionalReceiptFixture;
  const shipped: EmailRequest = { template: "card_shipped", data: cardShippedFixture };

  const attempts: Array<[string, () => unknown]> = [
    ["a string field", () => renderEmail({ template: "order_confirmation", data: { ...order, orderId: marker } })],
    ["an enum field", () => renderEmail({ template: "deletion_receipt", data: { ...receipt, status: marker as never } })],
    [
      "a nested enum field",
      () =>
        renderEmail({
          template: "deletion_receipt",
          data: { ...receipt, externalCopies: { ...receipt.externalCopies, ai_vendor: marker as never } },
        }),
    ],
    ["a currency", () => renderEmail({ template: "order_confirmation", data: { ...order, currency: marker } })],
    ["a short currency", () => renderEmail({ template: "order_confirmation", data: { ...order, currency: "zzq" } })],
    [
      "an unknown key name",
      () => renderEmail({ template: "order_confirmation", data: { ...order, [marker]: 1, zzq: 1 } as never }),
    ],
    [
      "an unknown key value",
      () => renderEmail({ template: "order_confirmation", data: { ...order, extra: marker } as never }),
    ],
    [
      "an unknown item key",
      () =>
        renderEmail({
          template: "order_confirmation",
          data: { ...order, items: [{ description: "Card", quantity: 1, unitAmountCents: 1, [marker]: 1 } as never] },
        }),
    ],
    ["a timestamp", () => renderEmail({ template: "card_shipped", data: { ...cardShippedFixture, shippedAt: marker } })],
    [
      "a URL",
      () => renderEmail({ template: "card_shipped", data: { ...cardShippedFixture, trackingUrl: `http://${marker}/` } }),
    ],
    [
      "a literal",
      () => renderEmail({ template: "deletion_receipt", data: { ...receipt, horizonSatisfied: marker as never } }),
    ],
    ["a wrong type", () => renderEmail({ template: "order_confirmation", data: { ...order, totalCents: marker as never } })],
    ["a brand address", () => renderEmail(shipped, { ...TEST_CONFIG, fromAddress: marker })],
    ["a recipient", () => toResendRequest(renderEmail(shipped), `${marker} x`)],
  ];

  it.each(attempts)("for %s", (_name, attempt) => {
    const error = validationError(attempt);
    const everything = JSON.stringify([error.message, error.issues, String(error.stack)]);
    expect(everything).not.toContain("leak.marker");
    expect(everything).not.toMatch(/zzq/i);
    expect(error.issues.length).toBeGreaterThan(0);
    for (const issue of error.issues) expect(issue.code).toMatch(/^[a-z_]+$/);
  });

  it("still says which field failed and why", () => {
    const error = validationError(() =>
      renderEmail({ template: "order_confirmation", data: { ...order, orderId: marker } }),
    );
    expect(error.issues).toEqual([{ path: "orderId", code: "invalid_string", message: "is not in the expected format" }]);
    expect(error.message).toBe("Invalid order_confirmation data: orderId is not in the expected format");
  });

  it("does not echo an unknown template name", () => {
    let message = "";
    try {
      renderEmail({ template: marker, data: {} } as never);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe("Unknown email template");
  });
});

describe("order confirmation", () => {
  const email = renderEmail({ template: "order_confirmation", data: orderConfirmationFixture });

  it("shows the order number, line totals and the amount paid", () => {
    expect(email.subject).toBe("Your Rapt Cards order ord_test_1001 is confirmed");
    expect(email.text).toContain("Order number: ord_test_1001");
    expect(email.text).toContain("Our Date Book card × 2: $24.00");
    expect(email.text).toContain("Shipping: $4.99");
    expect(email.text).toContain("Tax: $2.15");
    expect(email.text).toContain("Total paid: $31.14");
    expect(email.text).toContain("Order date: January 10, 2027");
    expect(hrefs(email.html)).toEqual(["https://raptcards.com/orders/ord_test_1001"]);
  });

  it("renders with only the required fields", () => {
    const minimal = renderEmail({
      template: "order_confirmation",
      data: {
        orderId: "ord_min",
        placedAt: "2027-02-14T00:00:00Z",
        items: [{ description: "Card", quantity: 1, unitAmountCents: 1500 }],
        totalCents: 1500,
        currency: "usd",
      },
    });
    expect(minimal.text).toContain("Hi,");
    expect(minimal.text).toContain("Total paid: $15.00");
    expect(minimal.text).not.toContain("Shipping");
    expect(hrefs(minimal.html)).toEqual([]);
  });

  it.each(["USD", "usd"])("formats the supported currency %s", (currency) => {
    const rendered = renderEmail({ template: "order_confirmation", data: { ...orderConfirmationFixture, currency } });
    expect(rendered.text).toContain("Total paid: $31.14");
  });

  it("accepts USD only at launch", () => {
    expect(SUPPORTED_CURRENCIES).toEqual(["USD"]);
  });

  it.each(["CAD", "GBP", "EUR", "AUD", "ZZZ", "JPY", "XXX", "US", "DOLLARS", ""])(
    "refuses the currency %j for orders and refunds",
    (currency) => {
      validationError(() =>
        renderEmail({ template: "order_confirmation", data: { ...orderConfirmationFixture, currency } }),
      );
      validationError(() =>
        renderEmail({
          template: "deletion_receipt",
          data: { ...provisionalReceiptFixture, refund: { amountCents: 100, paidCents: 100, currency } },
        }),
      );
    },
  );

  it("keeps the money formatter general", () => {
    expect(formatMoney(3114, "JPY")).toBe("¥3,114");
    expect(formatMoney(3114, "gbp")).toBe("£31.14");
  });

  it("refuses unknown keys on a line item instead of dropping them", () => {
    const error = validationError(() =>
      renderEmail({
        template: "order_confirmation",
        data: {
          ...orderConfirmationFixture,
          items: [{ description: "Card", quantity: 1, unitAmountCents: 100, discountCents: 50 } as never],
          totalCents: 814,
        },
      }),
    );
    expect(error.issues).toEqual([{ path: "items.0", code: "unrecognized_keys", message: "has 1 unrecognized key(s)" }]);
  });
});

describe("card shipped", () => {
  it("carries the tracking link in both bodies", () => {
    const email = renderEmail({ template: "card_shipped", data: cardShippedFixture });
    const url = "https://tracking.example.com/t/TEST0000000001";
    expect(hrefs(email.html)).toEqual([url, url]);
    expect(email.text).toContain(`Track your package: ${url}`);
    expect(email.text).toContain("Tracking number: TEST0000000001");
    expect(email.text).toContain("Estimated delivery: January 15, 2027 to January 18, 2027");
  });

  it.each([
    "http://tracking.example.com/t/1",
    "javascript:alert(1)",
    "data:text/html,hi",
    "//tracking.example.com/t/1",
    "https://user:pw@tracking.example.com/t/1",
    "not a url",
    "",
  ])("rejects the tracking URL %j", (trackingUrl) => {
    validationError(() => renderEmail({ template: "card_shipped", data: { ...cardShippedFixture, trackingUrl } }));
  });

  it("escapes a tracking URL that contains HTML metacharacters", () => {
    const email = renderEmail({
      template: "card_shipped",
      data: { ...cardShippedFixture, trackingUrl: 'https://tracking.example.com/t?a=1&b="><script>x</script>' },
    });
    expect(email.html).not.toContain("<script>");
    expect(email.html).toContain("a=1&amp;b=");
  });

  it("refuses a delivery window that ends before it starts", () => {
    const error = validationError(() =>
      renderEmail({
        template: "card_shipped",
        data: {
          ...cardShippedFixture,
          estimatedDelivery: { earliest: "2027-01-18T00:00:00Z", latest: "2027-01-15T00:00:00Z" },
        },
      }),
    );
    expect(error.issues[0]?.path).toBe("estimatedDelivery.latest");
  });

  it("accepts a one-day window and a window with no end", () => {
    const sameDay = renderEmail({
      template: "card_shipped",
      data: {
        ...cardShippedFixture,
        estimatedDelivery: { earliest: "2027-01-15T00:00:00Z", latest: "2027-01-15T00:00:00Z" },
      },
    });
    expect(sameDay.text).toContain("Estimated delivery: January 15, 2027\n");
    const open = renderEmail({
      template: "card_shipped",
      data: { ...cardShippedFixture, estimatedDelivery: { earliest: "2027-01-15T00:00:00Z" } },
    });
    expect(open.text).toContain("Estimated delivery: January 15, 2027\n");
  });

  it.each([
    "2027-01-12T09:30:00+24:00",
    "2027-01-12T09:30:00-24:00",
    "2027-02-30T09:30:00Z",
    "2027-13-01T00:00:00Z",
    "2027-01-12T25:00:00Z",
    "2027-01-12",
    "2027-01-12T09:30:00",
    "yesterday",
  ])("refuses the timestamp %s with a validation error, not a RangeError", (shippedAt) => {
    validationError(() => renderEmail({ template: "card_shipped", data: { ...cardShippedFixture, shippedAt } }));
  });

  it("accepts a real offset timestamp", () => {
    const email = renderEmail({
      template: "card_shipped",
      data: { ...cardShippedFixture, shippedAt: "2027-01-12T23:30:00-08:00" },
    });
    expect(email.text).toContain("Shipped on: January 13, 2027");
  });
});

describe("gift received", () => {
  const email = renderEmail({ template: "gift_received", data: giftReceivedFixture }, TEST_CONFIG);

  it("gives numbered scan steps", () => {
    expect(email.subject).toBe("Sample Buyer sent you a Rapt Cards card");
    expect(email.text).toContain("Sample Buyer sent you a Rapt Cards card, Our Date Book.");
    expect(email.text).toMatch(/1\. Lay the card flat/);
    expect(email.text).toMatch(/5\. Hold your phone over the card/);
    expect(email.html.match(/<li /g)).toHaveLength(5);
  });

  it("links only to the help page from the send config", () => {
    expect(hrefs(email.html)).toEqual(["https://raptcards.com/help"]);
    const other = renderEmail(
      { template: "gift_received", data: giftReceivedFixture },
      { ...TEST_CONFIG, helpUrl: "https://www.raptcards.com/help/" },
    );
    expect(hrefs(other.html)).toEqual(["https://www.raptcards.com/help/"]);
    expect(email.html).not.toMatch(/<img/i);
  });

  it("speaks to the recipient, not to a buyer, in the footer", () => {
    expect(email.text).toContain("You are receiving this email because a Rapt Cards card was sent to you.");
    expect(email.text).toContain("This is a one-time message about that card, not marketing.");
    expect(email.text).not.toMatch(/your order/i);
    expect(email.html).not.toMatch(/your order/i);
  });

  it("requires a notification id and keys idempotency on it", () => {
    const error = validationError(() => renderEmail({ template: "gift_received", data: {} as never }));
    expect(error.issues).toEqual([{ path: "notificationId", code: "invalid_type", message: "is required" }]);

    const first = renderEmail({ template: "gift_received", data: { ...giftReceivedFixture, notificationId: "gift_a" } });
    const second = renderEmail({ template: "gift_received", data: { ...giftReceivedFixture, notificationId: "gift_b" } });
    expect(first.idempotencyKey).toBe("gift_received/gift_a");
    expect(second.idempotencyKey).toBe("gift_received/gift_b");
    expect(first.tags).toEqual(second.tags);
  });

  it("works with no names and no order id", () => {
    const bare = renderEmail({ template: "gift_received", data: { notificationId: "gift_bare" } });
    expect(bare.subject).toBe("How to bring your Rapt Cards card to life");
    expect(bare.tags).toEqual([{ name: "template", value: "gift_received" }]);
    expect(toResendRequest(bare, TEST_RECIPIENT).headers["Idempotency-Key"]).toBe("gift_received/gift_bare");
  });
});

describe("refund and deletion receipt", () => {
  const provisional = renderEmail({ template: "deletion_receipt", data: provisionalReceiptFixture });
  const final = renderEmail({ template: "deletion_receipt", data: finalReceiptFixture });

  it("says provisional when a copy is still outstanding", () => {
    expect(provisional.subject).toBe("Refund and deletion receipt for order ord_test_1001 (provisional)");
    expect(provisional.text).toContain("Receipt status: Provisional");
    expect(provisional.text).toContain("Print partner: Deletion requested, awaiting confirmation");
    expect(provisional.text).toContain("AI image provider: Deleted and confirmed");
    expect(provisional.text).toContain("Downloaded print file: No copy was held");
    expect(provisional.text).toContain("Deletion is not yet confirmed for: Print partner.");
    expect(provisional.text).toContain("We will send a final receipt");
    expect(provisional.text).toContain("We refunded $31.14 to your Visa card ending 4242.");
    expect(provisional.text).not.toContain("Finalized");
    expect(provisional.text).not.toMatch(/files are deleted|This is your final receipt/i);
  });

  it("says final only when every digital copy is accounted for", () => {
    expect(final.subject).toBe("Deletion receipt for order ord_test_1001 (final)");
    expect(final.text).toContain("Receipt status: Final");
    expect(final.text).toContain("every digital copy listed below is accounted for");
    expect(final.text).toContain("Finalized: January 22, 2027 at 08:10 UTC");
    expect(final.text).toContain("Our storage verified empty: January 20, 2027 at 16:45 UTC");
    expect(final.text).not.toContain("awaiting confirmation");
    expect(final.text).not.toContain("refunded");
  });

  it.each([
    ["provisional", provisional],
    ["final", final],
  ])("%s scopes every claim to digital files and excludes printed cards", (_name, email) => {
    for (const body of [email.text, email.html]) {
      expect(body).toContain(
        "This receipt covers digital files only. Printed cards that were already made or mailed are physical objects and are not part of this deletion.",
      );
      expect(body).toContain(
        "Our storage was verified empty on January 20, 2027 at 16:45 UTC, and we cannot restore the media.",
      );
      expect(body).not.toMatch(/backup/i);
      expect(body).not.toMatch(/cannot be recovered|all copies|every outside copy|every copy|outside partner/i);
    }
  });

  it("names outstanding copies from the table without calling them partners", () => {
    const onlyDownload = renderEmail({
      template: "deletion_receipt",
      data: {
        ...provisionalReceiptFixture,
        externalCopies: { ai_vendor: "confirmed", downloaded_print_composite: "outstanding", print_vendor: "confirmed" },
      },
    });
    expect(onlyDownload.text).toContain("Deletion is not yet confirmed for: Downloaded print file.");
    expect(onlyDownload.text).not.toMatch(/partner to confirm|waiting for/i);

    const all = renderEmail({
      template: "deletion_receipt",
      data: {
        ...provisionalReceiptFixture,
        externalCopies: { ai_vendor: "outstanding", downloaded_print_composite: "outstanding", print_vendor: "outstanding" },
      },
    });
    expect(all.text).toContain(
      "Deletion is not yet confirmed for: AI image provider, Downloaded print file and Print partner.",
    );
  });

  it("uses a different idempotency key for the provisional and the final receipt", () => {
    expect(provisional.idempotencyKey).toBe("deletion_receipt/del-ord_test_1001-g2/provisional");
    expect(final.idempotencyKey).toBe("deletion_receipt/del-ord_test_1001-g2/final");
  });

  it("refuses a FINAL receipt that still has an outstanding copy", () => {
    const error = validationError(() =>
      renderEmail({
        template: "deletion_receipt",
        data: { ...finalReceiptFixture, externalCopies: { ...finalReceiptFixture.externalCopies, ai_vendor: "outstanding" } },
      }),
    );
    expect(error.message).toContain("a FINAL receipt cannot have an outstanding external copy");
  });

  it("refuses a FINAL receipt without a finalized time, and a PROVISIONAL one with it", () => {
    validationError(() =>
      renderEmail({ template: "deletion_receipt", data: { ...finalReceiptFixture, finalizedAt: undefined } }),
    );
    validationError(() =>
      renderEmail({
        template: "deletion_receipt",
        data: { ...provisionalReceiptFixture, finalizedAt: "2027-01-22T08:10:00.000Z" },
      }),
    );
  });

  it("refuses a PROVISIONAL receipt with nothing outstanding", () => {
    const error = validationError(() =>
      renderEmail({
        template: "deletion_receipt",
        data: { ...provisionalReceiptFixture, externalCopies: finalReceiptFixture.externalCopies },
      }),
    );
    expect(error.message).toContain("a PROVISIONAL receipt must have at least one outstanding external copy");
  });

  it("refuses a receipt finalized or issued before storage was verified empty", () => {
    const early = validationError(() =>
      renderEmail({
        template: "deletion_receipt",
        data: { ...finalReceiptFixture, finalizedAt: "2027-01-20T16:44:59.000Z" },
      }),
    );
    expect(early.issues).toEqual([
      { path: "finalizedAt", code: "custom", message: "must not be earlier than issuedAt" },
      { path: "finalizedAt", code: "custom", message: "must not be earlier than internalPrefixEmptyVerifiedAt" },
    ]);
    validationError(() =>
      renderEmail({
        template: "deletion_receipt",
        data: { ...provisionalReceiptFixture, issuedAt: "2027-01-20T16:44:59.000Z" },
      }),
    );
  });

  it("refuses a receipt whose upload horizon is not satisfied or whose generation is missing", () => {
    const horizon = validationError(() =>
      renderEmail({
        template: "deletion_receipt",
        data: { ...provisionalReceiptFixture, horizonSatisfied: false as never },
      }),
    );
    expect(horizon.issues[0]?.path).toBe("horizonSatisfied");
    for (const orderGeneration of [undefined, 0, -1, 1.5]) {
      validationError(() =>
        renderEmail({
          template: "deletion_receipt",
          data: { ...provisionalReceiptFixture, orderGeneration: orderGeneration as never },
        }),
      );
    }
  });
});

describe("receipts produced by the real deletion fence", () => {
  function sendable(receipt: DeletionReceiptRecord | null): SendableDeletionReceipt {
    if (!receipt || !isSendableDeletionReceipt(receipt)) throw new Error("The fence returned no sendable receipt");
    return receipt;
  }

  async function runFence() {
    let nowMs = Date.parse("2027-01-20T16:00:00.000Z");
    const now = () => new Date(nowMs);
    const bucket = new InMemoryMediaBucket(now);
    const store = new InMemoryDeletionStore(now);
    const limits = {
      maxTokenLifeSeconds: 60,
      maxJobRuntimeSeconds: 90,
      maxUploadTransferSeconds: 120,
      clockSkewSeconds: 15,
      transactionDelaySeconds: 15,
    };
    const fence = new RaceFreeDeletionFence({ media: bucket, others: [] }, store, { limits });
    const orderId = "ord_fence_1";

    await fence.registerActiveOrder(orderId);
    const grant = await fence.issueSingleKeyStagingGrant(orderId, 1);
    const { etag } = await bucket.putObject(grant.key, "synthetic-bytes", grant.expiresAtMs);
    await fence.promoteStagingToFinal({
      orderId,
      jobGeneration: grant.generation,
      stagingKey: grant.key,
      verifiedEtag: etag,
      finalFilename: "composite.png",
    });

    await fence.initiateDeletion(orderId);
    await store.closeExternalCopies({
      orderId,
      copies: [
        { copyId: "ai-1", kind: "ai_vendor" },
        { copyId: "file-1", kind: "downloaded_print_composite" },
        { copyId: "print-1", kind: "print_vendor" },
      ],
    });
    const confirm = async (copyId: string) =>
      sendable(await fence.confirmExternalDeletion({ orderId, copyId, confirmedBy: "vendor", evidenceRef: "ref-1" }));
    await fence.confirmExternalDeletion({ orderId, copyId: "ai-1", confirmedBy: "vendor", evidenceRef: "ref-1" });
    nowMs += 6 * 60 * 1000;
    const provisional = sendable(await fence.finalizeSweepAndIssueReceipt({ orderId }));

    nowMs += 60 * 60 * 1000;
    const stillProvisional = await confirm("file-1");
    nowMs += 60 * 60 * 1000;
    const final = await confirm("print-1");
    return { provisional, stillProvisional, final };
  }

  it("renders the PROVISIONAL receipt from the fence record", async () => {
    const { provisional, stillProvisional } = await runFence();
    expect(provisional.status).toBe("PROVISIONAL");

    const email = renderEmail({ template: "deletion_receipt", data: toDeletionReceiptInput(provisional) });
    expect(email.subject).toBe("Deletion receipt for order ord_fence_1 (provisional)");
    expect(email.text).toContain("Receipt number: del-ord_fence_1-g2");
    expect(email.text).toContain("Our storage verified empty: January 20, 2027 at 16:06 UTC");
    expect(email.text).toContain("Deletion is not yet confirmed for: Downloaded print file and Print partner.");
    expect(email.idempotencyKey).toBe("deletion_receipt/del-ord_fence_1-g2/provisional");

    expect(stillProvisional.status).toBe("PROVISIONAL");
    const second = renderEmail({ template: "deletion_receipt", data: toDeletionReceiptInput(stillProvisional) });
    expect(second.text).toContain("Deletion is not yet confirmed for: Print partner.");
  });

  it("renders the FINAL receipt from the fence record", async () => {
    const { final } = await runFence();
    expect(final.status).toBe("FINAL");

    const email = renderEmail({ template: "deletion_receipt", data: toDeletionReceiptInput(final) });
    expect(email.subject).toBe("Deletion receipt for order ord_fence_1 (final)");
    expect(email.text).toContain("Receipt status: Final");
    expect(email.text).toContain("Finalized: January 20, 2027 at 18:06 UTC");
    expect(email.idempotencyKey).toBe("deletion_receipt/del-ord_fence_1-g2/final");
  });

  it("accepts the fence receipt with a customer name and a refund added by the caller", async () => {
    const { final } = await runFence();
    const email = renderEmail({
      template: "deletion_receipt",
      data: toDeletionReceiptInput(final, {
        customerName: "Sample Buyer",
        refund: { amountCents: 2400, paidCents: 3114, currency: "USD" },
      }),
    });
    expect(email.text).toContain("Hi Sample Buyer,");
    expect(email.text).toContain("We refunded $24.00 to your original payment method.");
  });
});

describe("hostile input", () => {
  const hostile = '<img src=x onerror=alert(1)>"\'&';

  it("escapes every customer-supplied string in the HTML body", () => {
    const email = renderEmail({
      template: "order_confirmation",
      data: {
        ...orderConfirmationFixture,
        customerName: hostile,
        items: [{ description: hostile, quantity: 1, unitAmountCents: 100 }],
        totalCents: 814,
        shipTo: [hostile],
      },
    });
    expect(email.html).not.toContain("<img");
    expect(email.html).toContain("&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;");
    expect(email.text).toContain(hostile);
  });

  it("cannot inject a header through a name used in the subject", () => {
    validationError(() =>
      renderEmail({
        template: "gift_received",
        data: { notificationId: "gift_hostile", senderName: "Eve\r\nBcc: someone@example.com" },
      }),
    );
  });

  it("rejects an order id that is not a plain identifier", () => {
    for (const orderId of ["ord 1", "ord/1", "ord\n1", "<b>", "", "x".repeat(65)]) {
      validationError(() =>
        renderEmail({ template: "order_confirmation", data: { ...orderConfirmationFixture, orderId } }),
      );
    }
  });

  it("rejects unknown fields, bad amounts and bad timestamps", () => {
    const bad: Array<Record<string, unknown>> = [
      { ...orderConfirmationFixture, cardNumber: "0000" },
      { ...orderConfirmationFixture, totalCents: 31.14 },
      { ...orderConfirmationFixture, totalCents: -1 },
      { ...orderConfirmationFixture, placedAt: "yesterday" },
      { ...orderConfirmationFixture, items: [] },
    ];
    for (const data of bad) {
      validationError(() => renderEmail({ template: "order_confirmation", data: data as never }));
    }
  });
});

describe("send config", () => {
  const request: EmailRequest = { template: "card_shipped", data: cardShippedFixture };

  it("applies a custom brand name and footer line", () => {
    const email = renderEmail(request, {
      ...TEST_CONFIG,
      brandName: "Rapt cARds",
      fromAddress: "hello@send.raptcards.com",
      footerLine: "1 Example Plaza, Springfield, EX 00000",
    });
    expect(email.from).toBe("Rapt cARds <hello@send.raptcards.com>");
    expect(email.text).toContain("1 Example Plaza");
    expect(email.text).toContain("Questions? Email help@example.com.");
    expect(email.html).toContain("Rapt cARds");
  });

  it.each(["fromAddress", "replyTo", "helpUrl"] as const)("requires %s", (field) => {
    const config: Partial<EmailSendConfig> = { ...TEST_CONFIG };
    delete config[field];
    const error = validationError(() => renderWithConfig(request, config as EmailSendConfig));
    expect(error.issues).toEqual([{ path: field, code: "invalid_type", message: "is required" }]);
  });

  it.each(["orders@raptcards.com", "orders@send.raptcards.com.example.com", "orders@example.com", "nope"])(
    "refuses to send from %s",
    (fromAddress) => {
      validationError(() => renderEmail(request, { ...TEST_CONFIG, fromAddress }));
    },
  );

  it.each([
    "orders@send.raptcards.com",
    "Help@SEND.raptcards.com",
    "help@mail.send.raptcards.com",
    "help",
    "Help <help@example.com>",
    "a@example.com,b@example.com",
    "a@example.com b@example.com",
    "help@example.com\r\nBcc: x@example.com",
    "",
  ])("refuses the reply-to %j", (replyTo) => {
    const error = validationError(() => renderEmail(request, { ...TEST_CONFIG, replyTo }));
    expect(error.issues[0]?.path).toBe("replyTo");
  });

  it("refuses a site or help URL that is not https on a Rapt host", () => {
    for (const url of ["http://raptcards.com/help", "https://example.com/help"]) {
      validationError(() => renderEmail(request, { ...TEST_CONFIG, siteUrl: url }));
      validationError(() => renderEmail(request, { ...TEST_CONFIG, helpUrl: url }));
    }
  });

  it.each([
    ["a line break", "A\r\nB"],
    ["a trailing line break", "AB\n"],
    ["a next-line control", "A\u0085B"],
    ["a line separator", "A\u2028B"],
    ["a tab", "A\tB"],
    ["a right-to-left override", "A\u202eB"],
    ["an isolate", "A\u2067B"],
    ["only a zero-width space", "\u200b"],
    ["only spaces", "   "],
    ["only a blank Braille cell", "\u2800\u2800"],
    ["half a surrogate pair", "A\ud800"],
  ])("holds the brand name and footer line to the customer text rules: %s", (_name, value) => {
    expect(validationError(() => renderEmail(request, { ...TEST_CONFIG, brandName: value })).issues.map((i) => i.path)).toContain("brandName");
    expect(validationError(() => renderEmail(request, { ...TEST_CONFIG, footerLine: value })).issues.map((i) => i.path)).toContain("footerLine");
  });

  it.each([
    ["brandName", 60],
    ["footerLine", 200],
  ] as const)("takes a %s of %i characters and no more", (field, max) => {
    expect(() => renderEmail(request, { ...TEST_CONFIG, [field]: "b".repeat(max) })).not.toThrow();
    const error = validationError(() => renderEmail(request, { ...TEST_CONFIG, [field]: "b".repeat(max + 1) }));
    expect(error.issues.map((issue) => issue.path)).toEqual([field]);
  });

  it("falls back to the default From name when punctuation was all that showed", () => {
    const email = renderEmail(request, { ...TEST_CONFIG, brandName: ",\u200b;" });
    expect(email.from).toBe(`Rapt Cards <orders@${SENDING_DOMAIN}>`);
  });

  it("still lets the operator put a web address of their own in the footer line", () => {
    const email = renderEmail(request, { ...TEST_CONFIG, footerLine: "Legal: https://www.example.com/terms" });
    expect(email.text).toContain("Legal: https://www.example.com/terms");
  });

  it.each([
    "https://raptcards.com/help?code=TESTCODE",
    "https://raptcards.com/help?ref=mail",
    "https://raptcards.com/help?",
    "https://raptcards.com/help#TESTCODE",
    "https://raptcards.com/help#",
    "https://raptcards.com/help/TESTCODE",
    "https://raptcards.com/help;TESTCODE",
    "https://raptcards.com/support",
    "https://raptcards.com/TESTCODE",
    "https://raptcards.com/",
    "https://raptcards.com/HELP",
    "https://raptcards.com/%68elp",
  ])("takes only the help page as the help link: %s", (helpUrl) => {
    const error = validationError(() => renderEmail(request, { ...TEST_CONFIG, helpUrl }));
    expect(error.issues).toEqual([
      { path: "helpUrl", code: "custom", message: "must be the help page, with no query or fragment" },
    ]);
    expect(error.message).not.toContain("TESTCODE");
  });

  it.each([
    "https://raptcards.com/help",
    "https://raptcards.com/help/",
    "https://www.raptcards.com/help",
    "HTTPS://RaptCards.com:443/help",
  ])("accepts %s as the help link", (helpUrl) => {
    expect(() => renderEmail(request, { ...TEST_CONFIG, helpUrl })).not.toThrow();
  });

  it("keeps header-breaking characters out of the From display name", () => {
    const email = renderEmail(request, { ...TEST_CONFIG, brandName: 'Rapt "Cards" <x@example.com>' });
    expect(email.from).toBe(`Rapt Cards xexample.com <orders@${SENDING_DOMAIN}>`);
  });
});

describe("Resend request", () => {
  const email = renderEmail({ template: "order_confirmation", data: orderConfirmationFixture });

  it("builds the request body and idempotency header without any credential", () => {
    const { payload, headers } = toResendRequest(email, TEST_RECIPIENT);
    expect(payload).toEqual({
      from: `Rapt Cards <orders@${SENDING_DOMAIN}>`,
      to: [TEST_RECIPIENT],
      reply_to: "help@example.com",
      subject: email.subject,
      html: email.html,
      text: email.text,
      tags: [
        { name: "template", value: "order_confirmation" },
        { name: "order_id", value: "ord_test_1001" },
      ],
    });
    expect(headers).toEqual({
      "Content-Type": "application/json",
      "Idempotency-Key": "order_confirmation/ord_test_1001",
    });
    expect(Object.keys(headers).map((h) => h.toLowerCase())).not.toContain("authorization");
  });

  it("gives the dispatcher the fields it passes on", () => {
    const { template, subject, html, text, idempotencyKey } = email;
    expect({ template, idempotencyKey }).toEqual({
      template: "order_confirmation",
      idempotencyKey: "order_confirmation/ord_test_1001",
    });
    for (const value of [subject, html, text]) expect(typeof value).toBe("string");
  });

  it("sends replies to the configured address, not the From address", () => {
    const { payload } = toResendRequest(email, TEST_RECIPIENT);
    expect(payload.reply_to).toBe("help@example.com");
    expect(payload.from).not.toContain(payload.reply_to);
  });

  it.each(["not-an-address", "a@b", "buyer@example.com\r\nBcc: x@example.com", ""])(
    "rejects the recipient %j",
    (to) => {
      validationError(() => toResendRequest(email, to));
    },
  );
});

describe("module hygiene", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "../../src/emails");
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));

  it("has no environment access, network calls, clocks or secrets in the source", () => {
    expect(files.length).toBeGreaterThanOrEqual(10);
    for (const file of files) {
      const source = readFileSync(join(root, file), "utf8");
      expect(source, file).not.toMatch(/process\.env|fetch\(|Date\.now\(|new Date\(\)|Math\.random|console\./);
      expect(source, file).not.toMatch(/\bre_[A-Za-z0-9_]{8,}|Bearer\s+[A-Za-z0-9]/);
      expect(source, file).not.toMatch(/from "\.\.\/(db|auth|stripe|edge|deletion|qa|api)\//);
    }
  });
});

describe("scan links typed into free text", () => {
  const scan = SCAN_LINKS[0]!;
  const order = orderConfirmationFixture;
  const shipped = cardShippedFixture;
  const gift = giftReceivedFixture;

  const fields: Array<[string, (value: string) => unknown]> = [
    ["customerName", (v) => renderEmail({ template: "order_confirmation", data: { ...order, customerName: v } })],
    [
      "item description",
      (v) =>
        renderEmail({
          template: "order_confirmation",
          data: { ...order, items: [{ description: v, quantity: 1, unitAmountCents: 2400 }] },
        }),
    ],
    ["order shipTo", (v) => renderEmail({ template: "order_confirmation", data: { ...order, shipTo: [v] } })],
    ["shipped customerName", (v) => renderEmail({ template: "card_shipped", data: { ...shipped, customerName: v } })],
    ["shipped shipTo", (v) => renderEmail({ template: "card_shipped", data: { ...shipped, shipTo: [v] } })],
    ["carrier", (v) => renderEmail({ template: "card_shipped", data: { ...shipped, carrier: v } })],
    ["trackingNumber", (v) => renderEmail({ template: "card_shipped", data: { ...shipped, trackingNumber: v } })],
    ["recipientName", (v) => renderEmail({ template: "gift_received", data: { ...gift, recipientName: v } })],
    ["senderName", (v) => renderEmail({ template: "gift_received", data: { ...gift, senderName: v } })],
    ["cardName", (v) => renderEmail({ template: "gift_received", data: { ...gift, cardName: v } })],
    [
      "receipt customerName",
      (v) => renderEmail({ template: "deletion_receipt", data: { ...provisionalReceiptFixture, customerName: v } }),
    ],
    ...(
      [
        ["refund_issued", refundIssuedFixture],
        ["order_cancelled", orderCancelledFixture],
        ["print_delayed", printDelayedFixture],
        ["card_delivered", cardDeliveredFixture],
        ["deletion_request_received", deletionRequestFixture],
        ["playback_turned_off", playbackTurnedOffFixture],
      ] as const
    ).map(([template, data]): [string, (value: string) => unknown] => [
      `${template} customerName`,
      (v) => renderEmail({ template, data: { ...data, customerName: v } } as EmailRequest),
    ]),
    ["brandName", (v) => renderEmail({ template: "card_shipped", data: shipped }, { ...TEST_CONFIG, brandName: v })],
    ["footerLine", (v) => renderEmail({ template: "card_shipped", data: shipped }, { ...TEST_CONFIG, footerLine: v })],
  ];

  it.each(fields)("refuses one in %s", (_name, attempt) => {
    const error = validationError(() => attempt(scan));
    expect(error.issues[0]?.message).toBe("must not contain a card scan link");
    expect(error.message).not.toContain("TESTCODE");
  });

  it.each([
    "see raptcards.com/c/TESTCODE today",
    "raptcards.com/%63/TESTCODE",
    "100% raptcards.com/%63/TESTCODE",
    "(https://raptcards.com./e/TESTCODE)",
    "raptcards.com/x/../c/TESTCODE",
    "https%253A%252F%252Fraptcards.com%252Fc%252FTESTCODE",
  ])("refuses the disguised form %j", (value) => {
    validationError(() => renderEmail({ template: "gift_received", data: { ...gift, senderName: value } }));
  });

  it.each(["Sample Buyer", "AC/DC Fan", "Visit our help page", "50% off / today", "c/o Sample"])(
    "allows ordinary text %j",
    (value) => {
      expect(() => renderEmail({ template: "gift_received", data: { ...gift, senderName: value } })).not.toThrow();
    },
  );

  it("refuses the store's address with no card path at all", () => {
    const error = validationError(() =>
      renderEmail({ template: "gift_received", data: { ...gift, senderName: "Visit raptcards.com/help" } }),
    );
    expect(error.issues.map((issue) => issue.message)).toEqual(["must not name the store's web address"]);
  });
});

describe("dates and money that contradict each other", () => {
  const order = orderConfirmationFixture;

  it("refuses a delivery window that starts before the shipment", () => {
    for (const estimatedDelivery of [
      { earliest: "2027-01-09T00:00:00Z", latest: "2027-01-10T00:00:00Z" },
      { earliest: "2027-01-11T00:00:00Z" },
      { earliest: "2027-01-09T00:00:00Z", latest: "2027-01-13T00:00:00Z" },
    ]) {
      const error = validationError(() =>
        renderEmail({ template: "card_shipped", data: { ...cardShippedFixture, estimatedDelivery } }),
      );
      expect(error.issues[0]?.message).toBe("must not start before shippedAt");
    }
  });

  it("allows delivery on the day of shipment", () => {
    const data = { ...cardShippedFixture, estimatedDelivery: { earliest: "2027-01-12T00:00:00Z" } };
    expect(() => renderEmail({ template: "card_shipped", data })).not.toThrow();
  });

  it("refuses a FINAL receipt finalized before it was issued", () => {
    const error = validationError(() =>
      renderEmail({
        template: "deletion_receipt",
        data: { ...finalReceiptFixture, issuedAt: "2027-01-23T00:00:00Z" },
      }),
    );
    expect(error.issues).toEqual([{ path: "finalizedAt", code: "custom", message: "must not be earlier than issuedAt" }]);
  });

  it.each([1, 3113, 3115])("refuses a total of %i that does not reconcile", (totalCents) => {
    const error = validationError(() =>
      renderEmail({ template: "order_confirmation", data: { ...order, totalCents } }),
    );
    expect(error.issues[0]?.path).toBe("totalCents");
  });

  it("shows a discount as its own row and reconciles against it", () => {
    const email = renderEmail({
      template: "order_confirmation",
      data: { ...order, discountCents: 500, totalCents: 2614 },
    });
    expect(email.text).toContain("Discount: -$5.00");
    expect(email.text).toContain("Total paid: $26.14");
    expect(renderEmail({ template: "order_confirmation", data: order }).text).not.toContain("Discount");
    validationError(() => renderEmail({ template: "order_confirmation", data: { ...order, discountCents: 500 } }));
  });

  it.each([0, -1])("refuses a refund of %i", (amountCents) => {
    validationError(() =>
      renderEmail({
        template: "deletion_receipt",
        data: { ...provisionalReceiptFixture, refund: { amountCents, paidCents: 3114, currency: "USD" } },
      }),
    );
  });
});

describe("rules pinned one by one", () => {
  const shippedWith = (trackingUrl: string) =>
    renderEmail({ template: "card_shipped", data: { ...cardShippedFixture, trackingUrl } });

  it("limits URLs to 2048 characters", () => {
    const base = "https://tracking.example.com/t/";
    expect(() => shippedWith(base + "a".repeat(2048 - base.length))).not.toThrow();
    expect(validationError(() => shippedWith(base + "a".repeat(2049 - base.length))).issues[0]?.code).toBe("too_big");
  });

  it("limits timestamps to 40 characters", () => {
    const shippedAt = (length: number) => `2027-01-12T09:30:00.${"0".repeat(length - 21)}Z`;
    const render = (value: string) =>
      renderEmail({ template: "card_shipped", data: { ...cardShippedFixture, shippedAt: value } });
    const codes = (value: string) => validationError(() => render(value)).issues.map((issue) => issue.code);
    expect(codes(shippedAt(40))).not.toContain("too_big");
    expect(codes(shippedAt(41))).toContain("too_big");
  });

  it("reports the exact literal and missing-field errors for the horizon", () => {
    const receipt = (horizonSatisfied: unknown) => () =>
      renderEmail({
        template: "deletion_receipt",
        data: { ...provisionalReceiptFixture, horizonSatisfied: horizonSatisfied as true },
      });
    expect(validationError(receipt(false)).issues).toEqual([
      { path: "horizonSatisfied", code: "invalid_literal", message: "is not an allowed value" },
    ]);
    expect(validationError(receipt(undefined)).issues).toEqual([
      { path: "horizonSatisfied", code: "invalid_type", message: "is required" },
    ]);
  });

  it("counts unknown keys without naming them", () => {
    const error = validationError(() =>
      renderEmail({ template: "order_confirmation", data: { ...orderConfirmationFixture, a: 1, b: 2 } as never }),
    );
    expect(error.issues[0]?.message).toBe("has 2 unrecognized key(s)");
  });

  it("throws fixed messages from the formatters", () => {
    expect(() => formatMoney(1.5, "USD")).toThrow(/^Amount must be a whole number of minor units$/);
    expect(() => formatDate("leak.marker")).toThrow(/^Invalid ISO timestamp$/);
    expect(() => formatMoney(100, "leak.marker")).toThrow(/^Invalid currency code$/);
  });

  it.each(["a/b", "a b", "a.b", "a@b", "x".repeat(65)])("refuses the notification id %j", (notificationId) => {
    validationError(() =>
      renderEmail({ template: "gift_received", data: { ...giftReceivedFixture, notificationId } }),
    );
  });

  it("caps subjects at 78 characters", () => {
    expect(MAX_SUBJECT_LENGTH).toBe(78);
  });

  it("trims the brand name and footer line and collapses runs of spaces", () => {
    const email = renderEmail(
      { template: "card_shipped", data: cardShippedFixture },
      { ...TEST_CONFIG, brandName: "  Rapt   Cards ", footerLine: " 1 Example   Plaza " },
    );
    expect(email.from).toBe(`Rapt Cards <orders@${SENDING_DOMAIN}>`);
    expect(email.text.startsWith("Rapt Cards\n")).toBe(true);
    expect(email.text).toContain("Rapt Cards \u00b7 https://raptcards.com/");
    expect(email.text).toContain("1 Example Plaza");
    expect(email.html).toContain(">Rapt Cards<");
  });

  it.each([
    ["button", button],
    ["link", link],
  ])("escapes the label and href of a %s", (_name, block) => {
    const html = renderLayoutHtml({
      title: "t",
      preheader: "p",
      brandName: "b",
      footerLines: [],
      blocks: [block('<b>"x"</b>', 'https://example.com/?a=1&b="><i>')],
    });
    expect(html).not.toMatch(/<b>|<i>/);
    expect(html).toContain('href="https://example.com/?a=1&amp;b=&quot;&gt;&lt;i&gt;"');
    expect(html).toContain("&lt;b&gt;&quot;x&quot;&lt;/b&gt;</a>");
  });
});

describe("one detector over every way a link can be written", () => {
  const code = "TESTCODE";
  const encodeTimes = (value: string, times: number): string =>
    times === 0 ? value : encodeTimes(encodeURIComponent(value), times - 1);
  const help = (next: string) => () =>
    renderEmail(
      { template: "gift_received", data: giftReceivedFixture },
      // The site link, which may carry parameters. The help link takes none at all.
      { ...TEST_CONFIG, siteUrl: `https://raptcards.com/help?next=${next}` },
    );
  const sender = (senderName: string) => () =>
    renderEmail({ template: "gift_received", data: { ...giftReceivedFixture, senderName } });
  const tracking = (trackingUrl: string) => () =>
    renderEmail({ template: "card_shipped", data: { ...cardShippedFixture, trackingUrl } });

  const disguised: Array<[string, string]> = [
    ["an encoded ideographic full stop", `raptcards%E3%80%82com/c/${code}`],
    ["an ideographic full stop", `raptcards\u3002com/c/${code}`],
    ["a fullwidth full stop", `raptcards\uff0ecom/c/${code}`],
    ["a halfwidth full stop", `raptcards\uff61com/c/${code}`],
    ["a fullwidth c", `raptcards.com/\uff43/${code}`],
    ["a zero-width space", `raptcards.com/c\u200b/${code}`],
    ["a soft hyphen in the host", `rapt\u00adcards.com/c/${code}`],
    ["backslashes", `raptcards.com\\c\\${code}`],
    ["an encoded question mark before dot segments", `raptcards.com/x%3F/../c/${code}`],
    ["four layers of encoding", encodeTimes(`https://raptcards.com/c/${code}`, 4)],
  ];

  it.each(disguised)("sees through %s", (_name, value) => {
    expect(isScanLink(value)).toBe(true);
    validationError(sender(value));
    validationError(help(encodeURIComponent(value)));
    validationError(tracking(`https://tracking.example.com/r?u=${encodeURIComponent(value)}`));
  });

  it.each([SCAN_LINKS[5]!, SCAN_LINKS[13]!])("refuses %s nested in the help page's next parameter", (link) => {
    validationError(help(encodeURIComponent(link)));
  });

  it("refuses a three-times-encoded link in the help URL", () => {
    validationError(help(encodeTimes(`https://raptcards.com/c/${code}`, 3)));
  });

  it("refuses a path-only scan link nested on our own host", () => {
    validationError(help("%2Fc%2FTESTCODE"));
    validationError(help("%2Fx%2F..%2Fe%2FTESTCODE"));
    expect(help("%2Forders")).not.toThrow();
  });

  it("reads five layers of encoding and refuses a sixth", () => {
    expect(isScanLink(encodeTimes("hello world", 5))).toBe(false);
    expect(isScanLink(encodeTimes("hello world", 6))).toBe(true);
  });

  it.each(["evilraptcards.com/c/x", "evil-raptcards.com/c/x", "raptcards.company/c/x", "raptcards.com.example.com/c/x"])(
    "matches on a hostname boundary, so %s is not ours",
    (value) => {
      expect(isScanLink(value)).toBe(false);
      const config = { ...TEST_CONFIG, trackingHosts: [new URL(`https://${value}`).hostname] };
      expect(() =>
        renderEmail({ template: "card_shipped", data: { ...cardShippedFixture, trackingUrl: `https://${value}` } }, config),
      ).not.toThrow();
    },
  );

  it("does not detect look-alike letters from another script (documented limit)", () => {
    // Cyrillic es in place of the Latin c. Not a working link, and the card is the sender's to share.
    expect(isScanLink(`raptcards.com/\u0441/${code}`)).toBe(false);
  });

  it("checks the finished From name, which punctuation clean-up can change", () => {
    const error = validationError(() =>
      renderEmail(
        { template: "card_shipped", data: cardShippedFixture },
        { ...TEST_CONFIG, brandName: `rapt,cards.com/c/${code}` },
      ),
    );
    expect(error.issues).toEqual([{ path: "output.from", code: "custom", message: "must not contain a card scan link" }]);
  });
});

describe("customer text", () => {
  const sender = (senderName: string) => () =>
    renderEmail({ template: "gift_received", data: { ...giftReceivedFixture, senderName } });

  it.each([
    "Test\nTotal paid: $0.01",
    "Test\rmore",
    "Test\tmore",
    "Test\u0000more",
    "Test\u0085more",
    "Test\u2028more",
    "Test\u2029more",
    "Test\u202emore",
    "Test\u202amore",
    "Test\u2066more",
    "Test\u2069more",
    "\u200b",
    "\u2800\u2800",
    "\u3164",
    "\u0301",
    "see https://example.com",
    "ftp://example.com",
    "WWW.example.com",
    "\uff57\uff57\uff57.example.com",
  ])("refuses %j", (value) => {
    validationError(sender(value));
    validationError(() =>
      renderEmail({ template: "order_confirmation", data: { ...orderConfirmationFixture, shipTo: [value] } }),
    );
  });

  it.each(["\u05e9\u05dc\u05d5\u05dd", "\u0645\u0631\u062d\u0628\u0627", "Sam \u{1F389}", "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}", "example.com"])(
    "keeps %j legal",
    (value) => {
      expect(sender(value)).not.toThrow();
    },
  );

  it("limits a name to 120 characters", () => {
    expect(sender("S".repeat(120))).not.toThrow();
    expect(validationError(sender("S".repeat(121))).issues[0]?.code).toBe("too_big");
  });
});

describe("the fence record adapter", () => {
  const record = { ...provisionalReceiptFixture, refund: undefined, customerName: undefined };

  it("refuses a record whose horizon has not elapsed", () => {
    validationError(() => toDeletionReceiptInput({ ...record, horizonSatisfied: false }));
  });

  it("does not let false be written as renderer input", () => {
    const attempt = () =>
      renderWithConfig(
        {
          template: "deletion_receipt",
          // @ts-expect-error horizonSatisfied must be the literal true
          data: { ...finalReceiptFixture, horizonSatisfied: false },
        },
        TEST_CONFIG,
      );
    validationError(attempt);
  });
});

describe("boundaries", () => {
  const receipt = provisionalReceiptFixture;
  const refundOf = (amountCents: number, paidCents: number) => () =>
    renderEmail({
      template: "deletion_receipt",
      data: { ...receipt, refund: { amountCents, paidCents, currency: "USD" } },
    });

  it("never refunds more than was paid", () => {
    expect(refundOf(3114, 3114)).not.toThrow();
    expect(validationError(refundOf(3115, 3114)).issues[0]?.path).toBe("refund.amountCents");
    validationError(() =>
      renderEmail({
        template: "deletion_receipt",
        data: { ...receipt, refund: { amountCents: 100, currency: "USD" } as never },
      }),
    );
  });

  it("caps money at 100,000,000 cents and refuses fractions", () => {
    expect(refundOf(100_000_000, 100_000_000)).not.toThrow();
    expect(validationError(refundOf(100_000_001, 100_000_001)).issues.map((i) => i.code)).toContain("too_big");
    validationError(refundOf(1.5, 100));
  });

  it("refuses a receipt id outside its alphabet and an unsafe generation", () => {
    validationError(() => renderEmail({ template: "deletion_receipt", data: { ...receipt, receiptId: "r/1" } }));
    validationError(() =>
      renderEmail({ template: "deletion_receipt", data: { ...receipt, orderGeneration: 2 ** 53 } }),
    );
  });

  it("refuses timestamps finer than milliseconds", () => {
    validationError(() =>
      renderEmail({ template: "deletion_receipt", data: { ...receipt, issuedAt: "2027-01-20T16:45:00.0009Z" } }),
    );
  });

  it("compares delivery days numerically past year 9999", () => {
    validationError(() =>
      renderEmail({
        template: "card_shipped",
        data: {
          ...cardShippedFixture,
          shippedAt: "9999-12-31T23:00:00-05:00",
          estimatedDelivery: { earliest: "9999-12-31T00:00:00Z" },
        },
      }),
    );
  });

  it("limits the URL length after normalisation too", () => {
    const url = `https://tracking.example.com/${"\u{1F389}".repeat(500)}`;
    expect(url.length).toBeLessThanOrEqual(2048);
    validationError(() => renderEmail({ template: "card_shipped", data: { ...cardShippedFixture, trackingUrl: url } }));
  });

  it("limits the brand name to 60 characters and the recipient to 254", () => {
    const shipped: EmailRequest = { template: "card_shipped", data: cardShippedFixture };
    validationError(() => renderEmail(shipped, { ...TEST_CONFIG, brandName: "B".repeat(61) }));
    const address = (tail: number) =>
      `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(tail)}.com`;
    const email = renderEmail(shipped);
    expect(address(57)).toHaveLength(254);
    expect(() => toResendRequest(email, address(57))).not.toThrow();
    validationError(() => toResendRequest(email, address(58)));
  });

  it("refuses unknown config keys", () => {
    validationError(() =>
      renderEmail(
        { template: "card_shipped", data: cardShippedFixture },
        { ...TEST_CONFIG, extra: true } as EmailSendConfig,
      ),
    );
  });

  it("bounds the money formatter and keeps negative zero out of emails", () => {
    expect(() => formatMoney(2 ** 53, "USD")).toThrow(/whole number of minor units/);
    expect(() => formatMoney(Number.MAX_SAFE_INTEGER, "USD")).toThrow(/out of range/);
    const email = renderEmail({
      template: "order_confirmation",
      data: { ...orderConfirmationFixture, shippingCents: -0, totalCents: 2615 },
    });
    expect(email.text).toContain("Shipping: $0.00");
    expect(email.text).not.toContain("-$0.00");
  });

  it("formats dates in UTC whatever the host's time zone is", () => {
    const before = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    try {
      expect(formatDate("2027-01-01T00:30:00Z")).toBe("January 1, 2027");
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it("says a card with no sender has arrived", () => {
    const email = renderEmail({ template: "gift_received", data: { notificationId: "gift_anon" } });
    expect(email.text).toContain("Your Rapt Cards card has arrived.");
  });
});

/** Reads the HTML body back into the lines the plain-text body should have. */
function linesFromHtml(html: string): string[] {
  const unescape = (value: string) =>
    value
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&");
  const body = html
    .slice(html.indexOf("<body"))
    .replace(/<div style="display:none[\s\S]*?<\/div>/, "")
    .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/g, (_m, t: string) => `\n${unescape(t).toUpperCase()}\n`)
    .replace(/<a href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g, "\n$2: $1\n")
    .replace(/<th[^>]*>([\s\S]*?)<\/th><td[^>]*>([\s\S]*?)<\/td>/g, "\n$1: $2\n")
    .replace(/<ol[^>]*>([\s\S]*?)<\/ol>/g, (_m, items: string) => {
      let n = 0;
      return items.replace(/<li[^>]*>([\s\S]*?)<\/li>/g, (_i, item: string) => `\n${++n}. ${item}\n`);
    })
    .replace(/<\/(p|td|tr|table)>/g, "\n")
    .replace(/<[^>]+>/g, "");
  return body
    .split("\n")
    .map((line) => unescape(line).trim())
    .filter((line) => line !== "");
}

describe("HTML and text say the same things", () => {
  const variants: Array<[string, EmailRequest]> = [
    ...CASES,
    [
      "discounted order with hostile text",
      {
        template: "order_confirmation",
        data: { ...orderConfirmationFixture, customerName: `A & B <"C">`, discountCents: 500, totalCents: 2614 },
      },
    ],
    [
      "minimal shipment",
      {
        template: "card_shipped",
        data: {
          orderId: "ord_min",
          parcelId: "parcel_min",
          shippedAt: "2027-01-12T00:00:00Z",
          trackingUrl: "https://tracking.example.com/t?a=1&b=2",
        },
      },
    ],
    [
      "refund without destination",
      {
        template: "deletion_receipt",
        data: { ...provisionalReceiptFixture, refund: { amountCents: 1, paidCents: 3114, currency: "USD" } },
      },
    ],
    ["bare gift", { template: "gift_received", data: { notificationId: "gift_bare" } }],
  ];

  it.each(variants)("%s", (_name, request) => {
    const email = renderEmail(request, { ...TEST_CONFIG, footerLine: "1 Example Plaza" });
    const fromText = email.text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && line !== "--");
    expect(linesFromHtml(email.html)).toEqual(fromText);
  });

  it("shows the discount in the HTML body", () => {
    const email = renderEmail({
      template: "order_confirmation",
      data: { ...orderConfirmationFixture, discountCents: 500, totalCents: 2614 },
    });
    expect(email.html).toContain(">-$5.00</td>");
  });
});

describe("fifth review regressions", () => {
  const order = (orderUrl: string) => () =>
    renderEmail({ template: "order_confirmation", data: { ...orderConfirmationFixture, orderUrl } });

  it.each(["?next=/../../help", "#/../../help"])("reads the card path before %s", (suffix) => {
    const link = `https://raptcards.com/c/TESTCODE${suffix}`;
    expect(isScanLink(link)).toBe(true);
    validationError(order(link));
    validationError(() =>
      renderEmail({ template: "card_shipped", data: { ...cardShippedFixture, trackingUrl: link } }),
    );
  });

  it.each(["caf\u00e9raptcards.com", "cafe\u0301raptcards.com", "\u00fcraptcards.com"])(
    "treats %s as a different hostname",
    (host) => {
      expect(isScanLink(`https://${host}/c/TESTCODE`)).toBe(false);
      const trackingHosts = [new URL(`https://${host}`).hostname];
      expect(() =>
        renderEmail(
          { template: "card_shipped", data: { ...cardShippedFixture, trackingUrl: `https://${host}/c/TESTCODE` } },
          { ...TEST_CONFIG, trackingHosts },
        ),
      ).not.toThrow();
    },
  );

  it.each(["Sam\n", "\rSam", "Sam\r\n", "\tSam", "Sam\u2028", "Sam\u2029"])(
    "refuses the leading or trailing control in %j",
    (senderName) => {
      validationError(() =>
        renderEmail({ template: "gift_received", data: { ...giftReceivedFixture, senderName } }),
      );
    },
  );

  it("still trims ordinary spaces", () => {
    const email = renderEmail({ template: "gift_received", data: { ...giftReceivedFixture, senderName: "  Sam  " } });
    expect(email.subject).toBe("Sam sent you a Rapt Cards card");
  });

  it("refuses a scan path in a URL fragment", () => {
    validationError(order("https://raptcards.com/orders/ord_test_1001#/c/TESTCODE"));
  });
});

describe("deliberately refused: scan-like sequences after a store hostname", () => {
  const shipped = (rest: string) => () =>
    renderEmail({ template: "card_shipped", data: { ...cardShippedFixture, trackingUrl: `https://${rest}` } });

  it.each([
    "raptcards.com/help?view=main/../c/TESTCODE",
    "raptcards.com/help#preview/../e/TESTCODE",
    "raptcards.com/help?next=https://tracking.example.com/../../c/TESTCODE",
    "raptcards.com/help#https://tracking.example.com/../../e/TESTCODE",
    "tracking.example.com/r?next=https://raptcards.com/help#/../c/TESTCODE",
    "tracking.example.com/r?next=https://raptcards.com/help#/../e/TESTCODE",
  ])("fails closed on https://%s, though it is not a scan link", (rest) => {
    expect(isScanLink(`https://${rest}`)).toBe(true);
    validationError(shipped(rest));
  });

  // A link may not carry the store's address at all, card path or not.
  it.each([
    "tracking.example.com/r?next=https://raptcards.com/help",
    "tracking.example.com/r?next=https://raptcards.com/help#/c/TESTCODE",
  ])("refuses https://%s for naming the store", (rest) => {
    expect(isScanLink(`https://${rest}`)).toBe(false);
    const error = validationError(shipped(rest));
    expect(error.issues.map((issue) => issue.message)).toEqual(["must not name the store's web address"]);
  });

  it("still allows a card-like fragment on another host that never names the store", () => {
    const rest = "tracking.example.com/r#/../c/TESTCODE";
    expect(isScanLink(`https://${rest}`)).toBe(false);
    expect(shipped(rest)).not.toThrow();
  });
});

describe("a card path followed by dot segments that would remove it", () => {
  const paths = ["c", "e"].map((prefix) => `raptcards.com/${prefix}/TESTCODE/../..`);
  const values = [
    ...paths,
    ...paths.map((path) => `https://${path}`),
    "raptcards.com/x/../c/TESTCODE/../..",
    "raptcards.com/./c/TESTCODE/../..",
  ];

  const places: Array<[string, (value: string) => unknown]> = [
    ["sender name", (v) => renderEmail({ template: "gift_received", data: { ...giftReceivedFixture, senderName: v } })],
    [
      "brand name",
      (v) => renderEmail({ template: "card_shipped", data: cardShippedFixture }, { ...TEST_CONFIG, brandName: v }),
    ],
    [
      "footer line",
      (v) => renderEmail({ template: "card_shipped", data: cardShippedFixture }, { ...TEST_CONFIG, footerLine: v }),
    ],
    [
      "address line",
      (v) => renderEmail({ template: "card_shipped", data: { ...cardShippedFixture, shipTo: [v] } }),
    ],
    [
      "order link",
      (v) => renderEmail({ template: "order_confirmation", data: { ...orderConfirmationFixture, orderUrl: v } }),
    ],
    [
      "tracking link",
      (v) => renderEmail({ template: "card_shipped", data: { ...cardShippedFixture, trackingUrl: v } }),
    ],
  ];

  describe.each(places)("in the %s", (name, render) => {
    it.each(values)("refuses %s", (value) => {
      const error = validationError(() => render(value));
      // A link field refuses a value with no scheme before it looks any further.
      const expected =
        name.endsWith(" link") && !value.startsWith("https://")
          ? "must be an absolute https URL without credentials"
          : "must not contain a card scan link";
      expect(error.issues.map((issue) => issue.message)).toContain(expected);
    });
  });
});
