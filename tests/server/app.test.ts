import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createEnrollmentInvite, createPlaneCAuth } from "../../src/auth/index.js";
import { runAgentDenialDrill } from "../../src/auth/testing.js";
import { PlaneCDatabase } from "../../src/db/client.js";
import { PostgresDeletionStore, PostgresPrintStore } from "../../src/db/index.js";
import { createPlaneCHandler, STAFF_ROUTES } from "../../src/server/app.js";
import { ServerConfigError, serverConfigFromEnv } from "../../src/server/config.js";
import { startupFailure } from "../../src/server/index.js";
import { FakeStripeApi, MAX_WEBHOOK_BODY_BYTES, StripeInboxProcessor, StripeWebhookIntake, systemClock } from "../../src/stripe/index.js";
import { bootstrap, Browser, ORIGIN } from "../auth/support.js";
import { insert, pay, seedCustomer, seedOrder, seedPrintable, uid } from "../db/fixtures.js";
import { describeWithDatabase } from "../db/support.js";
import { harness, observe, signatureHeader, stripeEvent, WEBHOOK_CONFIG } from "../stripe/support.js";
import { environment, openServer, post, seedReview, shop, signedBounce, signedStripe } from "./support.js";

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

it("says which setting is wrong and never what it holds", () => {
  const env = environment();
  const message = (change: Record<string, string | undefined>) => {
    try {
      serverConfigFromEnv({ ...env, ...change });
    } catch (error) {
      expect(error).toBeInstanceOf(ServerConfigError);
      return (error as Error).message;
    }
    throw new Error("The settings were taken");
  };
  expect(message({ RESEND_WEBHOOK_SECRET: "whsec_c2hvcnQ=" })).toBe("Missing or invalid RESEND_WEBHOOK_SECRET");
  for (const name of ["CLOUDFLARE_ACCOUNT_ID", "R2_BUCKET_MEDIA", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"]) {
    expect(message({ [name]: undefined })).toBe(`Missing or invalid ${name}`);
  }
  expect(message({ MEDIA_R2_ACCESS_KEY_ID: "own-id" })).toBe("Missing or invalid MEDIA_R2_SECRET_ACCESS_KEY");
  expect(message({ MEDIA_R2_ACCESS_KEY_ID: "", MEDIA_R2_SECRET_ACCESS_KEY: "" })).toBe("Missing or invalid MEDIA_R2_ACCESS_KEY_ID");
  const own = serverConfigFromEnv({
    ...env, MEDIA_R2_ACCESS_KEY_ID: "own-id", MEDIA_R2_SECRET_ACCESS_KEY: "own-value", R2_ACCESS_KEY_ID: undefined, R2_SECRET_ACCESS_KEY: undefined,
  });
  expect(own.media.credentials).toEqual({ accessKeyId: "own-id", secretAccessKey: "own-value" });
  for (const name of ["CLOUDFLARE_ACCOUNT_ID", "R2_BUCKET_MEDIA"]) expect(message({ [name]: "not/valid" })).toBe("Missing or invalid CLOUDFLARE_ACCOUNT_ID or R2_BUCKET_MEDIA");
  for (const value of ["x-made-up", "x-real-ip,x-forwarded-for", ""]) {
    const refused = message({ TRUSTED_PROXY_HEADER: value });
    expect(refused).toContain("TRUSTED_PROXY_HEADER");
    if (value) expect(refused).not.toContain(value);
  }
});

it("logs the name of a broken setting when it cannot start, and nothing of other errors", () => {
  const failure = (change: Record<string, string>) => {
    try {
      serverConfigFromEnv({ ...environment(), ...change });
    } catch (error) {
      return startupFailure(error);
    }
    throw new Error("The settings were taken");
  };
  const database = failure({ DATABASE_URL: "postgres://someone:hunter2@db.example.test:port/rapt" });
  expect(database).toMatch(/^Plane C could not start: DatabaseConfigError: .*DATABASE_URL/);
  expect(database).not.toMatch(/hunter2|someone|example/);
  expect(failure({ PORT: "http" })).toBe("Plane C could not start: ServerConfigError: Invalid PORT");
  expect(startupFailure(new Error("password hunter2"))).toBe("Plane C could not start");
});

it("takes the caller's address only from the chosen header, and only if it is one address", () => {
  const read = (name: string | undefined, headers: Record<string, string>) =>
    serverConfigFromEnv({ ...environment(), ...(name && { TRUSTED_PROXY_HEADER: name }) }).clientAddress?.(new Request(ORIGIN, { headers }));
  const all = { "cf-connecting-ip": "192.0.2.1", "x-real-ip": "192.0.2.2", "x-forwarded-for": "198.51.100.9, 192.0.2.3" };
  expect(read(undefined, all)).toBeUndefined();
  expect(read("cf-connecting-ip", all)).toBe("192.0.2.1");
  expect(read("X-Real-IP", all)).toBe("192.0.2.2");
  expect(read("x-forwarded-for", all)).toBe("192.0.2.3");
  expect(read("x-forwarded-for", { "x-forwarded-for": "2001:db8::1" })).toBe("2001:db8::1");
  for (const value of ["192.0.2.1, 192.0.2.2", "unknown", "192.0.2.1:443"]) expect(read("x-real-ip", { "x-real-ip": value })).toBeNull();
  for (const value of ["192.0.2.1, ", "192.0.2.1, unknown"]) expect(read("x-forwarded-for", { "x-forwarded-for": value })).toBeNull();
  expect(read("x-real-ip", { "cf-connecting-ip": "192.0.2.1" })).toBeNull();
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

  it("gives callers behind the trusted proxy a limit each, and strangers without an address one together", async () => {
    const proxied = await openServer(t, { TRUSTED_PROXY_HEADER: "x-real-ip" });
    try {
      await t.sql.query("delete from auth_rate_limits");
      const options = "/api/auth/passkey/generate-authenticate-options";
      const callers: Record<string, string>[] = [{ "x-real-ip": "192.0.2.1" }, { "x-real-ip": "192.0.2.2" }, { "x-real-ip": "192.0.2.1" }, { "x-forwarded-for": "192.0.2.3" }];
      for (const headers of callers) {
        await (await proxied.send(options, { headers })).body?.cancel();
      }
      // Without the setting, the same header gives nobody a limit of their own.
      await (await http.send(options, { headers: { "x-real-ip": "192.0.2.4" } })).body?.cancel();
      const { rows } = await t.sql.query("select split_part(key, ':', 2) as kind, count from auth_rate_limits where key like 'sign-in-options:%' order by kind, count");
      expect(rows).toEqual([{ kind: "backstop", count: 3 }, { kind: "client", count: 1 }, { kind: "client", count: 2 }, { kind: "shared", count: 2 }]);
    } finally {
      await proxied.close();
    }
  });

  it.each([
    // The proxy added its line after the caller's own.
    ["x-forwarded-for", [{ kind: "backstop", count: 2 }, { kind: "client", count: 2 }]],
    // It should have replaced the caller's line. Nobody can tell which one is true.
    ["x-real-ip", [{ kind: "backstop", count: 1 }, { kind: "client", count: 1 }, { kind: "shared", count: 1 }]],
  ])("reads %s from several header lines", async (name, counted) => {
    const proxied = await openServer(t, { TRUSTED_PROXY_HEADER: name });
    try {
      await t.sql.query("delete from auth_rate_limits");
      for (const lines of [["192.0.2.5"], ["198.51.100.9", "192.0.2.5"]]) {
        await new Promise<void>((resolve, reject) => {
          request(`${proxied.base}/api/auth/passkey/generate-authenticate-options`, { headers: { [name]: lines } }, (res) => {
            res.resume().on("end", resolve);
          }).on("error", reject).end();
        });
      }
      const { rows } = await t.sql.query("select split_part(key, ':', 2) as kind, count from auth_rate_limits where key like 'sign-in-options:%' order by kind, count");
      expect(rows).toEqual(counted);
    } finally {
      await proxied.close();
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
    const review = action.startsWith("artwork.") ? await seedReview(t.sql, http.deps.database) : null;
    if (review && action === "artwork.review_resolve") {
      // Whoever the drill signs in has claimed it, because only they can decide.
      await t.sql.query(`create function drill_claims() returns trigger language plpgsql as $$ begin
        update public.qa_exceptions set status = 'claimed', claimed_by = new.user_id, claimed_at = now(), claim_expires_at = now() + interval '1 minute'
          where exception_id = '${review.id}';
        return null;
      end $$; create trigger drill_claims after insert on auth_sessions for each row execute function drill_claims()`);
    }
    const body = review ? action === "artwork.reviews" ? {} : { id: review.id, ...(action === "artwork.review_resolve" && { resolution: "reject" }) }
      : action === "orders.erase" ? { customerId: await seedCustomer(t.sql) }
      : action === "print.cancel" ? { id: uid("print") }
        : action === "print.claim" ? {} : action === "orders.delete" || action === "orders.copies" ? { orderId }
          : action === "orders.copy_confirm" ? { orderId, copyId: `sheet-${orderId}`, evidenceRef: "ticket-1" }
            : action === "orders.finding_review" ? { orderId, finding: 1, evidenceRef: "ticket-1" } : { orderId, filename: "card.png" };
    const direct = t.open({});
    try {
      if (action === "orders.copy_confirm") {
        await insert(t.sql, "external_copies", { copy_id: `sheet-${orderId}`, order_id: orderId, kind: "ai_vendor", registered_at: new Date(Date.now() - 1_000) });
        await new PostgresDeletionStore(direct, async () => { throw new Error("unused"); }).beginDeletion({ orderId, horizonMs: 1_000 });
        await over(t, orderId);
      }
      if (action === "orders.finding_review") {
        await new PostgresDeletionStore(direct, async () => { throw new Error("unused"); }).beginDeletion({ orderId, horizonMs: 1_000 });
        await turnedUpAgain(t, orderId, 1);
      }
      const result = await runAgentDenialDrill({
        database: direct, action, createHandler: http.withGuard,
        createRequest: () => new Request(ORIGIN + path, post(body)),
      });
      expect(result.denied).toEqual(expect.arrayContaining(["agent with a session", "no identity", "disabled person"]));
      if (action.startsWith("orders.")) expect(result.denied).toContain("person without the role");
    } finally {
      await t.sql.query("drop function if exists drill_claims() cascade");
      await direct.close();
    }
  }, 30_000);
});

describeWithDatabase("Plane C print jobs", (t) => {
  let http: Awaited<ReturnType<typeof openServer>>;
  let browser: Browser;
  beforeAll(async () => {
    http = await openServer(t);
    browser = new Browser(http.browser);
    expect((await browser.enroll(await bootstrap(t))).status).toBe(200);
    expect((await browser.signIn()).status).toBe(200);
  });
  afterAll(async () => { await http?.close(); });

  it("hands out no job that the worker sends by itself", async () => {
    const store = new PostgresPrintStore(http.deps.database);
    const next = async () => {
      const { headers } = browser.request("POST", "/session");
      return (await http.send("/api/staff/print-jobs/next", { ...post({}), headers })).json();
    };
    const [own, other] = [(await seedPrintable(t.sql)).job, { ...(await seedPrintable(t.sql)).job, vendor: "cardly" }];
    await store.enqueuePrintJob(own);
    expect(await next()).toEqual({ skipped: [], job: null });
    await store.enqueuePrintJob(other);
    expect(await next()).toMatchObject({ job: { id: other.id, vendor: "cardly" } });
    for (const { id } of [own, other]) await store.cancelPrintJob({ id });
  });

  it("says that the vendor has to cancel too once it may have the print job", async () => {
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

/** As if the horizon had passed and the second sweep had found nothing. */
async function over(t: { sql: Parameters<typeof insert>[0] }, orderId: string) {
  await t.sql.query("set session_replication_role = replica");
  try {
    await t.sql.query("update order_fences set deletion_state = 'DELETED' where order_id = $1", [orderId]);
    await t.sql.query("update deletion_receipt_revisions set horizon_satisfied = true, internal_prefix_empty_verified_at = issued_at where order_id = $1", [orderId]);
  } finally {
    await t.sql.query("set session_replication_role = origin");
  }
}

/** Media after the end of a deletion, as the scan records it. */
async function turnedUpAgain(t: { sql: Parameters<typeof insert>[0] }, orderId: string, seq: number) {
  await t.sql.query("set session_replication_role = replica");
  try {
    await insert(t.sql, "deletion_sweeps", {
      order_id: orderId, seq, kind: "second", horizon_expires_at: new Date(), began_at: new Date(), recorded_at: new Date(), leftovers: 1, confirmed_copies: 0,
    });
    await t.sql.query("update order_fences set deletion_state = 'DELETED', outdated_up_to_seq = $2 where order_id = $1", [orderId, seq]);
  } finally {
    await t.sql.query("set session_replication_role = origin");
  }
}

describeWithDatabase("Plane C deletions", (t) => {
  let http: Awaited<ReturnType<typeof openServer>>;
  let browser: Browser;
  beforeAll(async () => {
    http = await openServer(t);
    browser = new Browser(http.browser);
    expect((await browser.enroll(await bootstrap(t))).status).toBe(200);
    expect((await browser.signIn()).status).toBe(200);
  });
  afterAll(async () => { await http?.close(); });

  const q = async (text: string, ...values: unknown[]) => (await t.sql.query(text, values)).rows;
  const ask = async (path: string, body: unknown) => {
    const reply = await http.send(`/api/staff/${path}`, { ...post(body), headers: browser.request("POST", "/session").headers });
    return { status: reply.status, body: await reply.json() };
  };
  const remove = (body: unknown) => ask("orders/delete", body);
  const stateOf = async (orderId: string) => (await q("select deletion_state as s from order_fences where order_id = $1", orderId))[0].s;
  const audits = (orderId: string) => q("select action from audit_log where target_id = $1 and action = 'orders.delete'", orderId);
  const nothing = { openCheckout: false, activeCards: 0, deliveryAddress: true, qaDecisions: 0, paymentHolds: [], unsentMail: [], printJobs: [], openDisputes: [], copiesElsewhere: [] };

  it("shows what would be lost, and starts only once that was confirmed", async () => {
    const { job } = await seedPrintable(t.sql);
    const { orderId } = job;
    await new PostgresPrintStore(http.deps.database).enqueuePrintJob(job);
    const [{ stripe_charge_id: charge, stripe_payment_intent_id: intent }] = await q("select * from payments where order_id = $1", orderId);
    const dispute = (status: string) => insert(t.sql, "disputes", {
      stripe_dispute_id: uid("dp"), stripe_charge_id: charge, amount_cents: 900, currency: "USD", status, reason: "fraudulent", occurred_at: new Date(),
    });
    await dispute("won");
    const look = await remove({ orderId });
    expect(look).toEqual({ status: 200, body: {
      result: "preview", state: "ACTIVE", confirm: expect.stringMatching(/^[0-9a-f]{64}$/),
      wouldLose: { ...nothing, orderStatus: "paid", activeCards: 1, printJobs: [{ id: job.id, vendor: "prodigi", status: "queued" }] },
    } });
    expect(await remove({ orderId })).toEqual(look);
    expect(await stateOf(orderId)).toBe("ACTIVE");

    // Something else is at stake now, so what was confirmed is no longer what would happen.
    await insert(t.sql, "disputes", {
      stripe_dispute_id: uid("dp"), stripe_payment_intent_id: intent, amount_cents: 900, currency: "USD", status: "needs_response", reason: "fraudulent", occurred_at: new Date(),
    });
    const changed = await remove({ orderId, confirm: look.body.confirm });
    expect(changed).toMatchObject({ status: 409, body: { result: "changed", wouldLose: { openDisputes: [{ status: "needs_response" }] } } });
    expect(await stateOf(orderId)).toBe("ACTIVE");
    expect(await audits(orderId)).toEqual([]);

    // Stripe's first word about a payment counts before it is booked, and booking it changes nothing.
    await insert(t.sql, "pending_restrictions", { event_id: uid("evt"), stripe_charge_id: charge, hold: "dispute" });
    const held = await remove({ orderId, confirm: changed.body.confirm });
    expect(held).toMatchObject({ status: 409, body: { wouldLose: { paymentHolds: ["dispute"] } } });
    await insert(t.sql, "payment_restrictions", { stripe_payment_intent_id: intent, hold: "dispute" });
    expect((await remove({ orderId })).body.confirm).toBe(held.body.confirm);

    const started = await remove({ orderId, confirm: held.body.confirm });
    expect(started).toMatchObject({ status: 200, body: { result: "started", state: "DELETING" } });
    const { startedAt, horizonExpiresAt } = started.body;
    expect(Date.parse(horizonExpiresAt) - Date.parse(startedAt)).toBeGreaterThanOrEqual(http.deps.config.maxGrantHorizonMs);
    for (const confirm of [undefined, held.body.confirm]) {
      expect(await remove({ orderId, confirm })).toEqual({ status: 200, body: { ...started.body, result: "already" } });
    }
    expect(await audits(orderId)).toHaveLength(1);
  });

  it("counts cards, mail and copies, and takes a fence without an order", async () => {
    const { job: { orderId } } = await seedPrintable(t.sql);
    const [{ customer_id }] = await q("select customer_id from orders where id = $1", orderId);
    await insert(t.sql, "email_outbox", {
      id: uid("mail"), idempotency_key: uid("key"), template_name: "order_confirmation", order_id: orderId, order_generation: 1, customer_id,
      recipient_email: "a@example.test", recipient_email_hmac: "a".repeat(64), template_refs: { order_id: orderId },
    });
    await insert(t.sql, "external_copies", { copy_id: uid("sheet"), order_id: orderId, kind: "ai_vendor", registered_at: new Date() });
    expect((await remove({ orderId })).body.wouldLose).toMatchObject({
      unsentMail: [{ template: "order_confirmation", count: 1 }], copiesElsewhere: [{ kind: "ai_vendor", count: 1 }],
    });
    const unpaid = await seedOrder(t.sql, { lines: 1, stripe_checkout_session_id: null });
    expect((await remove({ orderId: unpaid })).body.wouldLose).toMatchObject({ openCheckout: false });
    const session = uid("cs");
    await q("update orders set stripe_checkout_session_id = $2 where id = $1", unpaid, session);
    expect((await remove({ orderId: unpaid })).body.wouldLose).toMatchObject({ openCheckout: true });
    await insert(t.sql, "order_checkouts", {
      order_id: unpaid, session_id: session, session_url: "https://example.test/pay", expires_at: new Date(Date.now() - 1_000),
      livemode: false, amount_cents: 900, currency: "USD",
    });
    expect((await remove({ orderId: unpaid })).body.wouldLose).toMatchObject({ openCheckout: false });
    const bare = uid("ord");
    await insert(t.sql, "order_fences", { order_id: bare });
    const { body } = await remove({ orderId: bare });
    expect(body.wouldLose).toEqual({ ...nothing, orderStatus: null, deliveryAddress: false });
    expect((await remove({ orderId: bare, confirm: body.confirm })).body).toMatchObject({ result: "started" });
  });

  it("lists the copies elsewhere and stores who confirmed one, for good and never before the deletion is over", async () => {
    const orderId = await seedOrder(t.sql);
    const other = await seedOrder(t.sql);
    const [sheet, second, foreign] = [uid("sheet"), uid("sheet"), uid("sheet")];
    for (const [copy_id, order_id, minutes] of [[second, orderId, 1], [sheet, orderId, 2], [foreign, other, 1]] as const) {
      await insert(t.sql, "external_copies", { copy_id, order_id, kind: "print_vendor", registered_at: new Date(Date.now() - minutes * 60_000) });
    }
    const list = async () => (await ask("orders/copies", { orderId })).body;
    const confirm = (copyId: string, evidenceRef = "ticket-1", id = orderId) => ask("orders/copies/confirm", { orderId: id, copyId, evidenceRef });
    const copy = (copyId: string, confirmedAt: unknown = null) => ({ copyId, kind: "print_vendor", registeredAt: expect.any(String), confirmedAt });

    expect(await list()).toEqual({ state: "ACTIVE", receipt: null, copies: [copy(sheet), copy(second)], finding: null });
    expect(await confirm(sheet)).toEqual({ status: 409, body: { error: "deletion_not_finished" } });
    await remove({ orderId, confirm: (await remove({ orderId })).body.confirm });
    // A link may still give the file out.
    expect(await confirm(sheet)).toEqual({ status: 409, body: { error: "deletion_not_finished" } });
    await over(t, orderId);

    const confirmed = await confirm(sheet);
    expect(confirmed).toEqual({ status: 200, body: { result: "confirmed", copy: copy(sheet, expect.any(String)) } });
    // A second answer changes neither the proof nor the log.
    expect(await confirm(sheet, "ticket-2")).toEqual({ status: 200, body: { ...confirmed.body, result: "already" } });
    const [{ user_id: owner }] = await q("select actor_id as user_id from audit_log where target_id = $1 and action = 'orders.delete'", orderId);
    expect(await q("select confirmed_by, evidence_ref from external_copies where copy_id = $1", sheet)).toEqual([{ confirmed_by: owner, evidence_ref: "ticket-1" }]);
    expect(await q("select actor_id, details from audit_log where target_id = $1 and action = 'orders.copy_confirm'", orderId)).toEqual([
      { actor_id: owner, details: { copy_id: sheet } },
    ]);
    expect(await list()).toEqual({ state: "DELETED", receipt: "PROVISIONAL", copies: [confirmed.body.copy, copy(second)], finding: null });

    for (const answer of [confirm(foreign), confirm("sheet_unknown"), confirm(sheet, "ticket-1", "ord_unknown"), ask("orders/copies", { orderId: "ord_unknown" })]) {
      expect((await answer).status).toBe(404);
    }
    for (const proof of ["a@example.test", "a".repeat(121)]) expect((await confirm(second, proof)).status).toBe(400);
    expect(await q("select confirmed_at from external_copies where copy_id = any($1)", [foreign, second])).toEqual([{ confirmed_at: null }, { confirmed_at: null }]);
  });

  it("stores who found out why media turned up again, for that finding only", async () => {
    const orderId = await seedOrder(t.sql);
    await remove({ orderId, confirm: (await remove({ orderId })).body.confirm });
    const review = (finding: number, evidenceRef = "ticket-1", id = orderId) => ask("orders/findings/review", { orderId: id, finding, evidenceRef });
    const finding = async () => (await ask("orders/copies", { orderId })).body.finding;
    // As long as the deletion goes on, leftovers are no finding.
    expect(await finding()).toBeNull();
    expect(await review(1)).toEqual({ status: 409, body: { error: "no_finding" } });
    const found = (seq: number) => turnedUpAgain(t, orderId, seq);
    await found(1);
    expect(await finding()).toEqual({ id: 1, foundAt: expect.any(String), reviewed: false });
    await found(2);
    // They saw the first one and not this one.
    expect(await review(1)).toEqual({ status: 409, body: { error: "no_finding" } });
    expect(await review(2)).toEqual({ status: 200, body: { result: "reviewed" } });
    expect(await review(2, "ticket-2")).toEqual({ status: 200, body: { result: "already" } });
    expect(await finding()).toMatchObject({ id: 2, reviewed: true });
    const audit = await q("select actor_id from audit_log where target_id = $1 and action = 'orders.finding_review'", orderId);
    expect(audit).toHaveLength(1);
    expect(await q("select finding, reviewed_by, evidence_ref from deletion_reviews where order_id = $1", orderId)).toEqual([
      { finding: 2, reviewed_by: audit[0].actor_id, evidence_ref: "ticket-1" },
    ]);
    await found(3);
    expect(await finding()).toMatchObject({ id: 3, reviewed: false });
    await q("set session_replication_role = replica");
    try {
      await q("update deletion_receipt_revisions set horizon_satisfied = true, internal_prefix_empty_verified_at = now() where order_id = $1", orderId);
    } finally {
      await q("set session_replication_role = origin");
    }
    expect(await finding()).toBeNull();
    expect((await review(3)).status).toBe(409);
    expect((await review(3, "ticket-1", "ord_unknown")).status).toBe(404);
    expect((await review(3, "a@example.test")).status).toBe(400);
    expect((await review(0)).status).toBe(400);
  });

  it("knows no other orders and takes no other input", async () => {
    expect((await remove({ orderId: "ord_unknown" })).status).toBe(404);
    const orderId = await seedOrder(t.sql);
    for (const body of [{}, { orderId, confirm: true }, { orderId, confirm: "yes" }, { orderId, now: true }]) expect((await remove(body)).status).toBe(400);
    expect(await stateOf(orderId)).toBe("ACTIVE");
  });

  it("starts nothing when the audit entry cannot be written", async () => {
    const orderId = await seedOrder(t.sql);
    const { body: { confirm } } = await remove({ orderId });
    await q("alter table audit_log add constraint no_more check (false) not valid");
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await remove({ orderId, confirm })).status).toBe(500);
    } finally {
      vi.restoreAllMocks();
      await q("alter table audit_log drop constraint no_more");
    }
    expect(await stateOf(orderId)).toBe("ACTIVE");
  });

  it("counts every print link as a copy outside, and no playback link", async () => {
    const orderId = await seedOrder(t.sql, { lines: 1 });
    await pay(t.sql, orderId);
    const link = { orderId, filename: "card.png" };
    const copies = () => q("select copy_id, kind, confirmed_at from external_copies where order_id = $1", orderId);
    expect((await ask("media-links/playback", link)).body).not.toHaveProperty("copyId");
    expect(await copies()).toEqual([]);
    const { status, body } = await ask("media-links/print", link);
    expect(status).toBe(200);
    expect(await copies()).toEqual([{ copy_id: body.copyId, kind: "downloaded_print_composite", confirmed_at: null }]);
  });
});
