import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import type { CardKeys } from "../cards/keys.js";
import type { CardGrant } from "../cards/ledger.js";
import type { PlaneCDatabase } from "./client.js";
import { newId } from "./ids.js";
import { PostgresMailOutbox } from "./mail-store.js";
import { cardBatches, cardEntitlements as cards, customers, orderFences, orderItems, orders } from "./schema.js";

/** Why a person has to look at a paid order. Orders under a refund or a dispute are not in this list. */
export type WaitingReason =
  | "no_customer"
  | "customer_erased"
  | "no_address"
  /** Cards on a shelf were printed earlier, with links of their own. */
  | "from_stock"
  | "edition_unavailable"
  | "card_withdrawn"
  /** It has cards, but not one for each copy of each line. */
  | "cards_incomplete"
  /** Nothing stands in its way, so the worker should have made its cards or switched them on. */
  | "not_made"
  | "not_switched_on";

/** Made for an order but never on. A card that was restricted is not among them, and only an owner can bring it back. */
const neverOn = and(eq(cards.status, "pending_durable"), isNull(cards.restrictedAt));

const hasCards: SQL = sql`exists (select 1 from card_entitlements c where c.order_id = o.id)`;
/** Some line of the order `o` has more or fewer cards than copies. */
const linesShort: SQL = sql`exists (select 1 from order_items i where i.order_id = o.id
  and i.quantity <> (select count(*) from card_entitlements c where c.order_item_id = i.id))`;

/** Null if the order `o` can go on. The same for making its cards and for switching them on. */
const obstacle: SQL = sql`case
  when o.customer_id is null then 'no_customer'
  when exists (select 1 from customers b where b.id = o.customer_id and b.erased_at is not null) then 'customer_erased'
  when not exists (select 1 from order_recipients r where r.order_id = o.id) then 'no_address'
  when exists (select 1 from order_items i join print_inventory p on p.sku = i.sku
    where i.order_id = o.id and p.stock_mode <> 'pod_unlimited') then 'from_stock'
  when exists (select 1 from order_items i where i.order_id = o.id and not exists (
    select 1 from edition_pointers e where e.edition_id = i.edition_id and e.status = 'active')) then 'edition_unavailable'
  when exists (select 1 from card_entitlements c where c.order_id = o.id
    and (c.status = 'withdrawn' or (c.status <> 'active' and c.restricted_at is not null))) then 'card_withdrawn'
  when ${hasCards} and ${linesShort} then 'cards_incomplete'
end`;
/**
 * The payment stands. A full refund or a lost dispute can be reported before the restriction that follows from it, so the
 * reports count too, as in `rapt_media_check`. That one locks, and has the last word when the cards go on.
 */
const paymentStands: SQL = sql`rapt_orders_may_play_or_print(o.id) and not exists (
  select 1 from payments p where p.order_id = o.id and (
    exists (select 1 from disputes d where d.status = 'lost'
      and (d.stripe_payment_intent_id = p.stripe_payment_intent_id or d.stripe_charge_id = p.stripe_charge_id))
    or exists (select 1 from refund_totals t where (t.fully_refunded or t.refunded_cents >= p.amount_cents)
      and (t.stripe_payment_intent_id = p.stripe_payment_intent_id or t.stripe_charge_id = p.stripe_charge_id))
    or (select sum(r.amount_cents) from refunds r where r.status = 'succeeded'
      and (r.stripe_payment_intent_id = p.stripe_payment_intent_id or r.stripe_charge_id = p.stripe_charge_id)) >= p.amount_cents))`;
const toMake: SQL = sql`o.status = 'paid' and not ${hasCards}`;
const toSwitchOn: SQL = sql`o.id in (select c.order_id from card_entitlements c where c.order_id is not null and c.status = 'pending_durable' and c.restricted_at is null)`;

export interface WhichOrders {
  without?: readonly string[];
  only?: string;
  limit?: number;
}

/** The cards of paid orders, from the payment until they can play. */
export class PostgresCardStore {
  private readonly mail: PostgresMailOutbox;

  constructor(private readonly database: PlaneCDatabase, emailHmacKey: Buffer) {
    this.mail = new PostgresMailOutbox(database, emailHmacKey);
  }

  private async next(due: SQL, { without = [], only, limit = 20 }: WhichOrders): Promise<string[]> {
    const wanted = only === undefined ? sql`o.id <> all(${sql.param([...without])}::text[])` : sql`o.id = ${only}`;
    const { rows } = await this.database.db.execute<{ id: string }>(sql`select o.id from orders o
      where ${due} and ${wanted} and (${obstacle}) is null and ${paymentStands}
      order by o.paid_at, o.id limit ${limit}`);
    return rows.map(({ id }) => id);
  }

  /** Paid orders that need cards, oldest first. */
  ordersToMake(which: WhichOrders = {}): Promise<string[]> {
    return this.next(toMake, which);
  }

  /** Orders with cards that were never on. */
  ordersToSwitchOn(which: WhichOrders = {}): Promise<string[]> {
    return this.next(toSwitchOn, which);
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
        and ${paymentStands}`);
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
   * Switches on the cards of an order, all of them or none, and puts the confirmation for the buyer in the outbox with
   * them. Returns how many. Zero if the order has changed since `recorded` went to the ledger, or another worker was first.
   */
  switchOn(orderId: string, recorded: readonly string[]): Promise<number> {
    return this.database.withTransaction(async (tx) => {
      await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, orderId)).for("no key update");
      // Erasing the buyer waits for no lock, so it either came first and is seen below, or is tried again after the commit.
      await tx.execute(sql`select 1 from customers where id = (select customer_id from orders where id = ${orderId}) for share`);
      // In a statement of its own, which sees what was committed before the locks. No card can join the order after it. A
      // change of stock a moment later is the same as one right after the commit, so it is not locked. A refund is not,
      // because it has to find the cards that it takes off. `rapt_media_check` below sees to that.
      const due = await tx.execute(sql`select 1 from orders o where o.id = ${orderId} and ${toSwitchOn} and (${obstacle}) is null
        and not exists (select 1 from card_entitlements c where c.order_id = o.id and c.status <> 'active'
          and c.copy_id <> all(${sql.param([...recorded])}::text[]))`);
      if (due.rows.length === 0) return 0;
      const on = await tx.update(cards).set({ status: "active" }).where(and(eq(cards.orderId, orderId), neverOn)).returning({ id: cards.copyId });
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
      // A mail that is refused takes its own check with it. This one stays, and its locks keep a refund out until the commit.
      await tx.execute(sql`select rapt_media_check(${orderId}, ${order.orderGeneration}, null)`);
      return on.length;
    });
  }

  /**
   * Paid orders whose cards are not all on after `minutes`, and how many there are. The oldest of each reason come first,
   * so that many orders with one reason do not hide the others.
   */
  async waiting(minutes: number, limit: number): Promise<{ count: number; orders: { orderId: string; reason: WaitingReason }[] }> {
    const { rows } = await this.database.db.execute<{ id: string; reason: WaitingReason; count: number }>(sql`
      with waiting as (
        select o.id, o.paid_at, coalesce(${obstacle}, case when ${hasCards} then 'not_switched_on' else 'not_made' end) as reason
        from orders o where o.status in ('paid', 'generating') and o.paid_at < now() - make_interval(mins => ${minutes})
          and (not ${hasCards} or ${linesShort} or exists (select 1 from card_entitlements c where c.order_id = o.id and c.status <> 'active'))
          and ${paymentStands})
      select id, reason, (count(*) over ())::int as count from waiting
      order by row_number() over (partition by reason order by paid_at, id), paid_at, id limit ${limit}`);
    return { count: rows[0]?.count ?? 0, orders: rows.map(({ id, reason }) => ({ orderId: id, reason })) };
  }
}
