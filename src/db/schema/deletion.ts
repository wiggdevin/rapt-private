import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, primaryKey, text, uniqueIndex } from "drizzle-orm/pg-core";
import { oneOf, reasonCode, tstz } from "./columns.js";
import { registeredMediaCopies } from "./media.js";
import { orders } from "./orders.js";

/**
 * Proof given to the customer. A deferred trigger checks, at COMMIT, that a receipt has all three
 * copy rows, is PROVISIONAL while any is outstanding and FINAL only when none is. A copy found
 * later puts a FINAL receipt back to PROVISIONAL: it is no longer true that every copy is gone.
 * What the receipt said before stays in `deletion_receipt_revisions`.
 */
export const deletionReceipts = pgTable(
  "deletion_receipts",
  {
    receiptId: text("receipt_id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id),
    orderGeneration: integer("order_generation").notNull(),
    status: text("status").notNull(), // PROVISIONAL | FINAL
    internalPrefixEmptyVerifiedAt: tstz("internal_prefix_empty_verified_at").notNull(),
    issuedAt: tstz("issued_at").notNull().defaultNow(),
    finalizedAt: tstz("finalized_at"),
  },
  (t) => [
    uniqueIndex("deletion_receipts_order_idx").on(t.orderId),
    index("deletion_receipts_provisional_idx").on(t.issuedAt).where(sql`status = 'PROVISIONAL'`),
    // The audit row of a reopened receipt names it, so the id must be one the audit log accepts.
    check("deletion_receipts_id_check", sql`receipt_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'`),
    check("deletion_receipts_status_check", oneOf("status", ["PROVISIONAL", "FINAL"])),
    check("deletion_receipts_finalized_check", sql`(status = 'FINAL') = (finalized_at is not null)`),
  ],
);

/** One row per place a copy can exist outside Plane C. A confirmed line is frozen and reopens only when a copy is registered (trigger). */
export const deletionExternalCopies = pgTable(
  "deletion_external_copies",
  {
    receiptId: text("receipt_id")
      .notNull()
      .references(() => deletionReceipts.receiptId),
    copyKind: text("copy_kind").notNull(), // ai_vendor | downloaded_print_composite | print_vendor
    status: text("status").notNull(), // not_applicable | outstanding | confirmed
    confirmedAt: tstz("confirmed_at"),
    confirmedBy: text("confirmed_by"),
    /** Vendor ticket or deletion request id. Not free text about the customer. */
    evidenceRef: text("evidence_ref"),
  },
  (t) => [
    primaryKey({ columns: [t.receiptId, t.copyKind] }),
    index("deletion_external_copies_outstanding_idx").on(t.copyKind).where(sql`status = 'outstanding'`),
    check(
      "deletion_external_copies_kind_check",
      oneOf("copy_kind", ["ai_vendor", "downloaded_print_composite", "print_vendor"]),
    ),
    check(
      "deletion_external_copies_status_check",
      oneOf("status", ["not_applicable", "outstanding", "confirmed"]),
    ),
    check("deletion_external_copies_confirmed_check", sql`(status = 'confirmed') = (confirmed_at is not null)`),
  ],
);

/**
 * A vendor's or person's word that one registered copy is gone. Append-only, one row per copy: an
 * answer that covers several copies is several rows with the same `evidence_ref`. Inserting it sets
 * the copy's `deleted_at` (trigger).
 */
export const copyDeletionConfirmations = pgTable(
  "copy_deletion_confirmations",
  {
    copyId: text("copy_id")
      .primaryKey()
      .references(() => registeredMediaCopies.id),
    confirmedAt: tstz("confirmed_at").notNull(),
    confirmedBy: text("confirmed_by").notNull(),
    /** Vendor ticket or deletion request id. */
    evidenceRef: text("evidence_ref").notNull(),
    recordedAt: tstz("recorded_at").notNull().defaultNow(),
  },
  () => [check("copy_deletion_confirmations_evidence_check", reasonCode("evidence_ref"))],
);

/** Every state a receipt was committed in, with the evidence at that time. Written only by trigger. */
export const deletionReceiptRevisions = pgTable(
  "deletion_receipt_revisions",
  {
    receiptId: text("receipt_id")
      .notNull()
      .references(() => deletionReceipts.receiptId),
    revision: integer("revision").notNull(),
    status: text("status").notNull(),
    internalPrefixEmptyVerifiedAt: tstz("internal_prefix_empty_verified_at").notNull(),
    finalizedAt: tstz("finalized_at"),
    /** The three lines, each with the confirmations of its copies. */
    lines: jsonb("lines").$type<Array<Record<string, unknown>>>().notNull(),
    recordedAt: tstz("recorded_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.receiptId, t.revision] })],
);
