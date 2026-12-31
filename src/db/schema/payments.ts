import { sql } from "drizzle-orm";
import { bigint, boolean, check, index, integer, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { createdAtColumn, currencyCode, oneOf, stripeId, tstz, updatedAtColumn, usableTimes } from "./columns.js";
import { orders } from "./orders.js";

/** How Stripe names the payment that something is about. It can leave out either id, but not both. */
const paymentReference = () => ({
  stripePaymentIntentId: text("stripe_payment_intent_id"),
  stripeChargeId: text("stripe_charge_id"),
});
const namesPayment = sql`num_nonnulls(stripe_payment_intent_id, stripe_charge_id) > 0 and ${stripeId("stripe_payment_intent_id")} and ${stripeId("stripe_charge_id")}`;

/** `Money` holds every safe whole number, and Stripe decides what it reports, so an integer is too small. */
const cents = (name: string) => bigint(name, { mode: "number" }).notNull();
/** Stripe adds statuses and reasons, so the shape is checked and not the word. */
const code = (column: string) => sql.raw(`"${column}" ~ '^[a-z_]{1,64}$'`);

/**
 * The one payment that counts for an order. Storing it is what makes the order `paid`. It has the checkout session,
 * the amount and the currency of the order, and nothing in it ever changes.
 */
export const payments = pgTable(
  "payments",
  {
    orderId: text("order_id")
      .primaryKey()
      .references(() => orders.id, { onDelete: "restrict" }),
    stripeCheckoutSessionId: text("stripe_checkout_session_id").notNull(),
    stripePaymentIntentId: text("stripe_payment_intent_id").notNull(),
    stripeChargeId: text("stripe_charge_id").notNull(),
    amountCents: integer("amount_cents").notNull(),
    currency: text("currency").notNull(),
    createdAt: createdAtColumn(),
  },
  (t) => [
    uniqueIndex("payments_intent_idx").on(t.stripePaymentIntentId),
    uniqueIndex("payments_charge_idx").on(t.stripeChargeId),
    check("payments_reference_check", namesPayment),
  ],
);

const HOLDS = ["refund", "inquiry", "dispute"];

/**
 * Takes the card of a payment off from the moment the event is stored until its permanent restriction is in. Like the
 * permanent one it refers to no order and no payment, because it can come before both, and it waits for neither.
 */
export const pendingRestrictions = pgTable(
  "pending_restrictions",
  {
    eventId: text("event_id").primaryKey(),
    ...paymentReference(),
    hold: text("hold").notNull(),
    createdAt: createdAtColumn(),
  },
  (t) => [
    index("pending_restrictions_intent_idx").on(t.stripePaymentIntentId),
    index("pending_restrictions_charge_idx").on(t.stripeChargeId),
    check("pending_restrictions_event_check", stripeId("event_id")),
    check("pending_restrictions_reference_check", namesPayment),
    check("pending_restrictions_hold_check", oneOf("hold", HOLDS)),
  ],
);

/** Takes the card of a payment off for good. The event id is the only key that a writer can run into. */
export const paymentRestrictions = pgTable(
  "payment_restrictions",
  {
    /** Given by the database. */
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    /** Null for a refund that we ask for ourselves: Stripe has sent no event for it yet. */
    eventId: text("event_id"),
    ...paymentReference(),
    hold: text("hold").notNull(),
    createdAt: createdAtColumn(),
  },
  (t) => [
    uniqueIndex("payment_restrictions_event_idx").on(t.eventId),
    index("payment_restrictions_intent_idx").on(t.stripePaymentIntentId),
    index("payment_restrictions_charge_idx").on(t.stripeChargeId),
    check("payment_restrictions_event_check", stripeId("event_id")),
    check("payment_restrictions_reference_check", namesPayment),
    check("payment_restrictions_hold_check", oneOf("hold", HOLDS)),
  ],
);

/**
 * Each refund as Stripe last reported it, also when its payment is not known or it does not fit. Whose it is follows
 * from the two ids whenever somebody asks, so a refund that comes first needs no second step.
 */
export const refunds = pgTable(
  "refunds",
  {
    stripeRefundId: text("stripe_refund_id").primaryKey(),
    ...paymentReference(),
    amountCents: cents("amount_cents"),
    currency: text("currency").notNull(),
    status: text("status").notNull(),
    /** When Stripe created the event that the status comes from. */
    occurredAt: tstz("occurred_at").notNull(),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    index("refunds_intent_idx").on(t.stripePaymentIntentId),
    index("refunds_charge_idx").on(t.stripeChargeId),
    check("refunds_id_check", stripeId("stripe_refund_id")),
    check("refunds_reference_check", namesPayment),
    check("refunds_amount_check", sql`amount_cents >= 0`),
    check("refunds_currency_check", currencyCode("currency")),
    check("refunds_status_check", code("status")),
    check("refunds_times_check", usableTimes("occurred_at")),
  ],
);

/** Each dispute as Stripe last reported it. It can be for another amount or in another currency than the payment. */
export const disputes = pgTable(
  "disputes",
  {
    stripeDisputeId: text("stripe_dispute_id").primaryKey(),
    ...paymentReference(),
    amountCents: cents("amount_cents"),
    currency: text("currency").notNull(),
    status: text("status").notNull(),
    reason: text("reason").notNull(),
    /** When Stripe created the event that the status comes from. */
    occurredAt: tstz("occurred_at").notNull(),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    index("disputes_intent_idx").on(t.stripePaymentIntentId),
    index("disputes_charge_idx").on(t.stripeChargeId),
    check("disputes_id_check", stripeId("stripe_dispute_id")),
    check("disputes_reference_check", namesPayment),
    check("disputes_amount_check", sql`amount_cents >= 0`),
    check("disputes_currency_check", currencyCode("currency")),
    check("disputes_codes_check", sql`${code("status")} and ${code("reason")}`),
    check("disputes_times_check", usableTimes("occurred_at")),
  ],
);

/**
 * What Stripe said was refunded of a charge so far, once for each event. The highest one counts, so a total only grows.
 * It counts the same money as `refunds` and is never added to it.
 */
export const refundTotals = pgTable(
  "refund_totals",
  {
    eventId: text("event_id").primaryKey(),
    ...paymentReference(),
    chargedCents: cents("charged_cents"),
    refundedCents: cents("refunded_cents"),
    currency: text("currency").notNull(),
    fullyRefunded: boolean("fully_refunded").notNull(),
    createdAt: createdAtColumn(),
  },
  (t) => [
    index("refund_totals_intent_idx").on(t.stripePaymentIntentId),
    index("refund_totals_charge_idx").on(t.stripeChargeId),
    check("refund_totals_event_check", stripeId("event_id")),
    check("refund_totals_reference_check", namesPayment),
    check("refund_totals_amount_check", sql`least(charged_cents, refunded_cents) >= 0`),
    check("refund_totals_currency_check", currencyCode("currency")),
  ],
);
