import { randomBytes, randomUUID } from "node:crypto";
import { PNG } from "pngjs";
import { decodeQR } from "qr/decode.js";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { CardGrant } from "../../src/cards/ledger.js";
import { createCardKeys } from "../../src/cards/keys.js";
import { type ArtworkReview, PostgresDeletionStore } from "../../src/db/index.js";
import { IDENTITY_ROOT, type KnownBucket } from "../../src/deletion/bucket-identity.js";
import { DEFAULT_DELETION_HORIZON_LIMITS, effectiveHorizonMs, InMemoryMediaBucket } from "../../src/deletion/fence.js";
import { MEDIA_LINK_MAX_SECONDS, MEDIA_LINK_MIN_SECONDS, mediaLinkScope, MediaLinkSigner, type MediaLinkUse } from "../../src/edge/media-links.js";
import { R2_REGION } from "../../src/edge/r2.js";
import { presignUrl, sha256Hex } from "../../src/edge/sigv4.js";
import { bindMediaBucket } from "../../src/operator/bind-media-bucket.js";
import type { PrintOrder, PrintProgress, PrintVendorPort } from "../../src/print/vendor.js";
import { createWorkerJobs } from "../../src/worker/jobs.js";
import { JobFailure } from "../../src/worker/runner.js";
import { bootstrap, Browser } from "../auth/support.js";
import { TestLedger } from "../db/deletion-fixture.js";
import { insert, seedSku, sha256, uid } from "../db/fixtures.js";
import { describeWithDatabase } from "../db/support.js";
import { SKU, SMALL } from "../qa/gate.js";
import { mosaic } from "../qa/images.js";
import { openServer, post, signedStripe } from "../server/support.js";
import { stripeEvent } from "../stripe/support.js";
import { openShop, type ShopClient } from "./storefront.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const LINK_BASE = "https://raptcards.com/c";
const CART = [{ productId: "snow-globe", quantity: 2 }, { productId: "teddy-bear", quantity: 1 }];
const CARDS = 3;
const BUYER = {
  email: "jamie.whole.order@example.test", name: "Jamie Wholeorder",
  shipTo: { name: "Jamie Wholeorder", line1: "77 Nowhere Lane", line2: null, city: "Los Angeles", state: "CA", postalCode: "90001", country: "US" },
};
const PARCEL = { id: "shp_1", carrier: "USPS", trackingNumber: "TEST0001", trackingUrl: "https://tools.usps.com/go/TEST0001" };

if (process.env["WHOLE_ORDER"] === "required" && !process.env["DATABASE_URL"]) throw new Error("DATABASE_URL has to name a local Postgres");

/** Takes one order for a key, and looks at each card as a phone would: by the link that it was given. */
class LocalPrinter implements PrintVendorPort {
  readonly version = "local-1";
  readonly orders = new Map<string, { order: PrintOrder; vendorOrderId: string }>();
  /** The hash of the link on each card. The link itself is a secret, and a failed test would print it. */
  readonly printed: { copyId: string; link: string }[] = [];
  progress: PrintProgress = { stage: "in_production", attention: null, parcels: [] };
  constructor(private readonly download: (url: string) => Promise<Uint8Array>) {}

  async submit(order: PrintOrder) {
    for (const item of order.items) {
      const png = await this.download(item.artworkUrl);
      expect(sha256Hex(png)).toBe(item.artworkSha256);
      const { width, height, data } = PNG.sync.read(Buffer.from(png));
      this.printed.push({ copyId: item.copyId, link: sha256Hex(decodeQR({ width, height, data })) });
    }
    const made = this.orders.get(order.idempotencyKey) ?? { order, vendorOrderId: uid("vendor") };
    this.orders.set(order.idempotencyKey, made);
    return { vendorOrderId: made.vendorOrderId, canceled: false };
  }
  async lookup(reference: string) {
    const found = [...this.orders.values()].find(({ order }) => order.reference === reference);
    return found ? { vendorOrderId: found.vendorOrderId, canceled: false } : null;
  }
  async cancel() { return "refused" as const; }
  async follow() { return this.progress; }
}

/**
 * Everything of ours runs as it does in production: the server, the worker with all its jobs, and the database. Stripe,
 * Resend, the printer, the bucket and the ledger are stand-ins in this process, so this says nothing about them.
 */
describeWithDatabase("a whole order, from the shop to its deletion", (t) => {
  let http: Awaited<ReturnType<typeof openServer>>;
  let shop: ShopClient;
  const strangers: string[] = [];
  const answers = new Set<string>();
  const mails: { to: string; subject: string; text: string }[] = [];
  const skipped: string[] = [];

  beforeAll(async () => {
    http = await openServer(t);
    const opened = await openShop(http.base, (answer) => answers.add(answer));
    shop = opened.client;
    process.stderr.write(`The shop is ${opened.source}\n`);
  });
  afterAll(async () => { await http?.close(); });
  beforeEach(() => {
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", (async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith(`${http.base}/`)) return real(input, init);
      if (url !== "https://api.resend.com/emails") {
        strangers.push(new URL(url).host);
        throw new TypeError("Nothing may leave this machine");
      }
      const { to, subject, text } = JSON.parse(String(init!.body));
      mails.push({ to: [to].flat().join(), subject, text });
      return Response.json({ id: randomUUID() });
    }) as typeof fetch);
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  const rows = async (text: string, ...values: unknown[]) => (await t.sql.query(text, values)).rows;

  /** As if this much time had gone by: everything that the database remembers becomes older, and nothing else changes. */
  async function pass(ms: number, why: string) {
    skipped.push(`${Math.ceil(ms / MINUTE)} minutes: ${why}`);
    const columns = await rows(`select c.table_name as "table", array_agg(c.column_name::text) as names
      from information_schema.columns c join information_schema.tables using (table_schema, table_name)
      where table_schema = 'public' and table_type = 'BASE TABLE' and c.data_type = 'timestamp with time zone' and c.is_generated = 'NEVER' group by 1`);
    await rows("begin");
    await rows("set local session_replication_role = replica");
    for (const { table, names } of columns) {
      await rows(`update "${table}" set ${(names as string[]).map((name) => `"${name}" = "${name}" - interval '${ms} milliseconds'`).join(", ")}`);
    }
    await rows("commit");
  }

  it("is bought, paid, made, printed, shipped, refunded, deleted and forgotten", async () => {
    const { deps, send } = http;
    const { config, stripe } = deps;

    // What there is before the first buyer: two products with their cards, an owner, and a bucket of our own.
    const editions = new Map<string, string>();
    for (const { productId } of CART) {
      const { editionId } = await seedSku(t.sql, { sku: productId });
      editions.set(productId, editionId);
      await insert(t.sql, "edition_pointers", {
        edition_id: editionId, design_id: productId, bundle_sha256: sha256(editionId), bundle_url: "https://cdn.example.test/art", min_shell_version: "1.0.0",
      });
    }
    const owner = new Browser(http.browser);
    expect((await owner.enroll(await bootstrap(t))).status).toBe(200);
    const signIn = async () => expect((await owner.signIn()).status).toBe(200);
    const staff = async (path: string, body: unknown) => {
      const answer = await send(`/api/staff/${path}`, { ...post(body), headers: owner.request("POST", "/session").headers });
      expect(answer.status, path).toBe(200);
      return answer.json();
    };
    const media = new InMemoryMediaBucket();
    const bodies = new Map<string, Uint8Array>();
    const bucket: KnownBucket = {
      media, sha256: sha256("the local bucket"),
      files: {
        async get(key) {
          const found = await media.headObject(key);
          return found && { body: bodies.get(key)!, etag: found.etag };
        },
        async put(key, body, { condition }) {
          if (condition && "ifNoneMatch" in condition && await media.headObject(key)) return { ok: false, reason: "precondition_failed" };
          bodies.set(key, body);
          return { ok: true, etag: (await media.putObject(key, Buffer.from(body).toString("latin1"))).etag };
        },
      },
    };
    expect(await bindMediaBucket(t.sql, bucket)).toBe("bound");
    const filesLeft = async () => (await media.keys()).filter((key) => !key.startsWith(IDENTITY_ROOT));

    /** As the bucket does it: only for a link that our key signed for this very file, and that is not over. */
    const download = async (link: string, use: MediaLinkUse) => {
      const url = new URL(link);
      const path = decodeURIComponent(url.pathname);
      expect(`${url.host}${path}`.startsWith(mediaLinkScope(config.media)), "a link to the finished files").toBe(true);
      const seconds = Number(url.searchParams.get("X-Amz-Expires"));
      const [, day, time] = /^(\d{8})T(\d{6})Z$/.exec(url.searchParams.get("X-Amz-Date") ?? "")!;
      const signedAt = Date.parse(`${day!.replace(/(....)(..)(..)/, "$1-$2-$3")}T${time!.replace(/(..)(..)(..)/, "$1:$2:$3")}Z`);
      const signed = presignUrl({ method: "GET", path, headers: { host: url.host } }, { credentials: config.media.credentials, region: R2_REGION, timestampMs: signedAt }, seconds);
      // Not `toBe(signed)`, which would print a link that works.
      expect(link === signed, "the signature").toBe(true);
      expect(seconds).toBeGreaterThanOrEqual(MEDIA_LINK_MIN_SECONDS[use]);
      expect(seconds).toBeLessThanOrEqual(MEDIA_LINK_MAX_SECONDS[use]);
      expect(signedAt).toBeLessThanOrEqual(Date.now());
      expect(signedAt + seconds * 1000).toBeGreaterThan(Date.now());
      return (await bucket.files.get(path.slice(config.media.bucket.length + 2)))!.body;
    };
    const printer = new LocalPrinter((url) => download(url, "print"));
    const keys = createCardKeys(randomBytes(32));
    const granted: CardGrant[] = [];
    const withdrawn: { copyId: string; round: number }[] = [];
    const ledger = new TestLedger();
    const fronts = { ...SMALL, products: Object.fromEntries(CART.map(({ productId }) => [productId, SMALL.products[SKU]!])) };
    const jobs = createWorkerJobs({
      database: deps.database, restricting: deps.restricting, stripe,
      events: { listEvents: async () => ({ events: [], hasMore: false }) },
      config: { callTimeoutMs: 5_000, emailHmacKey: config.emailHmacKey, livemode: false, sessionIdleMinutes: config.auth.sessionIdleMinutes },
      cards: {
        keys,
        ledger: { record: async (grant) => void granted.push(grant) },
        withdrawals: async (copyId, round) => {
          withdrawn.push({ copyId, round });
          return { ledgerSeq: withdrawn.length, headHash: sha256(`${copyId}/${round}`) };
        },
        print: {
          artwork: {
            version: "local-1",
            front: async () => ({ image: mosaic(290, 210), printArea: "front", orientation: "landscape", regions: [], codeArea: { x: 60, y: 15, side: 180 } }),
          },
          linkBase: LINK_BASE, qa: { config: fronts },
          printer: {
            vendor: printer,
            links: new MediaLinkSigner({ ...config.media, orders: new PostgresDeletionStore(deps.database, () => Promise.reject(new Error("Only reads"))) }),
          },
        },
      },
      deletions: { bucket, append: ledger.append() },
      mail: { apiKey: `re_${"a".repeat(24)}`, replyTo: "help@example.test" },
    });
    /**
     * Runs every job, in the worker's own order, again and again until it is so. What does not go on by itself fails here.
     * Returns what the jobs said.
     */
    const until = async (what: string, isSo: () => Promise<boolean> | boolean) => {
      const said: Record<string, unknown>[] = [];
      for (let round = 0; round < 6; round++) {
        for (const job of jobs) {
          const facts = await job.run(new AbortController().signal).catch((error: unknown) => {
            throw new Error(`${job.name} failed before ${what}: ${JSON.stringify(error instanceof JobFailure ? error.facts : String(error))}`);
          });
          if (facts) said.push({ [job.name]: facts });
        }
        if (await isSo()) return said;
      }
      throw new Error(`The order did not get to: ${what}. The jobs said ${JSON.stringify(said)}`);
    };
    const mailed = (subject: RegExp) => mails.filter((mail) => subject.test(mail.subject)).length;

    // Bought. Somebody who clicks twice gets the same page.
    const key = randomUUID();
    const page = await shop.createCheckout(CART, key);
    expect(await shop.createCheckout(CART, key)).toEqual(page);
    expect(stripe.sessions).toHaveLength(1);
    const isAt = async (stage: string) => {
      const order = await shop.findOrder(page.id);
      // Exactly this, so that nothing about the buyer can be in it.
      expect(order).toEqual({ stage: expect.any(String), items: CART });
      return order!.stage === stage;
    };
    expect(await isAt("pending")).toBe(true);
    expect(await shop.findOrder("cs_test_nobody")).toBeNull();

    const [{ request }] = await rows("select request from order_checkouts") as [{ request: { lines: { description: string }[] } }];
    expect(request.lines.map(({ description }) => description).sort()).toEqual(["Snow Globe", "Teddy Bear"]);

    // Paid.
    const [order] = await rows("select id, total_cents from orders");
    const [intent, charge, amount] = [uid("pi"), uid("ch"), Number(order!.total_cents)];
    const orderId: string = order!.id;
    stripe.setBuyer(page.id, BUYER);
    stripe.setCharge(intent, charge);
    const deliver = async (type: string, object: Record<string, unknown>) => {
      const event = stripeEvent(type, object, { created: Math.floor(Date.now() / 1000) });
      expect((await send("/webhooks/stripe", signedStripe(config, event))).status).toBe(200);
    };
    await deliver("checkout.session.completed", {
      object: "checkout.session", id: page.id, mode: "payment", status: "complete", payment_status: "paid",
      payment_intent: intent, amount_total: amount, currency: "usd", metadata: { order_id: orderId },
    });
    expect(await isAt("pending")).toBe(true); // stored, and not yet worked on
    await signIn();
    const waiting = async (): Promise<ArtworkReview[]> => (await staff("artwork/reviews", { orderId })).reviews;
    await until("paid, with its artwork drawn", async () => await isAt("paid") && (await waiting()).length === CARDS);

    // The ledger knows every card, and its batch before it. `cards` is worked out here, from the catalog and the key.
    const cards = (await rows(`select c.copy_id, c.batch_id, i.sku, b.quantity from card_entitlements c join order_items i on i.id = c.order_item_id
      join card_batches b on b.id = c.batch_id where c.order_id = $1 order by c.batch_id, c.copy_id`, orderId)).map((row) => {
      const [copyId, sku, editionId] = [row.copy_id as string, row.sku as string, editions.get(row.sku)!];
      const secret = keys.secretOf(copyId);
      return { copyId, sku, batchId: row.batch_id as string, size: row.quantity as number, editionId, hash: keys.hashOf(secret),
        link: sha256Hex(`${LINK_BASE}/${sku}/${editionId}#v1.${keys.keyId}.${secret}`) };
    });
    expect(cards.map(({ sku }) => sku).sort()).toEqual(["snow-globe", "snow-globe", "teddy-bear"]);
    const wanted = cards.flatMap(({ copyId, batchId, size, editionId, hash }, index): CardGrant[] => [
      ...(cards[index - 1]?.batchId === batchId ? [] : [{ opId: `card-batch-${batchId}`, opType: "BATCH_MINTED" as const,
        payload: { batch_id: batchId, edition_id: editionId, key_id: keys.keyId, size } }]),
      { opId: `card-copy-${copyId}`, opType: "CREDENTIAL_MAPPED",
        payload: { credential_hash: hash, copy_id: copyId, order_id: orderId, edition_id: editionId, batch_id: batchId } },
    ]);
    expect(wanted).toHaveLength(CARDS + CART.length);
    expect(granted).toEqual(wanted);
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: BUYER.email, text: expect.stringContaining(orderId) });

    // A person opens the file of every card and approves it.
    expect(printer.orders.size).toBe(0);
    for (const { id, filename } of await waiting()) {
      const { link } = await staff("artwork/reviews/claim", { id });
      expect(`${sha256Hex(await download(link.url, "playback"))}.png`).toBe(filename);
      expect(await staff("artwork/reviews/resolve", { id, resolution: "approve" })).toEqual({ result: "resolved" });
    }
    expect(await waiting()).toEqual([]);

    // Printed: every card has its own code, and the code is a link to that card.
    await until("printing", () => isAt("printing"));
    expect(printer.orders.size).toBe(1);
    const sent = [...printer.orders.values()][0]!.order;
    expect(sent.recipient).toMatchObject({ name: BUYER.shipTo.name, line1: BUYER.shipTo.line1, countryCode: "US" });
    const byCopy = <T extends { copyId: string }>(list: readonly T[]) => [...list].sort((a, b) => (a.copyId < b.copyId ? -1 : 1));
    expect(byCopy(sent.items.map(({ copyId, sku }) => ({ copyId, sku })))).toEqual(byCopy(cards.map(({ copyId, sku }) => ({ copyId, sku }))));
    expect(byCopy(printer.printed)).toEqual(byCopy(cards.map(({ copyId, link }) => ({ copyId, link }))));
    expect(new Set(printer.printed.map(({ link }) => link)).size).toBe(CARDS);

    // Shipped.
    await pass(61 * MINUTE, "the printer is not asked in the first hour");
    printer.progress = { stage: "shipped", attention: null, parcels: [PARCEL] };
    await until("shipped", async () => await isAt("shipped") && mails.length === 2);
    expect(mails[1]).toMatchObject({ to: BUYER.email, text: expect.stringContaining(PARCEL.trackingUrl) });

    // Refunded: the cards are off at once, also in the ledger. The order is over a day later.
    const mayPlay = async () => (await rows("select rapt_orders_may_play_or_print($1) as yes", orderId))[0]!.yes;
    expect(await mayPlay()).toBe(true);
    await deliver("charge.refunded", {
      object: "charge", id: charge, payment_intent: intent, amount, amount_refunded: amount, refunded: true, currency: "usd",
    });
    expect(await mayPlay()).toBe(false); // before the worker knows of it
    await deliver("refund.created", { object: "refund", id: uid("re"), charge, payment_intent: intent, amount, currency: "usd", status: "succeeded" });
    const all = byCopy(cards.map(({ copyId }) => ({ copyId, round: 1 })));
    await until("the cards withdrawn", () => withdrawn.length === CARDS);
    expect(byCopy(withdrawn)).toEqual(all);
    expect(await isAt("shipped")).toBe(true);
    await pass(25 * HOUR, "a refund has to stand for a day");
    await until("refunded", async () => await isAt("refunded") && mails.length === 3);
    expect(mailed(/refund/i)).toBe(1);

    // Deleted, because the owner says so and never by itself.
    expect(await filesLeft()).toHaveLength(CARDS);
    await signIn();
    const preview = await staff("orders/delete", { orderId });
    expect(preview).toMatchObject({ result: "preview" });
    expect(await staff("orders/delete", { orderId, confirm: preview.confirm })).toMatchObject({ result: "started" });
    await until("the files removed", async () => (await filesLeft()).length === 0 && mailed(/^Media deletion started/) === 1);
    expect(ledger.generationsOf(orderId)).toEqual([[2], [2]]);
    await pass(effectiveHorizonMs(DEFAULT_DELETION_HORIZON_LIMITS, config.maxGrantHorizonMs), "every link and upload has to be over");
    await until("deleted, as far as we know", () => mailed(/^Deletion receipt .*provisional/) === 1);

    // The printer had the files and the address, so somebody has to ask there.
    await signIn();
    const outside: { copies: { copyId: string; confirmedAt: unknown }[] } = await staff("orders/copies", { orderId });
    // One print job went out. That the files were looked at is no copy.
    const copy = { copyId: sent.reference, kind: "print_vendor" };
    expect(outside).toMatchObject({ state: "DELETED", receipt: "PROVISIONAL", copies: [{ ...copy, confirmedAt: null }] });
    for (const { copyId } of outside.copies) await staff("orders/copies/confirm", { orderId, copyId, evidenceRef: "ticket-1" });
    await until("the final receipt", () => mailed(/^Deletion receipt /) === 2);
    expect(mails.at(-1)!.subject).not.toContain("provisional");
    expect(await staff("orders/copies", { orderId })).toMatchObject({ state: "DELETED", receipt: "FINAL", finding: null, copies: [{ ...copy, confirmedAt: expect.any(String) }] });
    expect(await isAt("refunded")).toBe(true);

    // Forgotten: nothing in any table names the buyer.
    const [{ customer_id: customerId }] = await rows("select customer_id from orders where id = $1", orderId) as [{ customer_id: string }];
    await staff("orders/erase", { customerId });
    const tables = await rows("select table_name as name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'");
    for (const { name } of tables) {
      for (const trace of [BUYER.email, BUYER.name, BUYER.shipTo.line1, BUYER.shipTo.city, PARCEL.trackingNumber]) {
        expect(await rows(`select 1 from "${name}" x where strpos(lower(x::text), lower($1)) > 0`, trace), `${trace} in ${name}`).toEqual([]);
      }
    }
    const said = await until("quiet", () => true);
    expect(said.filter((facts) => Object.values(facts).some((one) => (one as { alert?: unknown }).alert))).toEqual([]);
    expect(byCopy(withdrawn)).toEqual(all);
    expect(granted).toHaveLength(wanted.length);
    expect(mails).toHaveLength(6);
    expect(new Set(mails.map(({ to }) => to))).toEqual(new Set([BUYER.email]));
    expect(await filesLeft()).toEqual([]);
    expect(strangers).toEqual([]);
    // As the server sent them. The shop's client may drop what it does not know.
    expect([...answers].sort()).toEqual([
      "/checkout-sessions 200 {id:string,url:string}", '/order-status 200 {items:[{productId:string,quantity:number}],stage:string}', "/order-status 404 {error:string}",
    ]);
    process.stderr.write(`Time that was skipped:\n${skipped.map((one) => `  ${one}\n`).join("")}`);
  }, 120_000);
});
