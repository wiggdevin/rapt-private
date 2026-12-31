import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { describe, expect, it } from "vitest";
import * as schema from "../../src/db/schema.js";
import { disputeSupersedes, refundSupersedes } from "../../src/stripe/commands.js";
import { type Client, insert, pay, paymentRow, type Row, seedOrder, startDeletion, uid } from "./fixtures.js";
import { describeWithDatabase, expectRefused, twoConnections } from "./support.js";

const huge = Number.MAX_SAFE_INTEGER;
const long = (prefix: string) => prefix.padEnd(255, "x");

describeWithDatabase("payments", (t) => {
  const q = (text: string, values: unknown[] = []) => t.sql.query(text, values);
  const refuse = (rule: string, text: string, values: unknown[] = []) => expectRefused(q(text, values), rule);
  const refuseInsert = (rule: string, table: string, row: Row) => expectRefused(insert(t.sql, table, row), rule);
  const app = (text: string) => t.database.db.execute(sql.raw(text));
  const both = (work: Parameters<typeof twoConnections>[1]) => twoConnections(t, work);
  const mayPlay = async (id: string, client: Client = t.sql) => (await client.query("select rapt_orders_may_play_or_print($1) as may", [id])).rows[0].may as boolean;
  const status = async (id: string) => (await q("select status from orders where id = $1", [id])).rows[0].status as string;
  const auditOf = async (id: string) => (await q("select action, target_type, details from audit_log where target_id = $1 order by id", [id])).rows;
  const seedPaid = async () => {
    const id = await seedOrder(t.sql, { lines: 1 });
    return { id, ...(await pay(t.sql, id)) };
  };
  const restriction = (intent: string | null, charge: string | null, overrides: Row = {}): Row => ({
    event_id: uid("evt"), stripe_payment_intent_id: intent, stripe_charge_id: charge, hold: "refund", ...overrides,
  });
  const refund = (intent: string | null, charge: string | null, overrides: Row = {}): Row => ({
    stripe_refund_id: uid("re"), stripe_payment_intent_id: intent, stripe_charge_id: charge, amount_cents: 900, currency: "USD", status: "succeeded", occurred_at: "2026-01-01T00:00:10Z", ...overrides,
  });
  const dispute = (intent: string | null, charge: string | null, overrides: Row = {}): Row => {
    const { stripe_refund_id: _, ...row } = refund(intent, charge, { status: "needs_response", reason: "fraudulent" });
    return { stripe_dispute_id: uid("dp"), ...row, ...overrides };
  };
  const total = (intent: string | null, charge: string | null, overrides: Row = {}): Row => ({
    event_id: uid("evt"), stripe_payment_intent_id: intent, stripe_charge_id: charge, charged_cents: 900, refunded_cents: 900, currency: "USD", fully_refunded: true, ...overrides,
  });

  describe("a payment", () => {
    it("makes its order paid, and is the only way to that", async () => {
      const id = await seedOrder(t.sql, { lines: 1 });
      const row = await paymentRow(t.sql, id);
      await refuse("orders_paid_needs_payment", "update orders set status = 'paid' where id = $1", [id]);
      await q("begin");
      await insert(t.sql, "payments", row);
      expect(await status(id)).toBe("paid");
      await q("rollback");
      expect([await status(id), (await q("select from payments where order_id = $1", [id])).rowCount]).toEqual(["pending_payment", 0]);
      await t.database.db.insert(schema.payments).values({
        orderId: id, stripeCheckoutSessionId: row["stripe_checkout_session_id"] as string, stripePaymentIntentId: row["stripe_payment_intent_id"] as string,
        stripeChargeId: row["stripe_charge_id"] as string, amountCents: 900, currency: "USD",
      });
      expect(await status(id)).toBe("paid");
      expect(await auditOf(row["stripe_payment_intent_id"] as string)).toEqual([
        { action: "payment.add", target_type: "payment", details: { order_id: id, payment_id: row["stripe_payment_intent_id"], amount_cents: 900, currency: "USD" } },
      ]);
    });

    it("and its order cannot part within one statement either", async () => {
      const id = await seedOrder(t.sql, { lines: 1 });
      const row = await paymentRow(t.sql, id);
      const store = `insert into payments (${Object.keys(row).join(", ")}) values (${Object.values(row).map((value) => `'${value}'`).join(", ")}) returning order_id`;
      await expectRefused(app(`with paid as (${store}) update orders set status = 'canceled' where id = (select order_id from paid)`), "orders_status_transition");
      expect([await status(id), (await q("select from payments where order_id = $1", [id])).rowCount]).toEqual(["pending_payment", 0]);
    });

    it("has the session, the total and the currency of its order", async () => {
      const id = await seedOrder(t.sql, { lines: 1 });
      const row = await paymentRow(t.sql, id);
      for (const wrong of [{ stripe_checkout_session_id: "cs_other" }, { amount_cents: 899 }, { amount_cents: 901 }, { currency: "EUR" }]) {
        await refuseInsert("payments_match_order", "payments", { ...row, ...wrong });
      }
      const unopened = await seedOrder(t.sql, { lines: 1 });
      await refuseInsert("payments_match_order", "payments", { ...row, order_id: unopened });
      for (const wrong of [{ stripe_payment_intent_id: "pi-1" }, { stripe_charge_id: "" }, { stripe_charge_id: long("ch_") + "x" }]) {
        await refuseInsert("payments_reference_check", "payments", { ...row, ...wrong });
      }
      for (const column of ["stripe_payment_intent_id", "stripe_charge_id"]) {
        await expect(insert(t.sql, "payments", { ...row, [column]: null })).rejects.toMatchObject({ code: "23502", column });
      }
      expect(await status(id)).toBe("pending_payment");
    });

    it("counts once for an order that waits for it", async () => {
      const { id, intent, charge } = await seedPaid();
      await refuseInsert("payments_order_waits", "payments", await paymentRow(t.sql, id));
      await refuseInsert("payments_order_waits", "payments", await paymentRow(t.sql, id, { stripe_payment_intent_id: intent, stripe_charge_id: charge }));
      await refuseInsert("payments_order_waits", "payments", { ...(await paymentRow(t.sql, id)), order_id: "unknown" });
      for (const ended of ["canceled", "payment_failed"]) {
        const other = await seedOrder(t.sql, { lines: 1 });
        const row = await paymentRow(t.sql, other);
        await q("update orders set status = $2 where id = $1", [other, ended]);
        await refuseInsert("payments_order_waits", "payments", row);
      }
      // The payment intent and the charge belong to one order each.
      const other = await seedOrder(t.sql, { lines: 1 });
      await refuseInsert("payments_intent_idx", "payments", await paymentRow(t.sql, other, { stripe_payment_intent_id: intent }));
      await refuseInsert("payments_charge_idx", "payments", await paymentRow(t.sql, other, { stripe_charge_id: charge }));
      expect([await status(other), await mayPlay(other), await mayPlay(id)]).toEqual(["pending_payment", false, true]);
    });

    it("never changes and stays with its order", async () => {
      const { id } = await seedPaid();
      for (const change of ["update payments set amount_cents = 1", "delete from payments", "truncate payments"]) await refuse("append_only", change);
      await q("begin; alter table orders disable trigger user; alter table order_items disable trigger user");
      await q("delete from order_items where order_id = $1", [id]);
      await refuse("payments_order_id_orders_id_fk", "with gone as (delete from orders where id = $1 returning *) insert into orders select * from gone", [id]);
      await q("rollback");
    });

    it("needs an order that is ACTIVE", async () => {
      const id = await seedOrder(t.sql, { lines: 1 });
      const row = await paymentRow(t.sql, id);
      await startDeletion(t.sql, id);
      await refuseInsert("order_not_active", "payments", row);
      expect((await q("select from payments where order_id = $1", [id])).rowCount).toBe(0);
    });
  });

  describe("a restriction", () => {
    it("is unique on its event only, so that nothing else can hide it", async () => {
      const { intent, charge } = await seedPaid();
      for (const table of ["pending_restrictions", "payment_restrictions"]) {
        const row = restriction(intent, charge);
        await insert(t.sql, table, row);
        const again = `insert into ${table} (event_id, stripe_payment_intent_id, hold) values ($1, $2, $3) on conflict (event_id) do nothing`;
        for (const [event, hold, stored] of [[row["event_id"], "dispute", 0], [uid("evt"), "refund", 1], [uid("evt"), "dispute", 1], [uid("evt"), "inquiry", 1]]) {
          expect((await q(again, [event, intent, hold])).rowCount).toBe(stored);
        }
        await refuseInsert(table === "pending_restrictions" ? "pending_restrictions_pkey" : "payment_restrictions_event_idx", table, row);
        expect((await q(`select hold from ${table} where event_id = $1`, [row["event_id"]])).rows).toEqual([{ hold: "refund" }]);
      }
      // One that we ask for ourselves has no event.
      for (let n = 0; n < 2; n++) await insert(t.sql, "payment_restrictions", restriction(intent, charge, { event_id: null }));
      await expect(insert(t.sql, "pending_restrictions", restriction(intent, charge, { event_id: null }))).rejects.toMatchObject({ code: "23502" });
    });

    it("names a payment intent or a charge, and one of three kinds", async () => {
      for (const table of ["pending_restrictions", "payment_restrictions"]) {
        for (const [intent, charge] of [[null, null], ["", null], [null, "a@example.test"], ["pi_1", "x y"], [long("pi_") + "x", null]] as const) {
          await refuseInsert(`${table}_reference_check`, table, restriction(intent, charge));
        }
        for (const hold of ["", "other"]) await refuseInsert(`${table}_hold_check`, table, restriction("pi_1", null, { hold }));
        await refuseInsert(`${table}_event_check`, table, restriction("pi_1", null, { event_id: "evt-1" }));
        for (const [intent, charge] of [["pi_unknown", null], [null, "ch_unknown"]] as const) await insert(t.sql, table, restriction(intent, charge));
      }
    });

    it("holds every order that it names by the payment intent or by the charge", async () => {
      for (const table of ["pending_restrictions", "payment_restrictions"]) {
        for (const names of ["both", "intent", "charge", "crossed"]) {
          const [held, other, free] = [await seedPaid(), await seedPaid(), await seedPaid()];
          expect(await Promise.all([await mayPlay(held.id), await mayPlay(other.id)])).toEqual([true, true]);
          await insert(t.sql, table, restriction(names === "charge" ? null : held.intent, names === "intent" ? null : names === "crossed" ? other.charge : held.charge));
          expect([await mayPlay(held.id), await mayPlay(other.id), await mayPlay(free.id)], `${table} ${names}`).toEqual([false, names !== "crossed", true]);
        }
        // Also one that came before the payment.
        for (const by of ["stripe_payment_intent_id", "stripe_charge_id"]) {
          const early = uid("early");
          await insert(t.sql, table, { ...restriction(null, null), [by]: early });
          const id = await seedOrder(t.sql, { lines: 1 });
          await pay(t.sql, id, { [by]: early });
          expect([await status(id), await mayPlay(id)]).toEqual(["paid", false]);
        }
      }
    });

    it("goes from pending to permanent without a moment between them", async () => {
      const { id, intent, charge } = await seedPaid();
      const remove = (event: unknown) => app(`delete from pending_restrictions where event_id = '${event}'`);
      const rows: Row[] = [restriction(intent, charge), restriction(intent, null), restriction(null, charge)];
      for (const row of rows) {
        await insert(t.sql, "pending_restrictions", row);
        await expectRefused(remove(row["event_id"]), "pending_restrictions_handover");
      }
      // Of another event, of no event, or for another payment.
      for (const wrong of [{ event_id: uid("evt") }, { event_id: null }]) await insert(t.sql, "payment_restrictions", { ...rows[0], ...wrong });
      await expectRefused(remove(rows[0]!["event_id"]), "pending_restrictions_handover");
      for (const wrong of [{ stripe_payment_intent_id: null }, { stripe_charge_id: null }, { stripe_charge_id: "ch_other" }, { stripe_payment_intent_id: "pi_other" }]) {
        const row = restriction(intent, charge);
        await insert(t.sql, "pending_restrictions", row);
        await insert(t.sql, "payment_restrictions", { ...row, ...wrong });
        await expectRefused(remove(row["event_id"]), "pending_restrictions_handover");
      }
      for (const row of rows) {
        await insert(t.sql, "payment_restrictions", { ...row, hold: "dispute" }); // the kind may differ
        await remove(row["event_id"]);
      }
      expect([(await q("select from pending_restrictions where event_id = any ($1)", [rows.map((row) => row["event_id"])])).rowCount, await mayPlay(id)]).toEqual([0, false]);
      const denied = (text: string) => expect(app(text), text).rejects.toMatchObject({ sqlState: "42501" });
      await denied("update pending_restrictions set hold = 'refund'");
      for (const change of ["update payment_restrictions set hold = 'refund'", "delete from payment_restrictions", "truncate payment_restrictions"]) {
        await denied(change);
        await refuse("append_only", change);
      }
    });
  });

  describe("an order may play or print", () => {
    it("while it is paid, ACTIVE and neither canceled nor refunded", async () => {
      expect([await mayPlay("unknown"), await mayPlay(await seedOrder(t.sql, { lines: 1 }))]).toEqual([false, false]);
      const { id } = await seedPaid();
      const asApp = async () => (await app(`select rapt_orders_may_play_or_print('${id}') as may`)).rows[0]!["may"];
      for (const next of ["generating", "qa_flagged", "printing", "shipped", "delivered"]) {
        await q("update orders set status = $2 where id = $1", [id, next]);
        expect(await asApp(), next).toBe(true);
      }
      for (const steps of [["canceled"], ["refunded"], ["canceled", "refunded"]]) {
        const stopped = await seedPaid();
        for (const next of steps) await q("update orders set status = $2 where id = $1", [stopped.id, next]);
        expect(await mayPlay(stopped.id), steps.join()).toBe(false);
      }
      await startDeletion(t.sql, id);
      expect(await asApp()).toBe(false);
      for (const ended of ["canceled", "payment_failed"]) {
        const unpaid = await seedOrder(t.sql, { lines: 1 });
        await q("update orders set status = $2 where id = $1", [unpaid, ended]);
        expect(await mayPlay(unpaid)).toBe(false);
      }
    });

    it("by one statement with a snapshot of its own", async () => {
      const { rows } = await q("select lanname::text as language, provolatile as volatile, trim(prosrc) ~ ';.' as several from pg_proc join pg_language l on l.oid = prolang where proname = 'rapt_orders_may_play_or_print'");
      expect(rows).toEqual([{ language: "sql", volatile: "v", several: false }]);
    });
  });

  describe("a report of Stripe", () => {
    const tables = { refunds: refund, disputes: dispute } as const;
    const key = { refunds: "stripe_refund_id", disputes: "stripe_dispute_id" } as const;

    it("is kept, whatever it says", async () => {
      const { id, intent, charge } = await seedPaid();
      for (const [table, make] of Object.entries(tables)) {
        const rows = [
          make(intent, charge), make(intent, charge), // more than was paid
          make(intent, null, { amount_cents: 901 }), make(null, charge, { currency: "EUR" }),
          make(intent, "ch_of_another_payment"), make("pi_unknown", null), make(intent, charge, { amount_cents: 0, status: "a_new_status" }),
        ];
        for (const row of rows) await insert(t.sql, table, row);
        expect((await q(`select from ${table} where ${key[table as "refunds"]} = any ($1)`, [rows.map((row) => row[key[table as "refunds"]])])).rowCount).toBe(rows.length);
      }
      for (const row of [total(intent, charge), total(intent, null, { refunded_cents: 1800 }), total("pi_unknown", null, { currency: "EUR" })]) await insert(t.sql, "refund_totals", row);
      expect(await status(id)).toBe("paid"); // the application decides
    });

    it("replaces an earlier one in any direction, and an older one changes nothing", async () => {
      const { intent, charge } = await seedPaid();
      const steps = { refunds: ["pending", "succeeded", "failed", "succeeded", "canceled", "requires_action"], disputes: ["needs_response", "won", "under_review", "lost", "won", "warning_closed"] };
      for (const [table, make] of Object.entries(tables)) {
        const row = make(intent, charge);
        const id = row[key[table as "refunds"]];
        await insert(t.sql, table, row);
        const report = async (second: number, change: Row) => {
          const keys = Object.keys(change);
          return (await q(`update ${table} set occurred_at = $2${keys.map((k, i) => `, ${k} = $${i + 3}`).join("")} where ${key[table as "refunds"]} = $1`, [id, `2026-01-01T00:00:${second}Z`, ...Object.values(change)])).rowCount;
        };
        const stored = async () => (await q(`select status, amount_cents::int as amount, currency, extract(second from occurred_at)::int as second from ${table} where ${key[table as "refunds"]} = $1`, [id])).rows[0];
        for (const [n, next] of steps[table as "refunds"].entries()) {
          expect(await report(20 + n, { status: next })).toBe(1);
          expect(await stored()).toMatchObject({ status: next, second: 20 + n });
        }
        expect(await report(25, { status: "same_second", amount_cents: 950, currency: "EUR" })).toBe(1);
        const last = { status: "same_second", amount: 950, currency: "EUR", second: 25 };
        expect(await stored()).toEqual(last);
        expect(await report(24, { status: "late", amount_cents: 1 })).toBe(0);
        expect(await stored()).toEqual(last);
      }
    });

    it("keeps its id and its payment, and can name the rest of the payment later", async () => {
      for (const [table, make] of Object.entries(tables)) {
        const id = key[table as "refunds"];
        const row = make("pi_1", null);
        await insert(t.sql, table, row);
        const ids = async () => (await q(`select stripe_payment_intent_id as intent, stripe_charge_id as charge from ${table} where ${id} = $1`, [row[id]])).rows[0];
        const set = (change: string) => app(`update ${table} set ${change}, occurred_at = '2027-01-01' where ${id} = '${row[id]}'`);
        await set("stripe_charge_id = 'ch_1'");
        expect(await ids()).toEqual({ intent: "pi_1", charge: "ch_1" });
        await set("stripe_payment_intent_id = null, stripe_charge_id = null");
        expect(await ids()).toEqual({ intent: "pi_1", charge: "ch_1" });
        for (const change of ["stripe_payment_intent_id = 'pi_2'", "stripe_charge_id = 'ch_2'"]) await expectRefused(set(change), "write_once");
        for (const change of [`${id} = 'other'`, "created_at = now()"]) await refuse("write_once", `update ${table} set ${change} where ${id} = $1`, [row[id]]);
        await refuseInsert(`${table}_pkey`, table, row);
        await refuse("no_delete", `delete from ${table}`);
      }
      await insert(t.sql, "refund_totals", total("pi_1", null));
      for (const change of ["update refund_totals set refunded_cents = 0", "delete from refund_totals"]) await refuse("append_only", change);
    });

    it("that is older still adds a missing id, and may not name another payment", async () => {
      const said = { refunds: { status: "failed" }, disputes: { status: "won", reason: "general" } };
      const late = { refunds: { status: "late" }, disputes: { status: "late", reason: "late" } };
      for (const [name, make] of Object.entries(tables)) {
        const table = name as keyof typeof tables;
        const id = key[table];
        const kind = table.slice(0, -1);
        const write = {
          update: (row: Row) => {
            const names = Object.keys(row);
            return q(`update ${table} set ${names.map((column, i) => `${column} = $${i + 1}`).join(", ")} where ${id} = $${names.indexOf(id) + 1}`, Object.values(row));
          },
          upsert: (row: Row) => {
            const names = Object.keys(row);
            const set = names.filter((column) => column !== id).map((column) => `${column} = excluded.${column}`);
            return q(`insert into ${table} (${names.join(", ")}) values (${names.map((_, i) => `$${i + 1}`).join(", ")}) on conflict (${id}) do update set ${set.join(", ")}`, Object.values(row));
          },
        };
        for (const [how, report] of Object.entries(write)) {
          for (const known of ["intent", "charge"] as const) {
            const label = `${table} ${how} ${known}`;
            const [intent, charge] = [uid("pi"), uid("ch")];
            const half = known === "intent" ? ([intent, null] as const) : ([null, charge] as const);
            const rest = known === "intent" ? ([null, charge] as const) : ([intent, null] as const);
            const first = make(half[0], half[1], said[table]);
            await insert(t.sql, table, first);
            const stored = async () => (await q(`select * from ${table} where ${id} = $1`, [first[id]])).rows[0] as Row;
            // One second older than the stored one, with another value in every column.
            const older = (pi: string | null, ch: string | null) =>
              report({ ...first, ...late[table], amount_cents: 1, currency: "EUR", occurred_at: "2026-01-01T00:00:09Z", stripe_payment_intent_id: pi, stripe_charge_id: ch });
            const before = await stored();
            expect((await older(half[0], half[1])).rowCount, label).toBe(0);
            await expectRefused(known === "intent" ? older("pi_other", charge) : older(intent, "ch_other"), "write_once");
            expect(await stored(), label).toEqual(before);
            expect((await older(rest[0], rest[1])).rowCount, label).toBe(1);
            const after = { ...before, stripe_payment_intent_id: intent, stripe_charge_id: charge, updated_at: expect.any(Date) };
            expect(await stored(), label).toEqual(after);
            expect((await older(intent, charge)).rowCount, label).toBe(0);
            for (const other of [["pi_other", null], [null, "ch_other"]] as const) await expectRefused(older(other[0], other[1]), "write_once");
            expect(await stored(), label).toEqual(after);
            const details = { payment_id: intent, amount_cents: 900, currency: "USD", ...said[table] };
            expect(await auditOf(first[id] as string), label).toEqual([
              { action: `${kind}.add`, target_type: kind, details: { ...details, payment_id: half[0] ?? charge } },
              { action: `${kind}.change`, target_type: kind, details },
            ]);
          }
        }
      }
    });

    it("needs ids, a currency, an amount and a time that can be read", async () => {
      const wrong: Array<[string, Row]> = [["amount_check", { amount_cents: -1 }], ["currency_check", { currency: "usd" }], ["reference_check", { stripe_payment_intent_id: null, stripe_charge_id: null }], ["reference_check", { stripe_charge_id: "a@example.test" }], ["times_check", { occurred_at: "infinity" }], ["times_check", { occurred_at: "1969-12-31" }]];
      for (const [rule, change] of [...wrong, ["id_check", { stripe_refund_id: "Jamie Example" }], ["status_check", { status: "Jamie Example" }]] as typeof wrong) await refuseInsert(`refunds_${rule}`, "refunds", refund("pi_1", "ch_1", change));
      for (const [rule, change] of [...wrong, ["id_check", { stripe_dispute_id: "" }], ["codes_check", { status: "" }], ["codes_check", { reason: "Jamie Example" }]] as typeof wrong) await refuseInsert(`disputes_${rule}`, "disputes", dispute("pi_1", "ch_1", change));
      for (const [rule, change] of [["amount_check", { charged_cents: -1 }], ["amount_check", { refunded_cents: -1 }], ["currency_check", { currency: "" }], ["reference_check", { stripe_payment_intent_id: null, stripe_charge_id: null }], ["event_check", { event_id: "" }]] as typeof wrong) await refuseInsert(`refund_totals_${rule}`, "refund_totals", total("pi_1", "ch_1", change));
    });

    it("is stored by the application at the longest and largest, and so is a restriction", async () => {
      const client = new pg.Client(t.connection());
      await client.connect();
      try {
        await client.query("set role rapt_app");
        const [intent, charge, event] = [long("pi_"), long("ch_"), long("evt_")];
        const extremes = { amount_cents: huge, status: "_", occurred_at: "9999-12-31T00:00:00Z" };
        await insert(client, "pending_restrictions", restriction(intent, charge, { event_id: event }));
        await insert(client, "payment_restrictions", restriction(intent, charge, { event_id: event }));
        await client.query("delete from pending_restrictions where event_id = $1", [event]);
        await insert(client, "refunds", refund(intent, charge, { ...extremes, stripe_refund_id: long("re_") }));
        await insert(client, "disputes", dispute(null, charge, { ...extremes, stripe_dispute_id: long("dp_"), reason: "_".repeat(64) }));
        await client.query("update refunds set status = 'x' where stripe_refund_id = $1", [long("re_")]);
        await insert(client, "refund_totals", total(intent, null, { event_id: event, charged_cents: huge, refunded_cents: huge }));
      } finally {
        await client.end();
      }
      const { rows } = await q("select action, details from audit_log where target_id is null order by id");
      expect(rows).toEqual([
        { action: "payment.add_pending_restriction", details: { kind: "refund" } },
        { action: "payment.add_restriction", details: { kind: "refund" } },
        { action: "payment.remove_pending_restriction", details: { kind: "refund" } },
        { action: "refund.add", details: { currency: "USD" } },
        { action: "dispute.add", details: { currency: "USD" } },
        { action: "refund.change", details: { status: "x", currency: "USD" } },
        { action: "payment.add_refund_total", details: { currency: "USD" } },
      ]);
    });
  });

  it("leaves a trace of every write of the application", async () => {
    const { refunds, disputes, refundTotals, pendingRestrictions, paymentRestrictions } = schema;
    const [pi, ch, re, dp, evt] = [uid("pi"), uid("ch"), uid("re"), uid("dp"), uid("evt")];
    const reference = { stripePaymentIntentId: pi, stripeChargeId: ch };
    const report = { ...reference, amountCents: 300, currency: "USD", occurredAt: new Date(1_000) };
    const app = t.database.db;
    await app.insert(pendingRestrictions).values({ eventId: evt, ...reference, hold: "refund" });
    await app.insert(paymentRestrictions).values({ eventId: evt, ...reference, hold: "refund" });
    await app.delete(pendingRestrictions).where(eq(pendingRestrictions.eventId, evt));
    await app.insert(paymentRestrictions).values({ ...reference, hold: "dispute" });
    await app.insert(refundTotals).values({ eventId: evt, ...reference, chargedCents: 900, refundedCents: 300, currency: "USD", fullyRefunded: false });
    await app.insert(refunds).values({ stripeRefundId: re, ...report, status: "pending" });
    const same = { target: refunds.stripeRefundId, set: { status: "failed", occurredAt: new Date(2_000) } };
    for (let n = 0; n < 2; n++) await app.insert(refunds).values({ stripeRefundId: re, ...report, status: "failed" }).onConflictDoUpdate(same); // once more, nothing new
    await app.insert(disputes).values({ stripeDisputeId: dp, ...report, status: "won", reason: "general" });
    const money = { payment_id: pi, amount_cents: 300, currency: "USD" };
    const payment = (action: string, details: Row) => ({ action: `payment.${action}`, target_type: "payment", details: { payment_id: pi, ...details } });
    expect(await auditOf(pi)).toEqual([
      payment("add_pending_restriction", { event_id: evt, kind: "refund" }),
      payment("add_restriction", { event_id: evt, kind: "refund" }),
      payment("remove_pending_restriction", { event_id: evt, kind: "refund" }),
      payment("add_restriction", { kind: "dispute" }),
      payment("add_refund_total", { event_id: evt, amount_cents: 300, currency: "USD" }),
    ]);
    expect(await auditOf(re)).toEqual([
      { action: "refund.add", target_type: "refund", details: { ...money, status: "pending" } },
      { action: "refund.change", target_type: "refund", details: { ...money, status: "failed", from_status: "pending" } },
    ]);
    expect(await auditOf(dp)).toEqual([{ action: "dispute.add", target_type: "dispute", details: { ...money, status: "won", reason: "general" } }]);
    expect((await q("select distinct actor_kind, actor_id, outcome from audit_log where target_id = any ($1)", [[pi, re, dp]])).rows).toEqual([{ actor_kind: "system", actor_id: "database", outcome: "allowed" }]);
  });

  it("dates every row by its own clock", async () => {
    const far = { created_at: new Date(Date.UTC(3000, 0, 1)) };
    const id = await seedOrder(t.sql, { lines: 1 });
    await q("begin");
    try {
      const { intent } = await pay(t.sql, id, far);
      await insert(t.sql, "pending_restrictions", restriction(intent, null, far));
      await insert(t.sql, "payment_restrictions", restriction(intent, null, far));
      await insert(t.sql, "refund_totals", total(intent, null, far));
      await insert(t.sql, "refunds", refund(intent, null, { ...far, updated_at: far.created_at }));
      await insert(t.sql, "disputes", dispute(intent, null, { ...far, updated_at: far.created_at }));
      for (const table of ["payments", "pending_restrictions", "payment_restrictions", "refund_totals", "refunds", "disputes"]) {
        const dates = table === "refunds" || table === "disputes" ? "least(created_at, updated_at) > now() and greatest(created_at, updated_at)" : "created_at > now() and created_at";
        const { rows } = await q(`select ${dates} <= clock_timestamp() as is_now from ${table} where stripe_payment_intent_id = $1`, [intent]);
        expect(rows, table).toEqual([{ is_now: true }]);
      }
    } finally {
      await q("rollback");
    }
  });

  it("lets the application update only what a later report can change", async () => {
    const { rows } = await q(`select relname::text as name, array_agg(attname::text order by attname) as columns from pg_attribute join pg_class c on c.oid = attrelid
      where relname in ('payments', 'pending_restrictions', 'payment_restrictions', 'refunds', 'disputes', 'refund_totals') and relkind = 'r' and attnum > 0 and has_column_privilege('rapt_app', attrelid, attnum, 'update') group by 1 order by 1`);
    expect(rows).toEqual([
      { name: "disputes", columns: ["amount_cents", "currency", "occurred_at", "reason", "status", "stripe_charge_id", "stripe_payment_intent_id"] },
      { name: "refunds", columns: ["amount_cents", "currency", "occurred_at", "status", "stripe_charge_id", "stripe_payment_intent_id"] },
    ]);
  });

  describe("two connections", () => {
    it("store a payment and a restriction side by side, and the restriction holds", async () => {
      for (const table of ["pending_restrictions", "payment_restrictions"]) {
        for (const first of ["payment", "restriction"]) {
          const id = await seedOrder(t.sql, { lines: 1 });
          const row = await paymentRow(t.sql, id);
          const [intent, charge] = [row["stripe_payment_intent_id"] as string, row["stripe_charge_id"] as string];
          await both(async (one, two) => {
            const steps = [() => insert(one, "payments", row), () => insert(two, table, restriction(intent, charge))];
            if (first === "restriction") steps.reverse();
            for (const step of steps) await step(); // neither waits for the other
            await insert(two, "payment_restrictions", restriction(null, charge));
            await two.query("commit");
            expect(await mayPlay(id, one), "in the transaction of the payment").toBe(false);
            await one.query("commit");
          });
          expect([await status(id), await mayPlay(id)]).toEqual(["paid", false]);
        }
      }
    });

    it("store a restriction and answer for an order while its payment is busy", async () => {
      const { id, intent, charge } = await seedPaid();
      await both(async (busy, other) => {
        await busy.query("select from orders where id = $1 for update", [id]);
        await insert(busy, "refunds", refund(intent, charge));
        expect(await mayPlay(id, other)).toBe(true);
        await insert(other, "pending_restrictions", restriction(intent, charge));
        expect(await mayPlay(id, busy)).toBe(true); // not committed yet
        await other.query("commit");
        expect(await mayPlay(id, busy)).toBe(false);
      });
    });

    it("take turns for one payment, whichever of its ids each of them names", async () => {
      const make = { refunds: refund, disputes: dispute, refund_totals: total };
      const amount = { refunds: "amount_cents", disputes: "amount_cents", refund_totals: "refunded_cents" };
      const names = [["intent", "charge"], ["charge", "intent"], ["both", "both"], ["intent", "both"], ["both", "charge"]] as const;
      const kinds = [["refunds", "refunds"], ["disputes", "disputes"], ["refund_totals", "refund_totals"], ["refunds", "disputes"], ["refund_totals", "refunds"], ["disputes", "refund_totals"]] as const;
      for (const [one, other] of kinds) {
        for (const named of names) {
          const { intent, charge } = await seedPaid();
          const by = (table: keyof typeof make, which: string) => make[table](which === "charge" ? null : intent, which === "intent" ? null : charge, { [amount[table]]: 600 });
          await both(async (first, second, waits) => {
            await insert(first, one, by(one, named[0]));
            const stored = insert(second, other, by(other, named[1]));
            await waits(second);
            await first.query("commit");
            await stored;
            const sum = async (table: keyof typeof make) =>
              (await second.query(`select coalesce(sum(${amount[table]}), 0)::int as sum from ${table} where stripe_payment_intent_id = $1 or stripe_charge_id = $2`, [intent, charge])).rows[0].sum as number;
            expect(one === other ? await sum(one) : (await sum(one)) + (await sum(other)), `${one} ${other} ${named}`).toBe(1200);
            await second.query("commit");
          });
        }
      }
    });

    it("read a reliable sum after rapt_payments_lock with one id only", async () => {
      for (const one of ["intent", "charge"] as const) {
        const { id, ...ids } = await seedPaid();
        const other = one === "intent" ? "charge" : "intent";
        await both(async (first, second, waits) => {
          await first.query("select rapt_payments_lock($1)", [ids[one]]);
          await insert(first, "refunds", one === "intent" ? refund(ids.intent, null, { amount_cents: 600 }) : refund(null, ids.charge, { amount_cents: 600 }));
          const locked = second.query("select rapt_payments_lock($1)", [ids[other]]);
          await waits(second);
          // The first one goes on with both ids and does not run into the one that waits for it.
          await insert(first, "disputes", dispute(ids.intent, ids.charge));
          await first.query("commit");
          await locked;
          const { rows } = await second.query(`select sum(r.amount_cents)::int as sum from payments p
            join refunds r on r.stripe_payment_intent_id = p.stripe_payment_intent_id or r.stripe_charge_id = p.stripe_charge_id where p.order_id = $1`, [id]);
          expect(rows).toEqual([{ sum: 600 }]);
        });
      }
    });

    it("take turns also after they have waited for the payment itself", async () => {
      for (const named of [["intent", "charge"], ["charge", "intent"]] as const) {
        const row = await paymentRow(t.sql, await seedOrder(t.sql, { lines: 1 }));
        const by = (which: string) => (which === "intent" ? refund(row["stripe_payment_intent_id"] as string, null) : refund(null, row["stripe_charge_id"] as string));
        await both(async (payment, early, waits) => {
          await insert(payment, "payments", row);
          const stored = insert(early, "refunds", by(named[0]));
          await waits(early);
          await payment.query("commit; begin");
          await stored;
          const late = insert(payment, "refunds", by(named[1]));
          await waits(payment);
          await early.query("commit");
          await late;
        });
      }
    });

    it("do not wait for each other with two payments", async () => {
      const [a, b] = [await seedPaid(), await seedPaid()];
      await both(async (first, second) => {
        await insert(first, "refunds", refund(a.intent, a.charge));
        await insert(second, "refunds", refund(b.intent, b.charge));
      });
    });

    it("cannot miss each other as a payment and its refund, total or dispute", async () => {
      const reports: Array<[string, typeof refund]> = [["refunds", refund], ["disputes", dispute], ["refund_totals", total]];
      for (const [table, make] of reports) {
        for (const first of ["payment", "report"]) {
          const row = await paymentRow(t.sql, await seedOrder(t.sql, { lines: 1 }));
          const [intent, charge] = [row["stripe_payment_intent_id"] as string, row["stripe_charge_id"] as string];
          await both(async (one, two, waits) => {
            const steps: Array<[string, Row]> = [["payments", row], [table, make(null, charge)]];
            if (first === "report") steps.reverse();
            await insert(one, ...steps[0]!);
            const stored = insert(two, ...steps[1]!);
            await waits(two);
            await one.query("commit");
            await stored;
            expect((await two.query(`select from ${steps[0]![0]} where stripe_payment_intent_id = $1 or stripe_charge_id = $2`, [intent, charge])).rowCount).toBe(1);
            await two.query("commit");
          });
        }
      }
    });

    it("lock ids and payments in the same order, whatever the order they are named in", async () => {
      const sorted = async (ids: string[], seed: number) =>
        (await q("select id from unnest($1::text[]) id order by hashtextextended(id, $2)", [ids, seed])).rows.map((row) => row.id as string);
      // Two payments of which the one that was stored later has the lower lock, so that a plain scan finds them the wrong way round.
      let [a, b] = [await seedPaid(), await seedPaid()];
      while ((await sorted([a.id, b.id], 1))[0] === a.id) [a, b] = [b, await seedPaid()];
      // Enough ids without a payment that they do not come in the right order by chance.
      const unknown = Array.from({ length: 8 }, (_, n) => `pi_unknown_${n}`);
      const cases = [
        { seed: 0, of: Object.fromEntries(unknown.map((id) => [id, id])) },
        { seed: 1, of: { [a.id]: a.intent, [b.id]: b.intent } },
      ];
      for (const { seed, of } of cases) {
        const [lowest, ...others] = (await sorted(Object.keys(of), seed)) as [string, ...string[]];
        const free = async () => (await q(`select distinct pg_try_advisory_xact_lock(hashtextextended(id, ${seed})) as free from unnest($1::text[]) id`, [others])).rows;
        const names = [lowest, ...others].map((id) => of[id]!);
        for (const named of [names, [...names].reverse()]) {
          await both(async (first, second, waits) => {
            await insert(first, "refunds", refund(of[lowest]!, null));
            await second.query("set local enable_sort = off"); // The order may not depend on how the ids are made distinct.
            const locked = second.query("select rapt_payments_lock(variadic $1::text[])", [named]);
            await waits(second);
            // It waits for the lowest one with none of the others in its hands.
            expect(await free()).toEqual([{ free: true }]);
            await first.query("commit");
            await locked;
            expect(await free()).toEqual([{ free: false }]);
            await second.query("commit");
          });
        }
      }
    });

    it("take turns also when a report only adds an id to its refund or dispute", async () => {
      for (const [table, id, make] of [["refunds", "stripe_refund_id", refund], ["disputes", "stripe_dispute_id", dispute]] as const) {
        for (const occurred of ["2026-01-01T00:00:09Z", "2026-01-01T00:00:11Z"]) {
          const { intent, charge } = await seedPaid();
          const row = make(null, charge);
          await insert(t.sql, table, row);
          await both(async (first, second, waits) => {
            await first.query(`update ${table} set stripe_payment_intent_id = $2, occurred_at = $3 where ${id} = $1`, [row[id], intent, occurred]);
            const stored = insert(second, table, make(intent, null));
            await waits(second);
            await first.query("commit");
            await stored;
          });
        }
      }
    });

    it("keep the winner of two reports from the same second, although each names only one id", async () => {
      const cases = [
        ["refunds", "stripe_refund_id", refund, refundSupersedes, ["pending", "succeeded"]],
        ["disputes", "stripe_dispute_id", dispute, disputeSupersedes, ["won", "lost"]],
      ] as const;
      for (const [table, id, make, supersedes, [loser, winner]] of cases) {
        for (const [early, late] of [[loser, winner], [winner, loser]]) {
          const [intent, charge] = [uid("pi"), uid("ch")];
          const row = make(null, null);
          // The steps in docs/db/payments.md, except that these write a row without a payment, which the tables allow.
          const lock = (client: pg.Client) => client.query("select rapt_payments_lock($1)", [row[id]]);
          const finish = async (client: pg.Client, pi: string | null, ch: string | null, status: string) => {
            const stored = (await client.query(`select stripe_payment_intent_id as pi, stripe_charge_id as ch, status, occurred_at from ${table} where ${id} = $1`, [row[id]])).rows[0];
            await client.query("select rapt_payments_lock($1, $2, $3, $4)", [pi, ch, stored?.pi, stored?.ch]);
            const at = (status: string, time: string | Date) => ({ status, occurredAt: new Date(time).getTime() });
            if (!stored) await insert(client, table, { ...row, stripe_payment_intent_id: pi, stripe_charge_id: ch, status });
            else if (supersedes(at(status, row["occurred_at"] as string), at(stored.status, stored.occurred_at))) {
              await client.query(`update ${table} set stripe_payment_intent_id = $2, stripe_charge_id = $3, status = $4, occurred_at = $5 where ${id} = $1`, [row[id], pi, ch, status, row["occurred_at"]]);
            } else await client.query(`update ${table} set stripe_payment_intent_id = $2, stripe_charge_id = $3 where ${id} = $1`, [row[id], pi, ch]);
            await client.query("commit");
          };
          await both(async (first, second, waits) => {
            await lock(first);
            const locked = lock(second);
            await waits(second);
            await finish(first, intent, null, early!);
            await locked;
            await finish(second, null, charge, late!);
          });
          const { rows } = await q(`select stripe_payment_intent_id as intent, stripe_charge_id as charge, status from ${table} where ${id} = $1`, [row[id]]);
          expect(rows, `${table}: ${early}, then ${late}`).toEqual([{ intent, charge, status: winner }]);
        }
      }
    });

    it("cannot write a refund or dispute while another one compares it", async () => {
      for (const [table, id, make] of [["refunds", "stripe_refund_id", refund], ["disputes", "stripe_dispute_id", dispute]] as const) {
        const [intent, charge] = [uid("pi"), uid("ch")];
        const row = make(intent, null);
        const writes = [
          (client: pg.Client) => insert(client, table, row),
          (client: pg.Client) => client.query(`update ${table} set status = 'later', stripe_charge_id = $2 where ${id} = $1`, [row[id], charge]),
        ];
        for (const [n, write] of writes.entries()) {
          await both(async (first, second, waits) => {
            await first.query("select rapt_payments_lock($1)", [row[id]]);
            const written = write(second);
            await waits(second);
            // It waits for the report without the payment ids in its hands.
            expect((await q("select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as free", [n === 0 ? intent : charge])).rows).toEqual([{ free: true }]);
            await first.query("commit");
            await written;
            // And the other way round.
            const locked = first.query("begin; select rapt_payments_lock('" + row[id] + "')");
            await waits(first);
            await second.query("commit");
            await locked;
          });
        }
      }
    });

    it("lock an id before a payment", async () => {
      const { id, intent } = await seedPaid();
      await both(async (first, second, waits) => {
        await insert(first, "refunds", refund(null, "ch_not_stored"));
        const stored = insert(second, "refunds", refund(intent, "ch_not_stored"));
        await waits(second);
        expect((await q("select pg_try_advisory_xact_lock(hashtextextended($1, 1)) as free", [id])).rows).toEqual([{ free: true }]);
        await first.query("commit");
        await stored;
      });
    });

    it("pay one order once", async () => {
      for (const end of ["commit", "rollback"]) {
        const id = await seedOrder(t.sql, { lines: 1 });
        const rows = [await paymentRow(t.sql, id), await paymentRow(t.sql, id)];
        await both(async (first, second, waits) => {
          await insert(first, "payments", rows[0]!);
          const later = insert(second, "payments", rows[1]!);
          const outcome = end === "commit" ? expectRefused(later, "payments_order_waits") : later;
          await waits(second);
          await first.query(end);
          await outcome;
          await second.query("commit");
        });
        expect((await q("select stripe_charge_id from payments where order_id = $1", [id])).rows).toEqual([{ stripe_charge_id: rows[end === "commit" ? 0 : 1]!["stripe_charge_id"] }]);
      }
    });

    it("cannot use one payment intent or one charge for two orders", async () => {
      for (const [column, rule] of [["stripe_payment_intent_id", "payments_intent_idx"], ["stripe_charge_id", "payments_charge_idx"]] as const) {
        const [one, other] = [await seedOrder(t.sql, { lines: 1 }), await seedOrder(t.sql, { lines: 1 })];
        const row = await paymentRow(t.sql, one);
        const late = await paymentRow(t.sql, other, { [column]: row[column] });
        await both(async (first, second, waits) => {
          await insert(first, "payments", row);
          const refused = expectRefused(insert(second, "payments", late), rule);
          await waits(second);
          await first.query("commit");
          await refused;
        });
        expect([await status(one), await status(other)]).toEqual(["paid", "pending_payment"]);
      }
    });

    it("have to read committed for the books, but not for a restriction", async () => {
      const id = await seedOrder(t.sql, { lines: 1 });
      const row = await paymentRow(t.sql, id);
      const { intent, charge } = await seedPaid();
      const books: Array<[string, Row]> = [["payments", row], ["refunds", refund(intent, charge)], ["disputes", dispute(intent, charge)], ["refund_totals", total(intent, charge)]];
      for (const isolation of ["repeatable read", "serializable"]) {
        for (const [table, values] of books) {
          await q(`begin isolation level ${isolation}`);
          await refuseInsert("read_committed_required", table, values);
          await q("rollback");
        }
        await q(`begin isolation level ${isolation}`);
        for (const table of ["pending_restrictions", "payment_restrictions"]) await insert(t.sql, table, restriction(intent, charge));
        await q("commit");
      }
    });
  });
});
