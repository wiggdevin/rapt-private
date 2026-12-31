/** Every place a caller can put text or a link into an email, as one function per field. */
import { renderEmail } from "../../../src/emails/index.js";
import type { EmailRequest, EmailSendConfig, RenderedEmail } from "../../../src/emails/index.js";
import {
  TEST_CONFIG,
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
} from "../fixtures.js";

export interface Field {
  name: string;
  /** Longest value the field accepts. */
  max: number;
  render: (value: string) => RenderedEmail;
}

const send = (request: EmailRequest, config: EmailSendConfig = TEST_CONFIG): RenderedEmail =>
  renderEmail(request, config);

const order = (patch: object): RenderedEmail =>
  send({ template: "order_confirmation", data: { ...orderConfirmationFixture, ...patch } });
const shipped = (patch: object): RenderedEmail =>
  send({ template: "card_shipped", data: { ...cardShippedFixture, ...patch } });
const gift = (patch: object, config?: EmailSendConfig): RenderedEmail =>
  send({ template: "gift_received", data: { ...giftReceivedFixture, ...patch } }, config);
const receipt = (patch: object): RenderedEmail =>
  send({ template: "deletion_receipt", data: { ...provisionalReceiptFixture, ...patch } });

export const TEXT_FIELDS: readonly Field[] = [
  { name: "order customerName", max: 120, render: (v) => order({ customerName: v }) },
  {
    name: "order item description",
    max: 200,
    render: (v) => order({ items: [{ description: v, quantity: 1, unitAmountCents: 2400 }] }),
  },
  { name: "order shipTo line", max: 200, render: (v) => order({ shipTo: ["Sample Buyer", v] }) },
  { name: "shipped customerName", max: 120, render: (v) => shipped({ customerName: v }) },
  { name: "shipped carrier", max: 80, render: (v) => shipped({ carrier: v }) },
  { name: "shipped trackingNumber", max: 80, render: (v) => shipped({ trackingNumber: v }) },
  { name: "shipped shipTo line", max: 200, render: (v) => shipped({ shipTo: [v] }) },
  { name: "gift recipientName", max: 120, render: (v) => gift({ recipientName: v }) },
  { name: "gift senderName", max: 120, render: (v) => gift({ senderName: v }) },
  { name: "gift cardName", max: 120, render: (v) => gift({ cardName: v }) },
  { name: "receipt customerName", max: 120, render: (v) => receipt({ customerName: v }) },
  {
    name: "receipt refund destination",
    max: 80,
    render: (v) => receipt({ refund: { amountCents: 100, paidCents: 100, currency: "USD", destination: v } }),
  },
  {
    name: "final receipt customerName",
    max: 120,
    render: (v) => send({ template: "deletion_receipt", data: { ...finalReceiptFixture, customerName: v } }),
  },
  {
    name: "refund issued customerName",
    max: 120,
    render: (v) => send({ template: "refund_issued", data: { ...refundIssuedFixture, customerName: v } }),
  },
  {
    name: "refund issued destination",
    max: 80,
    render: (v) =>
      send({
        template: "refund_issued",
        data: { ...refundIssuedFixture, refund: { ...refundIssuedFixture.refund, destination: v } },
      }),
  },
  {
    name: "order cancelled customerName",
    max: 120,
    render: (v) => send({ template: "order_cancelled", data: { ...orderCancelledFixture, customerName: v } }),
  },
  {
    name: "print delayed customerName",
    max: 120,
    render: (v) => send({ template: "print_delayed", data: { ...printDelayedFixture, customerName: v } }),
  },
  {
    name: "card delivered customerName",
    max: 120,
    render: (v) => send({ template: "card_delivered", data: { ...cardDeliveredFixture, customerName: v } }),
  },
  {
    name: "deletion request customerName",
    max: 120,
    render: (v) => send({ template: "deletion_request_received", data: { ...deletionRequestFixture, customerName: v } }),
  },
  {
    name: "playback off customerName",
    max: 120,
    render: (v) => send({ template: "playback_turned_off", data: { ...playbackTurnedOffFixture, customerName: v } }),
  },
  { name: "config brandName", max: 60, render: (v) => gift({}, { ...TEST_CONFIG, brandName: v }) },
  { name: "config footerLine", max: 200, render: (v) => gift({}, { ...TEST_CONFIG, footerLine: v }) },
];

export const URL_FIELDS: readonly Field[] = [
  { name: "order orderUrl", max: 2048, render: (v) => order({ orderUrl: v }) },
  { name: "shipped trackingUrl", max: 2048, render: (v) => shipped({ trackingUrl: v }) },
  { name: "config helpUrl", max: 2048, render: (v) => gift({}, { ...TEST_CONFIG, helpUrl: v }) },
  { name: "config siteUrl", max: 2048, render: (v) => gift({}, { ...TEST_CONFIG, siteUrl: v }) },
];
