/** Generators for valid input to each template, with every optional field sometimes present. */
import { CARD_BRANDS, HELP_PATHS } from "../../../src/emails/index.js";
import type {
  CardDeliveredInput,
  CardShippedInput,
  DeletionReceiptInput,
  DeletionRequestReceivedInput,
  EmailSendConfig,
  GiftReceivedInput,
  OrderCancelledInput,
  OrderConfirmationInput,
  PlaybackTurnedOffInput,
  PrintDelayedInput,
  RefundIssuedInput,
} from "../../../src/emails/index.js";
import type { Source } from "./harness.js";

/**
 * Pieces of customer text: markup, entities, separators the text body also uses,
 * other scripts, emoji and uneven spacing. None can spell a web address or a
 * card link, so every string built from them is valid input.
 */
const PIECES = [
  "a",
  "Sam",
  "Lee",
  "9",
  " ",
  "  ",
  "\u00a0",
  ": ",
  ". ",
  ", ",
  "-",
  "--",
  "1. ",
  " \u00d7 2",
  "$",
  "&",
  "&amp;",
  "&lt;",
  "&#39;",
  "<",
  ">",
  "<b>",
  "</p>",
  "<a href=x>",
  '"',
  "'",
  "`",
  "=",
  "/",
  "\\",
  "?",
  "#",
  "%",
  "@",
  "example.com",
  "\u00e9",
  "\u00df",
  "\u4e2d",
  "\u05d0\u05d1",
  "\u0627\u0644",
  "e\u0301",
  "\u{1f381}",
  "\u{1f469}\u200d\u{1f467}",
] as const;

/** Now and then, a value repeated until it nearly fills its field. */
const stretched = (s: Source, value: string, gap: string, max: number): string =>
  s.rarely(8) ? `${value}${gap}`.repeat(Math.floor(max / (value.length + gap.length))).trim() || value : value;

/** A valid free-text value of at most `max` UTF-16 units. */
export function text(s: Source, max: number): string {
  let out = "";
  for (const piece of s.list(1, 14, () => s.pick(PIECES))) {
    if (out.length + piece.length <= max) out += piece;
  }
  out = out.trim();
  // Combining marks and joiners alone are refused as invisible.
  return stretched(s, /[\p{L}\p{N}\p{P}\p{S}]/u.test(out) ? out : "a", " ", max);
}

const ID_CHARS = [..."abcXYZ0189_-"];
export const opaqueId = (s: Source): string => stretched(s, s.string(ID_CHARS, 1, 64) || "a", "", 64);

/** An instant written with the given offset from UTC. */
export function timestamp(ms: number, offsetMinutes: number): string {
  const shifted = new Date(ms + offsetMinutes * 60_000).toISOString().slice(0, -1);
  if (offsetMinutes === 0) return `${shifted}Z`;
  const sign = offsetMinutes < 0 ? "-" : "+";
  const absolute = Math.abs(offsetMinutes);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${shifted}${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
}

const offset = (s: Source): number => s.pick([0, 0, -480, 330, 840, -720]);
const instant = (s: Source): number => Date.UTC(2000, 0, 1) + s.int(2_000_000) * 1_700_000 + s.int(999);
const when = (s: Source, ms: number): string => timestamp(ms, offset(s));
const DAY = 86_400_000;

const URL_PIECES = ["a", "7", "-", ".", "/", "%20", "&", "=", "?", '"', "<", ">", "'", " ", "\u00e9", "\u4e2d"] as const;

const TRACKING_HOSTS = ["tracking.example.com", "post.example", "192.0.2.7"] as const;
/** Hosts the generated config does not list, so a link to one is left out. */
const UNLISTED_HOSTS = ["vendor.example.net", "wwwapps.ups.com"] as const;

/** An https URL off the card paths. Raw characters a URL must encode are left for the renderer to deal with. */
export const trackingUrl = (s: Source): string =>
  `https://${s.pick([...TRACKING_HOSTS, ...TRACKING_HOSTS, ...UNLISTED_HOSTS])}/t/${s.string(URL_PIECES, 0, 10)}`;

export const siteUrl = (s: Source): string =>
  `https://${s.pick(["raptcards.com", "www.raptcards.com"])}/${s.pick(["", "help", "orders/1", "support"])}` +
  s.pick(["", "?ref=mail", "?a=1&b=2", "#top", "?q=%22x%22"]);

/** The help link: the help page on one of our hosts, and nothing after it. */
export const helpUrl = (s: Source): string =>
  `https://${s.pick(["raptcards.com", "www.raptcards.com"])}${s.pick(HELP_PATHS)}`;

const destination = (s: Source) => ({
  brand: s.pick(CARD_BRANDS),
  last4: Array.from({ length: 4 }, () => s.int(9)).join(""),
});

export function config(s: Source): EmailSendConfig {
  return {
    fromAddress: `${s.pick(["orders", "hello", "no-reply"])}@send.raptcards.com`,
    replyTo: s.pick(["help@example.com", "a.b+c@example.org", "o'brien@example.net"]),
    helpUrl: helpUrl(s),
    trackingHosts: TRACKING_HOSTS,
    ...(s.bool() ? { brandName: text(s, 60) } : {}),
    ...(s.bool() ? { siteUrl: siteUrl(s) } : {}),
    ...(s.bool() ? { footerLine: text(s, 200) } : {}),
  };
}

export function orderConfirmation(s: Source): OrderConfirmationInput {
  // Five lines at most, each at most 10,000,000, so the total stays under the cap.
  const items = s.list(1, 5, () => {
    const quantity = s.pick([1, 1, 2, 7, 100]);
    return { description: text(s, 200), quantity, unitAmountCents: s.int(Math.floor(10_000_000 / quantity)) };
  });
  const shippingCents = s.optional(() => s.pick([0, 499, s.int(1_000_000)]));
  const taxCents = s.optional(() => s.pick([0, 215, s.int(1_000_000)]));
  const gross =
    items.reduce((sum, item) => sum + item.quantity * item.unitAmountCents, 0) + (shippingCents ?? 0) + (taxCents ?? 0);
  const discountCents = s.optional(() => s.pick([0, Math.min(gross, 500), s.int(gross)]));
  return {
    orderId: opaqueId(s),
    customerName: s.optional(() => text(s, 120)),
    placedAt: when(s, instant(s)),
    items,
    shippingCents,
    taxCents,
    discountCents,
    totalCents: gross - (discountCents ?? 0),
    currency: s.pick(["USD", "usd"]),
    shipTo: s.optional(() => s.list(1, 8, () => text(s, 200))),
    orderUrl: s.optional(() => siteUrl(s)),
  };
}

export function cardShipped(s: Source): CardShippedInput {
  const shipped = instant(s);
  return {
    orderId: opaqueId(s),
    parcelId: opaqueId(s),
    customerName: s.optional(() => text(s, 120)),
    shippedAt: when(s, shipped),
    carrier: s.optional(() => text(s, 80)),
    trackingNumber: s.optional(() => text(s, 80)),
    trackingUrl: s.optional(() => trackingUrl(s)),
    estimatedDelivery: s.optional(() => {
      const earliest = shipped + s.int(10) * DAY;
      const latest = s.optional(() => when(s, earliest + s.int(10) * DAY));
      return { earliest: when(s, earliest), ...(latest ? { latest } : {}) };
    }),
    shipTo: s.optional(() => s.list(1, 8, () => text(s, 200))),
  };
}

export function giftReceived(s: Source): GiftReceivedInput {
  return {
    notificationId: opaqueId(s),
    recipientName: s.optional(() => text(s, 120)),
    senderName: s.optional(() => text(s, 120)),
    cardName: s.optional(() => text(s, 120)),
    orderId: s.optional(() => opaqueId(s)),
  };
}

const COPY = ["confirmed", "not_applicable", "outstanding"] as const;

export function deletionReceipt(s: Source): DeletionReceiptInput {
  const externalCopies = {
    ai_vendor: s.pick(COPY),
    downloaded_print_composite: s.pick(COPY),
    print_vendor: s.pick(COPY),
  };
  const final = !Object.values(externalCopies).includes("outstanding");
  const verified = instant(s);
  const issued = verified + s.int(5) * 60_000;
  const paidCents = 1 + s.int(99_999_999);
  return {
    orderId: opaqueId(s),
    customerName: s.optional(() => text(s, 120)),
    receiptId: s.string([..."aZ09_.:-"], 1, 128) || "r",
    orderGeneration: 1 + s.int(1000),
    status: final ? "FINAL" : "PROVISIONAL",
    issuedAt: when(s, issued),
    internalPrefixEmptyVerifiedAt: when(s, verified),
    horizonSatisfied: true,
    ...(final ? { finalizedAt: when(s, issued + s.int(1000) * 60_000) } : {}),
    externalCopies,
    refund: s.optional(() => ({
      amountCents: s.pick([paidCents, 1, 1 + s.int(paidCents - 1)]),
      paidCents,
      currency: s.pick(["USD", "usd"]),
      destination: s.optional(() => destination(s)),
    })),
    // Revision 1 is always PROVISIONAL.
    revision: s.optional(() => (final ? 2 : 1) + s.int(1000)),
  };
}

/** A receipt that replaces an earlier FINAL one. It carries no refund. */
export function correctedDeletionReceipt(s: Source): DeletionReceiptInput {
  const { refund: _refund, revision: _revision, ...data } = deletionReceipt(s);
  const correctsRevision = 2 + s.int(1000);
  // A new FINAL has a PROVISIONAL revision between it and the one it corrects.
  const final = data.status === "FINAL";
  const verified = Date.parse(data.internalPrefixEmptyVerifiedAt);
  // A new FINAL is verified after the correction opened. An open one is opened
  // after the earlier verification and no later than it is issued.
  const opened = final
    ? verified - s.int(1000) * 60_000
    : verified + s.int((Date.parse(data.issuedAt) - verified) / 60_000) * 60_000;
  return {
    ...data,
    revision: correctsRevision + (final ? 2 : 1) + s.int(1000),
    correctsRevision,
    correctionOpenedAt: when(s, opened),
  };
}

export function refundIssued(s: Source): RefundIssuedInput {
  const paidCents = 1 + s.int(99_999_999);
  return {
    orderId: opaqueId(s),
    refundId: opaqueId(s),
    customerName: s.optional(() => text(s, 120)),
    refund: {
      amountCents: s.pick([paidCents, 1, 1 + s.int(paidCents - 1)]),
      paidCents,
      currency: s.pick(["USD", "usd"]),
      destination: s.optional(() => destination(s)),
    },
  };
}

export function orderCancelled(s: Source): OrderCancelledInput {
  return {
    orderId: opaqueId(s),
    customerName: s.optional(() => text(s, 120)),
    payment: s.pick(["not_charged", "being_returned"]),
  };
}

export function printDelayed(s: Source): PrintDelayedInput {
  return { orderId: opaqueId(s), customerName: s.optional(() => text(s, 120)) };
}

export function cardDelivered(s: Source): CardDeliveredInput {
  return {
    orderId: opaqueId(s),
    customerName: s.optional(() => text(s, 120)),
    deliveredAt: s.optional(() => when(s, instant(s))),
  };
}

export function deletionRequestReceived(s: Source): DeletionRequestReceivedInput {
  const requested = instant(s);
  return {
    orderId: opaqueId(s),
    customerName: s.optional(() => text(s, 120)),
    requestedAt: when(s, requested),
    internalPrefixEmptyVerifiedAt: s.pick([undefined, null, when(s, requested + s.int(1000) * 60_000)]),
    externalCopies: {
      ai_vendor: s.pick(COPY),
      downloaded_print_composite: s.pick(COPY),
      print_vendor: s.pick(COPY),
    },
  };
}

export function playbackTurnedOff(s: Source): PlaybackTurnedOffInput {
  return { orderId: opaqueId(s), notificationId: opaqueId(s), customerName: s.optional(() => text(s, 120)) };
}
