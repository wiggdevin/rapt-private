import { details, heading, note, paragraph } from "../blocks.js";
import type { EmailBlock } from "../blocks.js";
import { formatDateTime, formatMoney } from "../format.js";
import type { DeletionReceiptData } from "../schemas.js";
import { ORDER_MESSAGE_KIND, greeting } from "./types.js";
import type { TemplateContent, TemplateContext } from "./types.js";

type ExternalCopyKey = keyof DeletionReceiptData["externalCopies"];

const COPY_LABELS: Record<ExternalCopyKey, string> = {
  ai_vendor: "AI image provider",
  downloaded_print_composite: "Downloaded print file",
  print_vendor: "Print partner",
};

const STATUS_LABELS: Record<DeletionReceiptData["externalCopies"][ExternalCopyKey], string> = {
  confirmed: "Deleted and confirmed",
  outstanding: "Deletion requested, awaiting confirmation",
  not_applicable: "No copy was held",
};

const COPY_ORDER: readonly ExternalCopyKey[] = ["ai_vendor", "downloaded_print_composite", "print_vendor"];

function listOf(labels: readonly string[]): string {
  if (labels.length <= 1) return labels[0] ?? "";
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}

/**
 * Refund and deletion receipt. PROVISIONAL means our own storage is verified
 * empty but at least one digital copy held elsewhere is not yet confirmed
 * deleted. FINAL means every digital copy in the table is accounted for.
 *
 * The wording claims only what the receipt proves: it covers digital files,
 * never printed cards, and it names outstanding copies from the table rather
 * than guessing who holds them.
 */
export function deletionReceipt(data: DeletionReceiptData, ctx: TemplateContext): TemplateContent {
  const isFinal = data.status === "FINAL";
  const blocks: EmailBlock[] = [
    heading(isFinal ? "Your digital files are deleted" : "Your deletion is in progress"),
    paragraph(greeting(data.customerName)),
  ];

  if (data.refund) {
    const amount = formatMoney(data.refund.amountCents, data.refund.currency);
    const to = data.refund.destination ? ` to ${data.refund.destination}` : " to your original payment method";
    blocks.push(
      paragraph(`We refunded ${amount}${to}. Refunds usually take 5 to 10 business days to appear on your statement.`),
    );
  }

  const outstanding = COPY_ORDER.filter((key) => data.externalCopies[key] === "outstanding").map(
    (key) => COPY_LABELS[key],
  );
  blocks.push(
    paragraph(
      isFinal
        ? "The photos and personalized media for this order have been deleted from our storage, and every digital copy listed below is accounted for. This is your final receipt."
        : `The photos and personalized media for this order have been deleted from our storage. Deletion is not yet confirmed for: ${listOf(outstanding)}. We will send a final receipt once every digital copy listed below is confirmed.`,
    ),
  );

  const rows: Array<readonly [string, string]> = [
    ["Order number", data.orderId],
    ["Receipt number", data.receiptId],
    ["Receipt status", isFinal ? "Final" : "Provisional"],
    ["Our storage verified empty", formatDateTime(data.internalPrefixEmptyVerifiedAt)],
  ];
  for (const key of COPY_ORDER) rows.push([COPY_LABELS[key], STATUS_LABELS[data.externalCopies[key]]]);
  rows.push(["Receipt issued", formatDateTime(data.issuedAt)]);
  if (isFinal && data.finalizedAt) rows.push(["Finalized", formatDateTime(data.finalizedAt)]);
  blocks.push(details(rows));

  blocks.push(
    paragraph(
      "This receipt covers digital files only. Printed cards that were already made or mailed are physical objects and are not part of this deletion.",
    ),
  );
  blocks.push(
    note(
      isFinal
        ? "Keep this email as your record. We keep no backup of personalized media, so we cannot restore it."
        : "Keep this email as your record. We keep no backup of personalized media, so we cannot restore it. No action is needed from you.",
    ),
  );

  const subjectLead = data.refund ? "Refund and deletion receipt" : "Deletion receipt";
  const suffix = isFinal ? "final" : "provisional";
  return {
    subject: `${subjectLead} for order ${data.orderId} (${suffix})`,
    fallbackSubject: `${subjectLead} (${suffix})`,
    preheader: isFinal
      ? "Every digital copy of your media is accounted for. This is your final receipt."
      : "Your media is deleted from our storage. A final receipt will follow.",
    blocks,
    reason: `You are receiving this email because a deletion was requested for ${ctx.brandName} order ${data.orderId}.`,
    kind: ORDER_MESSAGE_KIND,
    idempotencyKey: `deletion_receipt/${data.receiptId}/${data.status.toLowerCase()}`,
    orderId: data.orderId,
  };
}
