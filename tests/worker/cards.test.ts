import { beforeAll, beforeEach, expect, it } from "vitest";
import { createCardKeys } from "../../src/cards/keys.js";
import type { CardGrant, CardLedgerPort } from "../../src/cards/ledger.js";
import { PostgresCardStore } from "../../src/db/index.js";
import type { PlaneCDatabase } from "../../src/db/client.js";
import { emailAddressHmac } from "../../src/db/mail-store.js";
import { cardJobs, type CardWork } from "../../src/worker/cards.js";
import { describeError } from "../../src/worker/jobs.js";
import { JobFailure, type Job } from "../../src/worker/runner.js";
import { insert, lineRow, pay, recipientRow, seedOrder, seedSku, sha256, startDeletion, uid, type Row } from "../db/fixtures.js";
import { describeWithDatabase } from "../db/support.js";

const QUIET = new AbortController().signal;
const MAIL_KEY = Buffer.alloc(32, 1);
const keys = createCardKeys(Buffer.alloc(32, 7));

/** As the coordinator: the same operation again changes nothing, and the same id with other contents is refused. */
class Ledger implements CardLedgerPort {
  readonly grants = new Map<string, CardGrant>();
  calls = 0;
  before: (grant: CardGrant) => Promise<unknown> | void = () => undefined;
  async record(grant: CardGrant) {
    this.calls++;
    await this.before(grant);
    const known = this.grants.get(grant.opId);
    if (known) expect(grant).toEqual(known);
    this.grants.set(grant.opId, structuredClone(grant));
  }
}

describeWithDatabase("cards of paid orders", (t) => {
  let app: PlaneCDatabase;
  let store: PostgresCardStore;
  let ledger: Ledger;
  beforeAll(() => {
    app = t.database;
    store = new PostgresCardStore(app, MAIL_KEY);
  });
  const q = async (text: string, ...values: unknown[]) => (await t.sql.query(text, values)).rows;
  beforeEach(async () => {
    ledger = new Ledger();
    // What an earlier test left behind is not this one's work.
    await q("update orders set status = 'canceled' where status in ('paid', 'generating')");
  });

  const jobs = (work: CardWork | undefined = { keys, ledger }, forMs = 60_000) => cardJobs({ database: app, store, emailHmacKey: Buffer.alloc(32, 1) }, work, { forMs, callTimeoutMs: 200 }, describeError);
  const run = (name: string, signal = QUIET, work?: CardWork) => (jobs(work).find((job) => job.name === name) as Job).run(signal);
  const make = (signal?: AbortSignal) => run("cards-make", signal);
  const switchOn = (signal?: AbortSignal) => run("cards-switch-on", signal);
  const failure = async (running: Promise<unknown>) => {
    const error = await running.then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(JobFailure);
    return (error as JobFailure).facts;
  };
  const statusOf = async (id: string) => (await q("select status from orders where id = $1", id))[0].status;
  const cardsOf = (id: string) => q("select * from card_entitlements where order_id = $1 order by batch_id, copy_id", id);
  const states = async (id: string) => (await cardsOf(id)).map(({ status }) => status);
  const mailOf = (id: string) => q("select * from email_outbox where order_id = $1", id);
  const waiting = async () => (await store.waiting(0, 50)).orders;
  const publish = (edition_id: string) => insert(t.sql, "edition_pointers", {
    edition_id, design_id: uid("design"), bundle_sha256: sha256(edition_id), bundle_url: "https://cdn.example.test/bundle", min_shell_version: "1.0.0",
  });

  async function order({ quantities = [1], address = true, published = true, sku = {} }: { quantities?: number[]; address?: boolean; published?: boolean; sku?: Row } = {}) {
    const id = await seedOrder(t.sql);
    const editions: string[] = [];
    for (const [index, quantity] of quantities.entries()) {
      const made = await seedSku(t.sql, sku);
      if (published) await publish(made.editionId);
      await insert(t.sql, "order_items", await lineRow(t.sql, id, { line_number: index + 1, quantity, sku: made.sku, edition_id: made.editionId }));
      editions.push(made.editionId);
    }
    if (address) await insert(t.sql, "order_recipients", recipientRow(id));
    return { id, editions, payment: await pay(t.sql, id) };
  }
  const hold = (intent: string) =>
    insert(t.sql, "payment_restrictions", { event_id: uid("evt"), hold: "refund", stripe_payment_intent_id: intent });

  it("makes a card for each copy, records it, switches it on and confirms the order once", async () => {
    const { id, editions } = await order({ quantities: [3, 2] });
    expect(await make()).toEqual({ orders: 1, cards: 5 });
    expect(await statusOf(id)).toBe("generating");
    const made = await cardsOf(id);
    expect(made.map(({ status, key_id }) => [status, key_id])).toEqual(Array(5).fill(["pending_durable", keys.keyId]));
    for (const card of made) expect(card.secret_hmac_hex).toBe(keys.hashOf(keys.secretOf(card.copy_id)));
    const batches = await q("select edition_id, quantity from card_batches where id = any($1) order by quantity desc", [...new Set(made.map((c) => c.batch_id))]);
    expect(batches).toEqual([{ edition_id: editions[0], quantity: 3 }, { edition_id: editions[1], quantity: 2 }]);
    expect(await mailOf(id)).toEqual([]);
    expect(await make()).toBeNull();

    expect(await switchOn()).toEqual({ orders: 1, cards: 5 });
    expect(await states(id)).toEqual(Array(5).fill("active"));
    expect(await q("select rapt_orders_may_play_or_print($1) as ok", id)).toEqual([{ ok: true }]);
    expect(await mailOf(id)).toMatchObject([{ template_name: "order_confirmation", idempotency_key: `order_confirmation/${id}`, status: "pending", template_refs: { order_id: id } }]);
    expect(await switchOn()).toBeNull();
    expect(await mailOf(id)).toHaveLength(1);

    // The ledger hears of each batch before its cards, and never of a secret.
    const grants = [...ledger.grants.values()];
    expect(grants.map(({ opType }) => opType).sort()).toEqual([...Array(2).fill("BATCH_MINTED"), ...Array(5).fill("CREDENTIAL_MAPPED")]);
    const batchesSeen = new Set<string>();
    for (const grant of grants) {
      if (grant.opType === "BATCH_MINTED") batchesSeen.add(grant.payload.batch_id);
      else expect(batchesSeen).toContain(grant.payload.batch_id);
    }
    const mapped = made.map((c) => ({ credential_hash: c.secret_hmac_hex, copy_id: c.copy_id, order_id: id, edition_id: c.edition_id, batch_id: c.batch_id }));
    expect(grants.filter((g) => g.opType === "CREDENTIAL_MAPPED").map((g) => g.payload)).toEqual(expect.arrayContaining(mapped));
    for (const card of made) expect(JSON.stringify(grants)).not.toContain(keys.secretOf(card.copy_id));
  });

  it("leaves an order alone until it can be made, says why, and picks it up afterwards", async () => {
    const bare = await order({ address: false });
    const unpublished = await order({ published: false });
    const shelf = await order({ sku: { stock_mode: "physical_stock" } });
    const fine = await order();
    expect(await make()).toEqual({ orders: 1, cards: 1 });
    expect(await statusOf(fine.id)).toBe("generating");
    for (const { id } of [bare, unpublished, shelf]) expect([await statusOf(id), await cardsOf(id)]).toEqual(["paid", []]);
    expect(await waiting()).toEqual([
      { orderId: bare.id, reason: "no_address" }, { orderId: unpublished.id, reason: "edition_unavailable" },
      { orderId: shelf.id, reason: "from_stock" }, { orderId: fine.id, reason: "not_switched_on" },
    ]);
    await insert(t.sql, "order_recipients", recipientRow(bare.id));
    await publish(unpublished.editions[0]!);
    expect(await make()).toEqual({ orders: 2, cards: 2 });
  });

  it("reports a paid order without a buyer, and only after a while", async () => {
    const id = uid("ord");
    await insert(t.sql, "order_fences", { order_id: id });
    await insert(t.sql, "orders", { id });
    await insert(t.sql, "order_items", await lineRow(t.sql, id));
    await pay(t.sql, id);
    expect(await make()).toBeNull();
    expect(await waiting()).toEqual([{ orderId: id, reason: "no_customer" }]);
    expect(await run("orders-waiting")).toBeNull();
    await q("set session_replication_role = replica");
    await q("update orders set paid_at = paid_at - interval '16 minutes' where id = $1", id);
    await q("set session_replication_role = origin");
    expect(await run("orders-waiting")).toEqual({ waiting: [{ orderId: id, reason: "no_customer" }], waitingCount: 1 });
  });

  it("makes nothing for an order under a refund or a deletion", async () => {
    const refunded = await order();
    const deleted = await order();
    await hold(refunded.payment.intent);
    await startDeletion(t.sql, deleted.id);
    expect(await make()).toBeNull();
    expect([await cardsOf(refunded.id), await cardsOf(deleted.id)]).toEqual([[], []]);
    expect(await waiting()).toEqual([]);
  });

  it("keeps the cards off when a refund or a deletion comes while the ledger records them", async () => {
    for (const stop of [(o: Awaited<ReturnType<typeof order>>) => hold(o.payment.intent), (o: Awaited<ReturnType<typeof order>>) => startDeletion(t.sql, o.id)]) {
      const one = await order({ quantities: [2] });
      await make();
      let stopped = false;
      ledger.before = async () => { if (!stopped) { stopped = true; await stop(one); } };
      expect(await failure(switchOn())).toMatchObject({ failure: "orders_failed", failedCount: 1, failed: [{ orderId: one.id, failure: "database_error" }] });
      expect(await states(one.id)).toEqual(["pending_durable", "pending_durable"]);
      expect(await mailOf(one.id)).toEqual([]);
      // It is no longer in the list, so it is not tried again and again.
      expect(await switchOn()).toBeNull();
    }
  });

  it("never switches on a card that was withdrawn or that the ledger did not confirm", async () => {
    const one = await order({ quantities: [2] });
    await make();
    const [first, second] = await cardsOf(one.id);
    ledger.before = () => q("update card_entitlements set status = 'withdrawn' where copy_id = $1 and status <> 'withdrawn'", first.copy_id);
    expect(await switchOn()).toBeNull(); // all of them or none
    expect(await states(one.id)).toEqual(["withdrawn", "pending_durable"]);
    expect(await waiting()).toEqual([{ orderId: one.id, reason: "card_withdrawn" }]);
    expect(await switchOn()).toBeNull();

    const other = await order({ quantities: [2] });
    await make();
    const [known] = await cardsOf(other.id);
    expect(await store.switchOn(other.id, [second.copy_id])).toBe(0);
    expect(known.status).toBe("pending_durable");
  });

  it("goes on with the other orders when one fails, and finishes that one in a later run", async () => {
    const [broken, fine] = [await order({ quantities: [2] }), await order()];
    await make();
    let down = true;
    ledger.before = (grant) => {
      if (down && grant.opType === "CREDENTIAL_MAPPED" && grant.payload.order_id === broken.id) throw new Error("jamie@example.test");
    };
    const facts = await failure(switchOn());
    expect(facts).toEqual({ failure: "orders_failed", orders: 1, cards: 1, failed: [{ orderId: broken.id, failure: "port_failed" }], failedCount: 1 });
    expect([await states(broken.id), await states(fine.id)]).toEqual([["pending_durable", "pending_durable"], ["active"]]);
    down = false;
    // The ledger gets the same operations again, which its double checks.
    expect(await switchOn()).toEqual({ orders: 1, cards: 2 });
    expect(await mailOf(broken.id)).toHaveLength(1);
  });

  it("lets two workers share the orders without making or confirming one twice", async () => {
    const all = [];
    for (let i = 0; i < 8; i++) all.push((await order({ quantities: [2] })).id);
    const total = (facts: unknown[]) => facts.reduce<number>((sum, f) => sum + Number((f as Row | null)?.["cards"] ?? 0), 0);
    expect(total([...await Promise.all([make(), make()]), await make()])).toBe(16);
    for (const id of all) expect(await cardsOf(id)).toHaveLength(2);
    expect(total([...await Promise.all([switchOn(), switchOn()]), await switchOn()])).toBe(16);
    for (const id of all) expect(await mailOf(id)).toHaveLength(1);
  });

  it("switches the cards on for a blocked address, without a mail", async () => {
    const one = await order();
    const [{ email }] = await q("select email from customers c join orders o on o.customer_id = c.id where o.id = $1", one.id);
    await insert(t.sql, "email_suppressions", { email_hmac_hex: emailAddressHmac(email, MAIL_KEY), reason: "complaint" });
    await make();
    expect(await switchOn()).toEqual({ orders: 1, cards: 1 });
    expect(await states(one.id)).toEqual(["active"]);
    expect(await mailOf(one.id)).toEqual([]);
  });

  it("keeps the cards off for a refund report or a lost dispute that came alone, also without a mail", async () => {
    const reports: ((intent: string) => Promise<void>)[] = [
      (intent) => insert(t.sql, "refund_totals", { event_id: uid("evt"), stripe_payment_intent_id: intent, charged_cents: 900, refunded_cents: 900, fully_refunded: true, currency: "USD" }),
      (intent) => insert(t.sql, "disputes", { stripe_dispute_id: uid("dp"), reason: "fraudulent", occurred_at: new Date(), stripe_payment_intent_id: intent, amount_cents: 900, currency: "USD", status: "lost" }),
    ];
    for (const report of reports) {
      const before = await order();
      await report(before.payment.intent);
      expect(await make()).toBeNull();
      expect(await statusOf(before.id)).toBe("paid");

      const one = await order();
      const [{ email }] = await q("select email from customers c join orders o on o.customer_id = c.id where o.id = $1", one.id);
      await insert(t.sql, "email_suppressions", { email_hmac_hex: emailAddressHmac(email, MAIL_KEY), reason: "complaint" });
      await make();
      const copies = (await cardsOf(one.id)).map(({ copy_id }) => copy_id);
      await report(one.payment.intent);
      expect(await switchOn()).toBeNull();
      expect(ledger.calls).toBe(0);
      expect(await store.switchOn(one.id, copies).then((n) => n, () => "refused")).toBe("refused");
      expect(await states(one.id)).toEqual(["pending_durable"]);
    }
  });

  it("holds a refund and the erasure of the buyer back until the cards of a blocked address are on", async () => {
    const one = await order();
    const [{ customer_id, email }] = await q("select customer_id, email from customers c join orders o on o.customer_id = c.id where o.id = $1", one.id);
    const hash = emailAddressHmac(email, MAIL_KEY);
    await insert(t.sql, "email_suppressions", { email_hmac_hex: hash, reason: "complaint" });
    await make();
    const [{ copy_id }] = await cardsOf(one.id);
    let locked: unknown;
    const watched = new Proxy(app, {
      get: (target, name) => name !== "withTransaction" ? Reflect.get(target, name, target) : (work: (tx: never) => Promise<unknown>) =>
        target.withTransaction(async (tx) => {
          const result = await work(tx as never);
          // Before the commit: another connection cannot take the lock that a restriction needs first.
          [locked] = await q("select pg_try_advisory_xact_lock(3, hashtext($1)) as free", one.payment.intent);
          await expect(q("select rapt_erase_customer($1, $2)", customer_id, hash)).rejects.toThrow("customer in use");
          return result;
        }),
    });
    expect(await new PostgresCardStore(watched, MAIL_KEY).switchOn(one.id, [copy_id])).toBe(1);
    expect(locked).toEqual({ free: false });
  });

  it("switches on all cards of an order or none, and reports one that lacks a card", async () => {
    const one = await order({ quantities: [3] });
    await make();
    const copies = (await cardsOf(one.id)).map(({ copy_id }) => copy_id);
    expect(await store.switchOn(one.id, copies.slice(1))).toBe(0);
    await q("set session_replication_role = replica");
    await q("delete from card_entitlements where copy_id = $1", copies[0]);
    await q("set session_replication_role = origin");
    expect(await store.switchOn(one.id, copies.slice(1))).toBe(0);
    expect(await switchOn()).toBeNull();
    expect(await states(one.id)).toEqual(["pending_durable", "pending_durable"]);
    expect(await mailOf(one.id)).toEqual([]);
    expect(await waiting()).toEqual([{ orderId: one.id, reason: "cards_incomplete" }]);
  });

  it("leaves the cards of an erased buyer off and says so", async () => {
    const early = await order();
    const late = await order();
    const erase = async (id: string) => {
      const [{ customer_id, email }] = await q("select customer_id, email from customers c join orders o on o.customer_id = c.id where o.id = $1", id);
      await q("select rapt_erase_customer($1, $2)", customer_id, emailAddressHmac(email, MAIL_KEY));
    };
    await erase(early.id);
    expect(await make()).toEqual({ orders: 1, cards: 1 });
    ledger.before = async (grant) => { if (grant.opType === "BATCH_MINTED") await erase(late.id); };
    expect(await switchOn()).toBeNull();
    expect(await states(late.id)).toEqual(["pending_durable"]);
    expect(await waiting()).toEqual([{ orderId: early.id, reason: "customer_erased" }, { orderId: late.id, reason: "customer_erased" }]);
  });

  it("looks at the order again after the ledger has answered", async () => {
    const one = await order();
    await make();
    const [{ copy_id }] = await cardsOf(one.id);
    await q("update print_inventory set stock_mode = 'physical_stock' where sku = (select sku from order_items where order_id = $1)", one.id);
    expect(await store.switchOn(one.id, [copy_id])).toBe(0);
    expect(await waiting()).toEqual([{ orderId: one.id, reason: "from_stock" }]);
  });

  it("reports an order whose only card was withdrawn, and shows each reason even behind many of another", async () => {
    const bare = [await order({ address: false }), await order({ address: false }), await order({ address: false })];
    const one = await order();
    await make();
    await q("update card_entitlements set status = 'withdrawn' where order_id = $1", one.id);
    expect(await store.waiting(0, 2)).toEqual({
      count: 4, orders: [{ orderId: bare[0]!.id, reason: "no_address" }, { orderId: one.id, reason: "card_withdrawn" }],
    });
  });

  it("gives up on a ledger that does not answer, and takes that order last in the next run", async () => {
    const hanging = await order();
    const shaky = await order();
    const fine = await order();
    await make();
    let slow = [hanging.id, shaky.id];
    ledger.before = (grant) => (grant.opType === "CREDENTIAL_MAPPED" && slow.includes(grant.payload.order_id) ? new Promise(() => undefined) : undefined);
    // Each run has time for one order only, and the first one uses it up.
    const short = jobs({ keys, ledger }, 100).find(({ name }) => name === "cards-switch-on") as Job;
    expect(await failure(Promise.resolve(short.run(QUIET)))).toEqual({
      failure: "orders_failed", orders: 0, cards: 0, failed: [{ orderId: hanging.id, failure: "call_timeout" }], failedCount: 1,
    });
    expect(await states(fine.id)).toEqual(["pending_durable"]);
    const runsUntilOn = async (id: string) => {
      for (let runs = 1; runs <= 10; runs++) {
        await Promise.resolve(short.run(QUIET)).catch(() => undefined);
        if ((await states(id))[0] === "active") return runs;
      }
      throw new Error("It never had its turn");
    };
    await runsUntilOn(fine.id);
    // The slow ones take turns, so the one that works again is not stuck behind the other.
    slow = [hanging.id];
    await runsUntilOn(shaky.id);
    slow = [];
    expect(await short.run(QUIET)).toEqual({ orders: 1, cards: 1 });
    expect(await short.run(QUIET)).toBeNull();
  });

  it("tries an order again even if new ones never stop coming", async () => {
    const shaky = await order();
    await make();
    let down = true;
    ledger.before = (grant) => {
      if (grant.opType !== "CREDENTIAL_MAPPED") return;
      if (down && grant.payload.order_id === shaky.id) throw new Error("down");
      return new Promise((done) => setTimeout(done, 30));
    };
    // Time for one order in a run, and a new one before each.
    const short = jobs({ keys, ledger }, 20).find(({ name }) => name === "cards-switch-on") as Job;
    await failure(Promise.resolve(short.run(QUIET)));
    down = false;
    let runs = 0;
    while ((await states(shaky.id))[0] !== "active" && runs < 5) {
      await order();
      await make();
      await short.run(QUIET);
      runs++;
    }
    expect(runs).toBeLessThanOrEqual(2);
  });

  it("stops between two grants, and leaves the cards off", async () => {
    const one = await order({ quantities: [3] });
    await make();
    const stop = new AbortController();
    ledger.before = () => stop.abort();
    expect(await switchOn(stop.signal)).toBeNull();
    expect(ledger.calls).toBe(1);
    expect(await states(one.id)).toEqual(Array(3).fill("pending_durable"));
  });

  it("takes the largest cart line by line", async () => {
    const { id } = await order({ quantities: [99, 99, 99] });
    expect(await make()).toEqual({ orders: 1, cards: 297 });
    expect(await cardsOf(id)).toHaveLength(297);
  });

  it("names the next orders of a long list in each run, and begins again at its end", async () => {
    let list = Array.from({ length: 120 }, (_, n) => ({ orderId: `ord_${n}`, reason: "not_queued" as const }));
    const long = { waiting: async (_: number, limit: number, from = 0) => {
      const orders = list.slice(from, from + limit);
      return { count: orders.length > 0 ? list.length : 0, orders };
    } } as unknown as PostgresCardStore;
    const [waitingJob] = cardJobs({ database: app, store: long, emailHmacKey: Buffer.alloc(32, 1) }, undefined, { forMs: 1, callTimeoutMs: 1 }, describeError);
    const names = async () => {
      const facts = await waitingJob!.run(new AbortController().signal);
      return facts && [facts["waitingCount"], ...(facts["waiting"] as { orderId: string }[]).map(({ orderId }) => orderId)].filter((_, n) => n < 2);
    };
    const runs = [];
    for (let run = 0; run < 5; run++) runs.push(await names());
    expect(runs).toEqual([[120, "ord_0"], [120, "ord_50"], [120, "ord_100"], [120, "ord_0"], [120, "ord_50"]]);
    list = list.slice(0, 30);
    expect(await names()).toEqual([30, "ord_0"]);
    list = [];
    expect(await names()).toBeNull();
  });

  it("makes cards without a ledger and keeps them off, and only reports without a key", async () => {
    expect(jobs({ keys }).map(({ name }) => name)).toEqual(["orders-waiting", "cards-make"]);
    expect(cardJobs({ database: app, store, emailHmacKey: Buffer.alloc(32, 1) }, undefined, { forMs: 1, callTimeoutMs: 1 }, describeError).map(({ name }) => name)).toEqual(["orders-waiting"]);
  });
});
