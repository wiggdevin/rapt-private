import { sql } from "drizzle-orm";
import { bigint, check, pgTable, text } from "drizzle-orm/pg-core";
import { createdAtColumn, updatedAtColumn } from "./columns.js";

/** Where the next sweep of Stripe's events has to begin. One row, the same for every worker and after a restart. */
export const stripeSweepCursor = pgTable(
  "stripe_sweep_cursor",
  {
    id: text("id").primaryKey().default("events"),
    /** Unix seconds, as Stripe counts. */
    nextFrom: bigint("next_from", { mode: "number" }).notNull(),
    /** What Stripe no longer had when a sweep got to it. It stays until somebody has looked it up and clears both. */
    lostFrom: bigint("lost_from", { mode: "number" }),
    lostBefore: bigint("lost_before", { mode: "number" }),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  () => [
    check("stripe_sweep_cursor_id_check", sql`id = 'events'`),
    check("stripe_sweep_cursor_from_check", sql`next_from between 0 and 253402300799`),
    check(
      "stripe_sweep_cursor_lost_check",
      sql`(lost_from is null and lost_before is null) or (lost_from >= 0 and lost_before > lost_from and lost_before <= 253402300799) is true`,
    ),
  ],
);
