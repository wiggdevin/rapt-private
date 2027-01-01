import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, primaryKey, text, unique } from "drizzle-orm/pg-core";
import type { QaExceptionStatus, QaResolution, QaReviewEventKind } from "../../qa/ports.js";
import type { QaReasonCode } from "../../qa/reasons.js";
import { QA_ASSET_KINDS, QA_OUTCOMES, type QaFinding, type QaMeasurements, type QaDecisionRecord } from "../../qa/types.js";
import { hex64, oneOf, opaqueId, reasonCode, tstzMs, usableTimes } from "./columns.js";
import { orderFences } from "./deletion.js";

const STATUSES = ["open", "claimed", "resolved"] as const satisfies QaExceptionStatus[];
const RESOLUTIONS = ["approve", "reject", "request_reupload"] as const satisfies QaResolution[];
const EVENTS = ["queued", "claimed", "claim_extended", "claim_taken_over", "resolved"] as const satisfies QaReviewEventKind[];

/**
 * One answer of the quality check for one file of one order. The digest of a customer photo is tied to a person, so a
 * trigger on `order_fences` deletes the rows of an order when its deletion starts, and the two tables below with them.
 */
export const qaDecisions = pgTable(
  "qa_decisions",
  {
    decisionId: text("decision_id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orderFences.orderId),
    orderGeneration: integer("order_generation").notNull(),
    assetSha256: text("asset_sha256").notNull(),
    assetKind: text("asset_kind", { enum: QA_ASSET_KINDS }).notNull(),
    inputFingerprint: text("input_fingerprint").notNull(),
    outcome: text("outcome", { enum: QA_OUTCOMES }).notNull(),
    reasonCodes: jsonb("reason_codes").$type<QaReasonCode[]>().notNull(),
    findings: jsonb("findings").$type<QaFinding[]>().notNull(),
    /** Compared exactly with the configuration later, and jsonb keeps every digit. */
    measurements: jsonb("measurements").$type<QaMeasurements>().notNull(),
    thresholds: jsonb("thresholds").$type<QaDecisionRecord["thresholds"]>().notNull(),
    configVersion: text("config_version").notNull(),
    decisionVersion: integer("decision_version").notNull(),
    visionAdapterId: text("vision_adapter_id"),
    visionAdapterVersion: text("vision_adapter_version"),
    visionModelId: text("vision_model_id"),
    visionModelVersion: text("vision_model_version"),
    qrVerifierId: text("qr_verifier_id"),
    /** The time of the worker that decided. Nothing is compared with it. */
    decidedAt: tstzMs("decided_at").notNull(),
  },
  (t) => [
    unique("qa_decisions_asset_key").on(t.orderId, t.orderGeneration, t.assetSha256),
    check("qa_decisions_id_check", opaqueId("decision_id")),
    check("qa_decisions_sha256_check", hex64("asset_sha256")),
    check("qa_decisions_fingerprint_check", sql`input_fingerprint ~ '^[0-9a-f]{1,64}$'`),
    check("qa_decisions_kind_check", oneOf("asset_kind", QA_ASSET_KINDS)),
    check("qa_decisions_outcome_check", oneOf("outcome", QA_OUTCOMES)),
    check(
      "qa_decisions_json_check",
      sql`jsonb_typeof(reason_codes) = 'array' and jsonb_typeof(findings) = 'array' and jsonb_typeof(measurements) = 'object' and jsonb_typeof(thresholds) = 'object'`,
    ),
    check("qa_decisions_versions_check", sql`decision_version > 0 and config_version ~ '^[a-z0-9._+-]{1,80}$'`),
    check(
      "qa_decisions_names_check",
      sql`${reasonCode("vision_adapter_id")} and ${reasonCode("vision_adapter_version")} and ${reasonCode("vision_model_id")} and ${reasonCode("vision_model_version")} and ${reasonCode("qr_verifier_id")}`,
    ),
    check("qa_decisions_times_check", usableTimes("decided_at")),
  ],
);

/** A decision that a person has to look at. Triggers set the times, refuse what a reviewer may not do and write the events. */
export const qaExceptions = pgTable(
  "qa_exceptions",
  {
    exceptionId: text("exception_id").primaryKey(),
    decisionId: text("decision_id")
      .notNull()
      .references(() => qaDecisions.decisionId, { onDelete: "cascade" }),
    status: text("status", { enum: STATUSES }).notNull().default("open"),
    claimedBy: text("claimed_by"),
    claimedAt: tstzMs("claimed_at"),
    /** From this moment anybody may claim it, so a claim that somebody forgot cannot strand an order. */
    claimExpiresAt: tstzMs("claim_expires_at"),
    resolution: text("resolution", { enum: RESOLUTIONS }),
    resolvedBy: text("resolved_by"),
    resolvedAt: tstzMs("resolved_at"),
    createdAt: tstzMs("created_at").notNull().defaultNow(),
  },
  (t) => [
    unique("qa_exceptions_decision_key").on(t.decisionId),
    index("qa_exceptions_queue_idx").on(t.createdAt, t.exceptionId).where(sql`status in ('open', 'claimed')`),
    check("qa_exceptions_id_check", sql`exception_id = 'qax_' || decision_id`),
    check("qa_exceptions_status_check", oneOf("status", STATUSES)),
    check("qa_exceptions_resolution_check", oneOf("resolution", RESOLUTIONS)),
    check("qa_exceptions_reviewer_check", sql`claimed_by ~ '^[A-Za-z0-9_-]{1,64}$'`),
    check("qa_exceptions_claim_check", sql`num_nonnulls(claimed_by, claimed_at, claim_expires_at) = case when status = 'open' then 0 else 3 end`),
    check("qa_exceptions_resolved_check", sql`num_nonnulls(resolution, resolved_by, resolved_at) = case when status = 'resolved' then 3 else 0 end`),
    check("qa_exceptions_order_check", sql`created_at <= claimed_at and claimed_at < claim_expires_at and claim_expires_at <= claimed_at + interval '24 hours'`),
    check("qa_exceptions_resolver_check", sql`resolved_by = claimed_by and claimed_at <= resolved_at and resolved_at < claim_expires_at`),
    check("qa_exceptions_times_check", usableTimes("claimed_at", "claim_expires_at", "resolved_at", "created_at")),
  ],
);

/** Who did what to an exception. Only a trigger writes here, and a row goes only together with its order. */
export const qaReviewEvents = pgTable(
  "qa_review_events",
  {
    exceptionId: text("exception_id")
      .notNull()
      .references(() => qaExceptions.exceptionId, { onDelete: "cascade" }),
    sequence: integer("sequence").notNull(),
    kind: text("kind", { enum: EVENTS }).notNull(),
    reviewerId: text("reviewer_id"),
    previousReviewerId: text("previous_reviewer_id"),
    resolution: text("resolution", { enum: RESOLUTIONS }),
    at: tstzMs("at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.exceptionId, t.sequence] }),
    check("qa_review_events_kind_check", oneOf("kind", EVENTS)),
    check("qa_review_events_resolution_check", oneOf("resolution", RESOLUTIONS)),
  ],
);
