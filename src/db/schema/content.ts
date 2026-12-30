import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, unique, uniqueIndex } from "drizzle-orm/pg-core";
import { authUsers } from "./auth.js";
import { createdAtColumn, oneOf, reasonCode, tstz, updatedAtColumn } from "./columns.js";
import { editionPointers } from "./cards.js";

/** A piece of social or site content. The text lives in `content_revisions`. */
export const contentItems = pgTable(
  "content_items",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(), // social_post | story | video | email_campaign | site_update
    title: text("title").notNull(),
    editionId: text("edition_id").references(() => editionPointers.editionId),
    status: text("status").notNull().default("draft"), // draft | in_review | approved | archived
    createdBy: text("created_by")
      .notNull()
      .references(() => authUsers.id),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    index("content_items_status_idx").on(t.status, t.updatedAt),
    index("content_items_edition_idx").on(t.editionId),
    check(
      "content_items_kind_check",
      oneOf("kind", ["social_post", "story", "video", "email_campaign", "site_update"]),
    ),
    check("content_items_status_check", oneOf("status", ["draft", "in_review", "approved", "archived"])),
  ],
);

/** Append-only. An edit is a new revision, so an approval always names exact text. */
export const contentRevisions = pgTable(
  "content_revisions",
  {
    contentItemId: text("content_item_id")
      .notNull()
      .references(() => contentItems.id),
    revision: integer("revision").notNull(),
    body: text("body").notNull(),
    assetRefs: jsonb("asset_refs").$type<string[]>().notNull().default([]),
    authorId: text("author_id")
      .notNull()
      .references(() => authUsers.id),
    createdAt: createdAtColumn(),
  },
  (t) => [
    primaryKey({ columns: [t.contentItemId, t.revision] }),
    unique("content_revisions_author_key").on(t.contentItemId, t.revision, t.authorId),
    check("content_revisions_revision_check", sql`revision >= 1`),
    check("content_revisions_assets_check", sql`jsonb_typeof(asset_refs) = 'array'`),
  ],
);

/** A human's decision on one revision. The reviewer cannot be its author. Append-only. */
export const contentApprovals = pgTable(
  "content_approvals",
  {
    id: text("id").primaryKey(),
    contentItemId: text("content_item_id").notNull(),
    revision: integer("revision").notNull(),
    authorId: text("author_id").notNull(),
    reviewerId: text("reviewer_id").notNull(),
    reviewerKind: text("reviewer_kind").notNull().default("human"),
    decision: text("decision").notNull(), // approved | rejected
    note: text("note"),
    createdAt: createdAtColumn(),
  },
  (t) => [
    uniqueIndex("content_approvals_reviewer_idx").on(t.contentItemId, t.revision, t.reviewerId),
    unique("content_approvals_target_key").on(t.id, t.contentItemId, t.revision, t.decision),
    foreignKey({
      name: "content_approvals_revision_fk",
      columns: [t.contentItemId, t.revision, t.authorId],
      foreignColumns: [contentRevisions.contentItemId, contentRevisions.revision, contentRevisions.authorId],
    }),
    foreignKey({
      name: "content_approvals_human_reviewer_fk",
      columns: [t.reviewerId, t.reviewerKind],
      foreignColumns: [authUsers.id, authUsers.principalKind],
    }),
    check("content_approvals_decision_check", oneOf("decision", ["approved", "rejected"])),
    check("content_approvals_reviewer_kind_check", sql`reviewer_kind = 'human'`),
    check("content_approvals_separation_check", sql`reviewer_id <> author_id`),
  ],
);

/** One publication of one revision to one channel. Cannot be scheduled without an approval. */
export const contentPosts = pgTable(
  "content_posts",
  {
    id: text("id").primaryKey(),
    contentItemId: text("content_item_id").notNull(),
    revision: integer("revision").notNull(),
    channel: text("channel").notNull(),
    status: text("status").notNull().default("draft"), // draft | scheduled | publishing | published | failed | canceled
    approvalId: text("approval_id"),
    approvalDecision: text("approval_decision").notNull().default("approved"),
    scheduledFor: tstz("scheduled_for"),
    idempotencyKey: text("idempotency_key").notNull(),
    externalPostId: text("external_post_id"),
    externalUrl: text("external_url"),
    publishedAt: tstz("published_at"),
    lastErrorCode: text("last_error_code"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    uniqueIndex("content_posts_idempotency_idx").on(t.idempotencyKey),
    uniqueIndex("content_posts_external_idx").on(t.channel, t.externalPostId),
    index("content_posts_item_idx").on(t.contentItemId, t.revision),
    index("content_posts_due_idx").on(t.scheduledFor).where(sql`status = 'scheduled'`),
    foreignKey({
      name: "content_posts_revision_fk",
      columns: [t.contentItemId, t.revision],
      foreignColumns: [contentRevisions.contentItemId, contentRevisions.revision],
    }),
    foreignKey({
      name: "content_posts_approval_fk",
      columns: [t.approvalId, t.contentItemId, t.revision, t.approvalDecision],
      foreignColumns: [
        contentApprovals.id,
        contentApprovals.contentItemId,
        contentApprovals.revision,
        contentApprovals.decision,
      ],
    }),
    check(
      "content_posts_channel_check",
      oneOf("channel", ["instagram", "tiktok", "youtube", "facebook", "x", "threads", "pinterest", "linkedin", "email", "site"]),
    ),
    check(
      "content_posts_status_check",
      oneOf("status", ["draft", "scheduled", "publishing", "published", "failed", "canceled"]),
    ),
    check("content_posts_approval_decision_check", sql`approval_decision = 'approved'`),
    check(
      "content_posts_approval_required_check",
      sql`status in ('draft', 'canceled') or (approval_id is not null and scheduled_for is not null)`,
    ),
    check("content_posts_published_check", sql`(status = 'published') = (published_at is not null)`),
    check("content_posts_error_code_check", reasonCode("last_error_code")),
  ],
);
