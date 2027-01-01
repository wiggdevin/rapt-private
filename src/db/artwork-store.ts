import { and, desc, eq, sql } from "drizzle-orm";
import type { ArtworkPlacement } from "../cards/artwork.js";
import type { PlaneCDatabase } from "./client.js";
import { DatabaseUsageError } from "./errors.js";
import { allOn, nextOrders, personalized, unqueued, type WhichOrders } from "./order-steps.js";
import { cardEntitlements as cards, editionPointers as editions, printArtworks as artworks, type printJobs } from "./schema.js";

export interface Artwork {
  revision: number;
  contentSha256: string;
  placement: ArtworkPlacement;
}

/**
 * `unchecked`: drawn, and the quality check has not said anything yet. `refused`: by the check or by a person.
 * `approved` is what the rows say. Only the gate knows whether that still counts.
 */
export type ArtworkState = "unchecked" | "in_review" | "approved" | "refused";

/** A card that is in no print job yet. */
export type CardToPrint = {
  copyId: string;
  keyId: string;
  secretHash: string;
  editionId: string;
  designId: string;
  orderItemId: string;
  orderGeneration: number;
  sku: string;
  vendor: (typeof printJobs.$inferSelect)["vendor"];
  fulfillmentMode: string;
} & ({ state: "none"; artwork: null; recipe: null } | { state: ArtworkState; artwork: Artwork; recipe: string });

/** The artwork of the cards of paid orders, until they are in a print job. */
export class PostgresArtworkStore {
  constructor(private readonly database: PlaneCDatabase) {}

  /** Orders with artwork to draw or check, or with every card approved. One that waits for a person is not among them. */
  ordersToPrepare(recipe: string, which: WhichOrders = {}): Promise<string[]> {
    return nextOrders(this.database, sql`o.status = 'generating' and ${allOn} and not ${personalized} and exists (
      select 1 from ${unqueued} u having bool_and(u.state = 'approved')
        or bool_or(u.state in ('none', 'unchecked') or (u.state = 'refused' and u.recipe <> ${recipe})))`, which);
  }

  /** In the order of the lines, so that cards of one design follow each other. */
  async cardsToPrint(orderId: string): Promise<CardToPrint[]> {
    const { rows } = await this.database.db.execute<Record<string, unknown>>(sql`
      select u.copy_id as "copyId", u.key_id as "keyId", u.secret_hmac_hex as "secretHash", u.edition_id as "editionId",
        e.design_id as "designId", u.order_item_id as "orderItemId", u.order_generation as "orderGeneration", u.sku,
        p.vendor, o.fulfillment_mode as "fulfillmentMode", u.state, u.recipe, case when u.revision is not null then
          jsonb_build_object('revision', u.revision, 'contentSha256', u.content_sha256, 'placement', u.placement) end as artwork
      from orders o cross join lateral ${unqueued} u
        join edition_pointers e on e.edition_id = u.edition_id join print_inventory p on p.sku = u.sku
      where o.id = ${orderId} order by u.line_number, u.copy_id`);
    return rows as CardToPrint[];
  }

  /**
   * Call it when the file is stored. Returns the artwork that counts, which is another worker's if that one was first.
   */
  record({ copyId, orderId, orderGeneration, recipe, ...artwork }: Artwork & {
    copyId: string; orderId: string; orderGeneration: number; recipe: string;
  }): Promise<Artwork> {
    return this.database.withTransaction(async (tx) => {
      await tx.insert(artworks).values({ copyId, orderId, orderGeneration, recipe, ...artwork })
        .onConflictDoNothing({ target: [artworks.copyId, artworks.revision] });
      const [last] = await tx.select({ revision: artworks.revision, contentSha256: artworks.contentSha256, placement: artworks.placement })
        .from(artworks).where(eq(artworks.copyId, copyId)).orderBy(desc(artworks.revision)).limit(1);
      if (!last) throw new DatabaseUsageError("The artwork was not stored");
      return last;
    });
  }

  /** The card that a file was drawn for. */
  async cardOf(file: { orderId: string; orderGeneration: number; contentSha256: string }) {
    const [card] = await this.database.db
      .select({ copyId: cards.copyId, keyId: cards.keyId, secretHash: cards.secretHmacHex, editionId: cards.editionId, designId: editions.designId })
      .from(artworks).innerJoin(cards, eq(cards.copyId, artworks.copyId)).innerJoin(editions, eq(editions.editionId, cards.editionId))
      .where(and(eq(artworks.contentSha256, file.contentSha256), eq(artworks.orderId, file.orderId), eq(artworks.orderGeneration, file.orderGeneration)));
    return card ?? null;
  }
}
