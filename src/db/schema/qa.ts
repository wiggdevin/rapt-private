import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { authUsers } from "./auth.js";
import { createdAtColumn, oneOf, tstz, updatedAtColumn } from "./columns.js";
import { modeBJobs } from "./media.js";

/** Output of `evaluateAutomatedQaGate`, one per Mode B job. Append-only. */
export const qaDecisions = pgTable(
  "qa_decisions",
  {
    id: text("id").primaryKey(),
    modeBJobId: text("mode_b_job_id").notNull(),
    orderId: text("order_id").notNull(),
    decision: text("decision").notNull(), // auto_approved | escalate_human_exception | auto_rejected
    compositeScore: integer("composite_score").notNull(),
    reasonCodes: jsonb("reason_codes").$type<string[]>().notNull().default([]),
    faceVisibilityScore: real("face_visibility_score"),
    cropAlignmentScore: real("crop_alignment_score"),
    qrReadabilityScore: real("qr_readability_score"),
    printDpi: integer("print_dpi"),
    safetyPass: boolean("safety_pass").notNull(),
    decidedAt: tstz("decided_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("qa_decisions_job_idx").on(t.modeBJobId),
    unique("qa_decisions_id_decision_key").on(t.id, t.decision),
    index("qa_decisions_order_idx").on(t.orderId),
    index("qa_decisions_decided_idx").on(t.decidedAt, t.decision),
    foreignKey({
      name: "qa_decisions_job_order_fk",
      columns: [t.modeBJobId, t.orderId],
      foreignColumns: [modeBJobs.id, modeBJobs.orderId],
    }),
    check(
      "qa_decisions_decision_check",
      oneOf("decision", ["auto_approved", "escalate_human_exception", "auto_rejected"]),
    ),
    check("qa_decisions_score_check", sql`composite_score between 0 and 100`),
    check(
      "qa_decisions_reasons_check",
      sql`jsonb_typeof(reason_codes) = 'array' and (decision = 'auto_approved') = (jsonb_array_length(reason_codes) = 0)`,
    ),
    check("qa_decisions_safety_check", sql`safety_pass or decision = 'auto_rejected'`),
  ],
);

/** Exceptions only: the composite key to `qa_decisions` refuses anything the gate did not escalate. */
export const qaExceptionQueue = pgTable(
  "qa_exception_queue",
  {
    id: text("id").primaryKey(),
    qaDecisionId: text("qa_decision_id").notNull(),
    decision: text("decision").notNull().default("escalate_human_exception"),
    status: text("status").notNull().default("open"), // open | claimed | resolved
    reviewerId: text("reviewer_id"),
    reviewerKind: text("reviewer_kind").notNull().default("human"),
    claimedAt: tstz("claimed_at"),
    resolution: text("resolution"), // approved | rejected | reupload_requested
    resolutionNote: text("resolution_note"),
    resolvedAt: tstz("resolved_at"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    uniqueIndex("qa_exception_queue_decision_idx").on(t.qaDecisionId),
    index("qa_exception_queue_open_idx").on(t.createdAt).where(sql`status <> 'resolved'`),
    index("qa_exception_queue_reviewer_idx").on(t.reviewerId),
    foreignKey({
      name: "qa_exception_queue_escalation_fk",
      columns: [t.qaDecisionId, t.decision],
      foreignColumns: [qaDecisions.id, qaDecisions.decision],
    }),
    foreignKey({
      name: "qa_exception_queue_human_reviewer_fk",
      columns: [t.reviewerId, t.reviewerKind],
      foreignColumns: [authUsers.id, authUsers.principalKind],
    }),
    check("qa_exception_queue_escalated_only_check", sql`decision = 'escalate_human_exception'`),
    check("qa_exception_queue_reviewer_kind_check", sql`reviewer_kind = 'human'`),
    check(
      "qa_exception_queue_shape_check",
      sql`case status
        when 'open' then reviewer_id is null and claimed_at is null and resolution is null and resolved_at is null
        when 'claimed' then reviewer_id is not null and claimed_at is not null and resolution is null and resolved_at is null
        when 'resolved' then reviewer_id is not null and resolved_at is not null and resolution is not null and resolution in ('approved', 'rejected', 'reupload_requested')
        else false
      end`,
    ),
  ],
);
