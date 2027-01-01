import { beforeEach, expect, it } from "vitest";
import { emailAddressHmac } from "../../src/db/mail-store.js";
import { createWorkerJobs } from "../../src/worker/jobs.js";
import { mailJob } from "../../src/worker/mail.js";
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

  const run = () => createWorkerJobs({
    database: t.database, restricting: {}, config: { emailHmacKey: KEY, callTimeoutMs: 100, livemode: false, sessionIdleMinutes: 30 },
  } as unknown as Parameters<typeof createWorkerJobs>[0]).find(({ name }) => name === "orders-refunded")!.run(QUIET);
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
    ["is for more than was paid", { amount_cents: 901 }], ["names the charge of another payment", { stripe_charge_id: "ch_other" }],
  ])("does nothing for a refund that %s", async (_why, overrides) => {
    const { orderId, intent } = await paid();
    await refund(intent, overrides);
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

  it("tells nobody of a refund that is minutes or weeks old", async () => {
    const [fresh, old] = [await paid(), await paid()];
    await refund(fresh.intent, {}, "14 minutes");
    await refund(old.intent, {}, "8 days");
    expect(await run()).toEqual({ refunded: 1 });
    expect([await mailOf(fresh.orderId), await mailOf(old.orderId)]).toEqual([[], []]);
  });

  it("sends nothing for an order that is being deleted, and ends it all the same", async () => {
    const { orderId, intent } = await paid();
    await startDeletion(t.sql, orderId);
    await refund(intent);
    expect(await run()).toEqual({ refunded: 1 });
    expect(await mailOf(orderId)).toEqual([]);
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
