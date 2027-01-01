import { details, heading, note, paragraph } from "../blocks.js";
import type { EmailBlock } from "../blocks.js";
import { formatDateTime, formatMoney } from "../format.js";
import type { DeletionReceiptData } from "../schemas.js";
import { COPY_LABELS, COPY_ORDER, listOf, refundTarget } from "./copy.js";
import type { ExternalCopyKey } from "./copy.js";
import { ORDER_MESSAGE_KIND, greeting } from "./types.js";
import type { TemplateContent, TemplateContext } from "./types.js";

/** An outstanding copy may be one that nobody has been asked about yet, so this says no more than that. */
const STATUS_LABELS: Record<DeletionReceiptData["externalCopies"][ExternalCopyKey], string> = {
  confirmed: "Deleted and confirmed",
  outstanding: "Not yet confirmed deleted",
  not_applicable: "No copy was held",
};

/**
 * Refund and deletion receipt. PROVISIONAL means our own storage is verified
 * empty but at least one digital copy held elsewhere is not yet confirmed
 * deleted. FINAL means every digital copy in the table is accounted for.
 *
 * The wording claims only what the receipt proves: it covers digital files,
 * never printed cards, and it names outstanding copies from the table rather
 * than guessing who holds them.
 *
 * A FINAL revision is never edited. When another copy is found after one, later
 * revisions carry `correctsRevision` and say that they replace it.
 */
export function deletionReceipt(data: DeletionReceiptData, ctx: TemplateContext): TemplateContent {
  const isFinal = data.status === "FINAL";
  const corrects = data.correctsRevision;
  const isCorrection = corrects !== undefined;
  const title = isFinal ? "Your digital files are deleted" : "Your deletion is in progress";
  const blocks: EmailBlock[] = [
    heading(isCorrection ? "Correction to your deletion receipt" : title),
    paragraph(greeting(data.customerName)),
  ];

  if (isCorrection) {
    blocks.push(
      paragraph(
        `This replaces the final receipt issued earlier for this order (revision ${corrects}). After that receipt, we learned of a copy that it did not account for.`,
      ),
    );
  }

  if (data.refund) {
    const amount = formatMoney(data.refund.amountCents, data.refund.currency);
    blocks.push(
      paragraph(`We refunded ${amount} to ${refundTarget(data.refund.destination)}. Refunds usually take 5 to 10 business days to appear on your statement.`),
    );
  }

  const outstanding = COPY_ORDER.filter((key) => data.externalCopies[key] === "outstanding").map(
    (key) => COPY_LABELS[key],
  );
  const finalName = isCorrection ? "corrected final receipt" : "final receipt";
  blocks.push(
    paragraph(
      isFinal
        ? `The photos and personalized media for this order have been deleted from our storage, and every digital copy listed below is accounted for. This is your ${finalName}.`
        : `The photos and personalized media for this order have been deleted from our storage. Deletion is not yet confirmed for: ${listOf(outstanding)}. We will send a ${finalName} once every digital copy listed below is confirmed.`,
    ),
  );

  const rows: Array<readonly [string, string]> = [
    ["Order number", data.orderId],
    ["Receipt number", data.receiptId],
  ];
  if (data.revision !== undefined) rows.push(["Receipt revision", String(data.revision)]);
  if (isCorrection) rows.push(["Replaces final revision", String(corrects)]);
  rows.push(
    ["Receipt status", isFinal ? "Final" : "Provisional"],
    ["Our storage verified empty", formatDateTime(data.internalPrefixEmptyVerifiedAt)],
  );
  for (const key of COPY_ORDER) rows.push([COPY_LABELS[key], STATUS_LABELS[data.externalCopies[key]]]);
  rows.push([isCorrection ? "Revision issued" : "Receipt issued", formatDateTime(data.issuedAt)]);
  if (isFinal && data.finalizedAt) rows.push(["Finalized", formatDateTime(data.finalizedAt)]);
  blocks.push(details(rows));

  blocks.push(
    paragraph(
      "This receipt covers digital files only. Printed cards that were already made or mailed are physical objects and are not part of this deletion.",
    ),
  );
  const verifiedAt = formatDateTime(data.internalPrefixEmptyVerifiedAt);
  const verified = `Keep this email as your record. Our storage was verified empty on ${verifiedAt}`;
  // A correction that is still open has a copy outside our storage, so it does not say the media is beyond restoring.
  const record = isCorrection && !isFinal ? `${verified}.` : `${verified}, and we cannot restore the media.`;
  blocks.push(note(isFinal ? record : `${record} No action is needed from you.`));

  const receiptLead = data.refund ? "Refund and deletion receipt" : "Deletion receipt";
  const subjectLead = isCorrection ? "Corrected deletion receipt" : receiptLead;
  const suffix = isFinal ? "final" : "provisional";
  const preheader = isFinal
    ? "Every digital copy listed in this receipt is accounted for. This is your final receipt."
    : "Your media is deleted from our storage. A final receipt will follow.";
  const correctedPreheader = isFinal
    ? "This replaces an earlier final receipt. Every digital copy it lists is accounted for."
    : "This replaces an earlier final receipt. A corrected final receipt will follow.";
  // One email per status for each correction, and never the key of the receipt it replaces. An open receipt that was
  // overtaken before its email left gives way to a later revision, and the provider must not take the two for one.
  const revisionKey = !isFinal && data.revision !== undefined ? `/r${data.revision}` : "";
  const keyEnd = isCorrection ? `/corrects-${corrects}` : revisionKey;
  return {
    subject: `${subjectLead} for order ${data.orderId} (${suffix})`,
    fallbackSubject: `${subjectLead} (${suffix})`,
    preheader: isCorrection ? correctedPreheader : preheader,
    blocks,
    reason: `You are receiving this email because the media of your ${ctx.brandName} order ${data.orderId} was deleted.`,
    kind: ORDER_MESSAGE_KIND,
    idempotencyKey: `deletion_receipt/${data.receiptId}/${data.status.toLowerCase()}${keyEnd}`,
    orderId: data.orderId,
  };
}
