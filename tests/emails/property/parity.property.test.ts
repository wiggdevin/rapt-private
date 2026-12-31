/**
 * The HTML body and the text body must say the same thing, and what they say
 * must match the input. The second half matters because both bodies come from
 * one list of blocks: a value dropped from that list would still be "in parity".
 */
import { describe, expect, it } from "vitest";
import { MAX_SUBJECT_LENGTH, renderEmail } from "../../../src/emails/index.js";
import type { EmailRequest, EmailSendConfig, RenderedEmail } from "../../../src/emails/index.js";
import { SUITE, forAll } from "./harness.js";
import type { Source } from "./harness.js";
import { asText, readEmail } from "./html.js";
import type { Block, ReadEmail } from "./html.js";
import * as inputs from "./inputs.js";

// Dates must come out in UTC wherever the renderer runs, so the tests run somewhere else.
process.env.TZ = "America/Los_Angeles";

interface Case {
  request: EmailRequest;
  config: EmailSendConfig;
}

const GENERATORS: Record<EmailRequest["template"], (s: Source) => EmailRequest> = {
  order_confirmation: (s) => ({ template: "order_confirmation", data: inputs.orderConfirmation(s) }),
  card_shipped: (s) => ({ template: "card_shipped", data: inputs.cardShipped(s) }),
  gift_received: (s) => ({ template: "gift_received", data: inputs.giftReceived(s) }),
  deletion_receipt: (s) => ({ template: "deletion_receipt", data: inputs.deletionReceipt(s) }),
};

function render({ request, config }: Case): { email: RenderedEmail; read: ReadEmail } {
  const email = renderEmail(request, config);
  return { email, read: readEmail(email.html) };
}

// Expected values are worked out here, not with the renderer's own formatters.

/** 123456789 cents is "$1,234,567.89". */
function money(cents: number): string {
  const digits = String(cents).padStart(3, "0");
  return `$${digits.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${digits.slice(-2)}`;
}

const MONTHS = "January February March April May June July August September October November December".split(" ");

function date(iso: string): string {
  const [year, month, day] = new Date(iso).toISOString().slice(0, 10).split("-").map(Number) as [number, number, number];
  return `${MONTHS[month - 1]} ${day}, ${year}`;
}

const dateTime = (iso: string): string => `${date(iso)} at ${new Date(iso).toISOString().slice(11, 16)} UTC`;

const rows = (read: ReadEmail): Array<[string, string]> =>
  read.blocks.flatMap((block: Block) => (block.type === "details" ? block.rows : []));

const paragraphs = (read: ReadEmail): string[] =>
  read.blocks.flatMap((block: Block) => (block.type === "paragraph" ? [block.text] : []));

/** Drops the rows whose value is missing. */
const present = (list: Array<[string, string | undefined | false]>): Array<[string, string]> =>
  list.filter((row): row is [string, string] => typeof row[1] === "string");

const greeting = (name: string | undefined): string => (name ? `Hi ${name},` : "Hi,");

const normalised = (url: string): string => new URL(url).toString();

describe.each(Object.entries(GENERATORS))("%s with generated input", SUITE, (_name, generate) => {
  const cases = (s: Source): Case => ({ request: generate(s), config: inputs.config(s) });

  it("has a text body that is exactly what the HTML body says", () => {
    forAll(
      cases,
      (value) => {
        const { email, read } = render(value);
        expect(asText(read)).toBe(email.text);
        expect(read.title).toBe(email.subject);
        expect(email.subject.length).toBeLessThanOrEqual(MAX_SUBJECT_LENGTH);
        // Every link the reader can follow is in the text body too, and is https.
        for (const href of read.hrefs) {
          expect(href).toMatch(/^https:\/\//);
          expect(email.text).toContain(`: ${href}`);
        }
      },
      1500,
    );
  });
});

/** Runs of whitespace become one space, as in mail headers and brand lines. */
const collapsed = (value: string): string => value.replace(/\s+/g, " ").trim();

const ORDER_KIND = "This is a service message about your order, not marketing.";

/** Everything around the template's own content: brand, sender, subject, heading, preheader and footer. */
function expectFrame(
  { email, read }: { email: RenderedEmail; read: ReadEmail },
  config: EmailSendConfig,
  expected: { subject: string; fallback: string; heading: string; preheader: string; reason: string; kind: string },
): void {
  const brand = collapsed(config.brandName ?? "Rapt Cards");
  const subject = collapsed(expected.subject);
  expect(email.subject).toBe(subject.length <= MAX_SUBJECT_LENGTH ? subject : expected.fallback);
  // A brand name made only of punctuation leaves nothing to show, so the default stands in.
  expect(email.from).toBe(`${brand.replace(/[<>"\\,;:@]/g, "").trim() || "Rapt Cards"} <${config.fromAddress}>`);
  expect(email.replyTo).toBe(config.replyTo);
  expect(read.brand).toBe(brand);
  expect(read.blocks[0]).toEqual({ type: "heading", text: expected.heading });
  expect(read.preheader).toBe(expected.preheader);
  expect(read.footer).toEqual([
    expected.reason,
    expected.kind,
    `Questions? Email ${config.replyTo}.`,
    ...(config.footerLine ? [collapsed(config.footerLine)] : []),
    `${brand} \u00b7 ${normalised(config.siteUrl ?? "https://raptcards.com")}`,
  ]);
}

const brandOf = (config: EmailSendConfig): string => collapsed(config.brandName ?? "Rapt Cards");

describe("what both bodies show matches the input", SUITE, () => {
  const caseOf =
    <T>(data: (s: Source) => T) =>
    (s: Source): { data: T; config: EmailSendConfig } => ({ data: data(s), config: inputs.config(s) });

  it("order confirmation: every line, amount, address line and link", () => {
    forAll(caseOf(inputs.orderConfirmation), ({ data, config }) => {
      const rendered = render({ request: { template: "order_confirmation", data }, config });
      const { read } = rendered;
      expectFrame(rendered, config, {
        subject: `Your ${brandOf(config)} order ${data.orderId} is confirmed`,
        fallback: "Your order is confirmed",
        heading: "Thanks for your order",
        preheader: `We received your payment of ${money(data.totalCents)} and are preparing your card.`,
        reason: `You are receiving this email because you placed order ${data.orderId}.`,
        kind: ORDER_KIND,
      });
      expect(rows(read)).toEqual(
        present([
          ["Order number", data.orderId],
          ["Order date", date(data.placedAt)],
          ...data.items.map((item): [string, string] => [
            item.quantity > 1 ? `${item.description} \u00d7 ${item.quantity}` : item.description,
            money(item.quantity * item.unitAmountCents),
          ]),
          ["Shipping", data.shippingCents !== undefined && money(data.shippingCents)],
          ["Tax", data.taxCents !== undefined && money(data.taxCents)],
          ["Discount", !!data.discountCents && `-${money(data.discountCents)}`],
          ["Total paid", money(data.totalCents)],
          ["Shipping to", data.shipTo?.join(", ")],
        ]),
      );
      expect(paragraphs(read)).toContain(greeting(data.customerName));
      expect(paragraphs(read).join("\n")).toContain(`your payment of ${money(data.totalCents)}.`);
      expect(read.hrefs).toEqual(data.orderUrl ? [normalised(data.orderUrl)] : []);
    });
  });

  it("card shipped: dates, carrier, tracking and both tracking links", () => {
    forAll(caseOf(inputs.cardShipped), ({ data, config }) => {
      const rendered = render({ request: { template: "card_shipped", data }, config });
      const { read } = rendered;
      const window = data.estimatedDelivery;
      const earliest = window && date(window.earliest);
      const latest = window?.latest ? date(window.latest) : undefined;
      const span = latest && latest !== earliest ? `${earliest} to ${latest}` : earliest;
      const listed = data.trackingUrl && config.trackingHosts?.includes(new URL(data.trackingUrl).hostname);
      const link = listed ? normalised(data.trackingUrl as string) : undefined;
      expectFrame(rendered, config, {
        subject: `Your card has shipped (order ${data.orderId})`,
        fallback: "Your card has shipped",
        heading: "Your card is on its way",
        preheader: span
          ? `Printed and on its way. Estimated delivery ${span}.`
          : link
            ? "Printed and on its way. Your tracking link is inside."
            : "Your card is printed and on its way.",
        reason: `You are receiving this email because order ${data.orderId} shipped.`,
        kind: ORDER_KIND,
      });
      expect(rows(read)).toEqual(
        present([
          ["Order number", data.orderId],
          ["Shipped on", date(data.shippedAt)],
          ["Carrier", data.carrier],
          ["Tracking number", data.trackingNumber],
          ["Estimated delivery", span],
          ["Shipping to", data.shipTo?.join(", ")],
        ]),
      );
      expect(paragraphs(read)).toContain(greeting(data.customerName));
      expect(read.hrefs).toEqual(link ? [link, link] : []);
      expect(rendered.email.text.includes("Track your package:")).toBe(link !== undefined);
    });
  });

  it("gift received: both names, the card name and only the help link", () => {
    forAll(caseOf(inputs.giftReceived), ({ data, config }) => {
      const rendered = render({ request: { template: "gift_received", data }, config });
      const { read } = rendered;
      const card = `${brandOf(config)} card`;
      const named = data.cardName ? `${card}, ${data.cardName}` : card;
      const intro = data.senderName ? `${data.senderName} sent you a ${named}.` : `Your ${named} has arrived.`;
      expectFrame(rendered, config, {
        subject: data.senderName ? `${data.senderName} sent you a ${card}` : `How to bring your ${card} to life`,
        fallback: "How to bring your card to life",
        heading: "Your card comes to life",
        preheader: "Point your phone camera at the card to start the show.",
        reason: `You are receiving this email because a ${card} was sent to you.`,
        kind: "This is a one-time message about that card, not marketing.",
      });
      expect(paragraphs(read)).toContain(greeting(data.recipientName));
      expect(paragraphs(read)).toContain(`${intro} There is a show hidden inside it, and your phone brings it to life.`);
      expect(rows(read)).toEqual([]);
      expect(read.blocks.filter((block) => block.type === "steps")).toHaveLength(1);
      expect(read.hrefs).toEqual([normalised(config.helpUrl)]);
    });
  });

  it("deletion receipt: status, times, every copy, the refund and no link", () => {
    const labels = {
      ai_vendor: "AI image provider",
      downloaded_print_composite: "Downloaded print file",
      print_vendor: "Print partner",
    } as const;
    const states = {
      confirmed: "Deleted and confirmed",
      outstanding: "Deletion requested, awaiting confirmation",
      not_applicable: "No copy was held",
    } as const;
    forAll(caseOf(inputs.deletionReceipt), ({ data, config }) => {
      const rendered = render({ request: { template: "deletion_receipt", data }, config });
      const { read } = rendered;
      const final = data.status === "FINAL";
      const lead = data.refund ? "Refund and deletion receipt" : "Deletion receipt";
      const suffix = final ? "final" : "provisional";
      expectFrame(rendered, config, {
        subject: `${lead} for order ${data.orderId} (${suffix})`,
        fallback: `${lead} (${suffix})`,
        heading: final ? "Your digital files are deleted" : "Your deletion is in progress",
        preheader: final
          ? "Every digital copy listed in this receipt is accounted for. This is your final receipt."
          : "Your media is deleted from our storage. A final receipt will follow.",
        reason: `You are receiving this email because a deletion was requested for ${brandOf(config)} order ${data.orderId}.`,
        kind: ORDER_KIND,
      });
      const outstanding = (Object.keys(labels) as Array<keyof typeof labels>)
        .filter((key) => data.externalCopies[key] === "outstanding")
        .map((key) => labels[key]);
      const listed =
        outstanding.length > 1 ? `${outstanding.slice(0, -1).join(", ")} and ${outstanding.at(-1)}` : outstanding[0];
      const said = paragraphs(read).join("\n");
      expect(said).toContain(
        final
          ? "every digital copy listed below is accounted for. This is your final receipt."
          : `Deletion is not yet confirmed for: ${listed}. We will send a final receipt`,
      );
      expect(said).toContain(
        `Our storage was verified empty on ${dateTime(data.internalPrefixEmptyVerifiedAt)}, and we cannot restore the media.`,
      );
      expect(rows(read)).toEqual(
        present([
          ["Order number", data.orderId],
          ["Receipt number", data.receiptId],
          ["Receipt status", data.status === "FINAL" ? "Final" : "Provisional"],
          ["Our storage verified empty", dateTime(data.internalPrefixEmptyVerifiedAt)],
          ...(Object.keys(labels) as Array<keyof typeof labels>).map((key): [string, string] => [
            labels[key],
            states[data.externalCopies[key]],
          ]),
          ["Receipt issued", dateTime(data.issuedAt)],
          ["Finalized", data.finalizedAt !== undefined && dateTime(data.finalizedAt)],
        ]),
      );
      expect(paragraphs(read)).toContain(greeting(data.customerName));
      const refund = paragraphs(read).filter((p) => p.startsWith("We refunded "));
      if (!data.refund) expect(refund).toEqual([]);
      else {
        const to = data.refund.destination ? ` to ${data.refund.destination}.` : " to your original payment method.";
        expect(refund).toHaveLength(1);
        expect(refund[0]).toContain(`We refunded ${money(data.refund.amountCents)}${to}`);
      }
      expect(read.hrefs).toEqual([]);
    });
  });
});
