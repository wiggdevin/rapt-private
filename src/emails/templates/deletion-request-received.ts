import { details, heading, paragraph } from "../blocks.js";
import type { EmailBlock } from "../blocks.js";
import { formatDateTime } from "../format.js";
import type { DeletionRequestReceivedData } from "../schemas.js";
import { COPY_LABELS, COPY_ORDER, listOf } from "./copy.js";
import type { ExternalCopyKey } from "./copy.js";
import { ORDER_MESSAGE_KIND, greeting } from "./types.js";
import type { TemplateContent, TemplateContext } from "./types.js";

/**
 * Not the receipt's labels: when the request is recorded, nobody may have been
 * asked yet, so an outstanding copy is only "not yet confirmed".
 */
const STATUS_LABELS: Record<DeletionRequestReceivedData["externalCopies"][ExternalCopyKey], string> = {
  confirmed: "Deleted and confirmed",
  outstanding: "Not yet confirmed deleted",
  not_applicable: "No copy was held",
};

/**
 * The request is recorded. It says what has happened to our own storage so far,
 * what is still held elsewhere and that a receipt follows. It never calls the
 * deletion finished: the deletion receipt stays the final word.
 */
export function deletionRequestReceived(
  data: DeletionRequestReceivedData,
  ctx: TemplateContext,
): TemplateContent {
  const verifiedAt = data.internalPrefixEmptyVerifiedAt ? formatDateTime(data.internalPrefixEmptyVerifiedAt) : null;
  const outstanding = COPY_ORDER.filter((key) => data.externalCopies[key] === "outstanding").map(
    (key) => COPY_LABELS[key],
  );

  const blocks: EmailBlock[] = [
    heading("We recorded your deletion request"),
    paragraph(greeting(data.customerName)),
    paragraph("We recorded a request to delete the photos and personalized media for this order."),
    paragraph(
      verifiedAt
        ? `Our storage for this order was verified empty on ${verifiedAt}.`
        : "Deletion has started. We have not yet verified that our storage for this order is empty.",
    ),
  ];
  if (outstanding.length > 0) {
    blocks.push(
      paragraph(
        `Deletion is not yet confirmed for: ${listOf(outstanding)}. Copies outside our storage have to be confirmed separately.`,
      ),
    );
  }

  const rows: Array<readonly [string, string]> = [
    ["Order number", data.orderId],
    ["Request recorded", formatDateTime(data.requestedAt)],
    verifiedAt ? ["Our storage verified empty", verifiedAt] : ["Our storage", "Not yet verified empty"],
  ];
  for (const key of COPY_ORDER) rows.push([COPY_LABELS[key], STATUS_LABELS[data.externalCopies[key]]]);
  blocks.push(details(rows));

  blocks.push(
    paragraph(
      "We will email you a deletion receipt. It is marked provisional while any copy is still unconfirmed, and a final receipt follows once every digital copy listed above is accounted for. The receipt, not this message, is the record of what was deleted.",
    ),
    paragraph(
      "This deletion covers digital files only. Printed cards that were already made or mailed are physical objects and are not part of it.",
    ),
  );

  return {
    subject: `Deletion request received for order ${data.orderId}`,
    fallbackSubject: "Deletion request received",
    preheader: "Your request is recorded. A deletion receipt will follow.",
    blocks,
    reason: `You are receiving this email because a deletion was requested for ${ctx.brandName} order ${data.orderId}.`,
    kind: ORDER_MESSAGE_KIND,
    idempotencyKey: `deletion_request_received/${data.orderId}`,
    orderId: data.orderId,
  };
}
