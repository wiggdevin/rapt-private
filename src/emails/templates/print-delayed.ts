import { details, heading, paragraph } from "../blocks.js";
import type { PrintDelayedData } from "../schemas.js";
import { ORDER_MESSAGE_KIND, greeting } from "./types.js";
import type { TemplateContent, TemplateContext } from "./types.js";

/**
 * The card needs a reprint or a check by hand. No date is given, and there is
 * nothing for the customer to do.
 */
export function printDelayed(data: PrintDelayedData, ctx: TemplateContext): TemplateContent {
  return {
    subject: `Your ${ctx.brandName} order ${data.orderId} is delayed`,
    fallbackSubject: "Your order is delayed",
    preheader: "There is nothing you need to do.",
    blocks: [
      heading("Your card is taking longer"),
      paragraph(greeting(data.customerName)),
      paragraph("Your card needs to be printed again or checked by hand before it can ship."),
      paragraph("You do not need to do anything. We will email you again when your card ships."),
      details([["Order number", data.orderId]]),
    ],
    reason: `You are receiving this email because you placed order ${data.orderId}.`,
    kind: ORDER_MESSAGE_KIND,
    idempotencyKey: `print_delayed/${data.orderId}`,
    orderId: data.orderId,
  };
}
