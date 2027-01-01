import { beforeEach, expect, it, vi } from "vitest";
import { emailAddressHmac, PostgresMailOutbox } from "../../src/db/mail-store.js";
import { PostgresRefundStore, refundIssuedOf } from "../../src/db/refund-store.js";
import { createWorkerJobs } from "../../src/worker/jobs.js";
import { mailJob } from "../../src/worker/mail.js";
import { MailInvalidError } from "../../src/mailer/types.js";
import { JobFailure } from "../../src/worker/runner.js";
import { insert, pay, seedOrder, startDeletion, uid, type Row } from "../db/fixtures.js";
import { describeWithDatabase } from "../db/support.js";

const QUIET = new AbortController().signal;
const KEY = Buffer.alloc(32, 1);

describeWithDatabase("refunds", (t) => {
  const q = async (text: string, ...values: unknown[]) => (await t.sql.query(text, values)).rows;
  /** As an owner: the application cannot set these. */
  const force = async (text: string, ...values: unknown[]) => {
    await q("set session_replication_role = replica");
    try {
      await t.sql.query(text, values.length ? values : undefined);
    } finally {
      await q("set session_replication_role = origin");
    }
  };
  beforeEach(() => force("delete from refunds; delete from email_outbox"));

  const job = () => createWorkerJobs({
    database: t.database, restricting: {}, config: { emailHmacKey: KEY, callTimeoutMs: 100, livemode: false, sessionIdleMinutes: 30 },
  } as unknown as Parameters<typeof createWorkerJobs>[0]).find(({ name }) => name === "orders-refunded")!;
  const run = () => job().run(QUIET);
  /** Somebody waits for what the test's own connection holds. */
  const waiting = () => vi.waitFor(async () => expect(
    await q("select 1 from pg_stat_activity where pg_backend_pid() = any (pg_blocking_pids(pid))")).not.toEqual([]), { timeout: 5_000 });
  const paid = async (overrides: Row = {}) => {
    const orderId = await seedOrder(t.sql, { lines: 1, ...overrides });
    return { orderId, ...await pay(t.sql, orderId) };
  };
  /** A refund of the whole price, reported two days ago, unless `overrides` say otherwise. */
  async function refund(intent: string, overrides: Row = {}, age = "2 days") {
    const id = uid("re");
    await insert(t.sql, "refunds", {
      stripe_refund_id: id, stripe_payment_intent_id: intent, amount_cents: 900, currency: "USD", status: "succeeded", occurred_at: new Date(), ...overrides,
    });
    await force("update refunds set updated_at = clock_timestamp() - $2::interval where stripe_refund_id = $1", id, age);
    return id;
  }
  const statusOf = async (orderId: string) => (await q("select status from orders where id = $1", orderId))[0].status;
  const mailOf = (orderId: string) => q("select idempotency_key, template_name, status from email_outbox where order_id = $1 order by created_at", orderId);

  it("ends the order and tells the buyer once", async () => {
    const { orderId, intent } = await paid();
    const refundId = await refund(intent);
    expect(await run()).toEqual({ told: 1, refunded: 1 });
    expect(await statusOf(orderId)).toBe("refunded");
    expect(await mailOf(orderId)).toEqual([{ idempotency_key: `refund_issued/${orderId}/${refundId}`, template_name: "refund_issued", status: "pending" }]);
    expect(await run()).toBeNull();
  });

  it("tells the buyer of each part, and ends the order with the last one", async () => {
    const { orderId, intent, charge } = await paid();
    await refund(intent, { amount_cents: 400 });
    expect(await run()).toEqual({ told: 1 });
    expect(await statusOf(orderId)).toBe("paid");
    await refund(intent, { amount_cents: 500, stripe_payment_intent_id: null, stripe_charge_id: charge });
    expect(await run()).toEqual({ told: 1, refunded: 1 });
    expect(await mailOf(orderId)).toHaveLength(2);
  });

  it("ends a canceled order too", async () => {
    const { orderId, intent } = await paid();
    await q("update orders set status = 'canceled' where id = $1", orderId);
    await refund(intent);
    expect(await run()).toMatchObject({ refunded: 1 });
    expect(await statusOf(orderId)).toBe("refunded");
  });

  it.each([
    ["is pending", { status: "pending" }], ["failed", { status: "failed" }], ["is in another currency", { currency: "EUR" }],
    ["is for more than was paid", { amount_cents: 901 }], ["is for nothing", { amount_cents: 0 }], ["names the charge of another payment", { stripe_charge_id: "ch_other" }],
    ["names the intent of another payment", (charge: string) => ({ stripe_payment_intent_id: "pi_other", stripe_charge_id: charge })],
  ])("does nothing for a refund that %s", async (_why, overrides) => {
    const { orderId, intent, charge } = await paid();
    await refund(intent, typeof overrides === "function" ? overrides(charge) : overrides);
    expect(await run()).toBeNull();
    expect(await statusOf(orderId)).toBe("paid");
    expect(await mailOf(orderId)).toEqual([]);
  });

  it("waits a day after the last report, of any refund of that payment", async () => {
    const { orderId, intent } = await paid();
    await refund(intent, {}, "23 hours");
    expect(await run()).toEqual({ told: 1 });
    await force("update refunds set updated_at = updated_at - interval '2 hours'");
    const other = await refund(intent, { status: "failed" }, "1 hour");
    expect(await run()).toBeNull();
    expect(await statusOf(orderId)).toBe("paid");
    await force("update refunds set updated_at = updated_at - interval '1 day' where stripe_refund_id = $1", other);
    expect(await run()).toEqual({ refunded: 1 });
  });

  it("waits for a report that is not booked yet", async () => {
    const { orderId, intent } = await paid();
    await refund(intent);
    const event = uid("evt");
    await insert(t.sql, "pending_restrictions", { event_id: event, stripe_payment_intent_id: intent, hold: "refund" });
    expect(await run()).toEqual({ told: 1 });
    await force("delete from pending_restrictions where event_id = $1", event);
    expect(await run()).toEqual({ refunded: 1 });
    expect(await statusOf(orderId)).toBe("refunded");
  });

  /** A report whose cards are off already, so its pending restriction is gone, and which the books do not have yet. */
  const unbooked = (ids: { paymentIntentId?: string; chargeId?: string }, status = "waiting"): [string, ...unknown[]] => [
    `insert into stripe_events (event_id, type, occurred_at, livemode, api_version, facts, stripe_payment_intent_id, stripe_charge_id, start_lane, lane, status, attempt)
      values ($1, 'refund.failed', '2026-01-01', false, 'pinned', $2, $3, $4, 'restricting', 'accounting', $5, 1)`,
    uid("evt"), JSON.stringify({ kind: "refund", ...ids }), ids.paymentIntentId ?? null, ids.chargeId ?? null, status,
  ];

  it.each(["waiting", "leased"])("waits for a report that has turned the cards off and is %s to be booked", async (status) => {
    const { orderId, intent, charge } = await paid();
    await refund(intent);
    for (const ids of [{ paymentIntentId: intent }, { chargeId: charge }]) {
      const [text, event, ...rest] = unbooked(ids, status);
      await force(text, event, ...rest);
      expect(await new PostgresRefundStore(t.database, KEY).finish()).toBe(0);
      await force("update stripe_events set status = 'processed' where event_id = $1", event);
    }
    expect(await run()).toEqual({ told: 1, refunded: 1 });
    expect(await statusOf(orderId)).toBe("refunded");
  });

  it("looks at the reports only once it has the order", async () => {
    const { orderId, intent } = await paid();
    await refund(intent);
    await q("set session_replication_role = replica");
    await q("begin");
    await q("select 1 from orders where id = $1 for update", orderId);
    const running = new PostgresRefundStore(t.database, KEY).finish();
    try {
      await waiting();
      const [text, ...values] = unbooked({ paymentIntentId: intent });
      await q(text, ...values);
    } finally {
      await q("commit");
      await q("set session_replication_role = origin");
    }
    expect(await running).toBe(0);
    expect(await statusOf(orderId)).toBe("paid");
  });

  it("sees a failure that is being booked at that moment", async () => {
    const { orderId, intent, charge } = await paid();
    const refundId = await refund(intent);
    await q("begin");
    await q("select rapt_payments_lock($1, $2)", intent, charge);
    await q("update refunds set status = 'failed' where stripe_refund_id = $1", refundId);
    const running = new PostgresRefundStore(t.database, KEY).finish();
    try {
      await waiting();
    } finally {
      await q("commit");
    }
    expect(await running).toBe(0);
    expect(await statusOf(orderId)).toBe("paid");
  });

  it("tells nobody of a refund that is minutes old", async () => {
    const { orderId, intent } = await paid();
    await refund(intent, {}, "14 minutes");
    expect(await run()).toBeNull();
    expect(await mailOf(orderId)).toEqual([]);
  });

  it("does not look at an order that is being deleted or whose buyer was erased, and ends it all the same", async () => {
    const [deleted, erased] = [await paid(), await paid()];
    await startDeletion(t.sql, deleted.orderId);
    await q("select rapt_erase_customer(c.id, $2) from customers c join orders o on o.customer_id = c.id where o.id = $1", erased.orderId, "a".repeat(64));
    await refund(deleted.intent);
    await refund(erased.intent);
    expect(await new PostgresRefundStore(t.database, KEY).tellBuyers([])).toEqual({ told: 0, seen: [], blocked: [], notTold: 0 });
    expect(await run()).toEqual({ refunded: 2 });
  });

  it("goes on with the next buyer when a deletion begins at that moment", async () => {
    const [first, second] = [await paid(), await paid()];
    await refund(first.intent, {}, "3 days");
    await refund(second.intent);
    const enqueue = PostgresMailOutbox.prototype.enqueue;
    const spy = vi.spyOn(PostgresMailOutbox.prototype, "enqueue").mockImplementationOnce(async function (this: PostgresMailOutbox, ...args) {
      await startDeletion(t.sql, first.orderId);
      return enqueue.apply(this, args);
    });
    try {
      expect(await run()).toEqual({ told: 1, refunded: 2 });
    } finally {
      spy.mockRestore();
    }
    expect([await mailOf(first.orderId), await mailOf(second.orderId)]).toMatchObject([[], [{ status: "pending" }]]);
  });

  it("goes past more refunds of blocked addresses than one look takes", async () => {
    for (let n = 0; n < 101; n++) {
      const { orderId, intent } = await paid();
      const [{ email }] = await q("select c.email from customers c join orders o on o.customer_id = c.id where o.id = $1", orderId);
      await insert(t.sql, "email_suppressions", { email_hmac_hex: emailAddressHmac(email, KEY), reason: "manual" });
      await refund(intent, { amount_cents: 1 }, "3 days");
    }
    const { intent } = await paid();
    await refund(intent, { amount_cents: 1 });
    expect(await run()).toEqual({ told: 1 });
  });

  it("asks about a blocked address once an hour, because it can be corrected", async () => {
    const { orderId, intent } = await paid();
    const [{ email }] = await q("select c.email from customers c join orders o on o.customer_id = c.id where o.id = $1", orderId);
    await insert(t.sql, "email_suppressions", { email_hmac_hex: emailAddressHmac(email, KEY), reason: "manual" });
    await refund(intent, { amount_cents: 1 });
    const enqueue = vi.spyOn(PostgresMailOutbox.prototype, "enqueue");
    const clock = vi.spyOn(performance, "now");
    try {
      const one = job();
      expect([await one.run(QUIET), await one.run(QUIET), enqueue.mock.calls.length]).toEqual([null, null, 1]);
      await q("update customers set email = $2 where id = (select customer_id from orders where id = $1)", orderId, `${uid("new")}@example.com`);
      const later = performance.now() + 60 * 60_000;
      clock.mockImplementation(() => later); // An hour later, the corrected address gets its mail.
      expect(await one.run(QUIET)).toEqual({ told: 1 });
    } finally {
      enqueue.mockRestore();
      clock.mockRestore();
    }
  });

  it.each([
    ["a mail that the database refuses", Object.assign(new Error("refused"), { code: "23514", constraint: "email_outbox_other" }), true],
    ["an address that is none", new MailInvalidError("to"), true],
    ["an outage", new Error("gone"), false],
  ])("ends orders whatever happens to the mail: %s", async (_what, error, goesOn) => {
    const [first, second] = [await paid(), await paid()];
    await refund(first.intent, {}, "3 days");
    await refund(second.intent);
    const spy = vi.spyOn(PostgresMailOutbox.prototype, "enqueue").mockRejectedValueOnce(error);
    try {
      if (goesOn) expect(await run()).toEqual({ told: 1, notTold: 1, refunded: 2 });
      else await expect(run()).rejects.toThrow("gone");
    } finally {
      spy.mockRestore();
    }
    expect([await statusOf(first.orderId), await statusOf(second.orderId)]).toEqual(["refunded", "refunded"]);
    expect(await mailOf(second.orderId)).toHaveLength(goesOn ? 1 : 0);
  });

  it("writes no mail from the refund of another payment", async () => {
    const [mine, other] = [await paid(), await paid()];
    const refundId = await refund(mine.intent);
    expect(await refundIssuedOf(t.database, mine.orderId, refundId)).toMatchObject({ refund: { amountCents: 900, paidCents: 900, currency: "USD" } });
    expect(await refundIssuedOf(t.database, other.orderId, refundId)).toBeNull();
  });

  const send = async () => {
    const requests: { subject: string; text: string }[] = [];
    const job = mailJob(t.database, KEY, { apiKey: "re_test", replyTo: "help@example.test" }, {
      forMs: 60_000, sleep: async () => undefined, rateLimiter: { take: () => 0 },
      fetch: async (_url, init) => (requests.push(JSON.parse(String(init?.body))), Response.json({ id: uid("message").replaceAll("_", "-") })),
    });
    const facts = await job.run(QUIET).catch((error: JobFailure) => error.facts);
    return { facts, requests };
  };

  it("writes the amount of that refund into the mail, and leaves out a name that the template refuses", async () => {
    const { orderId, intent } = await paid();
    await q("update customers set name = 'win at www.evil.example' where id = (select customer_id from orders where id = $1)", orderId);
    await refund(intent, { amount_cents: 250 });
    await run();
    const { facts, requests } = await send();
    expect(facts).toEqual({ sent: 1 });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.subject).toContain(orderId);
    expect(requests[0]!.text).toContain("$2.50");
    expect(requests[0]!.text).not.toContain("evil");
  });

  it("does not send the mail once the refund has failed", async () => {
    const { orderId, intent } = await paid();
    const refundId = await refund(intent);
    await run();
    await q("update refunds set status = 'failed' where stripe_refund_id = $1", refundId);
    const { facts, requests } = await send();
    expect(facts).toMatchObject({ failure: "mail_not_sent", notSent: [{ orderId, failure: "refund_gone" }] });
    expect(requests).toEqual([]);
    expect(await mailOf(orderId)).toMatchObject([{ status: "failed" }]);
  });
});
