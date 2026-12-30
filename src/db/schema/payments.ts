import { sql } from "drizzle-orm";
import { boolean, check, index, integer, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { createdAtColumn, currencyCode, oneOf, reasonCode, tstz, updatedAtColumn } from "./columns.js";
import { orders } from "./orders.js";

/** Stripe ids and amounts only. No card numbers, names or billing addresses. */
export const payments = pgTable(
  "payments",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id),
    stripePaymentIntentId: text("stripe_payment_intent_id").notNull(),
    stripeChargeId: text("stripe_charge_id"),
    amountCents: integer("amount_cents").notNull(),
    currency: text("currency").notNull().default("USD"),
    status: text("status").notNull(), // pending | succeeded | failed | canceled
    failureCode: text("failure_code"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    uniqueIndex("payments_intent_idx").on(t.stripePaymentIntentId),
    uniqueIndex("payments_charge_idx").on(t.stripeChargeId),
    index("payments_order_idx").on(t.orderId),
    /** An order is paid at most once. */
    uniqueIndex("payments_one_success_per_order_idx").on(t.orderId).where(sql`status = 'succeeded'`),
    check("payments_status_check", oneOf("status", ["pending", "succeeded", "failed", "canceled"])),
    check("payments_amount_check", sql`amount_cents >= 0`),
    check("payments_currency_check", currencyCode("currency")),
    check("payments_failure_code_check", reasonCode("failure_code")),
  ],
);

/** Pending and succeeded refunds together can never exceed the payment (trigger). */
export const refunds = pgTable(
  "refunds",
  {
    id: text("id").primaryKey(),
    paymentId: text("payment_id")
      .notNull()
      .references(() => payments.id),
    /** Null between our request and Stripe's reply. */
    stripeRefundId: text("stripe_refund_id"),
    idempotencyKey: text("idempotency_key").notNull(),
    amountCents: integer("amount_cents").notNull(),
    status: text("status").notNull().default("pending"), // pending | requires_action | succeeded | failed | canceled
    reasonCode: text("reason_code"),
    requestedBy: text("requested_by"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    uniqueIndex("refunds_stripe_refund_idx").on(t.stripeRefundId),
    uniqueIndex("refunds_idempotency_idx").on(t.idempotencyKey),
    index("refunds_payment_idx").on(t.paymentId),
    check("refunds_status_check", oneOf("status", ["pending", "requires_action", "succeeded", "failed", "canceled"])),
    check("refunds_amount_check", sql`amount_cents > 0`),
    check("refunds_stripe_id_check", sql`status <> 'succeeded' or stripe_refund_id is not null`),
    check("refunds_reason_check", reasonCode("reason_code")),
  ],
);

export const disputes = pgTable(
  "disputes",
  {
    id: text("id").primaryKey(),
    paymentId: text("payment_id")
      .notNull()
      .references(() => payments.id),
    stripeDisputeId: text("stripe_dispute_id").notNull(),
    amountCents: integer("amount_cents").notNull(),
    status: text("status").notNull(),
    reasonCode: text("reason_code"),
    evidenceDueAt: tstz("evidence_due_at"),
    closedAt: tstz("closed_at"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    uniqueIndex("disputes_stripe_dispute_idx").on(t.stripeDisputeId),
    index("disputes_payment_idx").on(t.paymentId),
    index("disputes_open_idx").on(t.evidenceDueAt).where(sql`closed_at is null`),
    check(
      "disputes_status_check",
      oneOf("status", [
        "warning_needs_response",
        "warning_under_review",
        "warning_closed",
        "needs_response",
        "under_review",
        "won",
        "lost",
        "prevented",
      ]),
    ),
    check("disputes_amount_check", sql`amount_cents >= 0`),
    check("disputes_reason_check", reasonCode("reason_code")),
  ],
);

/**
 * Exactly-once webhook handling. The row is inserted in the same transaction as the event's
 * effects (`runStripeEventOnce`), so a row exists if and only if the effects committed. The
 * payload is not stored: it holds customer data and Stripe keeps it.
 */
export const stripeEvents = pgTable(
  "stripe_events",
  {
    eventId: text("event_id").primaryKey(),
    type: text("type").notNull(),
    objectId: text("object_id"),
    livemode: boolean("livemode").notNull(),
    outcome: text("outcome").notNull().default("processed"), // processed | ignored
    stripeCreatedAt: tstz("stripe_created_at").notNull(),
    processedAt: tstz("processed_at").notNull().defaultNow(),
  },
  (t) => [
    index("stripe_events_object_idx").on(t.objectId),
    index("stripe_events_processed_idx").on(t.processedAt),
    check("stripe_events_id_check", sql`event_id ~ '^evt_[A-Za-z0-9_]{1,250}$'`),
    check("stripe_events_outcome_check", oneOf("outcome", ["processed", "ignored"])),
  ],
);
