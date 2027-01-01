import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { PostgresOrderCommands } from "../../src/db/index.js";
import type { CreateCheckoutSessionParams, StripeCheckoutSession } from "../../src/stripe/checkout.js";
import type { MarkPaidCommand, RecordRefundCommand } from "../../src/stripe/commands.js";
import { insert, lineRow, pay, seedOrder, seedSku, uid } from "./fixtures.js";
import { MAIL_KEY, openAsApp } from "./stripe-store.js";
import { describeWithDatabase, expectRefused, twoConnections } from "./support.js";

const total = { amountMinor: 900, currency: "USD" };
const expiresAt = 1_900_000_000;
const page = (): StripeCheckoutSession => ({
  id: uid("cs"), total, url: "https://checkout.stripe.com/c/pay/test", expiresAt, livemode: false,
});
const request = (orderId: string): CreateCheckoutSessionParams => ({
  orderId, currency: "USD", lines: [{ description: "Card", unitAmountMinor: 900, quantity: 1 }],
  successUrl: "https://example.test/paid", cancelUrl: "https://example.test/cart", expiresAt,
});

describeWithDatabase("Stripe order commands", (t) => {
  const orders = () => new PostgresOrderCommands(t.database, MAIL_KEY);
  const order = () => seedOrder(t.sql, { lines: 1 });
  async function purchase(): Promise<MarkPaidCommand> {
    const orderId = await order();
    const session = page();
    await orders().saveCheckoutRequest(request(orderId));
    expect(await orders().saveCheckoutSession(orderId, session)).toBe(true);
    const paymentIntentId = uid("pi");
    return {
      kind: "mark_paid", orderId, checkoutSessionId: session.id, paymentIntentId, chargeId: uid("ch"), amount: total,
      occurredAt: 1_800_000_000, eventId: uid("evt"), commandId: `mark_paid/${orderId}/${paymentIntentId}`,
    };
  }
  function refund(p: MarkPaidCommand, amountMinor: number, refundId = uid("re")): RecordRefundCommand {
    const eventId = uid("evt");
    return {
      kind: "record_refund", refundId, occurredAt: p.occurredAt, eventId, commandId: `record_refund/${eventId}`,
      paymentIntentId: p.paymentIntentId, chargeId: p.chargeId, amount: { ...total, amountMinor }, status: "succeeded",
    };
  }

  it("an older report cannot replace either id, even when it fills in the other", async () => {
    for (const [table, key] of [["refunds", "stripe_refund_id"], ["disputes", "stripe_dispute_id"]] as const) {
      for (const [known, missing] of [["stripe_charge_id", "stripe_payment_intent_id"], ["stripe_payment_intent_id", "stripe_charge_id"]] as const) {
        const id = uid("report");
        const first = {
          [key]: id, [known]: "original", status: "latest", occurred_at: new Date("2026-01-02T00:00:00Z"), amount_cents: 500,
          currency: "USD", ...(table === "disputes" ? { reason: "general" } : {}),
        };
        await insert(t.sql, table, first);
        const late = (value: string) => t.sql.query(
          `update ${table} set ${known} = $2, ${missing} = 'added', status = 'late', amount_cents = 1,
             occurred_at = '2026-01-01T00:00:00Z' where ${key} = $1`, [id, value],
        );
        await expectRefused(late("other"), "write_once");
        expect((await late("original")).rowCount).toBe(1);
        expect((await late("original")).rowCount).toBe(0);
        await expectRefused(late("other"), "write_once");
        const { rows } = await t.sql.query(`select * from ${table} where ${key} = $1`, [id]);
        expect(rows[0]).toMatchObject({ ...first, amount_cents: "500", [missing]: "added" });
      }
    }
  });

  it("locks two payments in either argument order and holds the actual rows", async () => {
    const a = await pay(t.sql, await order());
    const b = await pay(t.sql, await order());
    await twoConnections(t, async (first, second, waits) => {
      const lock = "select rapt_payments_lock($1, $2)";
      await first.query(lock, [a.intent, b.intent]);
      await expect(t.sql.query("select from payments where stripe_charge_id = $1 for update nowait", [b.charge]))
        .rejects.toMatchObject({ code: "55P03" });
      const reverse = second.query(lock, [b.intent, a.intent]);
      await waits(second);
      await first.query("commit");
      await reverse;
      await second.query("commit");
    });
  });

  it("uses acceptance order for equal times and statuses, even when the inbox order is reversed", async () => {
    for (const first of [600, 300]) {
      const paid = await purchase();
      const a = refund(paid, first);
      const b = refund(paid, 900 - first, a.refundId);
      for (const c of [b, a]) {
        await insert(t.sql, "stripe_events", {
          event_id: c.eventId, type: "refund.updated", occurred_at: new Date(c.occurredAt * 1_000),
          livemode: false, api_version: "pinned", status: "ignored",
        });
      }
      for (const c of [a, b, refund(paid, 400)]) expect(await orders().apply(c)).toEqual({ outcome: "applied" });
      const stored = () => t.sql.query("select amount_cents::int as amount from refunds where stripe_refund_id = $1", [a.refundId]);
      expect((await stored()).rows).toEqual([]);
      const review = first === 600 ? { review: "refunds_exceed_payment" } : {};
      expect(await orders().apply(paid)).toEqual({ outcome: "applied", ...review });
      expect(await orders().apply(paid)).toEqual({ outcome: "duplicate", ...review });
      expect((await stored()).rows).toEqual([{ amount: first }]);
    }
  });

  it("keeps conflicting reports for both payments and prioritizes them over bad amounts and the sum", async () => {
    const [a, b] = [await purchase(), await purchase()];
    const mixed = { ...refund(a, 100), chargeId: b.chargeId };
    for (const c of [refund(a, 901), mixed, refund(a, 900), refund(a, 1)]) await orders().apply(c);
    for (const p of [a, b]) {
      expect(await orders().apply(p)).toEqual({ outcome: "applied", review: "payment_reference_conflict" });
    }
    const { rows } = await t.sql.query("select event_id from kept_stripe_commands where stripe_payment_intent_id = $1", [a.paymentIntentId]);
    expect(rows).toEqual([{ event_id: mixed.eventId }]);
  });

  it("a losing dispute adds its missing id and keeps the winner's status, amount and reason", async () => {
    const p = await purchase();
    await orders().apply(p);
    const disputeId = uid("dp");
    const report = (status: string) => ({
      kind: "record_dispute" as const, disputeId, eventId: uid("evt"), commandId: uid("record_dispute"),
      paymentIntentId: p.paymentIntentId, chargeId: p.chargeId, occurredAt: p.occurredAt, status,
      amount: { amountMinor: 1500, currency: "EUR" }, reason: "general",
    });
    expect(await orders().apply({ ...report("lost"), chargeId: null })).toEqual({ outcome: "applied" });
    const late = { ...report("won"), paymentIntentId: null, amount: total, reason: "other" };
    expect(await orders().apply(late)).toEqual({ outcome: "duplicate" });
    const { rows } = await t.sql.query(`select stripe_payment_intent_id, stripe_charge_id, status, amount_cents::int as amount,
      currency, reason from disputes where stripe_dispute_id = $1`, [disputeId]);
    expect(rows).toEqual([{
      stripe_payment_intent_id: p.paymentIntentId, stripe_charge_id: p.chargeId,
      status: "lost", amount: 1500, currency: "EUR", reason: "general",
    }]);
  });

  it("rejects a contradictory report without spending its command id", async () => {
    const p = await purchase();
    await orders().apply(p);
    const first = refund(p, 100);
    await orders().apply(first);
    const next = { ...refund(p, 200, first.refundId), occurredAt: first.occurredAt + 1 };
    expect(await orders().apply({ ...next, chargeId: uid("ch") }))
      .toEqual({ outcome: "rejected", reason: "payment_reference_conflict" });
    expect(await orders().apply(next)).toEqual({ outcome: "applied" });
    expect(await orders().apply(next)).toEqual({ outcome: "duplicate" });
  });

  it("keeps the first request and session, including their URLs, across concurrent saves", async () => {
    const id = await order();
    const a = request(id);
    const b = { ...a, cancelUrl: "https://example.test/other" };
    const [one, two] = await Promise.all([orders().saveCheckoutRequest(a), orders().saveCheckoutRequest(b)]);
    expect([a, b]).toContainEqual(one.request);
    expect(two).toEqual(one);
    const sessions = [page(), page()];
    const saved = await Promise.all(sessions.map((s) => orders().saveCheckoutSession(id, s)));
    expect(saved.filter(Boolean)).toHaveLength(1);
    const winner = sessions[saved.indexOf(true)]!;
    expect(await orders().saveCheckoutSession(id, { ...winner, url: "https://example.test/changed" })).toBe(true);
    expect(await orders().saveCheckoutRequest(b)).toEqual({ ...one, session: winner });
    const other = await order();
    expect(await orders().saveCheckoutSession(other, winner)).toBe(false);
    expect(await orders().saveCheckoutSession(other, page())).toBe(true);
    await expectRefused(t.database.db.execute(sql`update order_checkouts set request = null where order_id = ${id}`), "write_once");
  });

  it("prices the catalog lines including shipping, tax and order-wide discounts", async () => {
    const sku = "paper-garden_2a";
    const { editionId } = await seedSku(t.sql, { sku });
    const id = await seedOrder(t.sql);
    await insert(t.sql, "order_items", await lineRow(t.sql, id, { sku, edition_id: editionId }));
    await t.sql.query("update orders set shipping_cents = 50, tax_cents = 15 where id = $1", [id]);
    const read = () => orders().getCheckoutOrder(id);
    expect((await read())?.lines.map(({ description, unitAmount }) => [description, unitAmount.amountMinor]))
      .toEqual([["Paper Garden 2a", 900], ["Shipping", 50], ["Tax", 15]]);
    await t.sql.query("update orders set discount_cents = 100 where id = $1", [id]);
    expect((await read())?.lines).toMatchObject([{ quantity: 1, unitAmount: { amountMinor: 865 } }]);
  });

  it("times out without remembering the payment and withdraws even while the payment is locked", async () => {
    const p = await purchase();
    const db = openAsApp(t, { lockTimeoutMs: 100 });
    try {
      const worker = new PostgresOrderCommands(db, MAIL_KEY);
      await twoConnections(t, async (holder) => {
        await holder.query("select rapt_payments_lock($1, $2)", [p.chargeId, p.paymentIntentId]);
        await holder.query("select from orders where id = $1 for update", [p.orderId]);
        await holder.query("select from order_fences where order_id = $1 for update", [p.orderId]);
        await expect(worker.apply(p)).rejects.toMatchObject({ sqlState: "55P03" });
        const eventId = uid("evt");
        expect(await worker.apply({
          kind: "withdraw_playback", hold: "refund", occurredAt: p.occurredAt, commandId: `withdraw_playback/${eventId}`,
          eventId, paymentIntentId: null, chargeId: p.chargeId,
        })).toEqual({ outcome: "applied" });
        await holder.query("rollback");
      });
      expect(await worker.apply(p)).toEqual({ outcome: "applied" });
      expect(await worker.mayPlayOrPrint(p.orderId)).toBe(false);
    } finally {
      await db.close();
    }
  });

  it("limits statements to six seconds and keeps a shorter pool timeout", async () => {
    await t.sql.query(`create function test_timeout() returns trigger language plpgsql as $$
      begin
        if current_setting('transaction_isolation') <> 'read committed'
           or current_setting('statement_timeout')::interval <> tg_argv[0]::interval then
          raise exception 'wrong transaction settings';
        end if;
        return new;
      end $$`);
    for (const [pool, expected] of [[10_000, 6], [3_000, 3]] as const) {
      const db = openAsApp(t, { statementTimeoutMs: pool });
      try {
        await t.sql.query(`create trigger test_limit before insert on stripe_commands for each row execute function test_timeout('${expected} seconds')`);
        expect(await new PostgresOrderCommands(db, MAIL_KEY).apply(await purchase())).toEqual({ outcome: "applied" });
      } finally {
        await db.close();
        await t.sql.query("drop trigger test_limit on stripe_commands");
      }
    }
  });

  it("grants only checkout fields for update and no payment, command or sequence updates", async () => {
    const { rows } = await t.sql.query(`select relname, attname from pg_attribute join pg_class on attrelid = oid
      where relname in ('payments', 'stripe_commands', 'kept_stripe_commands', 'order_checkouts')
        and attnum > 0 and has_column_privilege('rapt_app', attrelid, attnum, 'update') order by attname`);
    expect(rows).toEqual(["amount_cents", "currency", "expires_at", "livemode", "request", "session_id", "session_url"]
      .map((attname) => ({ relname: "order_checkouts", attname })));
    await expect(t.database.db.execute(sql`select nextval('kept_stripe_commands_id_seq')`)).rejects.toMatchObject({ sqlState: "42501" });
  });
});
