import { button, details, heading, note, paragraph } from "../blocks.js";
import type { EmailBlock } from "../blocks.js";
import { formatDate, formatMoney } from "../format.js";
import type { OrderConfirmationData } from "../schemas.js";
import { ORDER_MESSAGE_KIND, greeting } from "./types.js";
import type { TemplateContent, TemplateContext } from "./types.js";

export function orderConfirmation(data: OrderConfirmationData, ctx: TemplateContext): TemplateContent {
  const money = (cents: number) => formatMoney(cents, data.currency);

  const rows: Array<readonly [string, string]> = [
    ["Order number", data.orderId],
    ["Order date", formatDate(data.placedAt)],
  ];
  for (const item of data.items) {
    const label = item.quantity > 1 ? `${item.description} × ${item.quantity}` : item.description;
    rows.push([label, money(item.unitAmountCents * item.quantity)]);
  }
  if (data.shippingCents !== undefined) rows.push(["Shipping", money(data.shippingCents)]);
  if (data.taxCents !== undefined) rows.push(["Tax", money(data.taxCents)]);
  if (data.discountCents) rows.push(["Discount", `-${money(data.discountCents)}`]);
  rows.push(["Total paid", money(data.totalCents)]);

  const blocks: EmailBlock[] = [
    heading("Thanks for your order"),
    paragraph(greeting(data.customerName)),
    paragraph(
      `We received your order and your payment of ${money(data.totalCents)}. We are getting your card ready for print now.`,
    ),
    details(rows),
  ];
  if (data.shipTo) blocks.push(details([["Shipping to", data.shipTo.join(", ")]]));
  blocks.push(paragraph("We will email you again as soon as your card ships, and tracking details will follow."));
  if (data.orderUrl) blocks.push(button("View your order", data.orderUrl));
  blocks.push(note("Keep your order number handy if you need to contact us about this order."));

  return {
    subject: `Your ${ctx.brandName} order ${data.orderId} is confirmed`,
    fallbackSubject: "Your order is confirmed",
    kind: ORDER_MESSAGE_KIND,
    preheader: `We received your payment of ${money(data.totalCents)} and are preparing your card.`,
    blocks,
    reason: `You are receiving this email because you placed order ${data.orderId}.`,
    idempotencyKey: `order_confirmation/${data.orderId}`,
    orderId: data.orderId,
  };
}
