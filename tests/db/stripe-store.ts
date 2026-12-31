import { sql } from "drizzle-orm";
import { PlaneCDatabase } from "../../src/db/client.js";
import { PostgresWebhookInbox } from "../../src/db/stripe-inbox.js";
import type { InboxRow, OrderCommand, OrderCommands } from "../../src/stripe/index.js";
import type { StripeStore } from "../stripe/conformance-kit.js";
import { insert, seedCustomer, seedSku } from "./fixtures.js";
import type { TestDatabase } from "./support.js";

/** The application's connection, with the options of a test. */
export const openAsApp = (t: TestDatabase, options: ConstructorParameters<typeof PlaneCDatabase>[1] = {}) =>
  new PlaneCDatabase({ ...t.connection(), options: "-c role=rapt_app" }, { max: 3, ...options });

/**
 * A stand-in for the order commands, for tests of the inbox only. It writes the rows that the inbox and a may-play read
 * look at, and checks nothing: no command ids, no reviews, no refunds or disputes. It is not an adapter.
 */
export function standInCommands(database: PlaneCDatabase): OrderCommands {
  const missing = (what: string) => () => Promise.reject(new Error(`the stand-in has no ${what}`));
  return {
    apply: async (command: OrderCommand) => {
      if (command.kind === "withdraw_playback") {
        await database.db.execute(sql`insert into payment_restrictions (event_id, stripe_payment_intent_id, stripe_charge_id, hold)
          values (${command.eventId}, ${command.paymentIntentId}, ${command.chargeId}, ${command.hold}) on conflict (event_id) do nothing`);
      } else if (command.kind === "mark_paid") {
        await database.db.execute(sql`insert into payments (order_id, stripe_checkout_session_id, stripe_payment_intent_id, stripe_charge_id, amount_cents, currency)
          values (${command.orderId}, ${command.checkoutSessionId}, ${command.paymentIntentId}, ${command.chargeId}, ${command.amount.amountMinor}, ${command.amount.currency})`);
      } else {
        throw new Error(`the stand-in has no ${command.kind}`);
      }
      return { outcome: "applied" };
    },
    saveCheckoutRequest: async (request) => ({ request, session: null }),
    saveCheckoutSession: async (orderId, session) => {
      await database.db.execute(sql`update orders set stripe_checkout_session_id = ${session.id} where id = ${orderId}`);
      return true;
    },
    mayPlayOrPrint: async (orderId) => {
      const { rows } = await database.db.execute(sql`select rapt_orders_may_play_or_print(${orderId}) as yes`);
      return rows[0]!["yes"] as boolean;
    },
    getCheckoutOrder: missing("getCheckoutOrder"),
  };
}

/** For the cases that need no order command at all: each one is an error. */
export function noCommands(): OrderCommands {
  const refused = () => Promise.reject(new Error("this case is about the inbox alone"));
  return {
    apply: refused,
    saveCheckoutRequest: refused,
    saveCheckoutSession: refused,
    mayPlayOrPrint: refused,
    getCheckoutOrder: refused,
  };
}

const TABLES = [
  "stripe_events", "pending_restrictions", "payment_restrictions", "payments", "order_items", "orders", "customers",
  "order_fences", "print_inventory", "audit_log",
];

/** An empty store for each case, in the one database of the suite. */
export async function openInboxStore(
  t: TestDatabase,
  commands: (database: PlaneCDatabase) => OrderCommands,
): Promise<StripeStore> {
  // The rules of the tables keep their rows, also from their owner.
  await t.sql.query(`set session_replication_role = replica; ${TABLES.map((table) => `delete from ${table};`).join(" ")} set session_replication_role = origin`);
  const workers: PlaneCDatabase[] = [];
  return {
    worker: async (atStep) => {
      const database = openAsApp(t, { atStep });
      workers.push(database);
      return { inbox: new PostgresWebhookInbox(database), orders: commands(database) };
    },
    addOrder: async ({ orderId, total }) => {
      const price = { retail_price_cents: total.amountMinor };
      const { sku, editionId } = await seedSku(t.sql, price);
      await insert(t.sql, "order_fences", { order_id: orderId });
      await insert(t.sql, "orders", { id: orderId, customer_id: await seedCustomer(t.sql) });
      await insert(t.sql, "order_items", { id: `item_${orderId}`, order_id: orderId, line_number: 1, sku, edition_id: editionId, quantity: 1, unit_price_cents: total.amountMinor });
    },
    closeOrder: () => Promise.reject(new Error("no case of the inbox closes an order")),
    elapse: async (ms) => {
      await t.sql.query("update stripe_events set due_at = due_at - $1 * interval '1 millisecond'", [ms]);
    },
    inboxRow: async (eventId) => {
      const { rows } = await t.sql.query(
        "select lane, status, attempt, note, hold, floor(extract(epoch from due_at) * 1000)::float8 as \"dueAtMs\" from stripe_events where event_id = $1",
        [eventId],
      );
      return (rows[0] as InboxRow | undefined) ?? null;
    },
    holds: async ({ paymentIntentId, chargeId }, stage) => {
      const table = stage === "pending" ? "pending_restrictions" : "payment_restrictions";
      const { rows } = await t.sql.query(
        `select distinct hold from ${table} where stripe_payment_intent_id = $1 or stripe_charge_id = $2 order by hold`,
        [paymentIntentId, chargeId],
      );
      return rows.map(({ hold }) => hold);
    },
    losePending: async (eventId) => {
      await t.sql.query("begin; set local session_replication_role = replica");
      await t.sql.query("delete from pending_restrictions where event_id = $1", [eventId]);
      await t.sql.query("commit");
    },
    close: async () => {
      await Promise.all(workers.map((database) => database.close(1_000)));
    },
  };
}
