import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, pgTable, primaryKey, text, unique, uniqueIndex } from "drizzle-orm/pg-core";
import { createdAtColumn, hex64, oneOf, reasonCode, tstz, updatedAtColumn } from "./columns.js";
import { orderItems, orders } from "./orders.js";

const VENDORS = ["prodigi", "truesense", "cardly", "local_la"] as const;

/**
 * One submission to one vendor, for one generation of its order. Every attempt to hand it over is a
 * claim: it needs an order that may print (`rapt_order_block_reason`), raises `attempts` and holds a
 * lease (triggers). The address is read from `order_recipients`, never copied here.
 */
export const printJobs = pgTable(
  "print_jobs",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id),
    orderGeneration: integer("order_generation").notNull(),
    vendor: text("vendor").notNull(),
    vendorOrderId: text("vendor_order_id"),
    idempotencyKey: text("idempotency_key").notNull(),
    fulfillmentMode: text("fulfillment_mode").notNull(),
    status: text("status").notNull().default("queued"),
    costCents: integer("cost_cents"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: tstz("next_attempt_at").notNull().defaultNow(),
    /** Set while `submitting`, cleared by trigger when it ends. Nobody else may retry before it expires. */
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: tstz("lease_expires_at"),
    lastErrorCode: text("last_error_code"),
    trackingNumber: text("tracking_number"),
    trackingUrl: text("tracking_url"),
    submittedAt: tstz("submitted_at"),
    shippedAt: tstz("shipped_at"),
    deliveredAt: tstz("delivered_at"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    uniqueIndex("print_jobs_idempotency_idx").on(t.idempotencyKey),
    uniqueIndex("print_jobs_vendor_order_idx").on(t.vendor, t.vendorOrderId),
    unique("print_jobs_id_vendor_key").on(t.id, t.vendor),
    unique("print_jobs_id_order_key").on(t.id, t.orderId),
    index("print_jobs_order_idx").on(t.orderId),
    index("print_jobs_queue_idx").on(t.nextAttemptAt).where(sql`status in ('queued', 'submitting')`),
    index("print_jobs_status_idx").on(t.status, t.updatedAt),
    check("print_jobs_vendor_check", oneOf("vendor", VENDORS)),
    check(
      "print_jobs_status_check",
      oneOf("status", [
        "queued",
        "submitting",
        "accepted",
        "in_production",
        "shipped",
        "delivered",
        "cancelled",
        "failed",
      ]),
    ),
    check(
      "print_jobs_fulfillment_mode_check",
      oneOf("fulfillment_mode", ["ship_to_buyer_blank_envelope", "direct_gift_mail"]),
    ),
    check(
      "print_jobs_vendor_order_check",
      sql`status not in ('accepted', 'in_production', 'shipped', 'delivered') or vendor_order_id is not null`,
    ),
    check("print_jobs_lease_check", sql`(status = 'submitting') = (lease_owner is not null and lease_expires_at is not null)`),
    check("print_jobs_counts_check", sql`attempts >= 0 and (cost_cents is null or cost_cents >= 0)`),
    check("print_jobs_error_code_check", reasonCode("last_error_code")),
  ],
);

/**
 * Which order lines a job prints. An item can be in only one open job across vendors, and the
 * lines are frozen once the job leaves `queued` (triggers).
 */
export const printJobItems = pgTable(
  "print_job_items",
  {
    printJobId: text("print_job_id").notNull(),
    orderItemId: text("order_item_id").notNull(),
    orderId: text("order_id").notNull(),
    copies: integer("copies").notNull(),
    /** Digest of the artwork printed for this line. */
    artworkSha256: text("artwork_sha256"),
  },
  (t) => [
    primaryKey({ columns: [t.printJobId, t.orderItemId] }),
    index("print_job_items_order_item_idx").on(t.orderItemId),
    foreignKey({
      name: "print_job_items_job_fk",
      columns: [t.printJobId, t.orderId],
      foreignColumns: [printJobs.id, printJobs.orderId],
    }),
    foreignKey({
      name: "print_job_items_item_fk",
      columns: [t.orderItemId, t.orderId],
      foreignColumns: [orderItems.id, orderItems.orderId],
    }),
    check("print_job_items_copies_check", sql`copies between 1 and 100`),
    check("print_job_items_artwork_check", sql`artwork_sha256 is null or ${hex64("artwork_sha256")}`),
  ],
);

/** Append-only status history. A redelivered vendor webhook hits the unique event id. */
export const printEvents = pgTable(
  "print_events",
  {
    id: text("id").primaryKey(),
    printJobId: text("print_job_id").notNull(),
    vendor: text("vendor").notNull(),
    vendorEventId: text("vendor_event_id").notNull(),
    status: text("status").notNull(),
    reasonCode: text("reason_code"),
    occurredAt: tstz("occurred_at").notNull(),
    receivedAt: tstz("received_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("print_events_vendor_event_idx").on(t.vendor, t.vendorEventId),
    index("print_events_job_idx").on(t.printJobId, t.occurredAt),
    foreignKey({
      name: "print_events_job_vendor_fk",
      columns: [t.printJobId, t.vendor],
      foreignColumns: [printJobs.id, printJobs.vendor],
    }),
    check(
      "print_events_status_check",
      oneOf("status", ["accepted", "in_production", "shipped", "delivered", "cancelled", "failed"]),
    ),
    check("print_events_reason_check", reasonCode("reason_code")),
  ],
);
