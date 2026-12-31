import type { DeletionReceiptData } from "../schemas.js";

/** Wording that more than one template uses, so the emails cannot drift apart. */

/** How to open the show from the printed card. */
export const SCAN_STEPS: readonly string[] = [
  "Lay the card flat somewhere with good light.",
  "Open the camera on your phone and point it at the code printed on the card.",
  "Tap the link that appears. It opens in your browser, so there is nothing to install.",
  "Allow camera access when your browser asks.",
  "Hold your phone over the card and watch the show.",
];

export const CODE_IS_KEY =
  "The code on your card is its key. Anyone with a photo of the code can open the show, so share the card, not a picture of the code.";

export type ExternalCopyKey = keyof DeletionReceiptData["externalCopies"];

/** Copies held outside our storage, in the order every deletion email lists them. */
export const COPY_ORDER: readonly ExternalCopyKey[] = ["ai_vendor", "downloaded_print_composite", "print_vendor"];

export const COPY_LABELS: Record<ExternalCopyKey, string> = {
  ai_vendor: "AI image provider",
  downloaded_print_composite: "Downloaded print file",
  print_vendor: "Print partner",
};

export function listOf(labels: readonly string[]): string {
  if (labels.length <= 1) return labels[0] ?? "";
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}
