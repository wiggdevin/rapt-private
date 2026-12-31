import { sql } from "drizzle-orm";
import { bigint, check, foreignKey, index, integer, pgTable, text, unique, uniqueIndex } from "drizzle-orm/pg-core";
import { EXTERNAL_COPY_KINDS } from "../../deletion/ports.js";
import { externalCopies } from "./deletion.js";
import { createdAtColumn, hex64, oneOf, opaqueId, pathSafeId, reasonCode, tstz, updatedAtColumn, usableTimes } from "./columns.js";
import { orderItems, orders } from "./orders.js";

/** The one key of an upload authorized through the deletion store. Its horizon record stays in staging_grants. */
export const stagingUploadGrants = pgTable(
  "staging_upload_grants",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id),
    /** The personalised line this photo is for. */
    orderItemId: text("order_item_id").notNull(),
    orderGeneration: integer("order_generation").notNull(),
    attempt: integer("attempt").notNull(),
    objectKey: text("object_key").notNull(),
    maxBytes: bigint("max_bytes", { mode: "number" }).notNull(),
    issuedAt: tstz("issued_at").notNull().defaultNow(),
    expiresAt: tstz("expires_at").notNull(),
  },
  (t) => [
    uniqueIndex("staging_upload_grants_key_idx").on(t.objectKey),
    unique("staging_upload_grants_attempt_key").on(t.orderId, t.orderGeneration, t.attempt),
    index("staging_upload_grants_item_idx").on(t.orderItemId),
    foreignKey({
      name: "staging_upload_grants_item_fk",
      columns: [t.orderItemId, t.orderId],
      foreignColumns: [orderItems.id, orderItems.orderId],
    }),
    check("staging_upload_grants_ids_check", sql`${opaqueId("id")} and ${pathSafeId("order_id")}`),
    check("staging_upload_grants_times_check", usableTimes("issued_at", "expires_at")),
    check(
      "staging_upload_grants_key_check",
      sql`object_key = 'staging/' || order_id || '/' || order_generation || '/' || attempt`,
    ),
    check("staging_upload_grants_numbers_check", sql`order_generation > 0 and attempt > 0 and max_bytes > 0`),
    check(
      "staging_upload_grants_expiry_check",
      sql`expires_at > issued_at and expires_at <= issued_at + interval '1 hour'`,
    ),
  ],
);

/** The copy register keeps one permanent link to the deletion store for each external copy. */
export const registeredMediaCopies = pgTable(
  "registered_media_copies",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id),
    /** The order line this copy belongs to, when it belongs to one. */
    orderItemId: text("order_item_id"),
    orderGeneration: integer("order_generation").notNull(),
    location: text("location").notNull(), // internal | ai_vendor | downloaded_print_composite | print_vendor
    /** Object key for internal copies, vendor asset id or device label otherwise. */
    reference: text("reference").notNull(),
    externalCopyId: text("external_copy_id"),
    contentSha256: text("content_sha256"),
    registeredBy: text("registered_by"),
    registeredAt: tstz("registered_at").notNull().defaultNow(),
    deletedAt: tstz("deleted_at"),
  },
  (t) => [
    foreignKey({
      name: "registered_media_copies_external_fk",
      columns: [t.externalCopyId],
      foreignColumns: [externalCopies.copyId],
    }),
    unique("registered_media_copies_external_key").on(t.externalCopyId),
    // Live rows only: an asset the vendor said was deleted can turn up again under the same id.
    uniqueIndex("registered_media_copies_reference_idx").on(t.orderId, t.location, t.reference).where(sql`deleted_at is null`),
    index("registered_media_copies_item_idx").on(t.orderItemId),
    foreignKey({
      name: "registered_media_copies_item_fk",
      columns: [t.orderItemId, t.orderId],
      foreignColumns: [orderItems.id, orderItems.orderId],
    }),
    index("registered_media_copies_location_idx").on(t.orderId, t.location),
    index("registered_media_copies_live_idx").on(t.orderId).where(sql`deleted_at is null`),
    check("registered_media_copies_ids_check", sql`${opaqueId("id")} and ${pathSafeId("order_id")} and ${opaqueId("registered_by")}`),
    check("registered_media_copies_times_check", usableTimes("registered_at", "deleted_at")),
    check("registered_media_copies_generation_check", sql`order_generation > 0`),
    check("registered_media_copies_external_check", sql`(location = 'internal') = (external_copy_id is null)`),
    check("registered_media_copies_reference_check", sql`location = 'internal' or ${reasonCode("reference")}`),
    check(
      "registered_media_copies_location_check",
      oneOf("location", ["internal", ...EXTERNAL_COPY_KINDS]),
    ),
    check(
      "registered_media_copies_internal_key_check",
      sql`location <> 'internal' or (
        (starts_with(reference, 'staging/' || order_id || '/') or starts_with(reference, 'orders/' || order_id || '/'))
        and length(reference) <= 512 and reference ~ '^([A-Za-z0-9_-]+/)+[A-Za-z0-9_-][A-Za-z0-9._-]*$')`,
    ),
    check("registered_media_copies_sha256_check", sql`content_sha256 is null or ${hex64("content_sha256")}`),
  ],
);

/**
 * Photo-to-artwork job queue. Bound to one upload grant, which names the order line. A job moves on
 * only while its order is ACTIVE at the same generation; stopping it is always possible (trigger).
 */
export const modeBJobs = pgTable(
  "mode_b_jobs",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id),
    orderGeneration: integer("order_generation").notNull(),
    attempt: integer("attempt").notNull().default(1),
    stagingKey: text("staging_key").notNull(),
    status: text("status").notNull().default("queued"),
    aiVendorJobId: text("ai_vendor_job_id"),
    priority: integer("priority").notNull().default(100),
    availableAt: tstz("available_at").notNull().defaultNow(),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: tstz("lease_expires_at"),
    runCount: integer("run_count").notNull().default(0),
    lastErrorCode: text("last_error_code"),
    completedAt: tstz("completed_at"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    uniqueIndex("mode_b_jobs_attempt_idx").on(t.orderId, t.orderGeneration, t.attempt),
    index("mode_b_jobs_queue_idx").on(t.priority, t.availableAt).where(sql`status = 'queued'`),
    index("mode_b_jobs_lease_idx").on(t.leaseExpiresAt).where(sql`status = 'running'`),
    foreignKey({
      name: "mode_b_jobs_grant_fk",
      columns: [t.orderId, t.orderGeneration, t.attempt],
      foreignColumns: [stagingUploadGrants.orderId, stagingUploadGrants.orderGeneration, stagingUploadGrants.attempt],
    }),
    check("mode_b_jobs_ids_check", sql`${opaqueId("id")} and ${pathSafeId("order_id")} and ${opaqueId("ai_vendor_job_id")} and ${opaqueId("lease_owner")}`),
    check("mode_b_jobs_times_check", usableTimes("available_at", "lease_expires_at", "completed_at", "created_at", "updated_at")),
    check(
      "mode_b_jobs_staging_key_check",
      sql`staging_key = 'staging/' || order_id || '/' || order_generation || '/' || attempt`,
    ),
    check(
      "mode_b_jobs_status_check",
      oneOf("status", ["queued", "running", "qa_passed", "qa_flagged", "promoted", "cancelled", "rejected_stale", "failed"]),
    ),
    check("mode_b_jobs_lease_check", sql`num_nonnulls(lease_owner, lease_expires_at) = case when status = 'running' then 2 else 0 end`),
    check("mode_b_jobs_completed_check", sql`(status in ('promoted', 'cancelled', 'rejected_stale')) = (completed_at is not null)`),
    check("mode_b_jobs_numbers_check", sql`run_count >= 0`),
    check("mode_b_jobs_error_code_check", reasonCode("last_error_code")),
  ],
);
