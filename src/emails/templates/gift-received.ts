import { button, heading, note, paragraph, steps } from "../blocks.js";
import type { EmailBlock } from "../blocks.js";
import type { GiftReceivedData } from "../schemas.js";
import { greeting } from "./types.js";
import type { TemplateContent, TemplateContext } from "./types.js";

/**
 * Scan instructions for whoever is holding the printed card.
 * The card's code is its key, so this email never contains a code, a scan link
 * or a QR image, and its input has no URL field. The only link is the fixed
 * help page from brand config. The only way in is the physical card.
 */
export function giftReceived(data: GiftReceivedData, ctx: TemplateContext): TemplateContent {
  const card = `${ctx.brandName} card`;
  const named = data.cardName ? `${card}, ${data.cardName}` : card;
  const intro = data.senderName
    ? `${data.senderName} sent you a ${named}. There is a show hidden inside it, and your phone brings it to life.`
    : `Your ${named} has arrived. There is a show hidden inside it, and your phone brings it to life.`;

  const blocks: EmailBlock[] = [
    heading("Your card comes to life"),
    paragraph(greeting(data.recipientName)),
    paragraph(intro),
    steps([
      "Lay the card flat somewhere with good light.",
      "Open the camera on your phone and point it at the code printed on the card.",
      "Tap the link that appears. It opens in your browser, so there is nothing to install.",
      "Allow camera access when your browser asks.",
      "Hold your phone over the card and watch the show.",
    ]),
    note(
      "The code on your card is its key. Anyone with a photo of the code can open the show, so share the card, not a picture of the code.",
    ),
  ];
  if (ctx.helpUrl) blocks.push(button("Get help scanning", ctx.helpUrl));

  return {
    subject: data.senderName ? `${data.senderName} sent you a ${card}` : `How to bring your ${card} to life`,
    fallbackSubject: "How to bring your card to life",
    preheader: "Point your phone camera at the card to start the show.",
    blocks,
    reason: `You are receiving this email because a ${ctx.brandName} card was sent to you.`,
    kind: "This is a one-time message about that card, not marketing.",
    idempotencyKey: `gift_received/${data.notificationId}`,
    orderId: data.orderId,
  };
}
