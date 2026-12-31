import { sql } from "drizzle-orm";
import { bigint, boolean, check, index, integer, jsonb, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import type { ApiVersionIndicator, HandledEvent, InboxLane, StripeFacts } from "../../stripe/events.js";
import type { HoldKind } from "../../stripe/restrictions.js";
import { codeWord, createdAtColumn, HOLD_KINDS, oneOf, stripeId, tstz } from "./columns.js";

/** What `claim` can hand out. The index below serves only a query that says it in the same words. */
export const claimable = sql`status in ('waiting', 'leased')`;

/**
 * The inbox: every event of Stripe that we have acknowledged, once, reduced to ids, amounts and states. What the event
 * says never changes. Only where it is in our work does: lane, status, attempt, due time, note and hold.
 */
export const stripeEvents = pgTable(
  "stripe_events",
  {
    /** Given by the database when the row is inserted, and never used twice. It is the order in which events were stored. */
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    eventId: text("event_id").notNull(),
    type: text("type").notNull(),
    /** When Stripe created the event. */
    occurredAt: tstz("occurred_at").notNull(),
    livemode: boolean("livemode").notNull(),
    apiVersion: text("api_version").$type<ApiVersionIndicator>().notNull(),
    /** `StripeFacts`. Null, like both lanes, for a type that we do not act on. */
    facts: jsonb("facts").$type<StripeFacts>(),
    /** The two ids in the facts, to search by. */
    stripePaymentIntentId: text("stripe_payment_intent_id"),
    stripeChargeId: text("stripe_charge_id"),
    /** The lane it starts in. */
    startLane: text("start_lane").$type<HandledEvent["lane"]>(),
    lane: text("lane").$type<InboxLane>(),
    status: text("status").$type<"waiting" | "leased" | "ignored" | "processed" | "needs_review">().notNull(),
    attempt: integer("attempt").notNull().default(0),
    /** When it can be claimed: at once, after a delay, or when its lease runs out. */
    dueAt: tstz("due_at").notNull().default(sql`clock_timestamp()`),
    /** The reason of a review, or why the last attempt failed. A code, never text. */
    note: text("note"),
    /** Why the card is off, with a review. */
    hold: text("hold").$type<HoldKind>(),
    createdAt: createdAtColumn(),
  },
  (t) => [
    uniqueIndex("stripe_events_event_idx").on(t.eventId),
    index("stripe_events_claim_idx").on(t.lane, t.dueAt, t.id).where(claimable),
    index("stripe_events_intent_idx").on(t.stripePaymentIntentId),
    index("stripe_events_charge_idx").on(t.stripeChargeId),
    check("stripe_events_event_check", sql`"event_id" ~ '^evt_[A-Za-z0-9_]{1,250}$'`),
    check("stripe_events_type_check", sql`type ~ '^[a-z0-9_.]{1,120}$'`),
    check(
      "stripe_events_times_check",
      sql`occurred_at >= '1970-01-01 00:00:01+00' and occurred_at < '10000-01-01 00:00:00+00' and occurred_at = date_trunc('second', occurred_at) and isfinite(due_at)`,
    ),
    check("stripe_events_version_check", oneOf("api_version", ["pinned", "other", "missing"])),
    check("stripe_events_handled_check", sql`num_nonnulls(facts, start_lane, lane) = case status when 'ignored' then 0 else 3 end`),
    check(
      "stripe_events_facts_check",
      sql`jsonb_typeof(facts) = 'object' and coalesce(jsonb_typeof(facts -> 'paymentIntentId'), 'null') in ('string', 'null') and coalesce(jsonb_typeof(facts -> 'chargeId'), 'null') in ('string', 'null') and (stripe_payment_intent_id, stripe_charge_id) is not distinct from (facts ->> 'paymentIntentId', facts ->> 'chargeId') and ${stripeId("stripe_payment_intent_id")} and ${stripeId("stripe_charge_id")}`,
    ),
    check(
      "stripe_events_lane_check",
      sql`${oneOf("start_lane", ["restricting", "standard"])} and (lane = start_lane or (start_lane = 'restricting' and lane = 'accounting'))`,
    ),
    check(
      "stripe_events_kind_lane_check",
      sql`status = 'ignored' or start_lane = 'restricting' or (coalesce(facts ->> 'kind', '') not in ('charge_refunded', 'refund', 'dispute') and type not in ('charge.refunded', 'refund.created', 'refund.updated', 'refund.failed', 'charge.dispute.created', 'charge.dispute.updated', 'charge.dispute.closed'))`,
    ),
    check("stripe_events_status_check", oneOf("status", ["waiting", "leased", "ignored", "processed", "needs_review"])),
    check("stripe_events_attempt_check", sql`case status when 'ignored' then attempt = 0 when 'waiting' then attempt >= 0 else attempt > 0 end`),
    check(
      "stripe_events_result_check",
      sql`${codeWord("note")} and case when status = 'needs_review' then note is not null when status in ('processed', 'ignored') then note is null else true end`,
    ),
    check("stripe_events_hold_check", sql`${oneOf("hold", HOLD_KINDS)} and status = 'needs_review' or hold is null`),
  ],
);
