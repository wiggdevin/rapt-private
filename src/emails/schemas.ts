import { z } from "zod";
import { safeHttpsUrl } from "./escape.js";

const text = (max: number) => z.string().trim().min(1).max(max);

/** Absolute https URL with no embedded credentials; output is normalised. */
export const httpsUrl = z
  .string()
  .max(2048)
  .transform((value, ctx) => {
    const safe = safeHttpsUrl(value);
    if (safe === null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must be an absolute https URL without credentials" });
      return z.NEVER;
    }
    return safe;
  });

/** Order ids appear in headers, tags and idempotency keys, so the alphabet is strict. */
export const orderId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "must be 1-64 letters, digits, _ or -");
export const currency = z.string().regex(/^[A-Za-z]{3}$/, "must be a 3-letter ISO 4217 code");
export const isoTimestamp = z.string().datetime({ offset: true });
const minorUnits = z.number().int().nonnegative().max(100_000_000);

export const orderConfirmationSchema = z
  .object({
    orderId,
    customerName: text(120).optional(),
    placedAt: isoTimestamp,
    items: z
      .array(
        z.object({
          description: text(200),
          quantity: z.number().int().positive().max(10_000),
          unitAmountCents: minorUnits,
        }),
      )
      .min(1)
      .max(50),
    shippingCents: minorUnits.optional(),
    taxCents: minorUnits.optional(),
    totalCents: minorUnits,
    currency,
    /** Already-formatted postal address lines. Passed in at send time, never stored here. */
    shipTo: z.array(text(200)).min(1).max(8).optional(),
    orderUrl: httpsUrl.optional(),
  })
  .strict();

export const cardShippedSchema = z
  .object({
    orderId,
    customerName: text(120).optional(),
    shippedAt: isoTimestamp,
    carrier: text(80).optional(),
    trackingNumber: text(80).optional(),
    trackingUrl: httpsUrl,
    estimatedDelivery: z
      .object({ earliest: isoTimestamp, latest: isoTimestamp.optional() })
      .strict()
      .optional(),
    shipTo: z.array(text(200)).min(1).max(8).optional(),
  })
  .strict();

export const giftReceivedSchema = z
  .object({
    recipientName: text(120).optional(),
    senderName: text(120).optional(),
    /** Name of the card design, for example "Our Date Book". */
    cardName: text(120).optional(),
    helpUrl: httpsUrl.optional(),
    /** Used only for the idempotency key and tags; never shown in the email. */
    orderId: orderId.optional(),
  })
  .strict();

const externalCopyStatus = z.enum(["not_applicable", "outstanding", "confirmed"]);

export const deletionReceiptSchema = z
  .object({
    orderId,
    customerName: text(120).optional(),
    receiptId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/),
    status: z.enum(["PROVISIONAL", "FINAL"]),
    issuedAt: isoTimestamp,
    internalPrefixEmptyVerifiedAt: isoTimestamp,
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
  });

export type OrderConfirmationInput = z.input<typeof orderConfirmationSchema>;
export type CardShippedInput = z.input<typeof cardShippedSchema>;
export type GiftReceivedInput = z.input<typeof giftReceivedSchema>;
export type DeletionReceiptInput = z.input<typeof deletionReceiptSchema>;

export type OrderConfirmationData = z.output<typeof orderConfirmationSchema>;
export type CardShippedData = z.output<typeof cardShippedSchema>;
export type GiftReceivedData = z.output<typeof giftReceivedSchema>;
export type DeletionReceiptData = z.output<typeof deletionReceiptSchema>;
