import { and, eq, sql, type SQL } from "drizzle-orm";
import type { AppendWithdrawCopy } from "../cards/ledger.js";
import type { PlaneCDatabase } from "./client.js";
import type { WhichOrders } from "./order-steps.js";
import { cardWithdrawals } from "./schema.js";
import { HEX64 } from "./schema/columns.js";

/** Rows of `source` for a payment, by either of its ids. Two joins, as an `or` in one would use no index. */
const byEitherId = (payments: SQL, source: SQL, found = sql`p.order_id`): SQL => sql`
  select ${found} from ${payments} p join ${source} s on s.stripe_payment_intent_id = p.stripe_payment_intent_id
  union select ${found} from ${payments} p join ${source} s on s.stripe_charge_id = p.stripe_charge_id`;

/**
 * Orders whose cards are all off for good: what `rapt_orders_may_play_or_print` and `paidBack` say of a paid order, except
 * for a deletion, which the ledger hears of by itself. Read once as a set, because those two ask for one order at a time.
 * A pending restriction counts: it goes only once the permanent one is there, and some stay.
 */
function heldOrders(only?: string): SQL {
  const payments = only === undefined ? sql`payments` : sql`(select * from payments where order_id = ${only})`;
  const ofOrder = only === undefined ? sql`true` : sql`o.id = ${only}`;
  return sql`
    ${byEitherId(payments, sql`(select stripe_payment_intent_id, stripe_charge_id from payment_restrictions
      union all select stripe_payment_intent_id, stripe_charge_id from pending_restrictions
      union all select stripe_payment_intent_id, stripe_charge_id from disputes where status = 'lost')`)}
    union select o.id from orders o where o.status in ('canceled', 'refunded') and ${ofOrder}
    union select t.order_id from (${byEitherId(payments, sql`refund_totals`, sql`p.order_id, p.amount_cents, s.refunded_cents, s.fully_refunded`)}) t
      where t.fully_refunded or t.refunded_cents >= t.amount_cents
    union select r.order_id from (${byEitherId(payments, sql`(select * from refunds where status = 'succeeded')`,
      sql`p.order_id, p.stripe_charge_id, p.amount_cents, s.stripe_refund_id, s.amount_cents as refunded_cents`)}) r
      group by r.order_id, r.stripe_charge_id, r.amount_cents having sum(r.refunded_cents) >= r.amount_cents`;
}

/**
 * Cards that are off and not yet in the ledger. `round` is one higher after each reinstatement: in the ledger that one ends
 * the withdrawals before it.
 */
const unrecorded = (only?: string): SQL => sql`
  with held as materialized (${heldOrders(only)}),
  rounds as (select subject_id, count(*)::int as ended from reinstatements where subject_kind = 'copy' group by subject_id),
  off as (
    select c.copy_id, c.order_id from card_entitlements c join held h on h.order_id = c.order_id
    union select c.copy_id, c.order_id from card_entitlements c
      where c.order_id is not null and c.status <> 'active' and c.restricted_at is not null ${only === undefined ? sql`` : sql`and c.order_id = ${only}`}),
  unrecorded as (
    select off.copy_id, off.order_id, 1 + coalesce(r.ended, 0) as round from off left join rounds r on r.subject_id = off.copy_id
    where not exists (select 1 from card_withdrawals w where w.copy_id = off.copy_id and w.round = 1 + coalesce(r.ended, 0)))`;

export interface CardToWithdraw {
  copyId: string;
  round: number;
}

/**
 * The database comes first and has already stopped these cards. This only makes sure that a database rebuilt from the
 * ledger does not bring them back.
 */
export class PostgresCardWithdrawals {
  constructor(private readonly database: PlaneCDatabase) {}

  /** Orders with such cards, also cards that were never on: their grant can be in the ledger already. Oldest payment first. */
  async due({ without = [], only, limit = 20 }: WhichOrders = {}): Promise<string[]> {
    const { rows } = await this.database.db.execute<{ id: string }>(sql`${unrecorded(only)}
      select o.id from orders o where o.id in (select order_id from unrecorded) and o.id <> all(${sql.param([...without])}::text[])
      order by o.paid_at, o.id limit ${limit}`);
    return rows.map(({ id }) => id);
  }

  /** Those of one order. The ones in `last` come after all others, in that order. */
  async cards(orderId: string, limit: number, last: readonly string[] = []): Promise<CardToWithdraw[]> {
    const { rows } = await this.database.db.execute<{ copyId: string; round: number }>(sql`${unrecorded(orderId)}
      select copy_id as "copyId", round from unrecorded
      order by array_position(${sql.param([...last])}::text[], copy_id) nulls first, copy_id limit ${limit}`);
    return rows;
  }

  /** Whether the card is still off and still in this round, and nobody has recorded it meanwhile. */
  async isDue(orderId: string, { copyId, round }: CardToWithdraw): Promise<boolean> {
    const { rows } = await this.database.db.execute(sql`${unrecorded(orderId)}
      select 1 from unrecorded where copy_id = ${copyId} and round = ${round}`);
    return rows.length > 0;
  }

  /** Keeps what the ledger answered. Another worker may have been first, with the same answer. */
  async keep({ copyId, round }: CardToWithdraw, { ledgerSeq, headHash }: Awaited<ReturnType<AppendWithdrawCopy>>): Promise<void> {
    if (!Number.isSafeInteger(ledgerSeq) || ledgerSeq <= 0 || typeof headHash !== "string" || !HEX64.test(headHash)) {
      throw new Error("The ledger gave no usable answer for WITHDRAW_COPY");
    }
    const { db } = this.database;
    await db.insert(cardWithdrawals).values({ copyId, round, ledgerSeq, headHash })
      .onConflictDoNothing({ target: [cardWithdrawals.copyId, cardWithdrawals.round] });
    const [stored] = await db.select().from(cardWithdrawals).where(and(eq(cardWithdrawals.copyId, copyId), eq(cardWithdrawals.round, round)));
    if (stored?.ledgerSeq !== ledgerSeq || stored.headHash !== headHash) {
      throw new Error(`The ledger names another WITHDRAW_COPY entry for card ${copyId} than before`);
    }
  }
}
