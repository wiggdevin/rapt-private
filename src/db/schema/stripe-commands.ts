import { sql } from "drizzle-orm";
import { bigint, boolean, check, index, integer, jsonb, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import type { CreateCheckoutSessionParams } from "../../stripe/checkout.js";
import type { AccountingCommand, OrderCommand } from "../../stripe/commands.js";
import type { RejectionReason } from "../../stripe/ports.js";
import { codeWord, createdAtColumn, currencyCode, oneOf, stripeId, tstz, updatedAtColumn, usableTimes } from "./columns.js";
import { orders } from "./orders.js";

const accounting = ["record_refund", "record_dispute", "record_refund_total"] as const;

/** Only finished commands. A retry must recover the first review even if the books have changed since. */
export const stripeCommands = pgTable(
  "stripe_commands",
  {
    commandId: text("command_id").primaryKey(),
    kind: text("kind").$type<OrderCommand["kind"]>().notNull(),
    eventId: text("event_id").notNull(),
    review: text("review").$type<RejectionReason>(),
    orderId: text("order_id"),
    stripeCheckoutSessionId: text("stripe_checkout_session_id"),
    stripePaymentIntentId: text("stripe_payment_intent_id"),
    stripeChargeId: text("stripe_charge_id"),
    amountCents: integer("amount_cents"),
    currency: text("currency"),
    createdAt: createdAtColumn(),
  },
  () => [
    check("stripe_commands_kind_check", oneOf("kind", ["mark_paid", "mark_payment_failed", "withdraw_playback", ...accounting])),
    check("stripe_commands_event_check", stripeId("event_id")),
    check("stripe_commands_review_check", codeWord("review")),
    check("stripe_commands_paid_check", sql`num_nonnulls(order_id, stripe_checkout_session_id, stripe_payment_intent_id, stripe_charge_id, amount_cents, currency) = case when kind = 'mark_paid' then 6 else 0 end`),
    check("stripe_commands_payment_check", sql`amount_cents > 0 and ${currencyCode("currency")} and ${stripeId("stripe_checkout_session_id")} and ${stripeId("stripe_payment_intent_id")} and ${stripeId("stripe_charge_id")}`),
  ],
);

/** A report that came before its payment. Its place in this queue is independent of the inbox. */
export const keptStripeCommands = pgTable(
  "kept_stripe_commands",
  {
    eventId: text("event_id").primaryKey(),
    id: bigint("id", { mode: "number" }).generatedAlwaysAsIdentity(),
    stripePaymentIntentId: text("stripe_payment_intent_id"),
    stripeChargeId: text("stripe_charge_id"),
    command: jsonb("command").$type<AccountingCommand>().notNull(),
    createdAt: createdAtColumn(),
  },
  (t) => [
    uniqueIndex("kept_stripe_commands_id_idx").on(t.id),
    index("kept_stripe_commands_intent_idx").on(t.stripePaymentIntentId),
    index("kept_stripe_commands_charge_idx").on(t.stripeChargeId),
    check("kept_stripe_commands_event_check", sql`${stripeId("event_id")} and event_id is not distinct from (command ->> 'eventId') and coalesce(command ->> 'kind', '') in ('record_refund', 'record_dispute', 'record_refund_total')`),
    check("kept_stripe_commands_reference_check", sql`num_nonnulls(stripe_payment_intent_id, stripe_charge_id) > 0 and (stripe_payment_intent_id, stripe_charge_id) is not distinct from (command ->> 'paymentIntentId', command ->> 'chargeId') and ${stripeId("stripe_payment_intent_id")} and ${stripeId("stripe_charge_id")}`),
  ],
);

/** Either save can come first. Once present, each half of the attempt is immutable. */
export const orderCheckouts = pgTable(
  "order_checkouts",
  {
    orderId: text("order_id").primaryKey().references(() => orders.id, { onDelete: "restrict" }),
    request: jsonb("request").$type<CreateCheckoutSessionParams>(),
    sessionId: text("session_id"),
    sessionUrl: text("session_url"),
    expiresAt: tstz("expires_at"),
    livemode: boolean("livemode"),
    amountCents: integer("amount_cents"),
    currency: text("currency"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  () => [
    check("order_checkouts_request_check", sql`request is null or order_id is not distinct from (request ->> 'orderId')`),
    check("order_checkouts_session_check", sql`(request is not null or session_id is not null) and num_nonnulls(session_id, session_url, expires_at, livemode, amount_cents, currency) in (0, 6) and ${stripeId("session_id")} and ${currencyCode("currency")} and ${usableTimes("expires_at")}`),
  ],
);
