import { details, heading, note, paragraph } from "../blocks.js";
import type { EmailBlock } from "../blocks.js";
import { formatDateTime, formatMoney } from "../format.js";
import type { DeletionReceiptData } from "../schemas.js";
import { greeting } from "./types.js";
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

/**
 * Refund and deletion receipt. PROVISIONAL means our own storage is verified
 * empty but at least one outside copy is not yet confirmed deleted. FINAL means
 * every copy is accounted for. The wording never claims more than the receipt proves.
 */
export function deletionReceipt(data: DeletionReceiptData, ctx: TemplateContext): TemplateContent {
  const isFinal = data.status === "FINAL";
  const blocks: EmailBlock[] = [
    heading(isFinal ? "Your deletion is complete" : "Your deletion is in progress"),
    paragraph(greeting(data.customerName)),
  ];

  if (data.refund) {
    const amount = formatMoney(data.refund.amountCents, data.refund.currency);
    const to = data.refund.destination ? ` to ${data.refund.destination}` : " to your original payment method";
    blocks.push(
      paragraph(`We refunded ${amount}${to}. Refunds usually take 5 to 10 business days to appear on your statement.`),
    );
  }

  blocks.push(
    paragraph(
      isFinal
        ? "The photos and personalized media for this order have been deleted from our storage, and every outside copy is accounted for below. This is your final receipt."
        : "The photos and personalized media for this order have been deleted from our storage. We are still waiting for at least one outside partner to confirm that its copy is gone. We will send a final receipt when they do.",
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
    note(
      isFinal
        ? "Keep this email as your record. Deleted media cannot be recovered."
        : "Keep this email as your record. Deleted media cannot be recovered. No action is needed from you.",
    ),
  );

  const subjectLead = data.refund ? "Refund and deletion receipt" : "Deletion receipt";
  return {
    subject: `${subjectLead} for order ${data.orderId} (${isFinal ? "final" : "provisional"})`,
    preheader: isFinal
      ? "All copies of your media are accounted for. This is your final receipt."
      : "Your media is deleted from our storage. A final receipt will follow.",
    blocks,
    reason: `You are receiving this email because a deletion was requested for ${ctx.brandName} order ${data.orderId}.`,
    idempotencyKey: `deletion_receipt/${data.receiptId}/${data.status.toLowerCase()}`,
    orderId: data.orderId,
  };
}
