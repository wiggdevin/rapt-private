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
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  () => [
    check("stripe_sweep_cursor_id_check", sql`id = 'events'`),
    check("stripe_sweep_cursor_from_check", sql`next_from between 0 and 253402300799`),
  ],
);
