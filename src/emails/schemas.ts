import { z } from "zod/v3";
import { safeHttpsUrl } from "./escape.js";
import {
  MAX_DECODE_PASSES,
  STORE_HOST,
  canonicalize,
  isScanLink,
  namesStoreHost,
  normalise,
  percentDecodeOnce,
  reachesCardPath,
} from "./scan-link.js";

const SCAN_LINK_MESSAGE = "must not contain a card scan link";
const STORE_NAME_MESSAGE = "must not name the store's web address";

/**
 * The start of an encoded word (`=?utf-8?b?...`). A mail client decodes one in a
 * subject or a From name, past every check made here.
 */
export const ENCODED_WORD = /=\?[^\s?]+\?[bq]\?/i;
export const ENCODED_WORD_MESSAGE = "must not contain an encoded mail header word";

/**
 * The rule for free text: it never names the store's hostname. A card link is
 * one way to do that, and gets its own message.
 */
export function refuseStoreAddress(value: string, ctx: z.RefinementCtx): void {
  if (LONE_SURROGATE.test(value)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must be well-formed Unicode" });
  if (ENCODED_WORD.test(value)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: ENCODED_WORD_MESSAGE });
  const cardLink = isScanLink(value);
  if (!cardLink && !namesStoreHost(value)) return;
  ctx.addIssue({ code: z.ZodIssueCode.custom, message: cardLink ? SCAN_LINK_MESSAGE : STORE_NAME_MESSAGE });
}

const CONTROL_CHARACTERS = /[\p{Cc}\u2028\u2029]/u;
/** Half of a surrogate pair. With the `u` flag a whole pair is one code point and does not match. */
const LONE_SURROGATE = /\p{Cs}/u;
/**
 * `www.` with a host name after it: a letter or digit, or dotted labels of any
 * characters ending in a suffix. "Awww." at the end of a word or a sentence is
 * not one.
 */
const WWW_HOST = /www\.(?:[\p{L}\p{N}]|(?:[^\s./]+\.)+\p{L}[\p{L}\p{M}])/u;
/** Bidirectional embedding, override and isolate controls. Ordinary right-to-left text does not need them. */
const BIDI_CONTROLS = /[\u202a-\u202e\u2066-\u2069]/;
/** Characters that draw nothing on their own. */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{White_Space}\p{Cc}\p{Cf}\p{M}\u2800]/gu;

/** Whether anything is left to see once every character that draws nothing is gone. */
export const showsSomething = (value: string): boolean => value.replace(INVISIBLE, "") !== "";

/** One trimmed line of at most `max` units. */
const oneLine = (max: number) =>
  z
    .string()
    // Checked before trimming, which would silently remove a leading or trailing one.
    .refine((value) => !CONTROL_CHARACTERS.test(value), { message: "must be a single line without control characters" })
    .pipe(z.string().trim().min(1).max(max));

/** What anything printed in an email must pass, whoever wrote it. */
const displayable = z
  .string()
  .superRefine(refuseStoreAddress)
  .refine((value) => !BIDI_CONTROLS.test(value), { message: "must not contain bidirectional controls" })
  .refine(showsSomething, { message: "must contain visible characters" });

/**
 * Wording from the send config that is printed in the email and its headers.
 * Unlike customer text it may carry a web address of the operator's own.
 */
export const operatorText = (max: number) => oneLine(max).pipe(displayable);

/**
 * Single-line, customer-controlled text that will be printed in an email.
 * It cannot name the store's address or carry a web address, a forged extra line
 * or reordering controls, and it must show something. Other bare domain names are
 * accepted.
 */
const text = (max: number) =>
  oneLine(max)
    // A stage of its own, so that an over-long value is refused before the costly checks read it.
    .pipe(
      displayable.refine(
        (value) => {
          const canonical = canonicalize(value) ?? "";
          return !canonical.includes("://") && !WWW_HOST.test(canonical);
        },
        { message: "must not contain a web address" },
      ),
    );

/** Hosts that count as "ours" for links back to the site. */
export const RAPT_HOSTS: readonly string[] = ["raptcards.com", "www.raptcards.com"];

/** Carrier hosts a tracking link may use, unless the send config names others. */
export const DEFAULT_TRACKING_HOSTS: readonly string[] = [
  "tools.usps.com",
  "www.ups.com",
  "www.fedex.com",
  "www.dhl.com",
];

/** Currencies the store charges in. USD only at launch; anything else is refused. */
export const SUPPORTED_CURRENCIES = ["USD"] as const;

const MAX_URL_LENGTH = 2048;

const isStoreHost = (hostname: string): boolean => {
  const host = hostname.replace(/\.+$/, "");
  return host === STORE_HOST || host.endsWith(`.${STORE_HOST}`);
};

/** Whether a browser resolving `reference` against `base` lands on a card page of ours. */
function landsOnCardPage(reference: string, base: URL): boolean {
  let target: URL;
  try {
    target = new URL(reference, base);
  } catch {
    return false;
  }
  return isStoreHost(target.hostname) && reachesCardPath(normalise(target.pathname) ?? "");
}

/**
 * Whether a redirect or a router on our own site could turn a path, query value or
 * fragment into a card page. At each depth of percent-encoding it is read as a
 * path from the site root, and resolved against the link as a browser would
 * resolve a redirect. A value with no slash, `?` or `#` is not a path.
 */
function leadsToCardPage(part: string, base: URL): boolean {
  let current = part;
  for (let depth = 0; depth <= MAX_DECODE_PASSES; depth++) {
    const read = normalise(current);
    if (read !== null && /[/\\?#]/.test(read)) {
      if (reachesCardPath(read)) return true;
      // Resolved against the link, and against the site root as a router would.
      if (landsOnCardPage(current, base) || landsOnCardPage(current.replace(/^[\s/\\]+/, ""), new URL("/", base))) {
        return true;
      }
    }
    const next = percentDecodeOnce(current);
    if (next === current) break;
    current = next;
  }
  return false;
}

/**
 * What is wrong with what a link carries, if anything.
 *
 * The raw value, the normalised URL, every query key and value and the fragment
 * go through the card-link detector. Beyond that, no query or fragment may name
 * the store, which covers redirect parameters, and on another host neither may
 * the path. On our own host neither the path nor a query value or fragment may
 * lead to a card page, since a redirect there needs no hostname.
 */
function linkProblem(raw: string, safe: string): string | null {
  const url = new URL(safe);
  const carried = [...url.searchParams.keys(), ...url.searchParams.values(), url.hash.slice(1)];
  const onStore = isStoreHost(url.hostname);
  const cardLink = [raw, safe, ...carried].some(
    (part) => isScanLink(part) || (part.startsWith("/") && isScanLink(`${url.origin}${part}`)),
  );
  // A redirect with no fragment of its own keeps the link's, so `?next=c#...` ends on `/c#...`.
  const inherited = url.hash === "" ? [] : [...url.searchParams.values()].map((value) => `${value}${url.hash}`);
  const redirects = onStore && [url.pathname, ...carried, ...inherited].some((part) => leadsToCardPage(part, url));
  if (cardLink || redirects) return SCAN_LINK_MESSAGE;
  const mustNotName = [url.search, url.hash, ...carried, ...(onStore ? [] : [url.pathname])];
  return mustNotName.some(namesStoreHost) ? STORE_NAME_MESSAGE : null;
}

function checkUrl(value: string, ctx: z.RefinementCtx): string | null {
  const fail = (message: string) => {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    return null;
  };
  const safe = safeHttpsUrl(value);
  if (safe === null) return fail("must be an absolute https URL without credentials");
  // Normalising percent-encodes, so the result is measured too.
  if (safe.length > MAX_URL_LENGTH) return fail("is too long once normalised");
  const problem = linkProblem(value, safe);
  if (problem !== null) return fail(problem);
  return safe;
}

const httpsUrlBase = z.string().max(MAX_URL_LENGTH);

/**
 * An absolute https URL without credentials that carries neither a scan link nor
 * the store's address. Used for carrier tracking; the renderer only shows one
 * whose host is a configured carrier's.
 */
export const externalHttpsUrl = httpsUrlBase.transform((value, ctx) => checkUrl(value, ctx) ?? z.NEVER);

/** An https URL on an allow-listed Rapt host that is not a scan link. Used for every link back to the site. */
export const raptSiteUrl = httpsUrlBase.transform((value, ctx) => {
  const safe = checkUrl(value, ctx);
  if (safe === null) return z.NEVER;
  const url = new URL(safe);
  if (!RAPT_HOSTS.includes(url.hostname.toLowerCase()) || url.port !== "") {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must be on an allow-listed Rapt host" });
    return z.NEVER;
  }
  return safe;
});

/** The paths the "get help" link may open. */
export const HELP_PATHS: readonly string[] = ["/help", "/help/"];

/**
 * The "get help" link from the send config. It takes no query and no fragment:
 * nothing tells a card code apart from any other value, so no parameter is safe.
 */
export const helpPageUrl = raptSiteUrl.transform((safe, ctx) => {
  const { hostname } = new URL(safe);
  if (HELP_PATHS.some((path) => safe === `https://${hostname}${path}`)) return safe;
  ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must be the help page, with no query or fragment" });
  return z.NEVER;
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
  .refine((value) => !Number.isNaN(Date.parse(value)), { message: "must be a real point in time" })
  // Date.parse drops anything past milliseconds, which would make order comparisons lie.
  .refine((value) => !/\.\d{4,}/.test(value), { message: "must not be more precise than milliseconds" });

const notBefore = (later: string, earlier: string): boolean => Date.parse(later) >= Date.parse(earlier);

const positiveMinorUnits = z.number().int().positive().max(100_000_000);

const minorUnits = z
  .number()
  .int()
  .nonnegative()
  .max(100_000_000)
  // Turns -0 into 0, which would otherwise print as "-$0.00".
  .transform((value) => value + 0);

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
    /** Taken off the order. Lines plus shipping plus tax minus this must equal the total. */
    discountCents: minorUnits.optional(),
    totalCents: minorUnits,
    currency,
    /** Already-formatted postal address lines. Passed in at send time, never stored here. */
    shipTo: z.array(text(200)).min(1).max(8).optional(),
    /** Order status page. Must be on a Rapt host and can never be a scan link. */
    orderUrl: raptSiteUrl.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const lines = value.items.reduce((sum, item) => sum + item.quantity * item.unitAmountCents, 0);
    const expected = lines + (value.shippingCents ?? 0) + (value.taxCents ?? 0) - (value.discountCents ?? 0);
    if (expected !== value.totalCents) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["totalCents"],
        message: "must equal lines plus shipping plus tax minus discount",
      });
    }
  });

export const cardShippedSchema = z
  .object({
    orderId,
    /** One mail for each parcel. An order can leave in several. */
    parcelId: opaqueId,
    customerName: text(120).optional(),
    shippedAt: isoTimestamp,
    carrier: text(80).optional(),
    trackingNumber: text(80).optional(),
    /**
     * Carrier tracking page. The renderer leaves the link out of the email unless
     * its host is a configured carrier's.
     */
    trackingUrl: externalHttpsUrl.optional(),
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
  .strict()
  .superRefine((value, ctx) => {
    const window = value.estimatedDelivery;
    if (!window) return;
    const start = Date.parse(window.earliest);
    const shipped = Date.parse(value.shippedAt);
    // An unparseable timestamp already has its own issue.
    if (Number.isNaN(start) || Number.isNaN(shipped)) return;
    // UTC calendar day, which is what the email shows. Numeric, so it holds past year 9999.
    const day = (ms: number) => Math.floor(ms / 86_400_000);
    if (day(start) < day(shipped)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["estimatedDelivery"],
        message: "must not start before shippedAt",
      });
    }
  });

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

const revisionNumber = z.number().int().positive().safe();

const externalCopyStatus = z.enum(["not_applicable", "outstanding", "confirmed"]);

const externalCopies = z
  .object({
    ai_vendor: externalCopyStatus,
    downloaded_print_composite: externalCopyStatus,
    print_vendor: externalCopyStatus,
  })
  .strict();

/** Card brands a refund can name, spelled as the payment provider spells them. */
export const CARD_BRANDS = [
  "amex",
  "cartes_bancaires",
  "diners",
  "discover",
  "eftpos_au",
  "jcb",
  "mastercard",
  "unionpay",
  "visa",
] as const;

const refundDestination = z
  .object({ brand: z.enum(CARD_BRANDS), last4: z.string().regex(/^[0-9]{4}$/) })
  .strict();

const refundDetails = z
  .object({
    amountCents: positiveMinorUnits,
    /** What the order record says was paid. A refund can never be more. */
    paidCents: positiveMinorUnits,
    currency,
    /**
     * The card the money goes back to. Leave it out for any other method or for a
     * brand not listed: the email then says the original payment method.
     */
    destination: refundDestination.optional(),
  })
  .strict()
  .refine((refund) => refund.amountCents <= refund.paidCents, {
    path: ["amountCents"],
    message: "must not be more than paidCents",
  });

/**
 * Accepts a `DeletionReceiptRecord` from the deletion fence as it is, plus the
 * optional `customerName` and `refund` that the caller adds.
 */
export const deletionReceiptSchema = z
  .object({
    orderId,
    customerName: text(120).optional(),
    // Dots are allowed, so it is held to the free-text rule as well.
    receiptId: z
      .string()
      .regex(/^[A-Za-z0-9_.:-]{1,128}$/)
      .pipe(z.string().superRefine(refuseStoreAddress)),
    orderGeneration: z.number().int().positive().safe(),
    status: z.enum(["PROVISIONAL", "FINAL"]),
    issuedAt: isoTimestamp,
    internalPrefixEmptyVerifiedAt: isoTimestamp,
    /** A receipt is only sendable once the upload-grant horizon has elapsed. */
    // Typed as the fence declares it (boolean); only `true` passes at run time.
    horizonSatisfied: z.boolean().pipe(z.literal(true)),
    finalizedAt: isoTimestamp.optional(),
    externalCopies,
    refund: refundDetails.optional(),
    /**
     * Number of this receipt revision, shown in the email when given. With
     * `correctsRevision`, `issuedAt` is when this revision was made, not when the
     * receipt was first issued: on a FINAL one, pass `finalizedAt`.
     */
    revision: revisionNumber.optional(),
    /**
     * Set on every revision that follows a FINAL one because another copy was
     * found: the number of that FINAL revision. It turns the email into a
     * correction, which renders only if the send config allows it.
     */
    correctsRevision: revisionNumber.optional(),
    /**
     * Required with `correctsRevision` and refused without it: when the correction
     * was opened, which is when the superseding PROVISIONAL revision was recorded.
     * The dispatcher takes it from the revision history. Not shown in the email.
     */
    correctionOpenedAt: isoTimestamp.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    // Revision 1 is written when deletion starts, so it can only be PROVISIONAL.
    if (value.status === "FINAL" && value.revision === 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["revision"], message: "revision 1 is always PROVISIONAL" });
    }
    if (value.correctsRevision === undefined) {
      if (value.correctionOpenedAt !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["correctionOpenedAt"],
          message: "must be absent without correctsRevision",
        });
      }
    } else {
      if (value.correctsRevision < 2) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["correctsRevision"],
          message: "must be at least 2, because revision 1 is never FINAL",
        });
      }
      if (value.correctionOpenedAt === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["correctionOpenedAt"],
          message: "required with correctsRevision",
        });
      } else {
        // A correction's own times cannot come from before it was opened. An open
        // correction still carries the earlier verification, so only a new FINAL
        // is held to a new one.
        const fields =
          value.status === "FINAL"
            ? (["issuedAt", "internalPrefixEmptyVerifiedAt", "finalizedAt"] as const)
            : (["issuedAt"] as const);
        for (const field of fields) {
          const time = value[field];
          if (time !== undefined && !notBefore(time, value.correctionOpenedAt)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [field],
              message: "must not be earlier than correctionOpenedAt",
            });
          }
        }
      }
      if (value.revision === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["revision"], message: "required with correctsRevision" });
      } else if (value.correctsRevision >= value.revision) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["correctsRevision"],
          message: "must be lower than revision",
        });
      } else if (value.status === "FINAL" && value.revision - value.correctsRevision < 2) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["correctsRevision"],
          message: "a corrected FINAL follows a PROVISIONAL revision, so it is at least two revisions later",
        });
      }
      // The earlier receipt stated the refund. Repeating it here would read as a second one.
      if (value.refund !== undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["refund"], message: "must be absent on a correction" });
      }
    }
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
    if (value.status === "FINAL" && value.finalizedAt !== undefined && !notBefore(value.finalizedAt, value.issuedAt)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["finalizedAt"],
        message: "must not be earlier than issuedAt",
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

/**
 * Sent for one refund. The amount is shown; how long the bank takes is not
 * promised. Every refund turns playback off, so the email has no switch for that.
 * `refund.amountCents` is this refund alone, unlike the running total the
 * deletion receipt takes.
 */
export const refundIssuedSchema = z
  .object({
    orderId,
    /**
     * Stable id of this one refund. It is part of the idempotency key, so two
     * refunds on one order must use two ids. Never shown in the email.
     */
    refundId: opaqueId,
    customerName: text(120).optional(),
    refund: refundDetails,
  })
  .strict();

/** For an order canceled before anything was printed. */
export const orderCancelledSchema = z
  .object({
    orderId,
    customerName: text(120).optional(),
    /** `not_charged`: no money was taken. `being_returned`: it was, and it is going back. */
    payment: z.enum(["not_charged", "being_returned"]),
  })
  .strict();

export const printDelayedSchema = z
  .object({
    orderId,
    customerName: text(120).optional(),
  })
  .strict();

/** Like the gift email, it takes no URL: the only link is the help page from the send config. */
export const cardDeliveredSchema = z
  .object({
    orderId,
    customerName: text(120).optional(),
    /** When the carrier says it delivered. */
    deliveredAt: isoTimestamp.optional(),
  })
  .strict();

export const deletionRequestReceivedSchema = z
  .object({
    orderId,
    customerName: text(120).optional(),
    requestedAt: isoTimestamp,
    /**
     * Set only once our storage has been checked and found empty. Null or absent
     * until then, as a deletion fence record has it.
     */
    internalPrefixEmptyVerifiedAt: isoTimestamp.nullable().optional(),
    externalCopies,
  })
  .strict()
  .superRefine((value, ctx) => {
    const verified = value.internalPrefixEmptyVerifiedAt;
    if (verified && !notBefore(verified, value.requestedAt)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["internalPrefixEmptyVerifiedAt"],
        message: "must not be earlier than requestedAt",
      });
    }
  });

/** For a card turned off by a dispute or a withdrawal. There is deliberately no field for a reason. */
export const playbackTurnedOffSchema = z
  .object({
    orderId,
    /**
     * Stable id of this one change from playing to off, for example the dispute's
     * id. Not the id of each event or ledger record, of which one dispute makes
     * several. It is part of the idempotency key, so a card turned off again
     * needs a new id. Never shown in the email.
     */
    notificationId: opaqueId,
    customerName: text(120).optional(),
  })
  .strict();

export type OrderConfirmationInput = z.input<typeof orderConfirmationSchema>;
export type RefundIssuedInput = z.input<typeof refundIssuedSchema>;
export type OrderCancelledInput = z.input<typeof orderCancelledSchema>;
export type PrintDelayedInput = z.input<typeof printDelayedSchema>;
export type CardDeliveredInput = z.input<typeof cardDeliveredSchema>;
export type DeletionRequestReceivedInput = z.input<typeof deletionRequestReceivedSchema>;
export type PlaybackTurnedOffInput = z.input<typeof playbackTurnedOffSchema>;
export type CardShippedInput = z.input<typeof cardShippedSchema>;
export type GiftReceivedInput = z.input<typeof giftReceivedSchema>;
/**
 * `horizonSatisfied` must be the literal `true` at compile time as well as at run
 * time. A fence record declares a boolean: convert it with `toDeletionReceiptInput`.
 */
export type DeletionReceiptInput = Omit<z.input<typeof deletionReceiptSchema>, "horizonSatisfied"> & {
  horizonSatisfied: true;
};

export type RefundDestination = z.output<typeof refundDestination>;
export type OrderConfirmationData = z.output<typeof orderConfirmationSchema>;
export type CardShippedData = z.output<typeof cardShippedSchema>;
export type GiftReceivedData = z.output<typeof giftReceivedSchema>;
export type DeletionReceiptData = z.output<typeof deletionReceiptSchema>;
export type RefundIssuedData = z.output<typeof refundIssuedSchema>;
export type OrderCancelledData = z.output<typeof orderCancelledSchema>;
export type PrintDelayedData = z.output<typeof printDelayedSchema>;
export type CardDeliveredData = z.output<typeof cardDeliveredSchema>;
export type DeletionRequestReceivedData = z.output<typeof deletionRequestReceivedSchema>;
export type PlaybackTurnedOffData = z.output<typeof playbackTurnedOffSchema>;
