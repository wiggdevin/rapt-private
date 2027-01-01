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
  refund_issued: (s) => ({ template: "refund_issued", data: inputs.refundIssued(s) }),
  order_cancelled: (s) => ({ template: "order_cancelled", data: inputs.orderCancelled(s) }),
  print_delayed: (s) => ({ template: "print_delayed", data: inputs.printDelayed(s) }),
  card_delivered: (s) => ({ template: "card_delivered", data: inputs.cardDelivered(s) }),
  deletion_request_received: (s) => ({ template: "deletion_request_received", data: inputs.deletionRequestReceived(s) }),
  playback_turned_off: (s) => ({ template: "playback_turned_off", data: inputs.playbackTurnedOff(s) }),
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

/** Corrected receipts render only when the send config allows them. */
const correctionsOn = (s: Source): EmailSendConfig => ({ ...inputs.config(s), allowCorrectedReceipts: true });

const CASES: Array<[name: string, cases: (s: Source) => Case]> = [
  ...Object.entries(GENERATORS).map(([name, generate]): [string, (s: Source) => Case] => [
    name,
    (s) => ({ request: generate(s), config: inputs.config(s) }),
  ]),
  [
    "corrected deletion_receipt",
    (s) => ({
      request: { template: "deletion_receipt", data: inputs.correctedDeletionReceipt(s) },
      config: correctionsOn(s),
    }),
  ],
];

describe.each(CASES)("%s with generated input", SUITE, (_name, cases) => {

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

const BRANDS: Record<string, string> = {
  amex: "American Express",
  cartes_bancaires: "Cartes Bancaires",
  diners: "Diners Club",
  discover: "Discover",
  eftpos_au: "eftpos",
  jcb: "JCB",
  mastercard: "Mastercard",
  unionpay: "UnionPay",
  visa: "Visa",
};

const refundedTo = (destination: { brand: string; last4: string } | undefined): string =>
  destination ? `your ${BRANDS[destination.brand]} card ending ${destination.last4}` : "your original payment method";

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

  it.each([
    ["deletion receipt", caseOf(inputs.deletionReceipt)],
    [
      "corrected deletion receipt",
      (s: Source) => ({ data: inputs.correctedDeletionReceipt(s), config: correctionsOn(s) }),
    ],
  ])("%s: status, revisions, times, every copy, the refund and no link", (_name, cases) => {
    const labels = {
      ai_vendor: "AI image provider",
      downloaded_print_composite: "Downloaded print file",
      print_vendor: "Print partner",
    } as const;
    const states = {
      confirmed: "Deleted and confirmed",
      outstanding: "Not yet confirmed deleted",
      not_applicable: "No copy was held",
    } as const;
    forAll(cases, ({ data, config }) => {
      const rendered = render({ request: { template: "deletion_receipt", data }, config });
      const { read } = rendered;
      const final = data.status === "FINAL";
      const corrects = data.correctsRevision;
      const corrected = corrects !== undefined;
      const receiptLead = data.refund ? "Refund and deletion receipt" : "Deletion receipt";
      const lead = corrected ? "Corrected deletion receipt" : receiptLead;
      const suffix = final ? "final" : "provisional";
      expectFrame(rendered, config, {
        subject: `${lead} for order ${data.orderId} (${suffix})`,
        fallback: `${lead} (${suffix})`,
        heading: corrected
          ? "Correction to your deletion receipt"
          : final
            ? "Your digital files are deleted"
            : "Your deletion is in progress",
        preheader: corrected
          ? final
            ? "This replaces an earlier final receipt. Every digital copy it lists is accounted for."
            : "This replaces an earlier final receipt. A corrected final receipt will follow."
          : final
            ? "Every digital copy listed in this receipt is accounted for. This is your final receipt."
            : "Your media is deleted from our storage. A final receipt will follow.",
        reason: `You are receiving this email because the media of your ${brandOf(config)} order ${data.orderId} was deleted.`,
        kind: ORDER_KIND,
      });
      const outstanding = (Object.keys(labels) as Array<keyof typeof labels>)
        .filter((key) => data.externalCopies[key] === "outstanding")
        .map((key) => labels[key]);
      const listed =
        outstanding.length > 1 ? `${outstanding.slice(0, -1).join(", ")} and ${outstanding.at(-1)}` : outstanding[0];
      const said = paragraphs(read).join("\n");
      const finalName = corrected ? "corrected final receipt" : "final receipt";
      expect(said).toContain(
        final
          ? `every digital copy listed below is accounted for. This is your ${finalName}.`
          : `Deletion is not yet confirmed for: ${listed}. We will send a ${finalName}`,
      );
      const verified = `Our storage was verified empty on ${dateTime(data.internalPrefixEmptyVerifiedAt)}`;
      expect(said).toContain(corrected && !final ? `${verified}. No action` : `${verified}, and we cannot restore the media.`);
      expect(said.includes(`(revision ${corrects})`)).toBe(corrected);
      expect(rendered.email.idempotencyKey).toBe(
        `deletion_receipt/${data.receiptId}/${final ? "final" : "provisional"}${corrected ? `/corrects-${corrects}` : final || data.revision === undefined ? "" : `/r${data.revision}`}`,
      );
      expect(rows(read)).toEqual(
        present([
          ["Order number", data.orderId],
          ["Receipt number", data.receiptId],
          ["Receipt revision", data.revision !== undefined && String(data.revision)],
          ["Replaces final revision", corrected && String(corrects)],
          ["Receipt status", data.status === "FINAL" ? "Final" : "Provisional"],
          ["Our storage verified empty", dateTime(data.internalPrefixEmptyVerifiedAt)],
          ...(Object.keys(labels) as Array<keyof typeof labels>).map((key): [string, string] => [
            labels[key],
            corrected && data.externalCopies[key] === "outstanding"
              ? "Not yet confirmed deleted"
              : states[data.externalCopies[key]],
          ]),
          [corrected ? "Revision issued" : "Receipt issued", dateTime(data.issuedAt)],
          ["Finalized", data.finalizedAt !== undefined && dateTime(data.finalizedAt)],
        ]),
      );
      expect(paragraphs(read)).toContain(greeting(data.customerName));
      const refund = paragraphs(read).filter((p) => p.startsWith("We refunded "));
      if (!data.refund) expect(refund).toEqual([]);
      else {
        const to = ` to ${refundedTo(data.refund.destination)}.`;
        expect(refund).toHaveLength(1);
        expect(refund[0]).toContain(`We refunded ${money(data.refund.amountCents)}${to}`);
      }
      expect(read.hrefs).toEqual([]);
    });
  });

  it("refund issued: the amount, where it goes, playback off and no link", () => {
    forAll(caseOf(inputs.refundIssued), ({ data, config }) => {
      const rendered = render({ request: { template: "refund_issued", data }, config });
      const { read } = rendered;
      const amount = money(data.refund.amountCents);
      expectFrame(rendered, config, {
        subject: `Your refund for order ${data.orderId} is on its way`,
        fallback: "Your refund is on its way",
        heading: "Your refund is on its way",
        preheader: `We issued a refund of ${amount}. Playback for this order is turned off.`,
        reason: `You are receiving this email because a refund was issued for order ${data.orderId}.`,
        kind: ORDER_KIND,
      });
      expect(rows(read)).toEqual([
        ["Order number", data.orderId],
        ["Refund amount", amount],
      ]);
      expect(paragraphs(read)).toContain(greeting(data.customerName));
      const to = ` to ${refundedTo(data.refund.destination)}.`;
      expect(paragraphs(read).join("\n")).toContain(`We issued a refund of ${amount}${to}`);
      expect(paragraphs(read).join("\n")).toContain("Playback for this order is now turned off");
      expect(read.hrefs).toEqual([]);
    });
  });

  it("order canceled: the variant the input picks, and no amount or link", () => {
    forAll(caseOf(inputs.orderCancelled), ({ data, config }) => {
      const rendered = render({ request: { template: "order_cancelled", data }, config });
      const { read } = rendered;
      const returned = data.payment === "being_returned";
      expectFrame(rendered, config, {
        subject: `Your ${brandOf(config)} order ${data.orderId} is canceled`,
        fallback: "Your order is canceled",
        heading: "Your order is canceled",
        preheader: returned ? "Your payment is being returned." : "You were not charged.",
        reason: `You are receiving this email because order ${data.orderId} was canceled.`,
        kind: ORDER_KIND,
      });
      expect(rows(read)).toEqual([["Order number", data.orderId]]);
      expect(paragraphs(read)).toEqual([
        greeting(data.customerName),
        "Your order was canceled before your card was printed.",
        returned
          ? "We are returning your payment. When it shows on your statement depends on your bank."
          : "You were not charged for this order.",
      ]);
      expect(read.hrefs).toEqual([]);
    });
  });

  it("print delayed: the order number and no link", () => {
    forAll(caseOf(inputs.printDelayed), ({ data, config }) => {
      const rendered = render({ request: { template: "print_delayed", data }, config });
      const { read } = rendered;
      expectFrame(rendered, config, {
        subject: `Your ${brandOf(config)} order ${data.orderId} is delayed`,
        fallback: "Your order is delayed",
        heading: "Your card is taking longer",
        preheader: "There is nothing you need to do.",
        reason: `You are receiving this email because you placed order ${data.orderId}.`,
        kind: ORDER_KIND,
      });
      expect(rows(read)).toEqual([["Order number", data.orderId]]);
      expect(paragraphs(read)).toContain(greeting(data.customerName));
      expect(read.hrefs).toEqual([]);
    });
  });

  it("card delivered: the date, the scan steps and only the help link", () => {
    forAll(caseOf(inputs.cardDelivered), ({ data, config }) => {
      const rendered = render({ request: { template: "card_delivered", data }, config });
      const { read } = rendered;
      expectFrame(rendered, config, {
        subject: `The carrier reports delivery: order ${data.orderId}`,
        fallback: "The carrier reports delivery",
        heading: "The carrier reports delivery",
        preheader: "How to scan the card and start the show.",
        reason: `You are receiving this email because order ${data.orderId} was reported delivered.`,
        kind: ORDER_KIND,
      });
      expect(rows(read)).toEqual(
        present([
          ["Order number", data.orderId],
          ["Delivered on", data.deliveredAt !== undefined && date(data.deliveredAt)],
        ]),
      );
      expect(paragraphs(read)).toContain(greeting(data.customerName));
      expect(read.blocks.filter((block) => block.type === "steps")).toHaveLength(1);
      expect(read.hrefs).toEqual([normalised(config.helpUrl)]);
    });
  });

  it("deletion request: the times, every copy, the receipt to come and no link", () => {
    const labels = {
      ai_vendor: "AI image provider",
      downloaded_print_composite: "Downloaded print file",
      print_vendor: "Print partner",
    } as const;
    const states = {
      confirmed: "Deleted and confirmed",
      outstanding: "Not yet confirmed deleted",
      not_applicable: "No copy was held",
    } as const;
    forAll(caseOf(inputs.deletionRequestReceived), ({ data, config }) => {
      const rendered = render({ request: { template: "deletion_request_received", data }, config });
      const { read } = rendered;
      expectFrame(rendered, config, {
        subject: `Media deletion started for order ${data.orderId}`,
        fallback: "Media deletion started",
        heading: "We started deleting your media",
        preheader: "We are deleting the media for your order. A deletion receipt will follow.",
        reason: `You are receiving this email because the media of your ${brandOf(config)} order ${data.orderId} is being deleted.`,
        kind: ORDER_KIND,
      });
      const verified = data.internalPrefixEmptyVerifiedAt ? dateTime(data.internalPrefixEmptyVerifiedAt) : null;
      expect(rows(read)).toEqual([
        ["Order number", data.orderId],
        ["Deletion started", dateTime(data.requestedAt)],
        verified ? ["Our storage verified empty", verified] : ["Our storage", "Not yet verified empty"],
        ...(Object.keys(labels) as Array<keyof typeof labels>).map((key): [string, string] => [
          labels[key],
          states[data.externalCopies[key]],
        ]),
      ]);
      const said = paragraphs(read).join("\n");
      expect(paragraphs(read)).toContain(greeting(data.customerName));
      expect(said).toContain(
        verified
          ? `Our storage for this order was verified empty on ${verified}.`
          : "We have not yet verified that our storage for this order is empty.",
      );
      const outstanding = (Object.keys(labels) as Array<keyof typeof labels>)
        .filter((key) => data.externalCopies[key] === "outstanding")
        .map((key) => labels[key]);
      const listed =
        outstanding.length > 1 ? `${outstanding.slice(0, -1).join(", ")} and ${outstanding.at(-1)}` : outstanding[0];
      if (listed) expect(said).toContain(`Deletion is not yet confirmed for: ${listed}. Copies outside our storage`);
      else expect(said).not.toContain("not yet confirmed for");
      expect(said).toContain("We will email you a deletion receipt.");
      expect(read.hrefs).toEqual([]);
    });
  });

  it("playback turned off: the order number and one help link", () => {
    forAll(caseOf(inputs.playbackTurnedOff), ({ data, config }) => {
      const rendered = render({ request: { template: "playback_turned_off", data }, config });
      const { read } = rendered;
      expectFrame(rendered, config, {
        subject: `Playback is turned off for a card from order ${data.orderId}`,
        fallback: "Playback is turned off for a card",
        heading: "Playback is turned off",
        preheader: "A card that is turned off does not start the show when scanned.",
        reason: `You are receiving this email because you placed order ${data.orderId}.`,
        kind: ORDER_KIND,
      });
      expect(rows(read)).toEqual([["Order number", data.orderId]]);
      expect(paragraphs(read)).toContain(greeting(data.customerName));
      expect(read.hrefs).toEqual([normalised(config.helpUrl)]);
    });
  });
});
