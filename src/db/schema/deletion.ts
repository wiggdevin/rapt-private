import { sql } from "drizzle-orm";
import { bigint, boolean, check, index, integer, jsonb, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import { DEFAULT_DELETION_HORIZON_LIMITS, type DeletionHorizonLimits } from "../../deletion/horizon.js";
import { EXTERNAL_COPY_KINDS, type ExternalCopyStatus, type OrderDeletionState } from "../../deletion/ports.js";
import { oneOf, pathSafeId, reasonCode, tstzMs } from "./columns.js";

/**
 * Where an order stands in its deletion. One row per order, and the row every step locks first. Only
 * `DeletionStore` writes these five tables; src/deletion/ports.ts has the rules.
 */
export const orderFences = pgTable(
  "order_fences",
  {
    orderId: text("order_id").primaryKey(),
    deletionState: text("deletion_state").$type<OrderDeletionState>().notNull().default("ACTIVE"),
    orderGeneration: integer("order_generation").notNull().default(1),
    deletionStartedAt: tstzMs("deletion_started_at"),
    horizonExpiresAt: tstzMs("horizon_expires_at"),
    /** When everything known to exist outside our storage had been declared. */
    externalCopiesClosedAt: tstzMs("external_copies_closed_at"),
  },
  () => [
    check("order_fences_id_check", pathSafeId("order_id")),
    check("order_fences_state_check", oneOf("deletion_state", ["ACTIVE", "DELETING", "DELETED"])),
    check(
      "order_fences_started_check",
      sql`(deletion_state = 'ACTIVE') = (deletion_started_at is null) and (deletion_state = 'ACTIVE') = (horizon_expires_at is null)`,
    ),
    check("order_fences_closed_check", sql`deletion_state <> 'ACTIVE' or external_copies_closed_at is null`),
  ],
);

const fencedOrderId = () =>
  text("order_id")
    .notNull()
    .references(() => orderFences.orderId);

/** A grant with a missing limit would make it impossible to start the deletion. */
const limitsAreComplete = sql.raw(
  `jsonb_typeof(limits) = 'object' and limits ?& array[${Object.keys(DEFAULT_DELETION_HORIZON_LIMITS).map((name) => `'${name}'`).join(", ")}]`,
);

/** Every upload link that was allowed, with the limits it was given under. A deletion waits for all of them. */
export const stagingGrants = pgTable(
  "staging_grants",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    orderId: fencedOrderId(),
    orderGeneration: integer("order_generation").notNull(),
    expiresAt: tstzMs("expires_at").notNull(),
    limits: jsonb("limits").$type<DeletionHorizonLimits>().notNull(),
  },
  (t) => [index("staging_grants_order_idx").on(t.orderId), check("staging_grants_limits_check", limitsAreComplete)],
);

/** Copies from staging to final. A row without a file is an id that was released before anything used it. */
export const mediaPromotions = pgTable(
  "media_promotions",
  {
    orderId: fencedOrderId(),
    promotionId: text("promotion_id").notNull(),
    orderGeneration: integer("order_generation"),
    finalKey: text("final_key"),
    registeredAt: tstzMs("registered_at"),
    releasedAt: tstzMs("released_at"),
  },
  (t) => [
    primaryKey({ columns: [t.orderId, t.promotionId] }),
    check("media_promotions_id_check", reasonCode("promotion_id")),
    check(
      "media_promotions_registered_check",
      sql`num_nonnulls(final_key, registered_at, order_generation) in (0, 3) and (final_key is not null or released_at is not null)`,
    ),
    check("media_promotions_key_check", sql`starts_with(final_key, 'orders/' || order_id || '/')`),
  ],
);

/** Every copy outside our storage. The id is unique across all orders, for good. */
export const externalCopies = pgTable(
  "external_copies",
  {
    copyId: text("copy_id").primaryKey(),
    orderId: fencedOrderId(),
    kind: text("kind", { enum: [...EXTERNAL_COPY_KINDS] }).notNull(),
    registeredAt: tstzMs("registered_at").notNull(),
    confirmedAt: tstzMs("confirmed_at"),
    confirmedBy: text("confirmed_by"),
    evidenceRef: text("evidence_ref"),
  },
  (t) => [
    index("external_copies_order_idx").on(t.orderId),
    check("external_copies_id_check", reasonCode("copy_id")),
    check("external_copies_kind_check", oneOf("kind", EXTERNAL_COPY_KINDS)),
    check("external_copies_confirmed_check", sql`num_nonnulls(confirmed_at, confirmed_by, evidence_ref) in (0, 3)`),
    check("external_copies_confirmed_by_check", reasonCode("confirmed_by")),
    check("external_copies_evidence_check", reasonCode("evidence_ref")),
  ],
);

const copyStatus = (name: string) => text(name).$type<ExternalCopyStatus>().notNull();
const COPY_STATUSES = ["not_applicable", "outstanding", "confirmed"];

/** Append-only. The highest revision is the current receipt. */
export const deletionReceiptRevisions = pgTable(
  "deletion_receipt_revisions",
  {
    orderId: fencedOrderId(),
    revision: integer("revision").notNull(),
    receiptId: text("receipt_id").notNull(),
    orderGeneration: integer("order_generation").notNull(),
    status: text("status", { enum: ["PROVISIONAL", "FINAL"] }).notNull(),
    internalPrefixEmptyVerifiedAt: tstzMs("internal_prefix_empty_verified_at"),
    horizonSatisfied: boolean("horizon_satisfied").notNull(),
    aiVendor: copyStatus("ai_vendor"),
    downloadedPrintComposite: copyStatus("downloaded_print_composite"),
    printVendor: copyStatus("print_vendor"),
    issuedAt: tstzMs("issued_at").notNull(),
    finalizedAt: tstzMs("finalized_at"),
    correctsRevision: integer("corrects_revision"),
    correctionOpenedAt: tstzMs("correction_opened_at"),
  },
  (t) => [
    primaryKey({ columns: [t.orderId, t.revision] }),
    check("deletion_receipt_revisions_status_check", oneOf("status", ["PROVISIONAL", "FINAL"])),
    ...EXTERNAL_COPY_KINDS.map((kind) => check(`deletion_receipt_revisions_${kind}_check`, oneOf(kind, COPY_STATUSES))),
    check(
      "deletion_receipt_revisions_final_check",
      sql`(status = 'FINAL') = (finalized_at is not null) and (status <> 'FINAL' or (horizon_satisfied and internal_prefix_empty_verified_at is not null and 'outstanding' not in (ai_vendor, downloaded_print_composite, print_vendor)))`,
    ),
    check(
      "deletion_receipt_revisions_correction_check",
      sql`num_nonnulls(corrects_revision, correction_opened_at) in (0, 2) and corrects_revision < revision`,
    ),
  ],
);
