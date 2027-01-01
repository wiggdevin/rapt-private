import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createEnrollmentInvite, createPlaneCAuth } from "../../src/auth/index.js";
import { runAgentDenialDrill } from "../../src/auth/testing.js";
import { PlaneCDatabase } from "../../src/db/client.js";
import { PostgresPrintStore } from "../../src/db/index.js";
import { createPlaneCHandler, STAFF_ROUTES } from "../../src/server/app.js";
import { serverConfigFromEnv } from "../../src/server/config.js";
import { FakeStripeApi, MAX_WEBHOOK_BODY_BYTES, StripeInboxProcessor, StripeWebhookIntake, systemClock } from "../../src/stripe/index.js";
import { bootstrap, Browser, ORIGIN } from "../auth/support.js";
import { pay, seedCustomer, seedOrder, seedPrintable, uid } from "../db/fixtures.js";
import { describeWithDatabase } from "../db/support.js";
import { harness, observe, signatureHeader, stripeEvent, WEBHOOK_CONFIG } from "../stripe/support.js";
import { environment, openServer, post, shop, signedBounce, signedStripe } from "./support.js";

it("validates both pools, keys, secrets, Stripe mode and the finished-file scope at startup", () => {
  const env = environment();
  const config = serverConfigFromEnv(env);
  for (const pool of [config.pool, config.restrictingPool]) {
    expect(pool.waitTimeoutMs).toBeLessThan(config.callTimeoutMs);
    expect(pool.statementTimeoutMs).toBeLessThanOrEqual(6000);
  }
  for (const name of Object.keys(env)) expect(() => serverConfigFromEnv({ ...env, [name]: "" })).toThrow();
  for (const change of [
    { STRIPE_POOL_WAIT_MS: "10000" }, { STRIPE_POOL_WAIT_MS: "5000", STRIPE_STATEMENT_MS: "6000" },
    { STRIPE_STATEMENT_MS: "6001" }, { STRIPE_RESTRICTING_POOL_MAX: "0" },
    { STRIPE_PREVIOUS_WEBHOOK_SECRET: "invalid" },
    { EMAIL_HMAC_KEY: Buffer.alloc(31).toString("base64") }, { STRIPE_LIVEMODE: "true" },
    { PRINT_ASSET_ALLOWED_HOSTS: "local.r2.cloudflarestorage.com" }, { RESEND_WEBHOOK_SECRET: "invalid" },
    { STRIPE_SHIPPING_COUNTRIES: "us" }, { STRIPE_SHIPPING_COUNTRIES: "US,US" }, { STRIPE_SHIPPING_COUNTRIES: "US," },
    { STOREFRONT_ORIGINS: "*" }, { STOREFRONT_ORIGINS: "https://raptcards.com/" }, { STOREFRONT_ORIGINS: "http://raptcards.com" },
    { STOREFRONT_ORIGINS: "https://raptcards.com,null" },
    { STRIPE_LIVEMODE: "true", STRIPE_API_KEY: env.STRIPE_API_KEY.replace("sk_test_", "sk_live_"), STOREFRONT_ORIGINS: "http://localhost:4173" },
  ]) expect(() => serverConfigFromEnv({ ...env, ...change })).toThrow();
  expect(serverConfigFromEnv({ ...env, STRIPE_SHIPPING_COUNTRIES: "US, CA", STOREFRONT_ORIGINS: "https://raptcards.com, http://localhost:4173" }))
    .toMatchObject({
      checkout: { shippingCountries: ["US", "CA"], successUrl: "https://raptcards.com/order-status/?session_id={CHECKOUT_SESSION_ID}" },
      storefrontOrigins: ["https://raptcards.com", "http://localhost:4173"],
    });
  expect(serverConfigFromEnv({ ...env, STRIPE_PREVIOUS_WEBHOOK_SECRET: env.STRIPE_WEBHOOK_SECRET }).webhook.previousSigningSecret)
    .toBe(env.STRIPE_WEBHOOK_SECRET);
});

it("keeps refund intake, withdrawal and handover on the restricting lane, then accounts on main", async () => {
  const { clock, inbox, orders, stripe } = harness();
  const calls: string[] = [];
  const note = async (method: string) => { calls.push(method); };
  const restricting = { inbox: observe(inbox, note), orders: observe(orders, note) };
  const intake = new StripeWebhookIntake({ config: WEBHOOK_CONFIG, clock, inbox, restrictingInbox: restricting.inbox });
  const body = Buffer.from(JSON.stringify(stripeEvent("charge.refunded", {
    object: "charge", id: "ch_test", payment_intent: "pi_test", amount: 900, amount_refunded: 900, refunded: true, currency: "usd",
  })));
  await intake.receive(body, signatureHeader(body));
  expect(calls).toEqual(["insertIfNew", "ensurePending"]);
  const processor = new StripeInboxProcessor({ inbox, orders, stripe, restricting });
  expect(await processor.drain()).toMatchObject({ processed: 1, retried: 0 });
  expect(calls.slice(2)).toEqual(["claim", "apply", "moveToAccounting", "claim"]);
});

it("bounds Web streams and fails closed without exposing database failures", async () => {
  const config = serverConfigFromEnv(environment());
  const database = new PlaneCDatabase(config.connection, config.pool);
  const restricting = new PlaneCDatabase(config.connection, config.restrictingPool);
  await Promise.all([database.close(), restricting.close()]);
  const deps = { config, database, restricting, auth: createPlaneCAuth(database, config.auth), stripe: new FakeStripeApi(systemClock) };
  expect(() => createPlaneCHandler({ ...deps, restricting: database })).toThrow(/dedicated/);
  const handle = createPlaneCHandler(deps);
  const send = (path: string, init?: RequestInit) => handle(new Request(ORIGIN + path, init));
  const health = await send("/healthz");
  expect(health.status).toBe(503);
  expect(await health.json()).toEqual({ ok: false });
  const status = await send("/order-status", shop({ sessionId: "cs_test_unknown" }));
  expect(status.status).toBe(503);
  expect(await status.json()).toEqual({ error: "unavailable" });
  const badShape = await send("/webhooks/stripe", signedStripe(config, {}));
  expect(badShape.status).toBe(500);
  expect(await badShape.json()).toEqual({ error: "unexpected_event_shape" });
  expect((await send("/webhooks/stripe", signedStripe(config, stripeEvent("charge.refunded", { id: "ch_test", payment_intent: "pi_test" })))).status).toBe(503);
  expect((await send("/webhooks/resend", signedBounce(config, "bounce@example.test"))).status).toBe(500);
  expect((await send("/checkout-sessions", shop("x".repeat(16 * 1024), randomUUID()))).status).toBe(413);
});

describeWithDatabase("Plane C HTTP", (t) => {
  let http: Awaited<ReturnType<typeof openServer>>;
  beforeAll(async () => { http = await openServer(t); });
  afterAll(async () => { await http?.close(); });

  it("returns only safe health and routing responses", async () => {
    const health = await http.send("/healthz");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });
    for (const [path, method, status] of [
      ["/unknown", "GET", 404], ["/api/auth/not-mounted", "GET", 404], ["/healthz", "POST", 405],
      ["/webhooks/stripe", "GET", 405], ["/webhooks/stripe", "POST", 400], ["/webhooks/resend", "POST", 400],
      ["/api/staff/print-jobs/next", "GET", 405],
      ["/api/checkout-sessions", "POST", 404], ["/api/order-status", "GET", 404],
    ] as const) {
      const response = await http.send(path, method === "POST" ? post({}) : {});
      expect(response.status).toBe(status);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("content-type")).toContain("application/json");
      if (status === 405) expect(response.headers.get("allow")).toBe(method === "GET" ? "POST" : "GET");
      await response.json();
    }
  });

  // Send distinct wire fields and chunked bodies, which fetch would combine or length-prefix.
  const wire = (path: string, headers: Record<string, string | string[]>, body: string) =>
    new Promise<number | undefined>((resolve, reject) => {
      const req = request(http.base + path, { method: "POST", headers }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", reject);
      req.write(body);
      req.end();
    });

  it("rejects repeated wire headers even beside a valid signature and rejects tampered payloads", async () => {
    const { config } = http.deps;
    const bounce = signedBounce(config, "bounce@example.test");
    const stripe = signedStripe(config, stripeEvent("charge.refunded", { id: "ch_test", payment_intent: "pi_test" }));
    for (const [path, signed] of [["/webhooks/resend", bounce], ["/webhooks/stripe", stripe]] as const) {
      for (const [name, value] of Object.entries(signed.headers)) {
        expect(await wire(path, { ...signed.headers, [name]: [value, value] }, signed.body)).toBe(400);
      }
      expect((await http.send(path, { ...signed, body: signed.body + " " })).status).toBe(400);
    }
    expect((await t.sql.query("select 1 from email_events union all select 1 from stripe_events")).rowCount).toBe(0);
  });

  it("returns 413 for fixed and chunked bodies over 1 MiB", async () => {
    const oversized = "x".repeat(MAX_WEBHOOK_BODY_BYTES + 1);
    const response = await http.send("/checkout-sessions", { ...shop({}, randomUUID()), body: oversized });
    expect(response.status).toBe(413);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await wire("/webhooks/stripe", {}, oversized)).toBe(413);
  });

  it("preserves passkey cookies and refuses an already enrolled credential without spending the invite", async () => {
    const browser = new Browser(http.browser);
    const owner = await bootstrap(t);
    expect((await browser.enroll(owner)).status).toBe(200);
    expect((await browser.signIn()).status).toBe(200);
    const principal = await browser.principal(http.deps.auth);
    const invite = await createEnrollmentInvite(http.deps.database, principal, owner.userId);
    expect((await browser.enroll(invite)).status).toBe(401);
    expect((await t.sql.query("select 1 from auth_enrollment_invites where user_id=$1 and consumed_at is null", [owner.userId])).rowCount).toBe(1);
    expect((await new Browser(http.browser).enroll(invite)).status).toBe(200);

    const customerId = await seedCustomer(t.sql);
    const erase = () => http.send("/api/staff/orders/erase", {
      ...post({ customerId }), headers: browser.request("POST", "/session").headers,
    });
    await t.sql.query("update auth_sessions set created_at = now() - interval '16 minutes' where id=$1", [principal.sessionId]);
    expect((await erase()).status).toBe(401);
    expect((await t.sql.query("select 1 from customers where id=$1 and erased_at is null", [customerId])).rowCount).toBe(1);
    // State-mutating print claim requires POST with matching Origin.
    const crossOriginClaim = await http.send("/api/staff/print-jobs/next", {
      ...post({}), headers: { ...browser.request("POST", "/session").headers, origin: "https://other.example.test" },
    });
    expect(crossOriginClaim.status).toBe(403);
  });

  it("takes a refund in while every connection of the general pool is in use", async () => {
    const { config, database } = http.deps;
    const refund = { ...stripeEvent("charge.refunded", {
      object: "charge", id: uid("ch"), payment_intent: uid("pi"), amount: 900, amount_refunded: 900, refunded: true, currency: "usd",
    }), id: uid("evt") };
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let taken = 0;
    const holders = Array.from({ length: config.pool.max }, () => database.withTransaction(async () => { taken += 1; await held; }));
    try {
      await expect.poll(() => taken).toBe(config.pool.max);
      const reply = await http.send("/webhooks/stripe", signedStripe(config, refund));
      expect(reply.status).toBe(200);
      expect(await reply.json()).toEqual({ outcome: "stored" });
      expect((await t.sql.query("select hold from pending_restrictions where event_id = $1", [refund.id])).rows).toEqual([{ hold: "refund" }]);
    } finally {
      release();
      await Promise.all(holders);
    }
  });

  it.each(STAFF_ROUTES)("drills $method $path including a real human control", async ({ action, path }) => {
    const orderId = await seedOrder(t.sql, { lines: 1 });
    await pay(t.sql, orderId);
    const body = action === "orders.erase" ? { customerId: await seedCustomer(t.sql) }
      : action === "print.cancel" ? { id: uid("print") }
        : action === "print.claim" ? {} : { orderId, filename: "card.png" };
    const direct = t.open({});
    try {
      const result = await runAgentDenialDrill({
        database: direct, action, createHandler: http.withGuard,
        createRequest: () => new Request(ORIGIN + path, post(body)),
      });
      expect(result.denied).toEqual(expect.arrayContaining(["agent with a session", "no identity", "disabled person"]));
      if (action === "orders.erase") expect(result.denied).toContain("person without the role");
    } finally {
      await direct.close();
    }
  }, 30_000);
});

describeWithDatabase("Plane C print cancellation", (t) => {
  let http: Awaited<ReturnType<typeof openServer>>;
  beforeAll(async () => { http = await openServer(t); });
  afterAll(async () => { await http?.close(); });

  it("says that the vendor has to cancel too once it may have the print job", async () => {
    const browser = new Browser(http.browser);
    expect((await browser.enroll(await bootstrap(t))).status).toBe(200);
    expect((await browser.signIn()).status).toBe(200);
    const store = new PostgresPrintStore(http.deps.database);
    const cancel = async (id: string) => {
      const { headers } = browser.request("POST", "/session");
      const reply = await http.send("/api/staff/print-jobs/cancel", { ...post({ id }), headers });
      expect(reply.status).toBe(200);
      return reply.json();
    };
    for (const previousStatus of ["queued", "submitting", "accepted", "in_production", "shipped"] as const) {
      const { job } = await seedPrintable(t.sql);
      const { id } = job;
      await store.enqueuePrintJob(job);
      if (previousStatus !== "queued") {
        const lease = (await store.claimNextPrintJob({ leaseOwner: "worker", leaseMs: 60_000 }))!;
        expect(lease.id).toBe(id);
        const vendorOrderId = uid("vendor");
        if (previousStatus !== "submitting") expect(await store.recordPrintSubmitted({ ...lease, vendorOrderId })).toBe(true);
        if (previousStatus === "in_production" || previousStatus === "shipped") {
          expect(await store.recordPrintOutcome({ id, vendorOrderId, status: previousStatus })).toBe(true);
        }
      }
      expect(await cancel(id)).toEqual({ canceled: true, previousStatus, vendorCancellationNeeded: previousStatus !== "queued" });
      expect(await cancel(id)).toEqual({ canceled: false });
    }
  });
});
