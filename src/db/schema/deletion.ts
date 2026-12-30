import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, primaryKey, text, uniqueIndex } from "drizzle-orm/pg-core";
import { oneOf, tstz } from "./columns.js";
import { orders } from "./orders.js";

/**
 * Proof given to the customer. A deferred trigger checks, at COMMIT, that a receipt has all three
 * copy rows, is PROVISIONAL while any is outstanding and FINAL only when none is. A copy found
 * later puts a FINAL receipt back to PROVISIONAL: it is no longer true that every copy is gone.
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
    check("deletion_receipts_status_check", oneOf("status", ["PROVISIONAL", "FINAL"])),
    check("deletion_receipts_finalized_check", sql`(status = 'FINAL') = (finalized_at is not null)`),
  ],
);

/** One row per place a copy can exist outside Plane C. A line reopens only when a copy is registered (trigger). */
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
