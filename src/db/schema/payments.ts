import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { createdAtColumn, currencyCode, oneOf, reasonCode, tstz, updatedAtColumn } from "./columns.js";
import { orders } from "./orders.js";

/**
 * Stripe ids and amounts only. No card numbers, names or billing addresses. An order can have two
 * succeeded payments, because a customer can be charged twice and that charge must be refundable.
 */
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
 * Append-only. A payment with a row here never prints or plays again (`rapt_order_block_reason`).
 * Keyed by payment intent and without a foreign key, so a refund or dispute that arrives before its
 * order or payment is still recorded, and found once they exist. Recording a refund that returns the
 * whole payment, or any dispute, adds the row by trigger. Nothing removes it.
 */
export const paymentRestrictions = pgTable(
  "payment_restrictions",
  {
    id: text("id").primaryKey(),
    stripePaymentIntentId: text("stripe_payment_intent_id").notNull(),
    kind: text("kind").notNull(), // refund | dispute
    /** What caused it: the refund, dispute or event id. Makes a redelivery idempotent. */
    providerRef: text("provider_ref").notNull(),
    reasonCode: text("reason_code"),
    recordedAt: tstz("recorded_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("payment_restrictions_source_idx").on(t.stripePaymentIntentId, t.kind, t.providerRef),
    check("payment_restrictions_kind_check", oneOf("kind", ["refund", "dispute"])),
    check("payment_restrictions_ids_check", sql`stripe_payment_intent_id ~ '^[A-Za-z0-9_-]{1,255}$' and provider_ref ~ '^[A-Za-z0-9_-]{1,255}$'`),
    check("payment_restrictions_reason_check", reasonCode("reason_code")),
  ],
);
