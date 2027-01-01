import { and, eq, sql, type SQL } from "drizzle-orm";
import type { AppendWithdrawCopy } from "../cards/ledger.js";
import type { PlaneCDatabase } from "./client.js";
import type { WhichOrders } from "./order-steps.js";
import { cardWithdrawals } from "./schema.js";
import { HEX64 } from "./schema/columns.js";

/** Orders with a payment that a permanent restriction names, by either id. */
const restrictedPayments: SQL = sql`(select p.order_id from payment_restrictions r join payments p on p.stripe_payment_intent_id = r.stripe_payment_intent_id
  union select p.order_id from payment_restrictions r join payments p on p.stripe_charge_id = r.stripe_charge_id)`;
const cardRestricted: SQL = sql`(c.order_id is not null and c.status <> 'active' and c.restricted_at is not null)`;
/** Another round after each reinstatement: in the ledger that one ends the withdrawals before it. */
const round: SQL = sql`(select 1 + count(*) from reinstatements r where r.subject_kind = 'copy' and r.subject_id = c.copy_id)::int`;
const notRecorded: SQL = sql`not exists (select 1 from card_withdrawals w where w.copy_id = c.copy_id and w.round = ${round})`;

/**
 * Cards that are off for good in the database and not yet in the ledger. The database comes first and has already stopped
 * them. This only makes sure that a database rebuilt from the ledger does not bring them back.
 */
export class PostgresCardWithdrawals {
  constructor(private readonly database: PlaneCDatabase) {}

  /** Orders with such cards, also cards that were never on: their grant can be in the ledger already. Oldest payment first. */
  async due({ without = [], only, limit = 20 }: WhichOrders = {}): Promise<string[]> {
    const wanted = only === undefined ? sql`o.id <> all(${sql.param([...without])}::text[])` : sql`o.id = ${only}`;
    const { rows } = await this.database.db.execute<{ id: string }>(sql`select o.id from orders o
      where o.id in (select order_id from ${restrictedPayments} held union select c.order_id from card_entitlements c where ${cardRestricted})
        and ${wanted} and exists (select 1 from card_entitlements c where c.order_id = o.id
          and (${cardRestricted} or o.id in ${restrictedPayments}) and ${notRecorded})
      order by o.paid_at, o.id limit ${limit}`);
    return rows.map(({ id }) => id);
  }

  async cards(orderId: string, limit: number): Promise<{ copyId: string; round: number }[]> {
    const { rows } = await this.database.db.execute<{ copyId: string; round: number }>(sql`select c.copy_id as "copyId", ${round} as round
      from card_entitlements c where c.order_id = ${orderId} and (${cardRestricted} or c.order_id in ${restrictedPayments}) and ${notRecorded}
      order by c.copy_id limit ${limit}`);
    return rows;
  }

  /** Keeps what the ledger answered. Another worker may have been first, with the same answer. */
  async keep(copyId: string, roundOfCard: number, { ledgerSeq, headHash }: Awaited<ReturnType<AppendWithdrawCopy>>): Promise<void> {
    if (!Number.isSafeInteger(ledgerSeq) || ledgerSeq <= 0 || typeof headHash !== "string" || !HEX64.test(headHash)) {
      throw new Error("The ledger gave no usable answer for WITHDRAW_COPY");
    }
    const { db } = this.database;
    await db.insert(cardWithdrawals).values({ copyId, round: roundOfCard, ledgerSeq, headHash })
      .onConflictDoNothing({ target: [cardWithdrawals.copyId, cardWithdrawals.round] });
    const [stored] = await db.select().from(cardWithdrawals).where(and(eq(cardWithdrawals.copyId, copyId), eq(cardWithdrawals.round, roundOfCard)));
    if (stored?.ledgerSeq !== ledgerSeq || stored.headHash !== headHash) {
      throw new Error(`The ledger names another WITHDRAW_COPY entry for card ${copyId} than before`);
    }
  }
}
