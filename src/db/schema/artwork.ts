import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, primaryKey, text, unique } from "drizzle-orm/pg-core";
import type { ArtworkPlacement } from "../../cards/artwork.js";
import { cardEntitlements } from "./cards.js";
import { createdAtColumn, hex64 } from "./columns.js";
import { orders } from "./orders.js";

/**
 * The file that was drawn for a card: `orders/<order>/<content_sha256>.png`. Append-only, the highest revision counts. A new
 * one is drawn only when the last one may not be printed. What the quality check said about it is in `qa_decisions`.
 */
export const printArtworks = pgTable(
  "print_artworks",
  {
    copyId: text("copy_id").notNull().references(() => cardEntitlements.copyId),
    revision: integer("revision").notNull(),
    orderId: text("order_id").notNull().references(() => orders.id),
    orderGeneration: integer("order_generation").notNull(),
    contentSha256: text("content_sha256").notNull(),
    /** Where things are on it. The quality check gets exactly this, also after a crash. Never the link. */
    placement: jsonb("placement").$type<ArtworkPlacement>().notNull(),
    /** Hash of everything that a second try can change: how we draw, the designs and the settings of the quality check. */
    recipe: text("recipe").notNull(),
    createdAt: createdAtColumn(),
  },
  (t) => [
    primaryKey({ columns: [t.copyId, t.revision] }),
    // One file belongs to one card, as in `print_job_items`.
    unique("print_artworks_content_key").on(t.contentSha256),
    index("print_artworks_order_idx").on(t.orderId),
    // So a mistake cannot draw the same card forever.
    check("print_artworks_revision_check", sql`revision between 1 and 100`),
    check("print_artworks_content_check", hex64("content_sha256")),
    check("print_artworks_recipe_check", hex64("recipe")),
    check("print_artworks_placement_check", sql`jsonb_typeof(placement) = 'object'`),
  ],
);
