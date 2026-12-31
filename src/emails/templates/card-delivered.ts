import { button, details, heading, note, paragraph, steps } from "../blocks.js";
import { formatDate } from "../format.js";
import type { CardDeliveredData } from "../schemas.js";
import { CODE_IS_KEY, SCAN_STEPS } from "./copy.js";
import { ORDER_MESSAGE_KIND, greeting } from "./types.js";
import type { TemplateContent, TemplateContext } from "./types.js";

/**
 * The carrier reports delivery. Like the gift email, it carries no card link and
 * no code, and its input has no URL field: the only link is the help page.
 * A gift order can be mailed straight to someone else, so the wording does not
 * assume the reader holds the package.
 */
export function cardDelivered(data: CardDeliveredData, ctx: TemplateContext): TemplateContent {
  const rows: Array<readonly [string, string]> = [["Order number", data.orderId]];
  if (data.deliveredAt) rows.push(["Delivered on", formatDate(data.deliveredAt)]);

  return {
    subject: `The carrier reports delivery of your ${ctx.brandName} order ${data.orderId}`,
    fallbackSubject: "The carrier reports delivery",
    preheader: "How to scan the card and start the show.",
    blocks: [
      heading("The carrier reports delivery"),
      paragraph(greeting(data.customerName)),
      paragraph("The carrier reports that your order was delivered. Here is how to bring the card to life."),
      details(rows),
      steps(SCAN_STEPS),
      note(CODE_IS_KEY),
      button("Get help scanning", ctx.helpUrl),
      note("If the package has not arrived, reply to this email."),
    ],
    reason: `You are receiving this email because order ${data.orderId} was reported delivered.`,
    kind: ORDER_MESSAGE_KIND,
    idempotencyKey: `card_delivered/${data.orderId}`,
    orderId: data.orderId,
  };
}
