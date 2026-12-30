/**
 * Plane C Postgres schema (Drizzle). Split by domain under ./schema/, re-exported here so
 * `drizzle.config.ts` and `src/index.ts` keep one entry point.
 *
 * Only tables are exported. Rules Drizzle cannot express (state transitions, append-only
 * tables, cross-row totals, grants) live in the hand-written SQL migrations in /drizzle and are
 * described in docs/db/schema.md.
 */
export * from "./schema/auth.js";
export * from "./schema/inventory.js";
export * from "./schema/cards.js";
export * from "./schema/orders.js";
export * from "./schema/payments.js";
export * from "./schema/print.js";
export * from "./schema/media.js";
export * from "./schema/deletion.js";
export * from "./schema/qa.js";
export * from "./schema/email.js";
export * from "./schema/crm.js";
export * from "./schema/content.js";
export * from "./schema/audit.js";
