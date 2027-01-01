import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, pgTable, primaryKey, text, unique, uniqueIndex } from "drizzle-orm/pg-core";
import { createdAtColumn, hex64, oneOf, opaqueId, reasonCode, tstz, updatedAtColumn, usableTimes } from "./columns.js";
import { cardEntitlements } from "./cards.js";
import { orderRecipients, orders } from "./orders.js";

const VENDORS = ["prodigi", "truesense", "cardly", "local_la"] as const;

/**
 * One submission to one vendor, for one generation of its order. Every attempt to hand it over is a
 * claim: it needs an order that may print (`rapt_orders_may_play_or_print`), raises `attempts` and holds a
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
    /** `cards_returned`: it never left, and its cards go into a new job. */
    lastErrorCode: text("last_error_code"),
    /** When it was first sent to the printer, whatever came of it. The links to its files are signed with this time. */
    handedOverAt: tstz("handed_over_at"),
    /** Of all that was sent then. Nothing else is ever sent for this job. */
    handoverSha256: text("handover_sha256"),
    /** How the printer answered when the job had to be stopped there. */
    withdrawal: text("withdrawal"),
    withdrawAfter: tstz("withdraw_after"),
    /** When to ask the printer next how far it is. */
    followAfter: tstz("follow_after"),
    /** Why a person should look at it at the printer, as the printer said last. */
    attention: text("attention"),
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
    check("print_jobs_ids_check", sql`${opaqueId("id")} and ${opaqueId("vendor_order_id")} and ${opaqueId("lease_owner")} and ${reasonCode("idempotency_key")}`),
    check("print_jobs_times_check", usableTimes("next_attempt_at", "lease_expires_at", "submitted_at", "shipped_at", "delivered_at", "created_at", "updated_at")),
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
    check("print_jobs_lease_check", sql`num_nonnulls(lease_owner, lease_expires_at) = case when status = 'submitting' then 2 else 0 end`),
    check("print_jobs_counts_check", sql`attempts >= 0 and (cost_cents is null or cost_cents >= 0)`),
    check("print_jobs_error_code_check", reasonCode("last_error_code")),
    check("print_jobs_handover_check", sql`num_nonnulls(handed_over_at, handover_sha256) in (0, 2) and (handover_sha256 is null or ${hex64("handover_sha256")})`),
    check("print_jobs_withdrawal_check", sql`(withdrawal is null or ${oneOf("withdrawal", ["cancelled", "refused", "not_found"])}) and (handed_over_at is not null or num_nonnulls(withdrawal, withdraw_after) = 0)`),
    check("print_jobs_returned_check", sql`last_error_code is distinct from 'cards_returned' or (status = 'cancelled' and handed_over_at is null)`),
    check("print_jobs_handover_times_check", usableTimes("handed_over_at", "withdraw_after")),
    check("print_jobs_attention_check", sql`attention in ('asset_download', 'vendor_issues', 'unknown_status')`),
    check("print_jobs_follow_times_check", usableTimes("follow_after")),
  ],
);

/**
 * One row per physical card. An item can be in only one open job across vendors, and the
 * lines are frozen once the job leaves `queued` (triggers).
 */
export const printJobItems = pgTable(
  "print_job_items",
  {
    printJobId: text("print_job_id").notNull(),
    orderItemId: text("order_item_id").notNull(),
    orderId: text("order_id").notNull(),
    copyId: text("copy_id").notNull().references(() => cardEntitlements.copyId),
    copies: integer("copies").notNull().default(1),
    /** Digest of the artwork printed for this line. */
    artworkSha256: text("artwork_sha256"),
  },
  (t) => [
    primaryKey({ columns: [t.printJobId, t.copyId] }),
    index("print_job_items_copy_idx").on(t.copyId),
    index("print_job_items_artwork_idx").on(t.artworkSha256),
    index("print_job_items_order_item_idx").on(t.orderItemId),
    foreignKey({
      name: "print_job_items_job_fk",
      columns: [t.printJobId, t.orderId],
      foreignColumns: [printJobs.id, printJobs.orderId],
    }),
    // The bound card already references (item, order, edition). The guard checks that tuple and generation.
    check("print_job_items_copies_check", sql`copies = 1`),
    check("print_job_items_artwork_check", sql`artwork_sha256 is null or ${hex64("artwork_sha256")}`),
  ],
);

/** A parcel that left the printer. It leads to the address, so it goes with the address (foreign key). */
export const printParcels = pgTable(
  "print_parcels",
  {
    id: text("id").primaryKey(),
    printJobId: text("print_job_id").notNull(),
    orderId: text("order_id").notNull(),
    carrier: text("carrier"),
    trackingNumber: text("tracking_number"),
    trackingUrl: text("tracking_url"),
    /** When we heard of it. The printer gives no time. */
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    index("print_parcels_order_idx").on(t.orderId),
    index("print_parcels_job_idx").on(t.printJobId),
    foreignKey({ name: "print_parcels_recipient_fk", columns: [t.orderId], foreignColumns: [orderRecipients.orderId] }).onDelete("cascade"),
    foreignKey({ name: "print_parcels_job_fk", columns: [t.printJobId, t.orderId], foreignColumns: [printJobs.id, printJobs.orderId] }),
    check("print_parcels_id_check", sql`id ~ '^parcel_[0-9a-f]{40}$'`),
    check("print_parcels_text_check", sql`length(carrier) between 1 and 80 and length(tracking_number) between 1 and 80`),
    check("print_parcels_url_check", sql`length(tracking_url) <= 2048 and tracking_url like 'https://%'`),
    check("print_parcels_times_check", usableTimes("created_at", "updated_at")),
  ],
);
