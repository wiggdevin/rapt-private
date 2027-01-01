import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { PostgresOrderCommands, storefrontOrderId } from "../../src/db/index.js";
import { PostgresSweepCursor } from "../../src/db/stripe-sweep-cursor.js";
import { StripeApiError, type ListedEvent, type ListEventsRequest, type StripeEventsApi } from "../../src/stripe/index.js";
import { createWorkerJobs, type WorkerDeps } from "../../src/worker/jobs.js";
import { JobFailure, type Job } from "../../src/worker/runner.js";
import { seedSku, uid } from "../db/fixtures.js";
import { describeWithDatabase } from "../db/support.js";
import { openServer, shop, signedStripe } from "../server/support.js";
import { stripeEvent } from "../stripe/support.js";

const DAY = 86_400;
const HOUR = 3_600;
const QUIET = new AbortController().signal;

/** Stripe's list, for one page. The sweep's own tests cover the pages. */
class EventList implements StripeEventsApi {
  events: ListedEvent[] = [];
  readonly requests: ListEventsRequest[] = [];
  before: () => Promise<void> | void = () => undefined;
  async listEvents(request: ListEventsRequest) {
    this.requests.push(request);
    await this.before();
    const wanted = this.events.filter((event) => (request.types as readonly unknown[]).includes(event["type"]) && Number(event["created"]) >= request.createdFrom);
    return { events: wanted, hasMore: false };
  }
}

describeWithDatabase("worker jobs", (t) => {
  let http: Awaited<ReturnType<typeof openServer>>;
  let events: EventList;
  /** Seconds. */
  let now: number;
  beforeAll(async () => { http = await openServer(t); });
  afterAll(() => http?.close());
  beforeEach(async () => {
    events = new EventList();
    now = Math.floor(Date.now() / 1000);
    await t.sql.query("set session_replication_role = replica; delete from stripe_sweep_cursor; set session_replication_role = origin");
  });

  function open(changes: Partial<WorkerDeps> = {}) {
    const { database, restricting, stripe, config } = http.deps;
    const jobs = createWorkerJobs({
      database, restricting, stripe, events, clock: { now: () => new Date(now * 1000) }, databaseNow: async () => now,
      config: { callTimeoutMs: config.callTimeoutMs, emailHmacKey: config.emailHmacKey, livemode: false, sessionIdleMinutes: 30 }, ...changes,
    });
    return (name: string, signal: AbortSignal = QUIET) => (jobs.find((job) => job.name === name) as Job).run(signal);
  }
  const failed = async (run: Promise<unknown>) => {
    const error = await run.then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(JobFailure);
    return (error as JobFailure).facts;
  };
  const cursor = () => new PostgresSweepCursor(http.deps.restricting);
  const place = async (): Promise<number> => (await rows("select next_from::float8 as at from stripe_sweep_cursor"))[0]?.at;
  const rows = async (text: string, ...values: unknown[]) => (await t.sql.query(text, values)).rows;
  const statusOf = async (orderId: string) => (await rows("select status from orders where id = $1", orderId))[0].status;

  const mayPlay = (orderId: string) => new PostgresOrderCommands(http.deps.database, http.deps.config.emailHmacKey).mayPlayOrPrint(orderId);
  const booked = (event: { id: string }) => rows("select fully_refunded from refund_totals where event_id = $1", event.id);

  async function order() {
    const { sku } = await seedSku(t.sql);
    const key = randomUUID();
    const page = await (await http.send("/checkout-sessions", shop({ items: [{ productId: sku, quantity: 1 }] }, key))).json();
    const intent = uid("pi");
    const created = now - 60;
    const paid = { ...stripeEvent("checkout.session.completed", {
      object: "checkout.session", id: page.id, mode: "payment", status: "complete", payment_status: "paid",
      payment_intent: intent, amount_total: 900, currency: "usd", metadata: { order_id: storefrontOrderId(key) },
    }), id: uid("evt"), created };
    const refunded = { ...stripeEvent("charge.refunded", {
      object: "charge", id: intent.replace(/^pi_/, "ch_"), payment_intent: intent, amount: 900, amount_refunded: 900, currency: "usd", refunded: true,
    }), id: uid("evt"), created: created + 1 };
    return { orderId: storefrontOrderId(key), paid, refunded };
  }
  it("cancels orders that nobody paid, in more than one go, and leaves the young ones", async () => {
    // More than one call takes.
    await rows("insert into order_fences (order_id) select 'ord_old_' || n from generate_series(1, 501) n");
    await rows("insert into orders (id) select 'ord_old_' || n from generate_series(1, 501) n");
    // The application cannot set the time.
    await t.sql.query("set session_replication_role = replica; update orders set created_at = now() - interval '16 days' where id like 'ord_old_%'; set session_replication_role = origin");
    const young = await order();
    expect(await open()("orders-abandoned")).toEqual({ canceled: 501 });
    expect([await statusOf("ord_old_1"), await statusOf("ord_old_501"), await statusOf(young.orderId)]).toEqual(["canceled", "canceled", "pending_payment"]);
    expect(await open()("orders-abandoned")).toBeNull();
  });

  const deliver = async (event: unknown) =>
    expect((await http.send("/webhooks/stripe", signedStripe(http.deps.config, event))).status).toBe(200);

  it("marks an order paid from a stored webhook, and says nothing when nothing is due", async () => {
    const run = open();
    const { orderId, paid } = await order();
    await deliver(paid);
    expect(await run("stripe-restricting")).toBeNull();
    expect(await run("stripe-accounting")).toBeNull();
    expect(await statusOf(orderId)).toBe("pending_payment");
    expect(await run("stripe-standard")).toEqual({ processed: 1 });
    expect(await statusOf(orderId)).toBe("paid");
    expect(await run("stripe-standard")).toBeNull();
  });

  it("takes a refunded card off while payments hang", async () => {
    const { orderId, paid, refunded } = await order();
    await deliver(paid);
    await open()("stripe-standard");
    expect(await mayPlay(orderId)).toBe(true);
    const other = await order();
    await deliver(other.paid);
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const run = open({ stripe: {
      getBuyer: (id) => http.deps.stripe.getBuyer(id),
      getChargeId: async (id) => { await held; return http.deps.stripe.getChargeId(id); },
    } });
    const payments = run("stripe-standard");
    await deliver(refunded);
    await run("stripe-restricting");
    expect(await rows("select hold from payment_restrictions where event_id = $1", refunded.id)).toEqual([{ hold: "refund" }]);
    expect(await mayPlay(orderId)).toBe(false);
    expect(await run("stripe-accounting")).toEqual({ processed: 1 });
    expect(await booked(refunded)).toEqual([{ fully_refunded: true }]);
    expect(await statusOf(other.orderId)).toBe("pending_payment");
    release();
    expect(await payments).toEqual({ processed: 1 });
  });

  it("lets two workers share the payments without doing one twice", async () => {
    const orders = [];
    for (let i = 0; i < 12; i++) orders.push(await order());
    for (const { paid } of orders) await deliver(paid);
    const results = await Promise.all([open()("stripe-standard"), open()("stripe-standard")]);
    // A row that the other worker holds is skipped, so a last look may be needed.
    results.push(await open()("stripe-standard"));
    expect(results.reduce((sum, facts) => sum + Number(facts?.["processed"] ?? 0), 0)).toBe(12);
    for (const { orderId } of orders) expect(await statusOf(orderId)).toBe("paid");
    expect(results.every((facts) => facts?.["retried"] === undefined && facts?.["leaseLost"] === undefined)).toBe(true);
  });

  it("works off a backlog in runs of a limited time", async () => {
    for (let i = 0; i < 12; i++) await deliver((await order()).paid);
    const run = open({ drainForMs: 20, stripe: {
      getBuyer: (id) => http.deps.stripe.getBuyer(id),
      getChargeId: async (id) => { await new Promise((resolve) => setTimeout(resolve, 60)); return http.deps.stripe.getChargeId(id); },
    } });
    expect(await run("stripe-standard")).toEqual({ processed: 10 });
    expect(await run("stripe-standard")).toEqual({ processed: 2 });
  });

  it("finishes its batch and claims no other one when told to stop", async () => {
    for (let i = 0; i < 12; i++) await deliver((await order()).paid);
    const stop = new AbortController();
    const run = open({ stripe: {
      getBuyer: (id) => http.deps.stripe.getBuyer(id),
      getChargeId: async (id) => { stop.abort(); return http.deps.stripe.getChargeId(id); },
    } });
    expect(await run("stripe-standard", stop.signal)).toEqual({ processed: 10 });
    expect(await run("stripe-standard", stop.signal)).toBeNull();
    expect(await open()("stripe-standard")).toEqual({ processed: 2 });
  });

  it("finds a missed refund, and begins the next run where this one is sure of", async () => {
    const run = open();
    const { orderId, paid, refunded } = await order();
    events.events = [refunded, paid];
    expect(await run("stripe-sweep")).toMatchObject({ checked: 2, replayedCount: 2, replayed: [{ eventId: refunded.id }, { eventId: paid.id }] });
    expect(events.requests[0]!.createdFrom).toBe(now - 29 * DAY);
    for (const lane of ["standard", "restricting", "accounting"]) await run(`stripe-${lane}`);
    expect(await booked(refunded)).toEqual([{ fully_refunded: true }]);
    expect(await mayPlay(orderId)).toBe(false);
    expect(await place()).toBe(now - HOUR);
    expect(await run("stripe-sweep")).toEqual({ checked: 2 });
    expect(events.requests.at(-1)!.createdFrom).toBe(now - 3 * DAY);

    // The worker was off for ten days. The usual three would leave a gap.
    const sure = now - HOUR;
    now += 10 * DAY;
    events.requests.length = 0;
    await run("stripe-sweep");
    expect(events.requests[0]!.createdFrom).toBe(sure);
    expect(await place()).toBe(now - HOUR);
  });

  it("goes back to where a failed sweep began, also in a new worker days later", async () => {
    const began = now - 3 * DAY;
    await cursor().open(now - HOUR);
    events.before = () => { throw new StripeApiError("unavailable"); };
    expect(await failed(open()("stripe-sweep"))).toMatchObject({ failure: "stripe_unavailable", failures: ["stripe_unavailable"] });
    expect(await place()).toBe(began);
    now += 5 * DAY;
    await failed(open()("stripe-sweep"));
    events.before = () => undefined;
    events.requests.length = 0;
    await open()("stripe-sweep");
    expect(events.requests.map(({ createdFrom }) => createdFrom)).toEqual([began, began]);
    expect(await place()).toBe(now - HOUR);
  });

  it("does not move the cursor past a gap that another worker found during the run", async () => {
    await cursor().open(now - DAY);
    events.before = () => cursor().holdAt(now - 5 * DAY);
    await open()("stripe-sweep");
    expect(await place()).toBe(now - 5 * DAY);
  });

  it("stops a sweep between events and keeps its place", async () => {
    const stop = new AbortController();
    await cursor().open(now - HOUR);
    events.before = () => stop.abort();
    events.events = [(await order()).refunded];
    expect(await failed(open()("stripe-sweep", stop.signal))).toMatchObject({ failure: "limit_reached", checked: 0 });
    expect(await place()).toBe(now - 3 * DAY);
  });

  it("says what Stripe no longer has until somebody has looked it up, also in a new worker", async () => {
    await cursor().open(now - 40 * DAY);
    const lost = { lostFrom: now - 40 * DAY, lostBefore: now - 30 * DAY + HOUR };
    expect(await open()("stripe-sweep")).toEqual({ ...lost, checked: 0 });
    expect(await cursor().open(0)).toEqual({ nextFrom: now - HOUR, lost });
    now += HOUR;
    expect(await open()("stripe-sweep")).toEqual({ ...lost, checked: 0 });
    // A second one makes the period longer and never shorter.
    now += 35 * DAY;
    const both = { ...lost, lostBefore: now - 30 * DAY + HOUR };
    expect(await open()("stripe-sweep")).toEqual({ ...both, checked: 0 });
    expect(await cursor().open(0)).toEqual({ nextFrom: now - HOUR, lost: both });
    await rows("update stripe_sweep_cursor set lost_from = null, lost_before = null");
    expect(await open()("stripe-sweep")).toEqual({ checked: 0 });
  });

  it("keeps a lost period out of the cursor until the run is through", async () => {
    await cursor().open(now - 40 * DAY);
    events.before = () => { throw new StripeApiError("unavailable"); };
    expect(await failed(open()("stripe-sweep"))).toMatchObject({ lostFrom: now - 40 * DAY, lostBefore: now - 30 * DAY + HOUR });
    expect(await cursor().open(0)).toEqual({ nextFrom: now - 40 * DAY, lost: null });
  });

  it("keeps where the very first run began, however long the next one takes to come", async () => {
    const began = now - 29 * DAY;
    events.before = () => { throw new StripeApiError("unavailable"); };
    await failed(open()("stripe-sweep"));
    now += 23 * HOUR;
    // Stripe still has all of it.
    expect(await failed(open()("stripe-sweep"))).not.toHaveProperty("lostFrom");
    now += 31 * DAY;
    events.before = () => undefined;
    expect(await open()("stripe-sweep")).toEqual({ lostFrom: began, lostBefore: now - 30 * DAY + HOUR, checked: 0 });
    expect(events.requests.at(-1)!.createdFrom).toBe(began);
    now -= 2 * HOUR;
    await expect(open()("stripe-sweep")).resolves.toMatchObject({ checked: 0 });
  });

  it("counts what is lost by the later of the two clocks", async () => {
    const read = now - 30 * DAY + HOUR - 120;
    for (const [own, database] of [[now - 240, now], [now, now - 240]] as const) {
      await t.sql.query("set session_replication_role = replica; delete from stripe_sweep_cursor; set session_replication_role = origin");
      await cursor().open(read);
      const run = open({ clock: { now: () => new Date(own * 1000) }, databaseNow: async () => database });
      expect(await run("stripe-sweep")).toMatchObject({ lostFrom: read, lostBefore: now - 30 * DAY + HOUR });
      expect(await place()).toBe(now - 240 - HOUR);
    }
  });

  it("still says what it found if its place cannot be kept", async () => {
    await cursor().open(now - HOUR);
    const { refunded } = await order();
    events.events = [refunded];
    await rows("create function pg_temp.no() returns trigger language plpgsql as $$ begin raise exception 'no'; end $$");
    await rows("create trigger no before update on stripe_sweep_cursor for each row execute function pg_temp.no()");
    try {
      expect(await failed(open()("stripe-sweep"))).toMatchObject({
        failure: "cursor_not_kept", checked: 1, replayed: [{ eventId: refunded.id }], cursor: { failure: "database_error" },
      });
      events.before = () => { throw new StripeApiError("unavailable"); };
      const both = await failed(open()("stripe-sweep"));
      expect(both).toMatchObject({ failure: "cursor_not_kept", checked: 0, cursor: { failure: "database_error" } });
      expect(both["failures"]).toHaveLength(1);
    } finally {
      await rows("drop trigger no on stripe_sweep_cursor");
    }
  });

  it("does not move the cursor on a clock that is wrong", async () => {
    await cursor().open(now - HOUR);
    for (const ahead of [6 * DAY, -6 * DAY, 301]) {
      const run = open({ clock: { now: () => new Date((now + ahead) * 1000) } });
      expect(await failed(run("stripe-sweep"))).toEqual({ failure: "clocks_differ", aheadBySeconds: ahead });
    }
    expect(events.requests).toEqual([]);
    expect(await place()).toBe(now - HOUR);
    // Unless a test gives another, the second clock is the database's.
    expect(await open({ databaseNow: undefined })("stripe-sweep")).toEqual({ checked: 0 });
    expect(Math.abs((await cursor().now()) - Date.now() / 1000)).toBeLessThan(5);
  });

  it("stores a missed refund and keeps its place while every connection for payments is taken", async () => {
    const { orderId, paid, refunded } = await order();
    await deliver(paid);
    await open()("stripe-standard");
    expect(await mayPlay(orderId)).toBe(true);
    await cursor().open(now - HOUR);
    const { database, config } = http.deps;
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let taken = 0;
    const holders = Array.from({ length: config.pool.max! }, () => database.withTransaction(async () => { taken += 1; await held; }));
    try {
      await expect.poll(() => taken).toBe(holders.length);
      events.events = [refunded];
      const run = open();
      expect(await run("stripe-sweep")).toMatchObject({ checked: 1, replayedCount: 1 });
      expect(await rows("select hold from pending_restrictions where event_id = $1", refunded.id)).toEqual([{ hold: "refund" }]);
      expect(await place()).toBe(now - HOUR);
      await run("stripe-restricting");
      expect(await rows("select hold from payment_restrictions where event_id = $1", refunded.id)).toEqual([{ hold: "refund" }]);
    } finally {
      release();
      await Promise.all(holders);
    }
    expect(await mayPlay(orderId)).toBe(false);
  });

  it("leaves the cursor and stores nothing when the key is for the other mode", async () => {
    events.events = [{ ...(await order()).refunded, livemode: true }];
    await expect(open()("stripe-sweep")).rejects.toMatchObject({ name: "WrongStripeModeError" });
    expect(await place()).toBe(now - 29 * DAY);
  });

  it("removes expired sign-in rows", async () => {
    await rows("insert into auth_rate_limits (key, count, window_ends_at) values ('test:old', 1, now() - interval '1 hour')");
    await open()("sign-in-cleanup");
    expect(await rows("select 1 from auth_rate_limits where key = 'test:old'")).toEqual([]);
  });

  it("needs a pool of its own for refunds", () => {
    expect(() => open({ restricting: http.deps.database })).toThrow("dedicated pool");
  });
});
