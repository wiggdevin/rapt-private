import { button, details, heading, link, note, paragraph } from "../blocks.js";
import type { EmailBlock } from "../blocks.js";
import { formatDate } from "../format.js";
import type { CardShippedData } from "../schemas.js";
import { ORDER_MESSAGE_KIND, greeting } from "./types.js";
import type { TemplateContent, TemplateContext } from "./types.js";

function deliveryWindow(estimate: NonNullable<CardShippedData["estimatedDelivery"]>): string {
  const earliest = formatDate(estimate.earliest);
  if (!estimate.latest) return earliest;
  const latest = formatDate(estimate.latest);
  return latest === earliest ? earliest : `${earliest} to ${latest}`;
}

export function cardShipped(data: CardShippedData, _ctx: TemplateContext): TemplateContent {
  const rows: Array<readonly [string, string]> = [
    ["Order number", data.orderId],
    ["Shipped on", formatDate(data.shippedAt)],
  ];
  if (data.carrier) rows.push(["Carrier", data.carrier]);
  if (data.trackingNumber) rows.push(["Tracking number", data.trackingNumber]);
  if (data.estimatedDelivery) rows.push(["Estimated delivery", deliveryWindow(data.estimatedDelivery)]);
  if (data.shipTo) rows.push(["Shipping to", data.shipTo.join(", ")]);

  const blocks: EmailBlock[] = [
    heading("Your card is on its way"),
    paragraph(greeting(data.customerName)),
    paragraph("Your card has been printed and handed to the carrier."),
    details(rows),
  ];
  // With no usable link the carrier and tracking number above are what the customer gets.
  if (data.trackingUrl) {
    blocks.push(
      button("Track your package", data.trackingUrl),
      link("Or open the tracking page directly", data.trackingUrl),
    );
  }
  if (data.trackingUrl || data.trackingNumber) {
    blocks.push(note("Tracking can take up to a day to show the first scan."));
  }

  let preheader = "Your card is printed and on its way.";
  if (data.estimatedDelivery) {
    preheader = `Printed and on its way. Estimated delivery ${deliveryWindow(data.estimatedDelivery)}.`;
  } else if (data.trackingUrl) {
    preheader = "Printed and on its way. Your tracking link is inside.";
  }

  return {
    subject: `Your card has shipped (order ${data.orderId})`,
    fallbackSubject: "Your card has shipped",
    kind: ORDER_MESSAGE_KIND,
    preheader,
    blocks,
    reason: `You are receiving this email because order ${data.orderId} shipped.`,
    idempotencyKey: `card_shipped/${data.parcelId}`,
    orderId: data.orderId,
  };
}
