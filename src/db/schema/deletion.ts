import { sql } from "drizzle-orm";
import { bigint, boolean, check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, unique } from "drizzle-orm/pg-core";
import { DEFAULT_DELETION_HORIZON_LIMITS, type DeletionHorizonLimits } from "../../deletion/horizon.js";
import { EXTERNAL_COPY_KINDS, type ExternalCopyStatus, type OrderDeletionState, type SweepResultRefusal } from "../../deletion/ports.js";
import { createdAtColumn, hex64, oneOf, pathSafeId, reasonCode, tstz, tstzMs, usableTimes } from "./columns.js";

const STATES = ["ACTIVE", "DELETING", "DELETED"] as const satisfies OrderDeletionState[];

/**
 * Where an order stands in its deletion. One row per order, and the row every step locks first. Only
 * `PostgresDeletionStore` writes the tables in this file; src/deletion/ports.ts has the rules.
 */
export const orderFences = pgTable(
  "order_fences",
  {
    orderId: text("order_id").primaryKey(),
    deletionState: text("deletion_state", { enum: STATES }).notNull().default("ACTIVE"),
    orderGeneration: integer("order_generation").notNull().default(1),
    deletionStartedAt: tstzMs("deletion_started_at"),
    horizonExpiresAt: tstzMs("horizon_expires_at"),
    /** When everything known to exist outside our storage had been declared. */
    externalCopiesClosedAt: tstzMs("external_copies_closed_at"),
    durableDeleteRecordedAt: tstzMs("durable_delete_recorded_at"),
    firstSweepDoneAt: tstzMs("first_sweep_done_at"),
    /**
     * Sweeps up to this number had begun when something was found. A clean result of theirs proves nothing. Triggers on
     * the results and the incidents set it, and the application may not.
     */
    outdatedUpToSeq: integer("outdated_up_to_seq").notNull().default(0),
    /**
     * The transaction that made the order DELETED: its number and its start, as `rapt_this_transaction()` gives them. It
     * may not record a finding too. Set by the database, which also is the only one to compare it.
     */
    deletedInTransaction: text("deleted_in_transaction"),
  },
  (t) => [
    index("order_fences_deleting_idx").on(t.deletionStartedAt).where(sql`deletion_state = 'DELETING'`),
    check("order_fences_id_check", pathSafeId("order_id")),
    check("order_fences_state_check", oneOf("deletion_state", STATES)),
    check(
      "order_fences_started_check",
      sql`(deletion_state = 'ACTIVE') = (deletion_started_at is null) and (deletion_state = 'ACTIVE') = (horizon_expires_at is null)`,
    ),
    check("order_fences_closed_check", sql`deletion_state <> 'ACTIVE' or external_copies_closed_at is null`),
    check("order_fences_horizon_check", sql`horizon_expires_at >= deletion_started_at`),
    check(
      "order_fences_progress_check",
      sql`deletion_state <> 'ACTIVE' or (durable_delete_recorded_at is null and first_sweep_done_at is null and outdated_up_to_seq = 0 and deleted_in_transaction is null)`,
    ),
    check("order_fences_times_check", usableTimes("deletion_started_at", "horizon_expires_at", "external_copies_closed_at", "durable_delete_recorded_at", "first_sweep_done_at")),
  ],
);

const fencedOrderId = () =>
  text("order_id")
    .notNull()
    .references(() => orderFences.orderId);

const LIMIT_NAMES = Object.keys(DEFAULT_DELETION_HORIZON_LIMITS);
/** These two may be zero, as in src/deletion/horizon.ts. */
const MAY_BE_ZERO = ["maxJobRuntimeSeconds", "clockSkewSeconds"];
const limitNames = `array[${LIMIT_NAMES.map((name) => `'${name}'`).join(", ")}]`;

/** What this table takes. It is a number of its own, so that a stored grant stays readable if src/deletion/horizon.ts changes. */
export const MAX_STORED_LIMITS_SUM_SECONDS = 31_536_000;

/**
 * Exactly the five limits, each in whole seconds. A grant is never changed, and the deletion has to add up every one,
 * so one that `grantSettledAtMs` cannot read would block the deletion for good. The sum is one year at most: a deletion
 * that waits for centuries never ends.
 */
const limitsAreWellFormed = [
  `jsonb_typeof(limits) = 'object' and limits ?& ${limitNames} and limits - ${limitNames} = '{}'`,
  ...LIMIT_NAMES.map((name) => `(limits -> '${name}')::text ~ '^${MAY_BE_ZERO.includes(name) ? "(0|[1-9][0-9]{0,7})" : "[1-9][0-9]{0,7}"}$'`),
].join(" and ");
const sumOfLimits = LIMIT_NAMES.map((name) => `(limits ->> '${name}')::integer`).join(" + ");
// `case` settles the order: only limits that are whole numbers are added.
const limitsAreUsable = sql.raw(`case when ${limitsAreWellFormed} then ${sumOfLimits} <= ${MAX_STORED_LIMITS_SUM_SECONDS} else false end`);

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
  (t) => [
    index("staging_grants_order_idx").on(t.orderId),
    check("staging_grants_limits_check", limitsAreUsable),
    // Early enough that the limits can be added without leaving the calendar.
    check("staging_grants_expires_check", sql`expires_at >= '1970-01-01 00:00:00+00' and expires_at < '9999-01-01 00:00:00+00'`),
  ],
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
    // The same keys as `isFinalKeyOf`.
    check(
      "media_promotions_key_check",
      sql`starts_with(final_key, 'orders/' || order_id || '/') and substr(final_key, length('orders/' || order_id || '/') + 1) ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'`,
    ),
    check("media_promotions_times_check", usableTimes("registered_at", "released_at")),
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
    check("external_copies_times_check", usableTimes("registered_at", "confirmed_at")),
  ],
);

const COPY_STATUSES = ["not_applicable", "outstanding", "confirmed"] as const satisfies ExternalCopyStatus[];
/** What the email schema accepts. Every revision has the id of the first one, so a bad one could not be corrected. */
export const RECEIPT_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const copyStatus = (name: string) => text(name, { enum: COPY_STATUSES }).notNull();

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
    check("deletion_receipt_revisions_receipt_id_check", sql.raw(`"receipt_id" ~ '${RECEIPT_ID.source}'`)),
    check("deletion_receipt_revisions_status_check", oneOf("status", ["PROVISIONAL", "FINAL"])),
    ...EXTERNAL_COPY_KINDS.map((kind) => check(`deletion_receipt_revisions_${kind}_check`, oneOf(kind, COPY_STATUSES))),
    check(
      "deletion_receipt_revisions_final_check",
      sql`(status = 'FINAL') = (finalized_at is not null) and (status <> 'FINAL' or (horizon_satisfied and internal_prefix_empty_verified_at is not null and 'outstanding' not in (ai_vendor, downloaded_print_composite, print_vendor)))`,
    ),
    check("deletion_receipt_revisions_finalized_check", sql`finalized_at >= issued_at`),
    check("deletion_receipt_revisions_verified_check", sql`internal_prefix_empty_verified_at is null or horizon_satisfied`),
    check(
      "deletion_receipt_revisions_correction_check",
      sql`num_nonnulls(corrects_revision, correction_opened_at) in (0, 2) and corrects_revision < revision`,
    ),
    check("deletion_receipt_revisions_times_check", usableTimes("internal_prefix_empty_verified_at", "issued_at", "finalized_at", "correction_opened_at")),
  ],
);

/**
 * Append-only. The answer of the ledger, which has the entry in both of its logs. No reference to `order_fences`: the
 * ledger also takes an order that Plane C does not know. The hash is unique and the number is not, because a ledger that
 * is built again may count from the start.
 */
export const deleteOrders = pgTable(
  "delete_orders",
  {
    orderId: text("order_id").notNull(),
    orderGeneration: integer("order_generation").notNull(),
    ledgerSeq: bigint("ledger_seq", { mode: "number" }).notNull(),
    headHash: text("head_hash").notNull(),
    recordedAt: tstzMs("recorded_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orderId, t.orderGeneration] }),
    unique("delete_orders_head_hash_key").on(t.headHash),
    check("delete_orders_id_check", pathSafeId("order_id")),
    check("delete_orders_numbers_check", sql`order_generation > 0 and ledger_seq > 0`),
    check("delete_orders_hash_check", hex64("head_hash")),
    check("delete_orders_times_check", usableTimes("recorded_at")),
  ],
);

const RESULT_REFUSALS = ["horizon_moved", "horizon_not_passed", "older_than_a_finding", "clock_behind_receipt"] as const satisfies SweepResultRefusal[];

/** One row per ticket. Without a result the sweep is still running, or its process died. */
export const deletionSweeps = pgTable(
  "deletion_sweeps",
  {
    orderId: fencedOrderId(),
    seq: integer("seq").notNull(),
    kind: text("kind", { enum: ["first", "second"] }).notNull(),
    horizonExpiresAt: tstzMs("horizon_expires_at").notNull(),
    beganAt: tstzMs("began_at").notNull(),
    recordedAt: tstzMs("recorded_at"),
    leftovers: bigint("leftovers", { mode: "number" }),
    refusal: text("refusal", { enum: RESULT_REFUSALS }),
    /** Written by the database with the result: how many external copies of the order were confirmed by then. */
    confirmedCopies: integer("confirmed_copies"),
  },
  (t) => [
    primaryKey({ columns: [t.orderId, t.seq] }),
    check("deletion_sweeps_kind_check", oneOf("kind", ["first", "second"])),
    check("deletion_sweeps_result_check", sql`num_nonnulls(recorded_at, leftovers, confirmed_copies) in (0, 3) and leftovers >= 0`),
    check("deletion_sweeps_refusal_check", sql`refusal is null or (leftovers is not distinct from 0 and ${oneOf("refusal", RESULT_REFUSALS)})`),
    check("deletion_sweeps_times_check", usableTimes("horizon_expires_at", "began_at", "recorded_at")),
  ],
);

/**
 * Append-only. A person found out why media turned up again after a deletion. `finding` is how many sweeps
 * had left media by then, so the next finding needs a review of its own, whichever sweep records it.
 */
export const deletionReviews = pgTable(
  "deletion_reviews",
  {
    orderId: text("order_id").notNull().references(() => orderFences.orderId),
    finding: integer("finding").notNull(),
    reviewedBy: text("reviewed_by").notNull(),
    evidenceRef: text("evidence_ref").notNull(),
    reviewedAt: tstz("reviewed_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orderId, t.finding] }),
    check("deletion_reviews_reviewed_by_check", reasonCode("reviewed_by")),
    check("deletion_reviews_evidence_check", reasonCode("evidence_ref")),
    check("deletion_reviews_finding_check", sql`finding > 0`),
    check("deletion_reviews_times_check", usableTimes("reviewed_at")),
  ],
);

/** Append-only. Something was found after a FINAL receipt had said that nothing was left. */
export const deletionIncidents = pgTable(
  "deletion_incidents",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    orderId: text("order_id").notNull(),
    contradictsRevision: integer("contradicts_revision").notNull(),
    detectedAt: tstzMs("detected_at").notNull(),
    externalCopyIds: text("external_copy_ids").array().notNull(),
    leftovers: bigint("leftovers", { mode: "number" }).notNull(),
  },
  (t) => [
    index("deletion_incidents_order_idx").on(t.orderId),
    foreignKey({
      name: "deletion_incidents_revision_fk",
      columns: [t.orderId, t.contradictsRevision],
      foreignColumns: [deletionReceiptRevisions.orderId, deletionReceiptRevisions.revision],
    }),
    check(
      "deletion_incidents_finding_check",
      sql`leftovers >= 0 and (leftovers > 0 or cardinality(external_copy_ids) > 0) and array_position(external_copy_ids, null) is null and array_position(external_copy_ids, '') is null`,
    ),
    check("deletion_incidents_times_check", usableTimes("detected_at")),
  ],
);

/**
 * Which bucket holds the media of this database: one row, and an object in the bucket with the same value in its name.
 * The worker looks for both before it believes a listing. src/operator/bind-media-bucket.ts writes them.
 */
export const mediaBucketIdentity = pgTable(
  "media_bucket_identity",
  {
    onlyOne: boolean("only_one").primaryKey().default(true),
    identity: text("identity").notNull(),
    /** Of the address of the bucket, so that the same row cannot be bound to a second one. */
    bucketSha256: text("bucket_sha256").notNull(),
    createdAt: createdAtColumn(),
  },
  () => [
    check("media_bucket_identity_one_check", sql`only_one`),
    check("media_bucket_identity_value_check", hex64("identity")),
    check("media_bucket_identity_bucket_check", hex64("bucket_sha256")),
  ],
);
