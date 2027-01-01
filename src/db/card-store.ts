import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { CardKeys } from "../cards/keys.js";
import type { CardGrant } from "../cards/ledger.js";
import type { PlaneCDatabase } from "./client.js";
import { newId } from "./ids.js";
import { PostgresMailOutbox } from "./mail-store.js";
import { cardBatches, cardEntitlements as cards, customers, orderFences, orderItems, orders } from "./schema.js";

/** Why a person has to look at a paid order. Orders under a refund or a dispute are not in this list. */
export type WaitingReason =
  | "no_customer"
  | "no_address"
  /** Cards on a shelf were printed earlier, with links of their own. */
  | "from_stock"
  | "edition_unavailable"
  | "card_withdrawn"
  /** Nothing stands in its way, so the worker should have made its cards or switched them on. */
  | "not_made"
  | "not_switched_on";

/** Made for an order but never on. A card that was restricted is not among them, and only an owner can bring it back. */
const neverOn = and(eq(cards.status, "pending_durable"), isNull(cards.restrictedAt));

/** Null if the order `o` can go on. The same for making its cards and for switching them on. */
const obstacle: SQL = sql`case
  when o.customer_id is null then 'no_customer'
  when not exists (select 1 from order_recipients r where r.order_id = o.id) then 'no_address'
  when exists (select 1 from order_items i join print_inventory p on p.sku = i.sku
    where i.order_id = o.id and p.stock_mode <> 'pod_unlimited') then 'from_stock'
  when exists (select 1 from order_items i where i.order_id = o.id and not exists (
    select 1 from edition_pointers e where e.edition_id = i.edition_id and e.status = 'active')) then 'edition_unavailable'
  when exists (select 1 from card_entitlements c where c.order_id = o.id and c.status = 'withdrawn') then 'card_withdrawn'
end`;
const toMake: SQL = sql`o.status = 'paid' and not exists (select 1 from card_entitlements c where c.order_id = o.id)`;
const toSwitchOn: SQL = sql`o.id in (select c.order_id from card_entitlements c where c.status = 'pending_durable' and c.restricted_at is null)`;

/** The cards of paid orders, from the payment until they can play. */
export class PostgresCardStore {
  private readonly mail: PostgresMailOutbox;

  constructor(private readonly database: PlaneCDatabase, emailHmacKey: Buffer) {
    this.mail = new PostgresMailOutbox(database, emailHmacKey);
  }

  private async next(due: SQL, seen: readonly string[], limit: number): Promise<string[]> {
    const { rows } = await this.database.db.execute<{ id: string }>(sql`select o.id from orders o
      where ${due} and o.id <> all(${sql.param([...seen])}::text[]) and (${obstacle}) is null and rapt_orders_may_play_or_print(o.id)
      order by o.paid_at, o.id limit ${limit}`);
    return rows.map(({ id }) => id);
  }

  /** Paid orders that need cards, oldest first, without those in `seen`. */
  ordersToMake(seen: readonly string[] = [], limit = 20): Promise<string[]> {
    return this.next(toMake, seen, limit);
  }

  /** Orders with cards that were never on. */
  ordersToSwitchOn(seen: readonly string[] = [], limit = 20): Promise<string[]> {
    return this.next(toSwitchOn, seen, limit);
  }

  /**
   * Makes one card for each printed copy, all of them still off, and returns how many. Zero if another worker was first or
   * the order has changed. The order leaves `paid` in the same transaction, so it gets its cards once.
   */
  make(orderId: string, keys: CardKeys): Promise<number> {
    return this.database.withTransaction(async (tx) => {
      const locked = await tx.execute(sql`select 1 from orders where id = ${orderId} for no key update skip locked`);
      if (locked.rows.length === 0) return 0;
      // In a statement of its own, which sees what was committed before the lock.
      const due = await tx.execute(sql`select 1 from orders o where o.id = ${orderId} and ${toMake} and (${obstacle}) is null
        and rapt_orders_may_play_or_print(o.id)`);
      if (due.rows.length === 0) return 0;
      const lines = await tx
        .select({ id: orderItems.id, editionId: orderItems.editionId, quantity: orderItems.quantity, generation: orderFences.orderGeneration })
        .from(orderItems).innerJoin(orderFences, eq(orderFences.orderId, orderItems.orderId))
        .where(eq(orderItems.orderId, orderId)).orderBy(orderItems.lineNumber);
      let made = 0;
      for (const { id: orderItemId, editionId, quantity, generation } of lines) {
        const batchId = newId("batch");
        await tx.insert(cardBatches).values({ id: batchId, editionId, keyId: keys.keyId, quantity });
        await tx.insert(cards).values(Array.from({ length: quantity }, () => {
          const copyId = newId("copy");
          return {
            copyId, orderId, orderItemId, orderGeneration: generation, editionId, batchId, keyId: keys.keyId,
            secretHmacHex: keys.hashOf(keys.secretOf(copyId)), status: "pending_durable",
          };
        }));
        made += quantity;
      }
      await tx.update(orders).set({ status: "generating" }).where(eq(orders.id, orderId));
      return made;
    });
  }

  /** What the ledger has to know before these cards are switched on: each batch, then its cards. Always the same. */
  async grants(orderId: string): Promise<CardGrant[]> {
    const rows = await this.database.db
      .select({ copyId: cards.copyId, hash: cards.secretHmacHex, editionId: cards.editionId, batchId: cards.batchId, keyId: cards.keyId, size: cardBatches.quantity })
      .from(cards).innerJoin(cardBatches, eq(cardBatches.id, cards.batchId))
      .where(and(eq(cards.orderId, orderId), neverOn)).orderBy(cards.batchId, cards.copyId);
    return rows.flatMap((row, index): CardGrant[] => {
      const { copyId, editionId, batchId } = row;
      const card: CardGrant = {
        opId: `card-copy-${copyId}`, opType: "CREDENTIAL_MAPPED",
        payload: { credential_hash: row.hash, copy_id: copyId, order_id: orderId, edition_id: editionId, batch_id: batchId },
      };
      if (rows[index - 1]?.batchId === batchId) return [card];
      return [{
        opId: `card-batch-${batchId}`, opType: "BATCH_MINTED",
        payload: { batch_id: batchId, edition_id: editionId, key_id: row.keyId, size: row.size },
      }, card];
    });
  }

  /**
   * Switches on the cards that the ledger has recorded, and puts the confirmation for the buyer in the outbox with them.
   * Returns how many. A card that was withdrawn in the meantime stays off. A refund or a deletion refuses all of them.
   */
  switchOn(orderId: string, recorded: readonly string[]): Promise<number> {
    return this.database.withTransaction(async (tx) => {
      await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, orderId)).for("no key update");
      const on = await tx.update(cards).set({ status: "active" })
        .where(and(eq(cards.orderId, orderId), neverOn, inArray(cards.copyId, [...recorded]))).returning({ id: cards.copyId });
      if (on.length === 0) return 0;
      const [order] = await tx
        .select({ customerId: customers.id, recipientEmail: customers.email, orderGeneration: orderFences.orderGeneration })
        .from(orders).innerJoin(customers, eq(customers.id, orders.customerId))
        .innerJoin(orderFences, eq(orderFences.orderId, orders.id)).where(eq(orders.id, orderId));
      if (!order) throw new Error("An order with cards has no customer");
      // Not to an erased or blocked address. The cards go on without it.
      await this.mail.enqueue({
        ...order, id: newId("mail"), templateName: "order_confirmation", idempotencyKey: `order_confirmation/${orderId}`,
        orderId, templateRefs: { order_id: orderId },
      }, tx);
      return on.length;
    });
  }

  /** Paid orders that stand still for longer than `minutes`, oldest first, and how many there are. */
  async waiting(minutes: number, limit: number): Promise<{ count: number; orders: { orderId: string; reason: WaitingReason }[] }> {
    const { rows } = await this.database.db.execute<{ id: string; reason: WaitingReason; count: number }>(sql`
      select o.id, coalesce(${obstacle}, case o.status when 'paid' then 'not_made' else 'not_switched_on' end) as reason,
        (count(*) over ())::int as count
      from orders o where (o.status = 'paid' or ${toSwitchOn}) and o.paid_at < now() - make_interval(mins => ${minutes})
        and rapt_orders_may_play_or_print(o.id)
      order by o.paid_at, o.id limit ${limit}`);
    return { count: rows[0]?.count ?? 0, orders: rows.map(({ id, reason }) => ({ orderId: id, reason })) };
  }
}
