import { details, heading, paragraph } from "../blocks.js";
import { formatMoney } from "../format.js";
import type { RefundIssuedData } from "../schemas.js";
import { ORDER_MESSAGE_KIND, greeting } from "./types.js";
import type { TemplateContent, TemplateContext } from "./types.js";

/**
 * A refund is on its way, and playback is off: every refund turns it off, a
 * partial one too. No number of days is given for the bank.
 */
export function refundIssued(data: RefundIssuedData, _ctx: TemplateContext): TemplateContent {
  const amount = formatMoney(data.refund.amountCents, data.refund.currency);
  const to = data.refund.destination ? ` to ${data.refund.destination}` : " to your original payment method";

  return {
    subject: `Your refund for order ${data.orderId} is on its way`,
    fallbackSubject: "Your refund is on its way",
    preheader: `We issued a refund of ${amount}. Playback for this order is turned off.`,
    blocks: [
      heading("Your refund is on its way"),
      paragraph(greeting(data.customerName)),
      paragraph(`We issued a refund of ${amount}${to}. When it shows on your statement depends on your bank.`),
      details([
        ["Order number", data.orderId],
        ["Refund amount", amount],
      ]),
      paragraph(
        "Playback for this order is now turned off, so scanning a printed card from it no longer starts the show. Every refund turns playback off, including a partial one.",
      ),
    ],
    reason: `You are receiving this email because a refund was issued for order ${data.orderId}.`,
    kind: ORDER_MESSAGE_KIND,
    idempotencyKey: `refund_issued/${data.orderId}/${data.refundId}`,
    orderId: data.orderId,
  };
}
