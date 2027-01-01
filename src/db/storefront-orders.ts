import { createHash } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { isChargeable } from "../stripe/config.js";
import type { PlaneCDatabase, PlaneCTransaction } from "./client.js";
import { newId } from "./ids.js";
import { orderCheckouts, orderFences, orderItems, orders, printInventory } from "./schema.js";

/** One product of a cart. The product id of the shop is our SKU. */
export interface CartLine {
  productId: string;
  quantity: number;
}

export type OrderStage = "pending" | "paid" | "printing" | "shipped" | "delivered" | "cancelled" | "refunded";

/** What the shop shows for each state of an order. Work before the printer stays "paid" to the buyer. */
const STAGES: Record<string, OrderStage> = {
  pending_payment: "pending",
  // Final: no later payment reopens it.
  payment_failed: "cancelled",
  paid: "paid",
  generating: "paid",
  qa_flagged: "paid",
  printing: "printing",
  shipped: "shipped",
  delivered: "delivered",
  canceled: "cancelled",
  refunded: "refunded",
};

export type StorefrontRefusal =
  /** Not in the catalog, switched off, without a price or out of stock. The buyer is not told which. */
  | "product_unavailable"
  /** The key was used for a cart with other products. */
  | "idempotency_key_reused"
  /** This key's order was stopped. A new purchase needs a new key. */
  | "order_not_payable";

export class StorefrontOrderError extends Error {
  override readonly name = "StorefrontOrderError";
  constructor(readonly code: StorefrontRefusal) {
    super(code);
  }
}

export interface PlacedOrder {
  orderId: string;
  /** The page of an order that is paid already. Null if the order still has to go to checkout. */
  paidOn: { id: string; url: string } | null;
}

/** Long enough for every delayed payment method. A payment after this finds a closed order, and a person refunds it. */
export const ABANDONED_AFTER_DAYS = 15;

/**
 * The order of a key. One key is one primary key, so the database itself allows one order for each. The key opens the
 * checkout page again, so only its hash is stored and sent to Stripe.
 */
export const storefrontOrderId = (idempotencyKey: string): string =>
  `ord_${createHash("sha256").update(`storefront-order/${idempotencyKey}`).digest("hex").slice(0, 60)}`;

const sameCart = (stored: { sku: string; quantity: number }[], cart: readonly CartLine[]) => {
  const wanted = new Map(cart.map(({ productId, quantity }) => [productId, quantity]));
  return stored.length === cart.length && stored.every(({ sku, quantity }) => wanted.get(sku) === quantity);
};

/** The orders of the public shop. They hold no personal data until Stripe reports the payment. */
export class PostgresStorefrontOrders {
  constructor(private readonly database: PlaneCDatabase) {}

  /**
   * Makes the order of this key, priced from the catalog, or finds the one it made before. The same key and cart always
   * give the same order, also at the same moment and after the catalog has changed. Each product is in the cart once.
   */
  async place(idempotencyKey: string, cart: readonly CartLine[]): Promise<PlacedOrder> {
    const orderId = storefrontOrderId(idempotencyKey);
    return this.database.withTransaction(async (tx) => {
      // A second request with this key waits here until the first has committed.
      await tx.insert(orderFences).values({ orderId }).onConflictDoNothing();
      const made = await tx.insert(orders).values({ id: orderId }).onConflictDoNothing().returning({ id: orders.id });
      if (made.length === 0) return this.find(tx, orderId, cart);

      const products = await tx.select().from(printInventory).where(inArray(printInventory.sku, cart.map((l) => l.productId)));
      const bySku = new Map(products.map((product) => [product.sku, product]));
      let amountMinor = 0;
      const lines = cart.map(({ productId, quantity }, index) => {
        const product = bySku.get(productId);
        // Not a reservation: stock is taken when the order is fulfilled.
        const inStock = product?.stockMode !== "physical_stock" || product.onHandQty - product.reservedQty >= quantity;
        if (!product?.active || product.currency !== "USD" || product.retailPriceCents < 1 || !inStock) {
          throw new StorefrontOrderError("product_unavailable");
        }
        amountMinor += product.retailPriceCents * quantity;
        return {
          id: newId("item"), orderId, lineNumber: index + 1, sku: product.sku, editionId: product.editionId,
          quantity, unitPriceCents: product.retailPriceCents,
        };
      });
      if (!isChargeable({ amountMinor, currency: "USD" })) throw new StorefrontOrderError("product_unavailable");
      await tx.insert(orderItems).values(lines);
      return { orderId, paidOn: null };
    });
  }

  private async find(tx: PlaneCTransaction, orderId: string, cart: readonly CartLine[]): Promise<PlacedOrder> {
    const stored = await tx.select({ sku: orderItems.sku, quantity: orderItems.quantity }).from(orderItems)
      .where(eq(orderItems.orderId, orderId));
    if (!sameCart(stored, cart)) throw new StorefrontOrderError("idempotency_key_reused");
    const [order] = await tx
      .select({ status: orders.status, state: orderFences.deletionState, id: orderCheckouts.sessionId, url: orderCheckouts.sessionUrl })
      .from(orders).innerJoin(orderFences, eq(orderFences.orderId, orders.id))
      .leftJoin(orderCheckouts, eq(orderCheckouts.orderId, orders.id)).where(eq(orders.id, orderId));
    const stage = order && STAGES[order.status];
    if (order?.state !== "ACTIVE" || !stage || stage === "cancelled" || stage === "refunded") {
      throw new StorefrontOrderError("order_not_payable");
    }
    if (stage === "pending") return { orderId, paidOn: null };
    if (order.id === null || order.url === null) throw new StorefrontOrderError("order_not_payable");
    return { orderId, paidOn: { id: order.id, url: order.url } };
  }

  /** What the shop may know about the order of a checkout page, or null. The session id is the buyer's only proof. */
  async status(checkoutSessionId: string): Promise<{ stage: OrderStage; items: CartLine[] } | null> {
    const rows = await this.database.db
      .select({ status: orders.status, productId: orderItems.sku, quantity: orderItems.quantity })
      .from(orders).innerJoin(orderItems, eq(orderItems.orderId, orders.id))
      .where(eq(orders.stripeCheckoutSessionId, checkoutSessionId)).orderBy(orderItems.lineNumber);
    const stage = rows[0] && STAGES[rows[0].status];
    return stage ? { stage, items: rows.map(({ productId, quantity }) => ({ productId, quantity })) } : null;
  }

  /**
   * Cancels shop orders nobody paid for, oldest first, and returns how many. Call it again while it returns `limit`.
   * They hold no personal data. It skips an order that is being paid at this moment.
   */
  async cancelAbandoned(limit = 500): Promise<number> {
    const { rowCount } = await this.database.withTransaction((tx) => tx.execute(sql`
      update ${orders} set status = 'canceled' where id in (
        select id from ${orders} where status = 'pending_payment' and customer_id is null
          and created_at < now() - make_interval(days => ${ABANDONED_AFTER_DAYS})
        order by created_at limit ${limit} for no key update skip locked)`));
    return rowCount ?? 0;
  }
}
