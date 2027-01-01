import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, jsonb, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { EMAIL_TEMPLATE_NAMES, type EmailTemplateName } from "../../emails/render.js";
import { createdAtColumn, hex64, oneOf, opaqueId, reasonCode, tstz, updatedAtColumn, usableTimes } from "./columns.js";
import { deletionReceiptRevisions } from "./deletion.js";
import { customers, orderItems, orders } from "./orders.js";

const STATES = ["pending", "sending", "sent", "failed", "suppressed", "canceled"] as const;
const EVENTS = ["delivered", "delayed", "bounced", "complained", "failed", "suppressed"] as const;
const REASONS = ["hard_bounce", "complaint", "unsubscribed", "manual"] as const;

/** One delivery per event. Render from typed references at dispatch. Only live rows hold an address. */
export const emailOutbox = pgTable(
  "email_outbox",
  {
    id: text("id").primaryKey(),
    templateName: text("template_name").$type<EmailTemplateName>().notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    orderId: text("order_id").references(() => orders.id),
    orderGeneration: integer("order_generation"),
    orderItemId: text("order_item_id"),
    customerId: text("customer_id").references(() => customers.id),
    deletionReceiptId: text("deletion_receipt_id"),
    deletionReceiptRevision: integer("deletion_receipt_revision"),
    recipientEmail: text("recipient_email"),
    recipientEmailHmac: text("recipient_email_hmac"),
    templateRefs: jsonb("template_refs").$type<Record<string, string | number | boolean>>().notNull().default({}),
    status: text("status", { enum: STATES }).notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: tstz("next_attempt_at").notNull().defaultNow(),
    leaseToken: text("lease_token"),
    leaseExpiresAt: tstz("lease_expires_at"),
    uncertainSinceAt: tstz("uncertain_since_at"),
    providerMessageId: text("provider_message_id"),
    lastErrorCode: text("last_error_code"),
    sentAt: tstz("sent_at"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    uniqueIndex("email_outbox_idempotency_idx").on(t.idempotencyKey),
    uniqueIndex("email_outbox_provider_idx").on(t.providerMessageId),
    index("email_outbox_order_idx").on(t.orderId, t.deletionReceiptRevision),
    index("email_outbox_item_idx").on(t.orderItemId),
    index("email_outbox_customer_idx").on(t.customerId),
    index("email_outbox_hmac_idx").on(t.recipientEmailHmac).where(sql`recipient_email_hmac is not null`),
    index("email_outbox_queue_idx").on(t.nextAttemptAt).where(sql`status = 'pending'`),
    index("email_outbox_lease_idx").on(t.leaseExpiresAt).where(sql`status = 'sending'`),
    foreignKey({
      name: "email_outbox_item_fk",
      columns: [t.orderItemId, t.orderId],
      foreignColumns: [orderItems.id, orderItems.orderId],
    }),
    foreignKey({
      name: "email_outbox_receipt_fk",
      columns: [t.orderId, t.deletionReceiptRevision],
      foreignColumns: [deletionReceiptRevisions.orderId, deletionReceiptRevisions.revision],
    }),
    check("email_outbox_ids_check", sql`${opaqueId("id")} and ${opaqueId("lease_token")} and ${opaqueId("provider_message_id")}`),
    check("email_outbox_key_check", sql`length(idempotency_key) <= 256 and idempotency_key ~ '^[A-Za-z0-9_./:-]+$'`),
    check("email_outbox_template_check", oneOf("template_name", EMAIL_TEMPLATE_NAMES)),
    check("email_outbox_generation_check", sql`(order_id is null) = (order_generation is null) and order_id is not null`),
    check(
      "email_outbox_receipt_check",
      sql`num_nonnulls(deletion_receipt_id, deletion_receipt_revision) = case when template_name = 'deletion_receipt' then 2 else 0 end`,
    ),
    check(
      "email_outbox_recipient_check",
      sql`num_nonnulls(recipient_email, recipient_email_hmac) = case when status in ('pending', 'sending') then 2 else 0 end`,
    ),
    check("email_outbox_address_check", sql`length(recipient_email) <= 254 and recipient_email = lower(recipient_email) and recipient_email ~ '^[^@[:space:]]+@[^@[:space:]]+$'`),
    check("email_outbox_hmac_check", hex64("recipient_email_hmac")),
    check(
      "email_outbox_refs_check",
      sql`jsonb_typeof(template_refs) = 'object' and position('@' in template_refs::text) = 0 and length(template_refs::text) <= 2000 and (status <> 'canceled' or template_refs = '{}')`,
    ),
    check("email_outbox_status_check", oneOf("status", STATES)),
    check("email_outbox_attempts_check", sql`attempts >= 0`),
    check("email_outbox_lease_check", sql`num_nonnulls(lease_token, lease_expires_at) = case when status = 'sending' then 2 else 0 end`),
    check("email_outbox_sent_check", sql`num_nonnulls(sent_at, provider_message_id) = case when status = 'sent' then 2 else 0 end`),
    check("email_outbox_error_check", reasonCode("last_error_code")),
    check("email_outbox_times_check", usableTimes("next_attempt_at", "lease_expires_at", "uncertain_since_at", "sent_at", "created_at", "updated_at")),
  ],
);

/** A webhook can arrive before the provider's acknowledgement reaches the outbox. */
export const emailEvents = pgTable(
  "email_events",
  {
    providerEventId: text("provider_event_id").primaryKey(),
    providerMessageId: text("provider_message_id").notNull(),
    type: text("type", { enum: EVENTS }).notNull(),
    occurredAt: tstz("occurred_at").notNull(),
    receivedAt: tstz("received_at").notNull().defaultNow(),
  },
  (t) => [
    index("email_events_message_idx").on(t.providerMessageId, t.occurredAt),
    check("email_events_ids_check", sql`${opaqueId("provider_event_id")} and ${opaqueId("provider_message_id")}`),
    check("email_events_type_check", oneOf("type", EVENTS)),
    check("email_events_times_check", usableTimes("occurred_at", "received_at")),
  ],
);

export const emailSuppressions = pgTable(
  "email_suppressions",
  {
    emailHmacHex: text("email_hmac_hex").primaryKey(),
    reason: text("reason", { enum: REASONS }).notNull(),
    createdAt: createdAtColumn(),
  },
  () => [
    check("email_suppressions_hmac_check", hex64("email_hmac_hex")),
    check("email_suppressions_reason_check", oneOf("reason", REASONS)),
    check("email_suppressions_times_check", usableTimes("created_at")),
  ],
);
