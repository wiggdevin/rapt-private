import { and, desc, eq, sql } from "drizzle-orm";
import type { ArtworkPlacement } from "../cards/artwork.js";
import type { PlaneCDatabase, PlaneCTransaction } from "./client.js";
import { DatabaseUsageError } from "./errors.js";
import { allOn, nextOrders, obstacle, paymentStands, personalized, unqueued, type WhichOrders } from "./order-steps.js";
import { PostgresPrintStore } from "./print-store.js";
import { cardEntitlements as cards, editionPointers as editions, printArtworks as artworks, type printJobs } from "./schema.js";

/** The same number as in `print_artworks_revision_check`. */
export const MAX_REVISIONS = 100;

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
  /** Of every revision so far. */
  recipes: string[];
  /** The last revision is less than an hour old, which is longer than two versions of the worker run side by side. */
  fresh: boolean;
} & ({ state: "none"; artwork: null } | { state: ArtworkState; artwork: Artwork });

/** The printer takes an order in one request, with an entry for each card. */
const CARDS_IN_A_JOB = 100;

/** In the order in which each group begins. */
function groups<T, K>(all: readonly T[], keyOf: (one: T) => K): Map<K, T[]> {
  const found = new Map<K, T[]>();
  for (const one of all) found.set(keyOf(one), [...found.get(keyOf(one)) ?? [], one]);
  return found;
}

/** Whole lines, because a line can be in one open job only. A line has 99 cards at most. */
function packed(cards: readonly CardToPrint[]): CardToPrint[][] {
  const jobs: CardToPrint[][] = [];
  for (const line of groups(cards, ({ orderItemId }) => orderItemId).values()) {
    const last = jobs.at(-1);
    if (last && last.length + line.length <= CARDS_IN_A_JOB) last.push(...line);
    else jobs.push([...line]);
  }
  return jobs;
}

/** What the decision to queue a card was based on. */
const basis = (cards: readonly CardToPrint[]) =>
  JSON.stringify(cards.map((c) => [c.copyId, c.orderGeneration, c.vendor, c.fulfillmentMode, c.state, c.artwork?.contentSha256]));

/** The artwork of the cards of paid orders, until they are in a print job. */
export class PostgresArtworkStore {
  constructor(private readonly database: PlaneCDatabase) {}

  /** Orders with artwork to draw or check, or with every card approved. One that waits for a person is not among them. */
  ordersToPrepare(recipe: string, which: WhichOrders = {}): Promise<string[]> {
    return nextOrders(this.database, sql`o.status = 'generating' and ${allOn} and not ${personalized} and exists (
      select 1 from ${unqueued} u having bool_and(u.state = 'approved')
        or bool_or(u.state in ('none', 'unchecked') or (u.state = 'refused' and u.revision < ${MAX_REVISIONS} and ${recipe} <> all(u.recipes))))`, which);
  }

  /** In the order of the lines, so that cards of one design follow each other. */
  async cardsToPrint(orderId: string, db: PlaneCDatabase["db"] | PlaneCTransaction = this.database.db): Promise<CardToPrint[]> {
    const { rows } = await db.execute<Record<string, unknown>>(sql`
      select u.copy_id as "copyId", u.key_id as "keyId", u.secret_hmac_hex as "secretHash", u.edition_id as "editionId",
        e.design_id as "designId", u.order_item_id as "orderItemId", u.order_generation as "orderGeneration", u.sku,
        p.vendor, o.fulfillment_mode as "fulfillmentMode", u.state, u.recipes,
        coalesce(u.created_at > now() - interval '1 hour', false) as fresh, case when u.revision is not null then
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

  /**
   * Queues all cards of an order that are in no job yet, in one job or more for each printer, all of them or none. `checked` is what the
   * gate called printable. Zero if anything about it has changed since, and then nothing is queued. A product that changes
   * its printer meanwhile is not locked out: the order then counts as queued before the change, and a job keeps its printer.
   */
  queue(orderId: string, checked: readonly CardToPrint[]): Promise<number> {
    return this.database.withTransaction(async (tx) => {
      // The same locks as a new revision and another worker that queues. What follows sees what those committed.
      await tx.execute(sql`select 1 from orders where id = ${orderId} for no key update`);
      await tx.execute(sql`select 1 from order_fences where order_id = ${orderId} for update`);
      const due = await tx.execute(sql`select 1 from orders o where o.id = ${orderId} and o.status = 'generating' and ${allOn}
        and (${obstacle}) is null and ${paymentStands}`);
      const cards = due.rows.length > 0 ? await this.cardsToPrint(orderId, tx) : [];
      const [first] = cards;
      if (!first || cards.some(({ state }) => state !== "approved") || basis(cards) !== basis(checked)) return 0;
      const jobs = new PostgresPrintStore(this.database);
      const { orderGeneration, fulfillmentMode } = first;
      for (const [vendor, own] of groups(cards, (card) => card.vendor)) {
        const { rows } = await tx.execute<{ jobs: number }>(sql`select count(*)::int as jobs from print_jobs where order_id = ${orderId} and vendor = ${vendor}`);
        let number = rows[0]!.jobs;
        for (const part of packed(own)) {
          number++;
          // Also the reference at the printer and the id of an external copy. Both take 120 characters, and an order id has 64 at most.
          const id = `print_${orderId}_${vendor}_${number}`;
          if (id.length > 120) throw new DatabaseUsageError("The id of the print job is too long");
          await jobs.enqueuePrintJob({
            id, idempotencyKey: `print-${orderId}-${vendor}-${number}`, orderId, orderGeneration, vendor, fulfillmentMode,
            items: part.map(({ orderItemId, copyId, artwork }) => ({ orderItemId, copyId, artworkSha256: artwork!.contentSha256 })),
          }, tx);
        }
      }
      // Its locks keep a refund out until the commit.
      await tx.execute(sql`select rapt_media_check(${orderId}, ${first.orderGeneration}, null)`);
      return cards.length;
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
