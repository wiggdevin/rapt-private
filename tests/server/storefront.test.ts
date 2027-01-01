import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ABANDONED_AFTER_DAYS, emailAddressHmac, PostgresDeletionStore, PostgresStorefrontOrders, storefrontOrderId,
} from "../../src/db/index.js";
import { createStripeProcessor } from "../../src/worker/jobs.js";
import { FAKE_BUYER, type Buyer } from "../../src/stripe/index.js";
import { insert, pay, recipientRow, seedCustomer, seedOrder, seedSku, startDeletion, uid, type Row } from "../db/fixtures.js";
import { describeWithDatabase, expectRefused } from "../db/support.js";
import { stripeEvent } from "../stripe/support.js";
import { openServer, shop, SHOP, signedStripe } from "./support.js";

describeWithDatabase("the shop", (t) => {
  let http: Awaited<ReturnType<typeof openServer>>;
  beforeAll(async () => { http = await openServer(t); });
  afterAll(async () => { await http?.close(); });
  afterEach(() => { vi.restoreAllMocks(); });

  const rows = async (statement: string, ...values: unknown[]): Promise<Row[]> => (await t.sql.query(statement, values)).rows;
  const buy = (items: unknown, key: string = randomUUID(), origin?: string) => http.send("/checkout-sessions", shop({ items }, key, origin));
  const ask = async (sessionId: string) => (await http.send("/order-status", shop({ sessionId }))).json();
  const orderOf = async (id: string) => (await rows("select * from orders where id = $1", id))[0]!;

  /** A cart of one new product that has its page. */
  async function open(quantity = 1) {
    const { sku } = await seedSku(t.sql);
    const key = randomUUID();
    const items = [{ productId: sku, quantity }];
    const response = await buy(items, key);
    expect(response.status).toBe(200);
    const page: { id: string; url: string } = await response.json();
    return { key, items, sku, page, orderId: storefrontOrderId(key), amount: 900 * quantity };
  }
  const deliver = async (opened: { page: { id: string }; orderId: string; amount: number }) => {
    const event = stripeEvent("checkout.session.completed", {
      object: "checkout.session", id: opened.page.id, mode: "payment", status: "complete", payment_status: "paid",
      payment_intent: uid("pi"), amount_total: opened.amount, currency: "usd", metadata: { order_id: opened.orderId },
      customer_details: { email: "webhook@example.test", name: "Webhook" },
    });
    expect((await http.send("/webhooks/stripe", signedStripe(http.deps.config, event))).status).toBe(200);
  };
  async function payWith(buyer?: Buyer) {
    const opened = await open();
    if (buyer) http.deps.stripe.setBuyer(opened.page.id, buyer);
    await deliver(opened);
    return { ...opened, report: await createStripeProcessor(http.deps).drain() };
  }
  const buyerWith = (changes: Partial<Buyer>): Buyer => ({ ...FAKE_BUYER, email: `${uid("buyer")}@example.test`, ...changes });

  describe("checkout", () => {
    it("prices the cart from the catalog and answers what the shop's client expects", async () => {
      const first = await seedSku(t.sql);
      const second = await seedSku(t.sql, { retail_price_cents: 250 });
      const key = randomUUID();
      const response = await buy([{ productId: first.sku, quantity: 2 }, { productId: second.sku, quantity: 99 }], key);
      expect(response.status).toBe(200);
      const page = await response.json();
      expect(Object.keys(page).sort()).toEqual(["id", "url"]);
      expect(page.id).toMatch(/^cs_(test|live)_[A-Za-z0-9]+$/);
      expect(new URL(page.url).origin).toBe("https://checkout.stripe.com");
      expect(await orderOf(storefrontOrderId(key))).toMatchObject({ customer_id: null, status: "pending_payment", total_cents: 2 * 900 + 99 * 250 });
      expect(await ask(page.id)).toEqual({
        stage: "pending", items: [{ productId: first.sku, quantity: 2 }, { productId: second.sku, quantity: 99 }],
      });
    });

    it("makes one order and one page for a key, also at the same moment and after the product is switched off", async () => {
      const { sku } = await seedSku(t.sql);
      const key = randomUUID();
      const items = [{ productId: sku, quantity: 1 }];
      const before = http.deps.stripe.sessions.length;
      const answers = await Promise.all(Array.from({ length: 6 }, () => buy(items, key)));
      expect(answers.map(({ status }) => status)).toEqual(Array(6).fill(200));
      const ids = await Promise.all(answers.map(async (answer) => (await answer.json()).id));
      expect(new Set(ids).size).toBe(1);
      expect(http.deps.stripe.sessions.length).toBe(before + 1);
      await t.sql.query("update print_inventory set active = false, retail_price_cents = 1 where sku = $1", [sku]);
      expect((await (await buy(items, key)).json()).id).toBe(ids[0]);
      expect(await rows("select quantity from order_items where sku = $1", sku)).toEqual([{ quantity: 1 }]);
    });

    it("refuses a key that was used for another cart", async () => {
      const { key, sku } = await open();
      const other = await seedSku(t.sql);
      for (const items of [[{ productId: sku, quantity: 2 }], [{ productId: other.sku, quantity: 1 }], [{ productId: sku, quantity: 1 }, { productId: other.sku, quantity: 1 }]]) {
        const response = await buy(items, key);
        expect([response.status, await response.json()]).toEqual([422, { error: "idempotency_key_reused" }]);
      }
    });

    it("sells nothing that is unknown, off, free, priced in another currency or out of stock, and keeps no order", async () => {
      const stocked = await seedSku(t.sql, { stock_mode: "physical_stock" });
      await insert(t.sql, "inventory_movements", { id: uid("move"), sku: stocked.sku, delta: 2, kind: "received", idempotency_key: uid("key") });
      const good = await seedSku(t.sql);
      const refused = [
        { productId: "unknown", quantity: 1 }, { productId: stocked.sku, quantity: 3 },
      ];
      for (const change of [{ active: false }, { retail_price_cents: 0 }, { currency: "EUR" }]) {
        refused.push({ productId: (await seedSku(t.sql, change)).sku, quantity: 1 });
      }
      for (const item of refused) {
        const key = randomUUID();
        const response = await buy([{ productId: good.sku, quantity: 1 }, item], key);
        expect([response.status, await response.json()]).toEqual([409, { error: "product_unavailable" }]);
        expect(await rows("select order_id from order_fences where order_id = $1", storefrontOrderId(key))).toEqual([]);
      }
      expect((await buy([{ productId: stocked.sku, quantity: 2 }])).status).toBe(200);
    });

    it("refuses a malformed cart or key", async () => {
      const { sku: productId } = await seedSku(t.sql);
      const line = { productId, quantity: 1 };
      for (const items of [
        undefined, [], [line, line], [{ ...line, quantity: 0 }], [{ ...line, quantity: 100 }], [{ ...line, quantity: 1.5 }],
        [{ ...line, price: 1 }], [{ ...line, productId: "a b" }], Array.from({ length: 21 }, (_, n) => ({ productId: `p${n}`, quantity: 1 })),
      ]) expect((await buy(items)).status).toBe(400);
      for (const key of ["short", randomUUID().toUpperCase(), `${randomUUID()}0`]) expect((await buy([line], key)).status).toBe(400);
      expect((await http.send("/checkout-sessions", shop({ items: [line] }))).status).toBe(400);
      expect((await http.send("/checkout-sessions", shop({ items: [line], total: 1 }, randomUUID()))).status).toBe(400);
    });

    it("gives the page of a paid order again, and none for one that was stopped", async () => {
      const paid = await payWith(buyerWith({}));
      expect(await (await buy(paid.items, paid.key)).json()).toEqual(paid.page);
      const stopped = await open();
      await t.sql.query("update orders set status = 'canceled' where id = $1", [stopped.orderId]);
      const response = await buy(stopped.items, stopped.key);
      expect([response.status, await response.json()]).toEqual([409, { error: "order_not_payable" }]);
      const deleting = await open();
      await startDeletion(t.sql, deleting.orderId);
      const gone = await buy(deleting.items, deleting.key);
      expect([gone.status, await gone.json()]).toEqual([409, { error: "order_not_payable" }]);
    });

    it("gives the page of an order that is paid between our two looks at it", async () => {
      const opened = await open();
      await deliver(opened);
      const place = PostgresStorefrontOrders.prototype.place;
      vi.spyOn(PostgresStorefrontOrders.prototype, "place").mockImplementationOnce(async function (this: PostgresStorefrontOrders, ...args) {
        const placed = await place.apply(this, args);
        expect(await createStripeProcessor(http.deps).drain()).toMatchObject({ processed: 1 });
        return placed;
      });
      const response = await buy(opened.items, opened.key);
      expect([response.status, await response.json()]).toEqual([200, opened.page]);
    });
  });

  describe("the browser's rules", () => {
    it("lets the shop's origin in, with headers on errors as well", async () => {
      const preflight = await http.send("/checkout-sessions", { method: "OPTIONS", headers: {
        origin: SHOP, "access-control-request-method": "POST", "access-control-request-headers": "content-type,idempotency-key",
      } });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-methods")).toBe("POST");
      expect(preflight.headers.get("access-control-allow-headers")).toBe("content-type, idempotency-key");
      const answers = [preflight, await buy([]), await http.send("/order-status", shop({ sessionId: "cs_test_none" })), await http.send("/order-status", { headers: { origin: SHOP } })];
      expect(answers.map(({ status }) => status)).toEqual([204, 400, 404, 405]);
      for (const { headers } of answers) {
        expect(headers.get("access-control-allow-origin")).toBe(SHOP);
        expect(headers.get("access-control-allow-credentials")).toBeNull();
        expect(headers.get("vary")).toBe("Origin");
      }
    });

    it("turns away every other origin, and opens no other route", async () => {
      const { sku } = await seedSku(t.sql);
      const key = randomUUID();
      for (const origin of ["https://raptcards.com.example.test", "http://raptcards.com", "null"]) {
        const response = await buy([{ productId: sku, quantity: 1 }], key, origin);
        expect([response.status, response.headers.get("access-control-allow-origin")]).toEqual([403, null]);
      }
      expect((await http.send("/order-status", { method: "POST", body: "{}", headers: { "content-type": "application/json" } })).status).toBe(403);
      expect(await rows("select id from orders where id = $1", storefrontOrderId(key))).toEqual([]);
      for (const path of ["/webhooks/stripe", "/api/staff/orders/erase"]) {
        const response = await http.send(path, { method: "OPTIONS", headers: { origin: SHOP } });
        expect([response.status, response.headers.get("access-control-allow-origin")]).toEqual([405, null]);
      }
    });
  });

  it("shows the buyer a stage for every status", async () => {
    const stages: Record<string, string> = {
      pending_payment: "pending", payment_failed: "cancelled", paid: "paid", generating: "paid", qa_flagged: "paid", printing: "printing",
      shipped: "shipped", delivered: "delivered", canceled: "cancelled", refunded: "refunded",
    };
    const id = await seedOrder(t.sql, { lines: 1 });
    await pay(t.sql, id);
    const { stripe_checkout_session_id: session } = await orderOf(id);
    await t.sql.query("set session_replication_role = replica");
    try {
      for (const [status, stage] of Object.entries(stages)) {
        await t.sql.query("update orders set status = $2, paid_at = case when $2 in ('pending_payment', 'payment_failed') then null else now() end where id = $1", [id, status]);
        expect((await ask(session as string)).stage).toBe(stage);
      }
    } finally {
      await t.sql.query("set session_replication_role = origin");
    }
  });

  describe("the payment", () => {
    it("brings the customer and the address, from Stripe's page and not from the webhook", async () => {
      const buyer = buyerWith({ name: "Jo Example" });
      const { orderId, page, items, report } = await payWith(buyer);
      expect(report).toMatchObject({ processed: 1, retried: 0, needsReview: [] });
      expect(await rows("select c.email, c.name, r.recipient_name, r.address_line1, r.country_code from orders o join customers c on c.id = o.customer_id join order_recipients r on r.order_id = o.id where o.id = $1", orderId))
        .toEqual([{ email: buyer.email, name: "Jo Example", recipient_name: "Example Buyer", address_line1: "1 Example Street", country_code: "US" }]);
      expect(await ask(page.id)).toEqual({ stage: "paid", items });
    });

    it("gives two orders of one buyer the same customer, paid at the same moment, and keeps the first name", async () => {
      const email = `${uid("twice")}@example.test`;
      const customer = await seedCustomer(t.sql, { email, name: "First" });
      const opened = [await open(), await open()];
      for (const one of opened) {
        http.deps.stripe.setBuyer(one.page.id, buyerWith({ email, name: "Second" }));
        await deliver(one);
      }
      expect(await createStripeProcessor(http.deps).drain()).toMatchObject({ processed: 2, needsReview: [] });
      for (const { orderId } of opened) expect((await orderOf(orderId)).customer_id).toBe(customer);
      expect(await rows("select name from customers where email = $1", email)).toEqual([{ name: "First" }]);
    });

    it.each([
      ["buyer_email_unusable", { email: null }, [0, 0]],
      ["shipping_address_unusable", { shipTo: null }, [1, 0]],
      // Past our own checks, so the database refuses it. The payment must survive that.
      ["buyer_email_unusable", { email: "Upper@Example.test" }, [0, 0]],
      ["buyer_email_unusable", { shipTo: { ...FAKE_BUYER.shipTo!, country: "usa" } }, [0, 0]],
    ] as const)("counts without a usable buyer, and asks a person to look: %s", async (reason, changes, [customers, recipients]) => {
      const { orderId, report } = await payWith(buyerWith(changes as Partial<Buyer>));
      expect(report.needsReview).toMatchObject([{ reason }]);
      const order = await orderOf(orderId);
      expect(order.status).toBe("paid");
      expect(order.customer_id === null ? 0 : 1).toBe(customers);
      expect(await rows("select 1 from order_recipients where order_id = $1", orderId)).toHaveLength(recipients);
      expect(await rows("select review from stripe_commands where order_id = $1", orderId)).toEqual([{ review: reason }]);
    });

    it("waits while Stripe has no answer or the customer is locked, then pays", async () => {
      const email = `${uid("locked")}@example.test`;
      const customer = await seedCustomer(t.sql, { email });
      const opened = await open();
      http.deps.stripe.setBuyer(opened.page.id, buyerWith({ email }));
      await deliver(opened);
      const again = () => t.sql.query("update stripe_events set due_at = now() - interval '1 second' where status = 'waiting'");
      const offline = vi.spyOn(http.deps.stripe, "getBuyer").mockRejectedValueOnce(new Error("offline"));
      expect(await createStripeProcessor(http.deps).drain()).toMatchObject({ processed: 0, retried: 1 });
      offline.mockRestore();
      expect((await orderOf(opened.orderId)).status).toBe("pending_payment");
      await again();
      await t.sql.query("begin");
      await t.sql.query("select 1 from customers where id = $1 for update", [customer]);
      try {
        expect(await createStripeProcessor(http.deps).drain()).toMatchObject({ processed: 0, retried: 1 });
      } finally {
        await t.sql.query("rollback");
      }
      await again();
      expect(await createStripeProcessor(http.deps).drain()).toMatchObject({ processed: 1, needsReview: [] });
      expect(await orderOf(opened.orderId)).toMatchObject({ status: "paid", customer_id: customer });
    });

    it("is taken without the buyer when Stripe has not named them for eight attempts", async () => {
      const opened = await open();
      await deliver(opened);
      vi.spyOn(http.deps.stripe, "getBuyer").mockRejectedValue(new Error("offline"));
      for (let attempt = 1; attempt < 8; attempt++) {
        expect(await createStripeProcessor(http.deps).drain()).toMatchObject({ processed: 0, retried: 1 });
        await t.sql.query("update stripe_events set due_at = now() - interval '1 second' where status = 'waiting'");
      }
      expect((await createStripeProcessor(http.deps).drain()).needsReview).toMatchObject([{ reason: "buyer_email_unusable" }]);
      expect(await orderOf(opened.orderId)).toMatchObject({ status: "paid", customer_id: null });
    });

    it("does not bring back a buyer who was erased before their payment arrived, also the second time", async () => {
      const email = `${uid("gone")}@example.test`;
      const digest = emailAddressHmac(email, http.deps.config.emailHmacKey);
      for (let time = 1; time <= 2; time++) {
        const customer = await seedCustomer(t.sql, { email });
        const opened = await open();
        http.deps.stripe.setBuyer(opened.page.id, buyerWith({ email }));
        await deliver(opened);
        await http.deps.database.withTransaction((tx) => tx.execute(`select rapt_erase_customer('${customer}', '${digest}')`));
        expect((await createStripeProcessor(http.deps).drain()).needsReview).toMatchObject([{ reason: "buyer_email_unusable" }]);
        expect(await orderOf(opened.orderId)).toMatchObject({ status: "paid", customer_id: null });
        expect(await rows("select 1 from customers where email = $1", email)).toEqual([]);
        expect(await rows("select 1 from order_recipients where order_id = $1", opened.orderId)).toEqual([]);
      }
    });

    it("waits for an erasure of the address that has not committed", async () => {
      const email = `${uid("going")}@example.test`;
      const opened = await open();
      http.deps.stripe.setBuyer(opened.page.id, buyerWith({ email }));
      await deliver(opened);
      await t.sql.query("begin");
      try {
        await insert(t.sql, "erased_email_hashes", { email_hmac_hex: emailAddressHmac(email, http.deps.config.emailHmacKey) });
        expect(await createStripeProcessor(http.deps).drain()).toMatchObject({ processed: 0, retried: 1 });
      } finally {
        await t.sql.query("commit");
      }
      await t.sql.query("update stripe_events set due_at = now() - interval '1 second' where status = 'waiting'");
      expect((await createStripeProcessor(http.deps).drain()).needsReview).toMatchObject([{ reason: "buyer_email_unusable" }]);
      expect((await orderOf(opened.orderId)).customer_id).toBeNull();
    });

    it("leaves personal data in the customer and the recipient only, and erases it from both", async () => {
      const log = ["log", "info", "warn", "error"].map((method) => vi.spyOn(console, method as "log").mockImplementation(() => {}));
      const secret = { email: "needle-mail@example.test", name: "Needle Name", street: "77 Needle Street" };
      const { orderId } = await payWith({ email: secret.email, name: secret.name, shipTo: { ...FAKE_BUYER.shipTo!, name: secret.name, line1: secret.street } });
      await payWith({ email: secret.email.toUpperCase(), name: secret.name, shipTo: null });
      const holding = async () => {
        const found: string[] = [];
        for (const { name } of await rows("select quote_ident(tablename) as name from pg_tables where schemaname = 'public' order by 1")) {
          const [{ n }] = await rows(`select count(*)::int as n from ${name} x where x::text ~* 'needle|webhook@'`) as [{ n: number }];
          if (n) found.push(name as string);
        }
        return found;
      };
      expect(await holding()).toEqual(["customers", "order_recipients"]);
      expect(JSON.stringify(log.flatMap(({ mock }) => mock.calls))).not.toMatch(/needle/i);
      const { customer_id: customer } = await orderOf(orderId);
      await http.deps.database.withTransaction((tx) => tx.execute(
        `select rapt_erase_customer('${customer as string}', '${emailAddressHmac(secret.email, http.deps.config.emailHmacKey)}')`));
      expect(await holding()).toEqual([]);
      expect((await orderOf(orderId)).status).toBe("paid");
    });
  });

  describe("an order without a customer", () => {
    it("takes no address, is never made or sent, and keeps its first customer", async () => {
      const { orderId } = await payWith(buyerWith({ email: null }));
      const app = http.deps.database.db;
      await expectRefused(insert(t.sql, "order_recipients", recipientRow(orderId)), "order_recipients_customer");
      for (const status of ["generating", "qa_flagged", "printing", "shipped"]) {
        await expectRefused(app.execute(`update orders set status = '${status}' where id = '${orderId}'`), "orders_customer_check");
      }
      const [first, second] = [await seedCustomer(t.sql), await seedCustomer(t.sql)];
      await app.execute(`update orders set customer_id = '${first}' where id = '${orderId}'`);
      await expectRefused(app.execute(`update orders set customer_id = '${second}' where id = '${orderId}'`), "write_once");
      await expectRefused(app.execute(`update orders set customer_id = null where id = '${orderId}'`), "write_once");
    });

    it("gets no customer who was erased, or once its deletion has started", async () => {
      const app = http.deps.database;
      const [erased, live] = [await seedCustomer(t.sql), await seedCustomer(t.sql)];
      await app.withTransaction((tx) => tx.execute(`select rapt_erase_customer('${erased}', '${"a".repeat(64)}')`));
      const { orderId } = await open();
      const link = (customer: string) => app.withTransaction((tx) => tx.execute(`update orders set customer_id = '${customer}' where id = '${orderId}'`));
      await expectRefused(link(erased), "customer_erased");
      const store = new PostgresDeletionStore(app, async () => { throw new Error("not used"); });
      expect((await store.beginDeletion({ orderId, horizonMs: 172_840_000 })).deletionState).toBe("DELETING");
      await expectRefused(link(live), "order_not_active");
    });
  });

  it("cancels what nobody paid for, and sends a late payment to a person", async () => {
    const old = await open();
    const recent = await open();
    const paid = await payWith(buyerWith({}));
    const known = await seedOrder(t.sql, { lines: 1 });
    const age = (id: string, days: number) => t.sql.query(`update orders set created_at = now() - make_interval(hours => $2) where id = $1`, [id, days * 24]);
    await t.sql.query("set session_replication_role = replica");
    try {
      for (const id of [old.orderId, paid.orderId, known]) await age(id, ABANDONED_AFTER_DAYS + 1);
      await age(recent.orderId, ABANDONED_AFTER_DAYS - 1);
    } finally {
      await t.sql.query("set session_replication_role = origin");
    }
    const orders = new PostgresStorefrontOrders(http.deps.database);
    expect(await orders.cancelAbandoned()).toBe(1);
    expect(await orders.cancelAbandoned()).toBe(0);
    expect((await ask(old.page.id)).stage).toBe("cancelled");
    for (const [id, status] of [[recent.orderId, "pending_payment"], [paid.orderId, "paid"], [known, "pending_payment"]] as const) {
      expect((await orderOf(id)).status).toBe(status);
    }
    await deliver(old);
    expect((await createStripeProcessor(http.deps).drain()).needsReview).toMatchObject([{ reason: "order_closed" }]);
    expect(await orderOf(old.orderId)).toMatchObject({ status: "canceled", customer_id: null });
  });
});
