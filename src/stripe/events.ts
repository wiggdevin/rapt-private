import { z } from "zod";

/** An amount in the currency's smallest unit (cents for USD). Always a whole number. */
export const MoneySchema = z.object({
  amountMinor: z.number().int().nonnegative().safe(),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
export type Money = z.infer<typeof MoneySchema>;

/** Same alphabet the database allows, so an id is safe in a path, a key and a log line. */
export const OrderIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

const stripeId = z.string().regex(/^[A-Za-z0-9_]{1,255}$/);
const paymentIntentId = stripeId.nullable();
const statusCode = z.string().regex(/^[a-z_]{1,64}$/);

/**
 * The only parts of an event we keep: ids, amounts and states. The full payload holds the buyer's
 * name, email and address, so it is never stored. All values survive JSON unchanged.
 */
export const StripeFactsSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("checkout_session"),
    sessionId: stripeId,
    mode: statusCode,
    paymentStatus: statusCode,
    orderId: OrderIdSchema.nullable(),
    paymentIntentId,
    amount: MoneySchema.nullable(),
  }),
  z.object({
    kind: z.literal("charge_refunded"),
    chargeId: stripeId,
    paymentIntentId,
    /** Total refunded so far on the charge, not the size of the latest refund. */
    refundedTotal: MoneySchema,
    fullyRefunded: z.boolean(),
  }),
  z.object({
    kind: z.literal("refund"),
    refundId: stripeId,
    paymentIntentId,
    amount: MoneySchema,
    status: statusCode,
  }),
  z.object({
    kind: z.literal("dispute"),
    disputeId: stripeId,
    paymentIntentId,
    amount: MoneySchema,
    status: statusCode,
    reason: statusCode,
  }),
]);
export type StripeFacts = z.infer<typeof StripeFactsSchema>;

/**
 * `restricting` events can only take playback away. They are claimed before everything else and
 * never wait for a `standard` one.
 */
export type InboxLane = "restricting" | "standard";

interface InboxEventBase {
  eventId: string;
  type: string;
  /** When Stripe created the event, in Unix seconds. */
  createdAt: number;
  livemode: boolean;
  apiVersion: string | null;
}
export interface HandledEvent extends InboxEventBase {
  handled: true;
  lane: InboxLane;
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

const EnvelopeSchema = z.object({
  id: z.string().regex(/^evt_[A-Za-z0-9_]{1,250}$/),
  type: z.string().regex(/^[a-z0-9_.]{1,120}$/),
  created: z.number().int().positive().safe(),
  livemode: z.boolean(),
  api_version: z.string().max(64).nullish(),
  data: z.object({ object: z.record(z.unknown()) }),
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

const CheckoutSessionFacts = z
  .object({
    id: stripeId,
    mode: statusCode,
    payment_status: statusCode,
    payment_intent: paymentIntentId,
    amount_total: amount.nullable(),
    currency: currency.nullable(),
    metadata: orderIdFromMetadata,
  })
  .transform(
    (session): StripeFacts => ({
      kind: "checkout_session",
      sessionId: session.id,
      mode: session.mode,
      paymentStatus: session.payment_status,
      orderId: session.metadata,
      paymentIntentId: session.payment_intent,
      amount:
        session.amount_total === null || session.currency === null
          ? null
          : { amountMinor: session.amount_total, currency: session.currency },
    }),
  );

const ChargeRefundedFacts = z
  .object({
    id: stripeId,
    payment_intent: paymentIntentId,
    amount_refunded: amount,
    currency,
    refunded: z.boolean(),
  })
  .transform(
    (charge): StripeFacts => ({
      kind: "charge_refunded",
      chargeId: charge.id,
      paymentIntentId: charge.payment_intent,
      refundedTotal: { amountMinor: charge.amount_refunded, currency: charge.currency },
      fullyRefunded: charge.refunded,
    }),
  );

const RefundFacts = z
  .object({
    id: stripeId,
    payment_intent: paymentIntentId,
    amount,
    currency,
    status: statusCode.nullable(),
  })
  .transform(
    (refund): StripeFacts => ({
      kind: "refund",
      refundId: refund.id,
      paymentIntentId: refund.payment_intent,
      amount: { amountMinor: refund.amount, currency: refund.currency },
      status: refund.status ?? "pending",
    }),
  );

const DisputeFacts = z
  .object({
    id: stripeId,
    payment_intent: paymentIntentId,
    amount,
    currency,
    status: statusCode,
    reason: statusCode,
  })
  .transform(
    (dispute): StripeFacts => ({
      kind: "dispute",
      disputeId: dispute.id,
      paymentIntentId: dispute.payment_intent,
      amount: { amountMinor: dispute.amount, currency: dispute.currency },
      status: dispute.status,
      reason: dispute.reason,
    }),
  );

interface Handling {
  lane: InboxLane;
  facts: z.ZodType<StripeFacts, z.ZodTypeDef, unknown>;
}

const HANDLED = {
  "checkout.session.completed": { lane: "standard", facts: CheckoutSessionFacts },
  "checkout.session.async_payment_succeeded": { lane: "standard", facts: CheckoutSessionFacts },
  "checkout.session.async_payment_failed": { lane: "standard", facts: CheckoutSessionFacts },
  "charge.refunded": { lane: "restricting", facts: ChargeRefundedFacts },
  "refund.updated": { lane: "restricting", facts: RefundFacts },
  // How Stripe announces a refund that did not go through.
  "refund.failed": { lane: "restricting", facts: RefundFacts },
  "charge.dispute.created": { lane: "restricting", facts: DisputeFacts },
  "charge.dispute.closed": { lane: "restricting", facts: DisputeFacts },
} as const satisfies Record<string, Handling>;

export type HandledEventType = keyof typeof HANDLED;
/** Subscribe the webhook endpoint to exactly these types. */
export const HANDLED_EVENT_TYPES = Object.keys(HANDLED) as HandledEventType[];

const handlingFor = new Map<string, Handling>(Object.entries(HANDLED));

function fieldsOf(error: z.ZodError, prefix = ""): string[] {
  return [...new Set(error.issues.map((issue) => prefix + (issue.path.join(".") || "(root)")))];
}

/** Reduces a verified event to what the inbox stores. */
export function toInboxEvent(verified: unknown): InboxEvent {
  const envelope = EnvelopeSchema.safeParse(verified);
  if (!envelope.success) throw new UnexpectedEventShapeError(null, null, fieldsOf(envelope.error));
  const { id, type, created, livemode, api_version, data } = envelope.data;
  const base = { eventId: id, type, createdAt: created, livemode, apiVersion: api_version ?? null };

  const handling = handlingFor.get(type);
  if (!handling) return { ...base, handled: false };
  const facts = handling.facts.safeParse(data.object);
  if (!facts.success) throw new UnexpectedEventShapeError(id, type, fieldsOf(facts.error, "data.object."));
  return { ...base, handled: true, lane: handling.lane, facts: facts.data };
}
