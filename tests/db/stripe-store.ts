import { PostgresOrderCommands } from "../../src/db/stripe-orders.js";
import { PlaneCDatabase } from "../../src/db/client.js";
import { PostgresWebhookInbox } from "../../src/db/stripe-inbox.js";
import type { InboxRow } from "../../src/stripe/index.js";
import type { StripeStore } from "../stripe/conformance-kit.js";
import { insert, seedCustomer, seedSku, startDeletion } from "./fixtures.js";
import type { TestDatabase } from "./support.js";

/** The application's connection, with the options of a test. */
export const openAsApp = (t: TestDatabase, options: ConstructorParameters<typeof PlaneCDatabase>[1] = {}) =>
  new PlaneCDatabase({ ...t.connection(), options: "-c role=rapt_app" }, { max: 3, ...options });

/** What addresses are hashed with in these suites. */
export const MAIL_KEY = Buffer.alloc(32, 7);

const TABLES = [
  "stripe_commands", "kept_stripe_commands", "order_checkouts", "refunds", "disputes", "refund_totals",
  "stripe_events", "pending_restrictions", "payment_restrictions", "payments", "order_items", "orders", "customers",
  "order_fences", "print_inventory", "audit_log",
];

/** An empty store for each case, in the one database of the suite. */
export async function openInboxStore(t: TestDatabase): Promise<StripeStore> {
  // The rules of the tables keep their rows, also from their owner.
  await t.sql.query(`set session_replication_role = replica; ${TABLES.map((table) => `delete from ${table};`).join(" ")} set session_replication_role = origin`);
  const workers: PlaneCDatabase[] = [];
  return {
    worker: async (atStep) => {
      const database = openAsApp(t, { atStep });
      workers.push(database);
      return { inbox: new PostgresWebhookInbox(database), orders: new PostgresOrderCommands(database, MAIL_KEY) };
    },
    addOrder: async ({ orderId, total }) => {
      const price = { retail_price_cents: total.amountMinor, currency: total.currency };
      const { sku, editionId } = await seedSku(t.sql, price);
      await insert(t.sql, "order_fences", { order_id: orderId });
      await insert(t.sql, "orders", { id: orderId, customer_id: await seedCustomer(t.sql), currency: total.currency });
      await insert(t.sql, "order_items", { id: `item_${orderId}`, order_id: orderId, line_number: 1, sku, edition_id: editionId, quantity: 1, unit_price_cents: total.amountMinor });
    },
    closeOrder: async (orderId, why) => {
      if (why === "deleting") await startDeletion(t.sql, orderId);
      // A failure that won the race already closed the order permanently.
      else await t.sql.query("update orders set status = 'canceled' where id = $1 and status <> 'payment_failed'", [orderId]);
    },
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
