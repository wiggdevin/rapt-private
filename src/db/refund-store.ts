import { sql, type SQL } from "drizzle-orm";
import type { RefundIssuedInput } from "../emails/index.js";
import { MailInvalidError } from "../mailer/types.js";
import type { PlaneCDatabase } from "./client.js";
import { safeDbError } from "./errors.js";
import { newId } from "./ids.js";
import { PostgresMailOutbox } from "./mail-store.js";

const AT_ONCE = 100;
/** Somebody can still take back a refund that was clicked by mistake. Then there is nothing to tell. */
const TOLD_AFTER = sql`interval '15 minutes'`;
/** How long a full refund has to stand before the order is over. What follows from that cannot be undone. */
const SETTLED_AFTER = sql`interval '1 day'`;

const deletionBegan = new Set(["order_not_active", "email_outbox_generation_check"]);

/** The refund `r` is money of the payment `p`, by the rules the books use: one id is equal, and neither is another one. */
const ofPayment: SQL = sql`(r.stripe_payment_intent_id = p.stripe_payment_intent_id or r.stripe_charge_id = p.stripe_charge_id)
  and coalesce(r.stripe_payment_intent_id, p.stripe_payment_intent_id) = p.stripe_payment_intent_id
  and coalesce(r.stripe_charge_id, p.stripe_charge_id) = p.stripe_charge_id
  and r.currency = p.currency and r.amount_cents between 1 and p.amount_cents`;

/**
 * All of the payment `p` went back, no report about it is younger than a day, and none waits to be booked. The day counts
 * from when it was stored, not from when Stripe made it: after an outage, the one that takes a refund back can still be
 * waiting in the inbox. There it has a pending restriction only until the cards are off, and is booked after that.
 */
const settledInFull: SQL = sql`(select sum(r.amount_cents) from refunds r where r.status = 'succeeded' and ${ofPayment}) = p.amount_cents
  and not exists (select 1 from refunds r where ${ofPayment} and r.updated_at > now() - ${SETTLED_AFTER})
  and not exists (select 1 from pending_restrictions w
    where w.stripe_payment_intent_id = p.stripe_payment_intent_id or w.stripe_charge_id = p.stripe_charge_id)
  and not exists (select 1 from stripe_events e where e.status in ('waiting', 'leased')
    and (e.stripe_payment_intent_id = p.stripe_payment_intent_id or e.stripe_charge_id = p.stripe_charge_id))`;

const keyOf = (orderId: string, refundId: string): string => `refund_issued/${orderId}/${refundId}`;

/** What the books say about refunds, carried over to the order and its buyer. Refunds themselves are made at Stripe. */
export class PostgresRefundStore {
  private readonly mail: PostgresMailOutbox;

  constructor(private readonly database: PlaneCDatabase, emailHmacKey: Buffer) {
    this.mail = new PostgresMailOutbox(database, emailHmacKey);
  }

  /**
   * Queues one mail for each refund, also for a part of the price. Returns how many, the refunds it looked at, those of a blocked address, which
   * will not change, and how many mails were refused. One that is refused does not stop the others.
   */
  async tellBuyers(without: readonly string[]): Promise<{ told: number; seen: string[]; blocked: string[]; notTold: number }> {
    const { rows } = await this.database.db.execute<{
      refundId: string; orderId: string; orderGeneration: number; customerId: string; recipientEmail: string;
    }>(sql`select r.stripe_refund_id as "refundId", o.id as "orderId", f.order_generation as "orderGeneration",
        c.id as "customerId", c.email as "recipientEmail"
      from refunds r join payments p on ${ofPayment} join orders o on o.id = p.order_id
        join order_fences f on f.order_id = o.id and f.deletion_state = 'ACTIVE'
        join customers c on c.id = o.customer_id and c.erased_at is null
      where r.status = 'succeeded' and r.updated_at <= now() - ${TOLD_AFTER}
        and r.stripe_refund_id <> all(${sql.param([...without])}::text[])
        and not exists (select 1 from email_outbox m where m.idempotency_key = 'refund_issued/' || o.id || '/' || r.stripe_refund_id)
      order by r.updated_at, r.stripe_refund_id limit ${AT_ONCE}`);
    let told = 0;
    let notTold = 0;
    const blocked: string[] = [];
    for (const { refundId, orderId, ...to } of rows) {
      try {
        const result = await this.mail.enqueue({
          ...to, id: newId("mail"), templateName: "refund_issued", idempotencyKey: keyOf(orderId, refundId), orderId,
          templateRefs: { order_id: orderId },
        });
        if (result === "created") told++;
        if (result === "suppressed") blocked.push(refundId);
      } catch (error) {
        const { sqlState, constraint } = safeDbError(error);
        // Its deletion began meanwhile. That raised the generation too.
        if (deletionBegan.has(constraint ?? "")) continue;
        // Only what this row itself is refused for. An outage is no reason to go through the others.
        if (!(error instanceof MailInvalidError) && !sqlState?.startsWith("23")) throw error;
        notTold++;
      }
    }
    return { told, seen: rows.map(({ refundId }) => refundId), blocked, notTold };
  }

  /** Orders whose whole payment went back become `refunded`. That is final. Returns how many. */
  async finish(): Promise<number> {
    const due = sql`o.paid_at is not null and o.status <> 'refunded' and ${settledInFull}`;
    const { rows } = await this.database.db.execute<{ id: string; intent: string; charge: string }>(sql`
      select distinct o.id, p.stripe_payment_intent_id as intent, p.stripe_charge_id as charge
        from refunds r join payments p on ${ofPayment} join orders o on o.id = p.order_id
        where r.status = 'succeeded' and ${due} order by o.id limit ${AT_ONCE}`);
    let finished = 0;
    for (const { id, intent, charge } of rows) {
      finished += await this.database.withTransaction(async (tx) => {
        // The books take the same lock, so a report that is being written is seen by the statement after it.
        await tx.execute(sql`select rapt_payments_lock(${intent}, ${charge})`);
        // Waits here if somebody has the order. In the statement below, the wait would come after its look at the books.
        await tx.execute(sql`select 1 from orders where id = ${id} for no key update`);
        const { rowCount } = await tx.execute(sql`update orders o set status = 'refunded'
          from payments p where p.order_id = o.id and o.id = ${id} and ${due}`);
        return rowCount ?? 0;
      });
    }
    return finished;
  }
}

/** What the mail about a refund says, read when it is sent. Null if the refund did not stand. */
export async function refundIssuedOf(database: PlaneCDatabase, orderId: string, refundId: string): Promise<RefundIssuedInput | null> {
  const { rows: [row] } = await database.db.execute<{ amount: string; paid: number; currency: string; name: string | null }>(sql`
    select r.amount_cents as amount, p.amount_cents as paid, r.currency, c.name from orders o join payments p on p.order_id = o.id
      join refunds r on ${ofPayment} left join customers c on c.id = o.customer_id
    where o.id = ${orderId} and r.stripe_refund_id = ${refundId} and r.status = 'succeeded'`);
  if (!row) return null;
  const { paid: paidCents, currency } = row;
  const amountCents = Number(row.amount);
  const customerName = row.name?.trim();
  return { orderId, refundId, refund: { amountCents, paidCents, currency }, ...(customerName && { customerName }) };
}
