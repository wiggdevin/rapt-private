import { details, heading, paragraph } from "../blocks.js";
import type { OrderCancelledData } from "../schemas.js";
import { ORDER_MESSAGE_KIND, greeting } from "./types.js";
import type { TemplateContent, TemplateContext } from "./types.js";

const PAYMENT: Record<OrderCancelledData["payment"], { preheader: string; body: string }> = {
  not_charged: {
    preheader: "You were not charged.",
    body: "You were not charged for this order.",
  },
  being_returned: {
    preheader: "Your payment is being returned.",
    body: "We are returning your payment. When it shows on your statement depends on your bank.",
  },
};

/** The order was canceled before anything was printed. */
export function orderCancelled(data: OrderCancelledData, ctx: TemplateContext): TemplateContent {
  const payment = PAYMENT[data.payment];

  return {
    subject: `Your ${ctx.brandName} order ${data.orderId} is canceled`,
    fallbackSubject: "Your order is canceled",
    preheader: payment.preheader,
    blocks: [
      heading("Your order is canceled"),
      paragraph(greeting(data.customerName)),
      paragraph("Your order was canceled before your card was printed."),
      paragraph(payment.body),
      details([["Order number", data.orderId]]),
    ],
    reason: `You are receiving this email because order ${data.orderId} was canceled.`,
    kind: ORDER_MESSAGE_KIND,
    // With the variant, so a payment that arrives late can still be corrected by a second email.
    idempotencyKey: `order_cancelled/${data.orderId}/${data.payment}`,
    orderId: data.orderId,
  };
}
