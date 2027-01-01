import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createPlaneCAuth, type Guard, type Handler } from "../../src/auth/index.js";
import { createPlaneCHandler } from "../../src/server/app.js";
import { serverConfigFromEnv, type ServerConfig } from "../../src/server/config.js";
import { createPlaneCServer } from "../../src/server/index.js";
import { FakeStripeApi, systemClock } from "../../src/stripe/index.js";
import { ORIGIN, RP_ID } from "../auth/support.js";
import { PostgresExceptionQueue, PostgresQaDecisionStore } from "../../src/db/index.js";
import type { PlaneCDatabase } from "../../src/db/client.js";
import { qaDecisionId, type QaDecisionRecord } from "../../src/qa/types.js";
import { insert, seedPrintable, sha256, type Client } from "../db/fixtures.js";
import { waiting } from "../qa/queue-cases.js";
import { openAsApp } from "../db/stripe-store.js";
import type { TestDatabase } from "../db/support.js";
import { signatureHeader } from "../stripe/support.js";

export const SHOP = "https://raptcards.com";

export const environment = () => ({
  DATABASE_URL: "postgres://postgres@127.0.0.1:5432/postgres",
  EMAIL_HMAC_KEY: randomBytes(32).toString("base64"),
  BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), BETTER_AUTH_URL: ORIGIN,
  PASSKEY_RP_ID: RP_ID, PASSKEY_RP_NAME: "Test console",
  STRIPE_API_KEY: `sk_test_${randomBytes(16).toString("hex")}`, STRIPE_LIVEMODE: "false",
  STRIPE_WEBHOOK_SECRET: `whsec_${randomBytes(32).toString("hex")}`,
  STRIPE_SHIPPING_COUNTRIES: "US", STOREFRONT_ORIGINS: SHOP,
  RESEND_WEBHOOK_SECRET: `whsec_${randomBytes(32).toString("base64")}`,
  CLOUDFLARE_ACCOUNT_ID: "local", R2_BUCKET_MEDIA: "test-media",
  R2_ACCESS_KEY_ID: randomBytes(16).toString("hex"), R2_SECRET_ACCESS_KEY: randomBytes(32).toString("hex"),
  PRINT_ASSET_ALLOWED_HOSTS: "local.r2.cloudflarestorage.com/test-media/orders/",
});

export function signedStripe(config: ServerConfig, event: unknown) {
  const body = JSON.stringify(event, null, 2);
  const signature = signatureHeader(body, config.webhook.signingSecret, Math.floor(Date.now() / 1000));
  return { method: "POST", body, headers: { "stripe-signature": signature } };
}

export function signedBounce(config: ServerConfig, to: string, providerId: string = randomUUID()) {
  const body = JSON.stringify({
    type: "email.bounced", data: { email_id: providerId, to: [to], bounce: { type: "Permanent" } },
  }, null, 2);
  const id = randomUUID();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const key = Buffer.from(config.resendSecret.slice(6), "base64");
  const signature = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
  return { method: "POST", body, headers: {
    "svix-id": id, "svix-timestamp": timestamp, "svix-signature": `v1,${signature}`,
  } };
}

export const post = (body: unknown) => ({
  method: "POST", body: JSON.stringify(body), headers: { origin: ORIGIN, "content-type": "application/json" },
});

/** A request as the shop's page sends it. */
export const shop = (body: unknown, key?: string, origin: string = SHOP) => ({
  method: "POST", body: JSON.stringify(body),
  headers: { origin, "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) },
});

export async function openServer(t: TestDatabase, settings: Record<string, string> = {}) {
  const config = serverConfigFromEnv({ ...environment(), ...settings });
  const queries = { main: 0, restricting: 0 };
  const database = openAsApp(t, { ...config.pool, onQuery: () => queries.main++ });
  const restricting = openAsApp(t, { ...config.restrictingPool, onQuery: () => queries.restricting++ });
  const auth = createPlaneCAuth(database, config.auth, { clientAddress: config.clientAddress });
  const stripe = new FakeStripeApi(systemClock);
  const deps = { config, database, restricting, auth, stripe };
  let handle = createPlaneCHandler(deps);
  const server = createPlaneCServer((req) => handle(req), config.auth.origin);
  const close = async () => {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await Promise.all([database.close(), restricting.close()]);
  };
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No loopback port");
    const base = `http://127.0.0.1:${address.port}`;
    const send = (path: string, init?: RequestInit) => fetch(base + path, { ...init, redirect: "error" });
    const browser: Handler = async (req) => {
      const url = new URL(req.url);
      return send(url.pathname + url.search, {
        method: req.method, headers: req.headers, body: req.body ? await req.arrayBuffer() : undefined,
      });
    };
    const withGuard = (guard: Guard) => {
      handle = createPlaneCHandler({ ...deps, auth: { ...auth, guard } });
      return browser;
    };
    return { base, deps, queries, send, browser, withGuard, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** A paid order whose one card waits for a person to look at its artwork. */
export async function seedReview(sql: Client, database: PlaneCDatabase, over: Partial<QaDecisionRecord> = {}) {
  const { job: { orderId, items: [item] }, hold } = await seedPrintable(sql);
  const { copyId, artworkSha256 } = item!;
  await sql.query("update orders set status = 'generating' where id = $1", [orderId]);
  const draw = async (revision: number, assetSha256: string) => {
    await insert(sql, "print_artworks", {
      copy_id: copyId, revision, order_id: orderId, order_generation: 1, content_sha256: assetSha256, placement: "{}", recipe: sha256("recipe"),
    });
    const key = { orderId, orderGeneration: 1, assetSha256 };
    const decision = await new PostgresQaDecisionStore(database).insertIfAbsent(waiting(1, { ...key, decisionId: qaDecisionId(key), ...over }));
    return (await new PostgresExceptionQueue(database).enqueue(decision)).exceptionId;
  };
  return { id: await draw(1, artworkSha256), orderId, copyId, sha256: artworkSha256, draw, hold };
}
