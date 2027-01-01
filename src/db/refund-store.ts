import { eq, sql, type SQL } from "drizzle-orm";
import type { RefundIssuedInput } from "../emails/index.js";
import type { PlaneCDatabase } from "./client.js";
import { safeDbError } from "./errors.js";
import { newId } from "./ids.js";
import { PostgresMailOutbox } from "./mail-store.js";
import { customers, orders, payments, refunds } from "./schema.js";

const AT_ONCE = 100;
/** Somebody can still take back a refund that was clicked by mistake. Then there is nothing to tell. */
const TOLD_AFTER = sql`interval '15 minutes'`;
/** An older one is no news, and mail is not kept longer than this either. */
const TOLD_WITHIN = sql`interval '7 days'`;
/** How long a full refund has to stand before the order is over. What follows from that cannot be undone. */
const SETTLED_AFTER = sql`interval '1 day'`;

const deletionBegan = new Set(["order_not_active", "email_outbox_generation_check"]);

/** The refund `r` is about the payment `p`, by the rules the books use: one id is equal, and neither is another one. */
const ofPayment: SQL = sql`(r.stripe_payment_intent_id = p.stripe_payment_intent_id or r.stripe_charge_id = p.stripe_charge_id)
  and coalesce(r.stripe_payment_intent_id, p.stripe_payment_intent_id) = p.stripe_payment_intent_id
  and coalesce(r.stripe_charge_id, p.stripe_charge_id) = p.stripe_charge_id
  and r.currency = p.currency and r.amount_cents <= p.amount_cents`;

/**
 * All of the payment `p` went back, and no report about it is younger than a day. That counts from when it was stored,
 * not from when Stripe made it: after an outage, the one that takes a refund back can still be waiting in the inbox.
 */
const settledInFull: SQL = sql`(select sum(r.amount_cents) from refunds r where r.status = 'succeeded' and ${ofPayment}) >= p.amount_cents
  and not exists (select 1 from refunds r where ${ofPayment} and r.updated_at > now() - ${SETTLED_AFTER})`;

const keyOf = (orderId: string, refundId: string): string => `refund_issued/${orderId}/${refundId}`;

/** What the books say about refunds, carried over to the order and its buyer. Refunds themselves are made at Stripe. */
export class PostgresRefundStore {
  private readonly mail: PostgresMailOutbox;

  constructor(private readonly database: PlaneCDatabase, emailHmacKey: Buffer) {
    this.mail = new PostgresMailOutbox(database, emailHmacKey);
  }

  /** Queues one mail for each refund, also for a part of the price. Returns how many, and how many refunds it looked at. */
  async tellBuyers(without: readonly string[]): Promise<{ told: number; seen: string[] }> {
    const { rows } = await this.database.db.execute<{
      refundId: string; orderId: string; orderGeneration: number; customerId: string; recipientEmail: string;
    }>(sql`select r.stripe_refund_id as "refundId", o.id as "orderId", f.order_generation as "orderGeneration",
        c.id as "customerId", c.email as "recipientEmail"
      from refunds r join payments p on ${ofPayment} join orders o on o.id = p.order_id
        join order_fences f on f.order_id = o.id and f.deletion_state = 'ACTIVE'
        join customers c on c.id = o.customer_id and c.erased_at is null
      where r.status = 'succeeded' and r.amount_cents > 0
        and r.updated_at between now() - ${TOLD_WITHIN} and now() - ${TOLD_AFTER}
        and r.stripe_refund_id <> all(${sql.param([...without])}::text[])
        and not exists (select 1 from email_outbox m where m.idempotency_key = 'refund_issued/' || o.id || '/' || r.stripe_refund_id)
      order by r.updated_at, r.stripe_refund_id limit ${AT_ONCE}`);
    let told = 0;
    for (const { refundId, orderId, ...to } of rows) {
      try {
        const result = await this.mail.enqueue({
          ...to, id: newId("mail"), templateName: "refund_issued", idempotencyKey: keyOf(orderId, refundId), orderId,
          templateRefs: { order_id: orderId },
        });
        if (result === "created") told++;
      } catch (error) {
        // Its deletion began meanwhile. That raised the generation too.
        if (!deletionBegan.has(safeDbError(error).constraint ?? "")) throw error;
      }
    }
    return { told, seen: rows.map(({ refundId }) => refundId) };
  }

  /** Orders whose whole payment went back become `refunded`. That is final. Returns how many. */
  async finish(): Promise<number> {
    const { rowCount } = await this.database.withTransaction((tx) => tx.execute(sql`
      update orders set status = 'refunded' where id in (
        select o.id from orders o join payments p on p.order_id = o.id
          where o.paid_at is not null and o.status <> 'refunded' and ${settledInFull}
          order by o.id limit ${AT_ONCE} for no key update of o skip locked)`));
    return rowCount ?? 0;
  }
}

/** What the mail about a refund says, read when it is sent. Null if the refund did not stand. */
export async function refundIssuedOf(database: PlaneCDatabase, orderId: string, refundId: string): Promise<RefundIssuedInput | null> {
  const [row] = await database.db.select({
    amountCents: refunds.amountCents, currency: refunds.currency, status: refunds.status, paidCents: payments.amountCents, name: customers.name,
  }).from(orders)
    .innerJoin(payments, eq(payments.orderId, orders.id))
    .innerJoin(refunds, eq(refunds.stripeRefundId, refundId))
    .leftJoin(customers, eq(customers.id, orders.customerId))
    .where(eq(orders.id, orderId));
  if (row?.status !== "succeeded") return null;
  const { amountCents, paidCents, currency } = row;
  const customerName = row.name?.trim();
  return { orderId, refundId, refund: { amountCents, paidCents, currency }, ...(customerName && { customerName }) };
}
