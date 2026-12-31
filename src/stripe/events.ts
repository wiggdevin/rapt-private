import { z } from "zod";
import { STRIPE_API_VERSION } from "./config.js";
import type { PaymentReference } from "./restrictions.js";

/** An amount in the currency's smallest unit (cents for USD). Always a whole number. */
export const MoneySchema = z.object({
  amountMinor: z.number().int().nonnegative().safe(),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
export type Money = z.infer<typeof MoneySchema>;

/** The ids that the `orders` table takes. They are safe in a path, a key and a log line. */
export const OrderIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);

export const StripeIdSchema = z.string().regex(/^[A-Za-z0-9_]{1,255}$/);
const stripeId = StripeIdSchema;
const statusCode = z.string().regex(/^[a-z_]{1,64}$/);
/** How Stripe names a payment or charge: by its id, or as the whole object. */
const namedId = z.union([stripeId, z.object({ id: stripeId }).transform((object) => object.id)]);

const RefundTotalDetails = z.object({
  /** What the charge was for. It has to be the whole payment. */
  charged: MoneySchema,
  /** Total refunded so far on the charge, not the size of the latest refund. */
  refundedTotal: MoneySchema,
  fullyRefunded: z.boolean(),
});
const RefundDetails = z.object({ refundId: stripeId, amount: MoneySchema, status: statusCode.nullable() });
const DisputeDetails = z.object({ disputeId: stripeId, amount: MoneySchema, reason: statusCode });
const reference = { paymentIntentId: stripeId.nullable(), chargeId: stripeId.nullable() };

/**
 * The only parts of an event we keep: ids, amounts and states. The full payload holds the buyer's
 * name, email and address, so it is never stored. All values survive JSON unchanged.
 *
 * Refunds and disputes keep `details: null` when one id of the payment could be read, but not all the
 * rest. That is enough to take the card off. A dispute's status stands apart, because it tells an
 * inquiry from a chargeback even when the rest is unreadable.
 */
export const StripeFactsSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("checkout_session"),
    sessionId: stripeId,
    mode: statusCode,
    /** `complete` once the buyer is through. A page that is still open, or ran out, was not paid on. */
    sessionStatus: statusCode.nullable(),
    paymentStatus: statusCode,
    orderId: OrderIdSchema.nullable(),
    paymentIntentId: stripeId.nullable(),
    amount: MoneySchema.nullable(),
  }),
  z.object({ kind: z.literal("charge_refunded"), ...reference, details: RefundTotalDetails.nullable() }),
  z.object({ kind: z.literal("refund"), ...reference, details: RefundDetails.nullable() }),
  z.object({
    kind: z.literal("dispute"),
    ...reference,
    status: statusCode.nullable(),
    details: DisputeDetails.nullable(),
  }),
]);
export type StripeFacts = z.infer<typeof StripeFactsSchema>;

/**
 * Where an event waits. `restricting` does one thing, take a card off, so nothing else can fill it
 * up. A refund or dispute starts there and moves to `accounting` for its bookkeeping. Payments go
 * to `standard`.
 */
export type InboxLane = "restricting" | "accounting" | "standard";

/** How the event's API version compares with ours. The version text itself is never kept. */
export type ApiVersionIndicator = "pinned" | "other" | "missing";

interface InboxEventBase {
  eventId: string;
  type: string;
  /** When Stripe created the event, in Unix seconds. */
  createdAt: number;
  livemode: boolean;
  apiVersion: ApiVersionIndicator;
}
export interface HandledEvent extends InboxEventBase {
  handled: true;
  /** The lane it starts in. */
  lane: Exclude<InboxLane, "accounting">;
  facts: StripeFacts;
}
/** A type we do not act on. Kept as an id only, so a redelivery is recognised. */
export interface IgnoredEvent extends InboxEventBase {
  handled: false;
}
export type InboxEvent = HandledEvent | IgnoredEvent;

/** A verified event of a type we handle does not have the shape we rely on. */
export class UnexpectedEventShapeError extends Error {
  override readonly name = "UnexpectedEventShapeError";
  constructor(
    readonly eventId: string | null,
    readonly eventType: string | null,
    /** Field paths only, never values. */
    readonly fields: string[],
  ) {
    super(`Unexpected Stripe event shape at: ${fields.join(", ")}`);
  }
}

const StripeObject = z.record(z.string(), z.unknown());

/** The last second of the year 9999. The tables take no later time. */
const LAST_SECOND = 253_402_300_799;

const EnvelopeSchema = z.object({
  id: z.string().regex(/^evt_[A-Za-z0-9_]{1,250}$/),
  type: z.string().regex(/^[a-z0-9_.]{1,120}$/),
  created: z.number().int().positive().max(LAST_SECOND),
  livemode: z.boolean(),
  // Optional by name: Zod 4 refuses a missing key that is only `unknown`.
  api_version: z.unknown().optional(),
  data: z.object({ object: StripeObject }),
});

const amount = MoneySchema.shape.amountMinor;
const currency = z
  .string()
  .regex(/^[a-z]{3}$/)
  .transform((code) => code.toUpperCase());

/** A missing or malformed order id becomes null: the session was not created by our checkout. */
const orderIdFromMetadata = z
  .object({ order_id: OrderIdSchema })
  .nullish()
  .transform((metadata) => metadata?.order_id ?? null)
  .catch(null);

/** All or nothing. A payment event we cannot read in full must not grant anything. */
const CheckoutSessionFacts = z
  .object({
    object: z.literal("checkout.session"),
    id: stripeId,
    mode: statusCode,
    status: statusCode.nullable(),
    payment_status: statusCode,
    payment_intent: namedId.nullable(),
    amount_total: amount.nullable(),
    currency: currency.nullable(),
    metadata: orderIdFromMetadata,
  })
  .transform(
    (session): StripeFacts => ({
      kind: "checkout_session",
      sessionId: session.id,
      mode: session.mode,
      sessionStatus: session.status,
      paymentStatus: session.payment_status,
      orderId: session.metadata,
      paymentIntentId: session.payment_intent,
      amount:
        session.amount_total === null || session.currency === null
          ? null
          : { amountMinor: session.amount_total, currency: session.currency },
    }),
  );

/**
 * Reads which payment a refund or dispute is about, and its details. One readable id is enough to hold
 * the card. Null means that there is no such id. Anything else that is not an id may be the name of
 * another payment, so then the details do not count as read, and a person looks at the event. With no
 * id to go by, the event is only readable if Stripe says that there is none.
 */
function readPayment<Details>(
  object: Record<string, unknown>,
  chargeField: "id" | "charge",
  details: { safeParse(value: unknown): { data?: Details | undefined } },
  ctx: z.RefinementCtx,
): PaymentReference & { details: Details | null } {
  const idIn = (field: string): string | null => namedId.safeParse(object[field]).data ?? null;
  const payment = { paymentIntentId: idIn("payment_intent"), chargeId: idIn(chargeField) };
  const unreadable = ["payment_intent", chargeField].filter((field) => object[field] !== null && idIn(field) === null);
  if (payment.paymentIntentId === null && payment.chargeId === null) {
    for (const field of unreadable) ctx.addIssue({ code: "custom", path: [field], message: "unreadable" });
  }
  const isRead = unreadable.every((field) => object[field] === undefined);
  return { ...payment, details: isRead ? (details.safeParse(object).data ?? null) : null };
}

// An `object` that says it is something else makes the details unreadable. It still holds the card.
const ChargeRefundedDetails = z
  .object({ object: z.literal("charge"), amount, amount_refunded: amount, currency, refunded: z.boolean() })
  .transform((charge) => ({
    charged: { amountMinor: charge.amount, currency: charge.currency },
    refundedTotal: { amountMinor: charge.amount_refunded, currency: charge.currency },
    fullyRefunded: charge.refunded,
  }));
const ChargeRefundedFacts = StripeObject.transform(
  (charge, ctx): StripeFacts => ({
    kind: "charge_refunded",
    ...readPayment(charge, "id", ChargeRefundedDetails, ctx),
  }),
);

const RefundEventDetails = z
  .object({ object: z.literal("refund"), id: stripeId, amount, currency, status: statusCode.nullable() })
  .transform((refund) => ({
    refundId: refund.id,
    amount: { amountMinor: refund.amount, currency: refund.currency },
    status: refund.status,
  }));
const RefundFacts = StripeObject.transform(
  (refund, ctx): StripeFacts => ({
    kind: "refund",
    ...readPayment(refund, "charge", RefundEventDetails, ctx),
  }),
);

const DisputeEventDetails = z
  .object({ object: z.literal("dispute"), id: stripeId, amount, currency, reason: statusCode })
  .transform((dispute) => ({
    disputeId: dispute.id,
    amount: { amountMinor: dispute.amount, currency: dispute.currency },
    reason: dispute.reason,
  }));
const DisputeFacts = StripeObject.transform(
  (dispute, ctx): StripeFacts => ({
    kind: "dispute",
    status: statusCode.safeParse(dispute["status"]).data ?? null,
    ...readPayment(dispute, "charge", DisputeEventDetails, ctx),
  }),
);

interface Handling {
  lane: HandledEvent["lane"];
  kind: StripeFacts["kind"];
  // The four schemas by name: Zod 3 and Zod 4 disagree on the type arguments of a general one.
  facts: typeof CheckoutSessionFacts | typeof ChargeRefundedFacts | typeof RefundFacts | typeof DisputeFacts;
}

const PAYMENT = { lane: "standard", kind: "checkout_session", facts: CheckoutSessionFacts } as const;
const REFUND = { lane: "restricting", kind: "refund", facts: RefundFacts } as const;
const DISPUTE = { lane: "restricting", kind: "dispute", facts: DisputeFacts } as const;

const HANDLED = {
  "checkout.session.completed": PAYMENT,
  "checkout.session.async_payment_succeeded": PAYMENT,
  "checkout.session.async_payment_failed": PAYMENT,
  "charge.refunded": { lane: "restricting", kind: "charge_refunded", facts: ChargeRefundedFacts },
  // The first word of a refund. It can be days before it changes or settles.
  "refund.created": REFUND,
  "refund.updated": REFUND,
  // How Stripe announces a refund that did not go through.
  "refund.failed": REFUND,
  "charge.dispute.created": DISPUTE,
  // Mostly new evidence. But if the event that opened the dispute was lost, this is the first word of it.
  "charge.dispute.updated": DISPUTE,
  "charge.dispute.closed": DISPUTE,
} as const satisfies Record<string, Handling>;

export type HandledEventType = keyof typeof HANDLED;
/** Subscribe the webhook endpoint to exactly these types. */
export const HANDLED_EVENT_TYPES = Object.keys(HANDLED) as HandledEventType[];

const handlingFor = new Map<string, Handling>(Object.entries(HANDLED));

/**
 * Whether a stored event still says one thing: its type, the kind of its facts and its lane belong
 * together. Intake cannot store anything else, but a row can be edited or come from another release.
 */
export function isConsistent({ type, lane, facts }: HandledEvent): boolean {
  const handling = handlingFor.get(type);
  return handling !== undefined && handling.lane === lane && handling.kind === facts.kind;
}

function fieldsOf(error: z.ZodError, prefix = ""): string[] {
  return [...new Set(error.issues.map((issue) => prefix + (issue.path.join(".") || "(root)")))];
}

function indicatorOf(apiVersion: unknown): ApiVersionIndicator {
  if (apiVersion === undefined || apiVersion === null) return "missing";
  return apiVersion === STRIPE_API_VERSION ? "pinned" : "other";
}

/** Reduces a verified event to what the inbox stores. */
export function toInboxEvent(verified: unknown): InboxEvent {
  const envelope = EnvelopeSchema.safeParse(verified);
  if (!envelope.success) throw new UnexpectedEventShapeError(null, null, fieldsOf(envelope.error));
  const { id, type, created, livemode, api_version, data } = envelope.data;
  const base = { eventId: id, type, createdAt: created, livemode, apiVersion: indicatorOf(api_version) };

  const handling = handlingFor.get(type);
  if (!handling) return { ...base, handled: false };
  const facts = handling.facts.safeParse(data.object);
  if (!facts.success) throw new UnexpectedEventShapeError(id, type, fieldsOf(facts.error, "data.object."));
  return { ...base, handled: true, lane: handling.lane, facts: facts.data };
}
