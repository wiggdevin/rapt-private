import { sql } from "drizzle-orm";
import { check, foreignKey, index, pgTable, text, unique } from "drizzle-orm/pg-core";
import { authUsers } from "./auth.js";
import { createdAtColumn, filled, oneOf, opaqueId, tstz, updatedAtColumn, usableTimes } from "./columns.js";

export const contentItems = pgTable(
  "content_items",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  () => [
    check("content_items_id_check", opaqueId("id")),
    check("content_items_title_check", filled("title")),
    check("content_items_times_check", usableTimes("created_at", "updated_at")),
  ],
);

/** All publishable material belongs to the immutable revision. The item title is for the editor. */
export const contentRevisions = pgTable(
  "content_revisions",
  {
    id: text("id").primaryKey(),
    itemId: text("item_id").notNull().references(() => contentItems.id),
    authorId: text("author_id").notNull().references(() => authUsers.id),
    body: text("body").notNull(),
    assetUrl: text("asset_url"),
    createdAt: createdAtColumn(),
  },
  (t) => [
    index("content_revisions_item_idx").on(t.itemId, t.createdAt),
    unique("content_revisions_author_key").on(t.id, t.authorId),
    check("content_revisions_id_check", opaqueId("id")),
    check("content_revisions_body_check", filled("body")),
    check("content_revisions_url_check", sql`length(asset_url) <= 512 and asset_url ~ '^https://[A-Za-z0-9-]+([.][A-Za-z0-9-]+)+(/[A-Za-z0-9._~/-]*)?$'`),
    check("content_revisions_times_check", usableTimes("created_at")),
  ],
);

const decisions = ["approved", "rejected"] as const;
export const contentApprovals = pgTable(
  "content_approvals",
  {
    id: text("id").primaryKey(),
    revisionId: text("revision_id").notNull(),
    authorId: text("author_id").notNull(),
    reviewerId: text("reviewer_id").notNull(),
    reviewerKind: text("reviewer_kind").notNull().default("human"),
    decision: text("decision", { enum: decisions }).notNull(),
    createdAt: createdAtColumn(),
  },
  (t) => [
    unique("content_approvals_revision_key").on(t.revisionId),
    foreignKey({
      name: "content_approvals_author_fk",
      columns: [t.revisionId, t.authorId],
      foreignColumns: [contentRevisions.id, contentRevisions.authorId],
    }),
    foreignKey({
      name: "content_approvals_reviewer_fk",
      columns: [t.reviewerId, t.reviewerKind],
      foreignColumns: [authUsers.id, authUsers.principalKind],
    }),
    check("content_approvals_id_check", opaqueId("id")),
    check("content_approvals_human_check", sql`reviewer_kind = 'human' and reviewer_id <> author_id`),
    check("content_approvals_decision_check", oneOf("decision", decisions)),
    check("content_approvals_times_check", usableTimes("created_at")),
  ],
);

const states = ["draft", "scheduled", "publishing", "published", "failed", "canceled"] as const;
export const contentPosts = pgTable(
  "content_posts",
  {
    id: text("id").primaryKey(),
    revisionId: text("revision_id").notNull().references(() => contentRevisions.id),
    channel: text("channel").notNull(),
    status: text("status", { enum: states }).notNull().default("draft"),
    scheduledAt: tstz("scheduled_at"),
    publishedAt: tstz("published_at"),
    postUrl: text("post_url"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    index("content_posts_schedule_idx").on(t.scheduledAt).where(sql`status = 'scheduled'`),
    check("content_posts_id_check", opaqueId("id")),
    check("content_posts_channel_check", opaqueId("channel")),
    check("content_posts_status_check", oneOf("status", states)),
    check("content_posts_publication_check", sql`(status <> 'scheduled' or scheduled_at is not null)
      and (status = 'published') = (published_at is not null) and (post_url is null or status = 'published')`),
    check("content_posts_url_check", sql`length(post_url) <= 512 and post_url ~ '^https://[A-Za-z0-9-]+([.][A-Za-z0-9-]+)+(/[A-Za-z0-9._~@:/?=&%+-]*)?$'`),
    check("content_posts_times_check", usableTimes("scheduled_at", "published_at", "created_at", "updated_at")),
  ],
);
