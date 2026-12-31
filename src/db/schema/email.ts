import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { createdAtColumn, hex64, oneOf, reasonCode, tstz, updatedAtColumn } from "./columns.js";
import { deletionReceipts } from "./deletion.js";
import { customers, orders } from "./orders.js";

/**
 * Transactional outbox. Holds a template name and ids, never a rendered body: the worker reads
 * the current order when it sends. `recipient_email` is cleared by trigger once the row is final.
 * Queueing and claiming need an ACTIVE order at the same generation and a customer who is not erased.
 * The one exception is `deletion_receipt`, which needs the receipt of a DELETED order.
 */
export const emailOutbox = pgTable(
  "email_outbox",
  {
    id: text("id").primaryKey(),
    templateName: text("template_name").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    orderId: text("order_id").references(() => orders.id),
    /** The order's generation when the email was queued. Set with `order_id`. */
    orderGeneration: integer("order_generation"),
    customerId: text("customer_id").references(() => customers.id),
    /** Only for the `deletion_receipt` template. */
    deletionReceiptId: text("deletion_receipt_id").references(() => deletionReceipts.receiptId),
    recipientEmail: text("recipient_email"),
    /** Ids the renderer needs, e.g. {"print_job_id": "..."}. Keys and value types are a closed list (trigger). */
    templateRefs: jsonb("template_refs").$type<Record<string, string | number | boolean>>().notNull().default({}),
    status: text("status").notNull().default("pending"), // pending | sending | sent | failed | suppressed | canceled
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: tstz("next_attempt_at").notNull().defaultNow(),
    leaseExpiresAt: tstz("lease_expires_at"),
    providerMessageId: text("provider_message_id"),
    lastErrorCode: text("last_error_code"),
    sentAt: tstz("sent_at"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    uniqueIndex("email_outbox_idempotency_idx").on(t.idempotencyKey),
    uniqueIndex("email_outbox_provider_message_idx").on(t.providerMessageId),
    index("email_outbox_due_idx").on(t.nextAttemptAt).where(sql`status in ('pending', 'sending')`),
    index("email_outbox_order_idx").on(t.orderId),
    index("email_outbox_customer_idx").on(t.customerId),
    index("email_outbox_receipt_idx").on(t.deletionReceiptId),
    check("email_outbox_generation_check", sql`(order_id is null) = (order_generation is null)`),
    check(
      "email_outbox_receipt_check",
      sql`(template_name = 'deletion_receipt') = (deletion_receipt_id is not null) and (deletion_receipt_id is null or order_id is not null)`,
    ),
    check("email_outbox_template_check", sql`template_name ~ '^[a-z][a-z0-9_]{1,63}$'`),
    check(
      "email_outbox_status_check",
      oneOf("status", ["pending", "sending", "sent", "failed", "suppressed", "canceled"]),
    ),
    check(
      "email_outbox_recipient_check",
      sql`(status in ('pending', 'sending')) = (recipient_email is not null)`,
    ),
    check("email_outbox_sent_check", sql`(status = 'sent') = (sent_at is not null)`),
    check("email_outbox_attempts_check", sql`attempts >= 0`),
    check(
      "email_outbox_refs_check",
      sql`jsonb_typeof(template_refs) = 'object' and position('@' in template_refs::text) = 0 and length(template_refs::text) <= 2000`,
    ),
    check("email_outbox_error_code_check", reasonCode("last_error_code")),
  ],
);

/** Delivery, bounce and complaint webhooks from the mail provider. Append-only. */
export const emailEvents = pgTable(
  "email_events",
  {
    providerEventId: text("provider_event_id").primaryKey(),
    providerMessageId: text("provider_message_id").notNull(),
    type: text("type").notNull(),
    occurredAt: tstz("occurred_at").notNull(),
    receivedAt: tstz("received_at").notNull().defaultNow(),
  },
  (t) => [
    index("email_events_message_idx").on(t.providerMessageId, t.occurredAt),
    check(
      "email_events_type_check",
      oneOf("type", ["delivered", "delayed", "bounced", "complained", "failed", "suppressed"]),
    ),
  ],
);

/** Addresses we must not mail, stored as a keyed HMAC so the list is not itself a mailing list. */
export const emailSuppressions = pgTable(
  "email_suppressions",
  {
    emailHmacHex: text("email_hmac_hex").primaryKey(),
    reason: text("reason").notNull(), // bounced | complained | unsubscribed | manual
    createdAt: createdAtColumn(),
  },
  () => [
    check("email_suppressions_hmac_check", hex64("email_hmac_hex")),
    check("email_suppressions_reason_check", oneOf("reason", ["bounced", "complained", "unsubscribed", "manual"])),
  ],
);
