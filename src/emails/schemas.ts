import { z } from "zod";
import { safeHttpsUrl } from "./escape.js";

const text = (max: number) => z.string().trim().min(1).max(max);

/** Hosts that count as "ours" for links back to the site. */
export const RAPT_HOSTS: readonly string[] = ["raptcards.com", "www.raptcards.com"];

/** Currencies the store charges in. Anything else is refused rather than guessed at. */
export const SUPPORTED_CURRENCIES = ["USD", "CAD", "GBP", "EUR", "AUD"] as const;

const SCAN_PATH = /^\/+(c|e)(\/|$)/i;
const SCAN_LINK_ANYWHERE = /raptcards\.com(:\d+)?\/+(c|e)(\/|\?|#|$)/i;

function decodeFully(value: string): string {
  let current = value;
  for (let i = 0; i < 3; i++) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return current;
    }
    if (next === current) break;
    current = next;
  }
  return current;
}

function isRaptHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "raptcards.com" || host.endsWith(".raptcards.com");
}

/**
 * True when the URL is, or carries inside it, a card scan link
 * (`raptcards.com/c/...` or `/e/...`). A card's code is its key, so a scan
 * link must never be put into an email, directly or inside a redirect.
 */
export function isScanLink(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (isRaptHost(url.hostname) && SCAN_PATH.test(decodeFully(url.pathname))) return true;
  return SCAN_LINK_ANYWHERE.test(decodeFully(url.href));
}

const httpsUrlBase = z.string().max(2048);

/** Any absolute https URL without credentials, as long as it is not a scan link. Used for carrier tracking. */
export const externalHttpsUrl = httpsUrlBase.transform((value, ctx) => {
  const safe = safeHttpsUrl(value);
  if (safe === null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must be an absolute https URL without credentials" });
    return z.NEVER;
  }
  if (isScanLink(safe)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must not be a card scan link" });
    return z.NEVER;
  }
  return safe;
});

/** An https URL on an allow-listed Rapt host that is not a scan link. Used for every link back to the site. */
export const raptSiteUrl = httpsUrlBase.transform((value, ctx) => {
  const safe = safeHttpsUrl(value);
  if (safe === null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must be an absolute https URL without credentials" });
    return z.NEVER;
  }
  const url = new URL(safe);
  if (!RAPT_HOSTS.includes(url.hostname.toLowerCase()) || url.port !== "") {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must be on an allow-listed Rapt host" });
    return z.NEVER;
  }
  if (isScanLink(safe)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must not be a card scan link" });
    return z.NEVER;
  }
  return safe;
});

/** Ids appear in tags and idempotency keys, so the alphabet is strict. */
const opaqueId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "must be 1-64 letters, digits, _ or -");
export const orderId = opaqueId;

export const currency = z
  .string()
  .max(3)
  .transform((value) => value.toUpperCase())
  .pipe(z.enum(SUPPORTED_CURRENCIES));

/** ISO 8601 with an offset, and it must also be a real instant (so `+24:00` is refused). */
export const isoTimestamp = z
  .string()
  .max(40)
  .datetime({ offset: true })
  .refine((value) => !Number.isNaN(Date.parse(value)), { message: "must be a real point in time" });

const notBefore = (later: string, earlier: string): boolean => Date.parse(later) >= Date.parse(earlier);

const minorUnits = z.number().int().nonnegative().max(100_000_000);

export const orderConfirmationSchema = z
  .object({
    orderId,
    customerName: text(120).optional(),
    placedAt: isoTimestamp,
    items: z
      .array(
        z
          .object({
            description: text(200),
            quantity: z.number().int().positive().max(10_000),
            unitAmountCents: minorUnits,
          })
          .strict(),
      )
      .min(1)
      .max(50),
    shippingCents: minorUnits.optional(),
    taxCents: minorUnits.optional(),
    totalCents: minorUnits,
    currency,
    /** Already-formatted postal address lines. Passed in at send time, never stored here. */
    shipTo: z.array(text(200)).min(1).max(8).optional(),
    /** Order status page. Must be on a Rapt host and can never be a scan link. */
    orderUrl: raptSiteUrl.optional(),
  })
  .strict();

export const cardShippedSchema = z
  .object({
    orderId,
    customerName: text(120).optional(),
    shippedAt: isoTimestamp,
    carrier: text(80).optional(),
    trackingNumber: text(80).optional(),
    /** Carrier tracking page. Any https host, but never a scan link. */
    trackingUrl: externalHttpsUrl,
    estimatedDelivery: z
      .object({ earliest: isoTimestamp, latest: isoTimestamp.optional() })
      .strict()
      .refine((value) => value.latest === undefined || notBefore(value.latest, value.earliest), {
        path: ["latest"],
        message: "must not be earlier than earliest",
      })
      .optional(),
    shipTo: z.array(text(200)).min(1).max(8).optional(),
  })
  .strict();

/**
 * The gift email takes no URL at all. Its only link is the fixed help page
 * from brand config, so no caller can pass a scan link into it.
 */
export const giftReceivedSchema = z
  .object({
    /**
     * Stable opaque id for this one gift notification (one per recipient per card).
     * It is the idempotency key, so two gifts on one order must use two ids.
     * It must not be, or contain, the card's code.
     */
    notificationId: opaqueId,
    recipientName: text(120).optional(),
    senderName: text(120).optional(),
    /** Name of the card design, for example "Our Date Book". */
    cardName: text(120).optional(),
    /** Used only for a provider tag; never shown in the email. */
    orderId: orderId.optional(),
  })
  .strict();

const externalCopyStatus = z.enum(["not_applicable", "outstanding", "confirmed"]);

/**
 * Accepts a `DeletionReceiptRecord` from the deletion fence as it is, plus the
 * optional `customerName` and `refund` that the caller adds.
 */
export const deletionReceiptSchema = z
  .object({
    orderId,
    customerName: text(120).optional(),
    receiptId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/),
    orderGeneration: z.number().int().positive(),
    status: z.enum(["PROVISIONAL", "FINAL"]),
    issuedAt: isoTimestamp,
    internalPrefixEmptyVerifiedAt: isoTimestamp,
    /** A receipt is only sendable once the upload-grant horizon has elapsed. */
    horizonSatisfied: z.literal(true),
    finalizedAt: isoTimestamp.optional(),
    externalCopies: z
      .object({
        ai_vendor: externalCopyStatus,
        downloaded_print_composite: externalCopyStatus,
        print_vendor: externalCopyStatus,
      })
      .strict(),
    refund: z
      .object({
        amountCents: minorUnits,
        currency,
        /** How the refund reaches the customer, for example "Visa ending 4242". */
        destination: text(80).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const outstanding = Object.values(value.externalCopies).includes("outstanding");
    if (value.status === "FINAL" && outstanding) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["status"],
        message: "a FINAL receipt cannot have an outstanding external copy",
      });
    }
    if (value.status === "FINAL" && value.finalizedAt === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["finalizedAt"], message: "required when status is FINAL" });
    }
    if (value.status === "PROVISIONAL" && !outstanding) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["status"],
        message: "a PROVISIONAL receipt must have at least one outstanding external copy",
      });
    }
    if (value.status === "PROVISIONAL" && value.finalizedAt !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["finalizedAt"],
        message: "must be absent when status is PROVISIONAL",
      });
    }
    if (value.finalizedAt !== undefined && !notBefore(value.finalizedAt, value.internalPrefixEmptyVerifiedAt)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["finalizedAt"],
        message: "must not be earlier than internalPrefixEmptyVerifiedAt",
      });
    }
    if (!notBefore(value.issuedAt, value.internalPrefixEmptyVerifiedAt)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["issuedAt"],
        message: "must not be earlier than internalPrefixEmptyVerifiedAt",
      });
    }
  });

export type OrderConfirmationInput = z.input<typeof orderConfirmationSchema>;
export type CardShippedInput = z.input<typeof cardShippedSchema>;
export type GiftReceivedInput = z.input<typeof giftReceivedSchema>;
export type DeletionReceiptInput = z.input<typeof deletionReceiptSchema>;

export type OrderConfirmationData = z.output<typeof orderConfirmationSchema>;
export type CardShippedData = z.output<typeof cardShippedSchema>;
export type GiftReceivedData = z.output<typeof giftReceivedSchema>;
export type DeletionReceiptData = z.output<typeof deletionReceiptSchema>;
