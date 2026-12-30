import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_BRAND,
  EMAIL_TEMPLATE_NAMES,
  EmailValidationError,
  SENDING_DOMAIN,
  renderEmail,
  toResendRequest,
} from "../../src/emails/index.js";
import type { EmailRequest, RenderedEmail } from "../../src/emails/index.js";
import {
  TEST_RECIPIENT,
  cardShippedFixture,
  finalReceiptFixture,
  giftReceivedFixture,
  orderConfirmationFixture,
  provisionalReceiptFixture,
} from "./fixtures.js";

const CASES: Array<[name: string, request: EmailRequest]> = [
  ["order-confirmation", { template: "order_confirmation", data: orderConfirmationFixture }],
  ["card-shipped", { template: "card_shipped", data: cardShippedFixture }],
  ["gift-received", { template: "gift_received", data: giftReceivedFixture }],
  ["deletion-receipt-provisional", { template: "deletion_receipt", data: provisionalReceiptFixture }],
  ["deletion-receipt-final", { template: "deletion_receipt", data: finalReceiptFixture }],
];

const hrefs = (html: string): string[] => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1] ?? "");

describe("transactional email snapshots", () => {
  it.each(CASES)("%s renders stable HTML and text", async (name, request) => {
    const email = renderEmail(request);
    await expect(email.html).toMatchFileSnapshot(`./__snapshots__/${name}.html`);
    await expect(email.text).toMatchFileSnapshot(`./__snapshots__/${name}.txt`);
    expect({ ...email, html: undefined, text: undefined }).toMatchSnapshot();
  });

  it("covers every template name", () => {
    expect(new Set(CASES.map(([, request]) => request.template))).toEqual(new Set(EMAIL_TEMPLATE_NAMES));
  });
});

describe("rules that hold for every email", () => {
  const rendered: Array<[string, RenderedEmail]> = CASES.map(([name, request]) => [name, renderEmail(request)]);

  it.each(rendered)("%s is deterministic", (name, email) => {
    const request = CASES.find(([n]) => n === name)![1];
    expect(renderEmail(request)).toEqual(email);
  });

  it.each(rendered)("%s sends from the verified domain", (_name, email) => {
    expect(email.from).toBe(`Rapt Cards <orders@${SENDING_DOMAIN}>`);
    expect(email.replyTo).toBeUndefined();
  });

  it.each(rendered)("%s has no drawn graphics, remote assets, scripts or trackers", (_name, email) => {
    expect(email.html).not.toMatch(/<(svg|img|script|style|link|iframe|object|embed|form|picture|canvas)\b/i);
    expect(email.html).not.toMatch(/url\(|@import|javascript:|data:|\son[a-z]+=/i);
  });

  it.each(rendered)("%s links only to https", (_name, email) => {
    for (const href of hrefs(email.html)) expect(href).toMatch(/^https:\/\//);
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
    expect(email.subject.length).toBeLessThanOrEqual(78);
    expect(email.text).not.toMatch(/<[a-z/]/i);
    expect(email.text.length).toBeGreaterThan(100);
  });

  it.each(rendered)("%s keeps names and addresses out of tags and idempotency keys", (_name, email) => {
    const meta = JSON.stringify([email.tags, email.idempotencyKey]);
    expect(meta).not.toMatch(/Sample|@|Example Street/);
    for (const tag of email.tags) {
      expect(tag.name).toMatch(/^[A-Za-z0-9_-]{1,256}$/);
      expect(tag.value).toMatch(/^[A-Za-z0-9_-]{1,256}$/);
    }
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

  it("formats currencies by their own minor unit", () => {
    const yen = renderEmail({
      template: "order_confirmation",
      data: { ...orderConfirmationFixture, currency: "JPY", totalCents: 3114 },
    });
    expect(yen.text).toContain("Total paid: ¥3,114");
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
    expect(() => renderEmail({ template: "card_shipped", data: { ...cardShippedFixture, trackingUrl } })).toThrow(
      EmailValidationError,
    );
  });

  it("escapes a tracking URL that contains HTML metacharacters", () => {
    const email = renderEmail({
      template: "card_shipped",
      data: { ...cardShippedFixture, trackingUrl: 'https://tracking.example.com/t?a=1&b="><script>x</script>' },
    });
    expect(email.html).not.toContain("<script>");
    expect(email.html).toContain("a=1&amp;b=");
  });
});

describe("gift received", () => {
  const email = renderEmail({ template: "gift_received", data: giftReceivedFixture });

  it("gives numbered scan steps", () => {
    expect(email.subject).toBe("Sample Buyer sent you a Rapt Cards card");
    expect(email.text).toContain("Sample Buyer sent you a Rapt Cards card, Our Date Book.");
    expect(email.text).toMatch(/1\. Lay the card flat/);
    expect(email.text).toMatch(/5\. Hold your phone over the card/);
    expect(email.html.match(/<li /g)).toHaveLength(5);
  });

  it("never contains a card code, a scan link or a QR image", () => {
    expect(hrefs(email.html)).toEqual(["https://raptcards.com/help/scan"]);
    expect(email.html + email.text).not.toMatch(/raptcards\.com\/(c|e)\//);
    expect(email.html).not.toMatch(/<img/i);
  });

  it("has no schema field that could carry a card code", () => {
    expect(() =>
      renderEmail({
        template: "gift_received",
        data: { ...giftReceivedFixture, scanUrl: "https://raptcards.com/c/abc" } as never,
      }),
    ).toThrow(EmailValidationError);
  });

  it("works with no names and has no idempotency key without an order id", () => {
    const bare = renderEmail({ template: "gift_received", data: {} });
    expect(bare.subject).toBe("How to bring your Rapt Cards card to life");
    expect(bare.idempotencyKey).toBeNull();
    expect(bare.tags).toEqual([{ name: "template", value: "gift_received" }]);
    expect(toResendRequest(bare, TEST_RECIPIENT).headers).not.toHaveProperty("Idempotency-Key");
  });
});

describe("refund and deletion receipt", () => {
  const provisional = renderEmail({ template: "deletion_receipt", data: provisionalReceiptFixture });
  const final = renderEmail({ template: "deletion_receipt", data: finalReceiptFixture });

  it("says provisional when an outside copy is still outstanding", () => {
    expect(provisional.subject).toBe("Refund and deletion receipt for order ord_test_1001 (provisional)");
    expect(provisional.text).toContain("Receipt status: Provisional");
    expect(provisional.text).toContain("Print partner: Deletion requested, awaiting confirmation");
    expect(provisional.text).toContain("AI image provider: Deleted and confirmed");
    expect(provisional.text).toContain("Downloaded print file: No copy was held");
    expect(provisional.text).toContain("We will send a final receipt");
    expect(provisional.text).toContain("We refunded $31.14 to the card you paid with.");
    expect(provisional.text).not.toContain("Finalized");
    expect(provisional.text).not.toMatch(/deletion is complete|final receipt\./i);
  });

  it("says final only when every copy is accounted for", () => {
    expect(final.subject).toBe("Deletion receipt for order ord_test_1001 (final)");
    expect(final.text).toContain("Receipt status: Final");
    expect(final.text).toContain("Finalized: January 22, 2027 at 08:10 UTC");
    expect(final.text).toContain("Our storage verified empty: January 20, 2027 at 16:45 UTC");
    expect(final.text).not.toContain("awaiting confirmation");
    expect(final.text).not.toContain("refunded");
  });

  it("uses a different idempotency key for the provisional and the final receipt", () => {
    expect(provisional.idempotencyKey).toBe("deletion_receipt/del-ord_test_1001-g2/provisional");
    expect(final.idempotencyKey).toBe("deletion_receipt/del-ord_test_1001-g2/final");
  });

  it("refuses a FINAL receipt that still has an outstanding copy", () => {
    expect(() =>
      renderEmail({
        template: "deletion_receipt",
        data: { ...finalReceiptFixture, externalCopies: { ...finalReceiptFixture.externalCopies, ai_vendor: "outstanding" } },
      }),
    ).toThrow(/FINAL receipt cannot have an outstanding/);
  });

  it("refuses a FINAL receipt without a finalized time", () => {
    expect(() =>
      renderEmail({ template: "deletion_receipt", data: { ...finalReceiptFixture, finalizedAt: undefined } }),
    ).toThrow(EmailValidationError);
  });

  it("refuses a PROVISIONAL receipt with nothing outstanding", () => {
    expect(() =>
      renderEmail({
        template: "deletion_receipt",
        data: { ...provisionalReceiptFixture, externalCopies: finalReceiptFixture.externalCopies },
      }),
    ).toThrow(/PROVISIONAL receipt must have/);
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
        shipTo: [hostile],
      },
    });
    expect(email.html).not.toContain("<img");
    expect(email.html).toContain("&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;");
    expect(email.text).toContain(hostile);
  });

  it("cannot inject a header through a name used in the subject", () => {
    const email = renderEmail({
      template: "gift_received",
      data: { senderName: "Eve\r\nBcc: someone@example.com" },
    });
    expect(email.subject).not.toMatch(/[\r\n]/);
    expect(email.subject.startsWith("Eve Bcc:")).toBe(true);
  });

  it("rejects an order id that is not a plain identifier", () => {
    for (const orderId of ["ord 1", "ord/1", "ord\n1", "<b>", "", "x".repeat(65)]) {
      expect(() =>
        renderEmail({ template: "order_confirmation", data: { ...orderConfirmationFixture, orderId } }),
      ).toThrow(EmailValidationError);
    }
  });

  it("rejects unknown fields, bad amounts and bad timestamps", () => {
    const bad: Array<Record<string, unknown>> = [
      { ...orderConfirmationFixture, cardNumber: "0000" },
      { ...orderConfirmationFixture, totalCents: 31.14 },
      { ...orderConfirmationFixture, totalCents: -1 },
      { ...orderConfirmationFixture, placedAt: "yesterday" },
      { ...orderConfirmationFixture, items: [] },
      { ...orderConfirmationFixture, currency: "DOLLARS" },
    ];
    for (const data of bad) {
      expect(() => renderEmail({ template: "order_confirmation", data: data as never })).toThrow(EmailValidationError);
    }
  });

  it("does not echo rejected values in the error", () => {
    try {
      renderEmail({
        template: "order_confirmation",
        data: { ...orderConfirmationFixture, orderId: "secret value with spaces" },
      });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(EmailValidationError);
      expect((error as Error).message).not.toContain("secret value");
      expect((error as EmailValidationError).issues[0]?.path).toBe("orderId");
    }
  });

  it("throws on a template name it does not know", () => {
    expect(() => renderEmail({ template: "marketing_blast", data: {} } as never)).toThrow(/Unknown email template/);
  });
});

describe("brand config", () => {
  const request: EmailRequest = { template: "card_shipped", data: cardShippedFixture };

  it("applies a custom brand, reply-to and footer line", () => {
    const email = renderEmail(request, {
      brandName: "Rapt cARds",
      fromAddress: "hello@send.raptcards.com",
      replyTo: "help@example.com",
      siteUrl: "https://raptcards.com",
      footerLine: "1 Example Plaza, Springfield, EX 00000",
    });
    expect(email.from).toBe("Rapt cARds <hello@send.raptcards.com>");
    expect(email.replyTo).toBe("help@example.com");
    expect(email.text).toContain("1 Example Plaza");
    expect(email.html).toContain("Rapt cARds");
  });

  it.each(["orders@raptcards.com", "orders@send.raptcards.com.example.com", "orders@example.com", "nope"])(
    "refuses to send from %s",
    (fromAddress) => {
      expect(() => renderEmail(request, { ...DEFAULT_BRAND, fromAddress })).toThrow(EmailValidationError);
    },
  );

  it("refuses a non-https site URL", () => {
    expect(() => renderEmail(request, { ...DEFAULT_BRAND, siteUrl: "http://raptcards.com" })).toThrow(
      EmailValidationError,
    );
  });

  it("keeps header-breaking characters out of the From display name", () => {
    const email = renderEmail(request, { ...DEFAULT_BRAND, brandName: 'Rapt "Cards" <x@example.com>' });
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

  it("includes reply_to only when configured", () => {
    const withReply = renderEmail(
      { template: "order_confirmation", data: orderConfirmationFixture },
      { ...DEFAULT_BRAND, replyTo: "help@example.com" },
    );
    expect(toResendRequest(withReply, TEST_RECIPIENT).payload.reply_to).toBe("help@example.com");
    expect(toResendRequest(email, TEST_RECIPIENT).payload).not.toHaveProperty("reply_to");
  });

  it.each(["not-an-address", "a@b", "buyer@example.com\r\nBcc: x@example.com", ""])(
    "rejects the recipient %j",
    (to) => {
      expect(() => toResendRequest(email, to)).toThrow(EmailValidationError);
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
