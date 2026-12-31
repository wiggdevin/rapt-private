import { button, details, heading, paragraph } from "../blocks.js";
import type { PlaybackTurnedOffData } from "../schemas.js";
import { ORDER_MESSAGE_KIND, greeting } from "./types.js";
import type { TemplateContent, TemplateContext } from "./types.js";

/**
 * Sent when a dispute or a withdrawal turns a card off. The wording is neutral:
 * it gives no cause, has no field for one, and links only to the help page.
 * A withdrawal can turn off one card of several, so it does not claim them all.
 */
export function playbackTurnedOff(data: PlaybackTurnedOffData, ctx: TemplateContext): TemplateContent {
  return {
    subject: `Playback is turned off for a card from order ${data.orderId}`,
    fallbackSubject: "Playback is turned off for a card",
    preheader: "A card that is turned off does not start the show when scanned.",
    blocks: [
      heading("Playback is turned off"),
      paragraph(greeting(data.customerName)),
      paragraph(
        "Playback is turned off for one or more cards from this order. A card that is turned off does not start the show when scanned.",
      ),
      details([["Order number", data.orderId]]),
      paragraph("If you have a question about this, reply to this email or use the help page."),
      button("Get help", ctx.helpUrl),
    ],
    reason: `You are receiving this email because you placed order ${data.orderId}.`,
    kind: ORDER_MESSAGE_KIND,
    idempotencyKey: `playback_turned_off/${data.orderId}/${data.notificationId}`,
    orderId: data.orderId,
  };
}
