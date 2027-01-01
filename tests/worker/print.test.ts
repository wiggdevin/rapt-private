import { PNG } from "pngjs";
import { decodeQR } from "qr/decode.js";
import { beforeAll, beforeEach, expect, it } from "vitest";
import type { CardArtworkPort, CardFront } from "../../src/cards/artwork.js";
import { createCardKeys } from "../../src/cards/keys.js";
import { PostgresArtworkStore, PostgresCardStore, PostgresDeletionStore, PostgresExceptionQueue } from "../../src/db/index.js";
import { EdgeStoreError, type EdgeObjectStore, type EdgePutOptions } from "../../src/edge/r2.js";
import { QA_DEFAULT_CONFIG, type QaConfig } from "../../src/qa/config.js";
import type { QaResolution } from "../../src/qa/ports.js";
import { QaGateService } from "../../src/qa/service.js";
import { cardJobs } from "../../src/worker/cards.js";
import { describeError } from "../../src/worker/jobs.js";
import type { PrintOrder, PrintVendorPort } from "../../src/print/vendor.js";
import type { PrintWork } from "../../src/worker/print.js";
import { JobFailure, type Job } from "../../src/worker/runner.js";
import { insert, lineRow, pay, recipientRow, seedOrder, seedSku, sha256, startDeletion, uid } from "../db/fixtures.js";
import { describeWithDatabase } from "../db/support.js";
import { SKU, SMALL } from "../qa/gate.js";
import { mosaic, sha256 as hashOf } from "../qa/images.js";

const QUIET = new AbortController().signal;
const keys = createCardKeys(Buffer.alloc(32, 7));
const BASE = "https://cards.example.test/c";
const OTHER_SKU = "TEST-OTHER-CARD";
const CONFIG: QaConfig = { ...SMALL, products: { ...SMALL.products, [OTHER_SKU]: SMALL.products[SKU]! } };
const CODE = { x: 60, y: 15, side: 180 };
const FRONT: CardFront = { image: mosaic(290, 210), printArea: "front", orientation: "landscape", regions: [], codeArea: CODE };

/** Creates only, as the private bucket is used. `after` runs when a file is stored and before the caller hears of it. */
class Files implements EdgeObjectStore {
  readonly stored = new Map<string, Uint8Array>();
  before: (key: string) => Promise<unknown> | void = () => undefined;
  after: (key: string) => Promise<unknown> | void = () => undefined;
  async get(key: string) {
    const body = this.stored.get(key);
    return body ? { body, etag: '"1"' } : null;
  }
  async put(key: string, body: Uint8Array, options: EdgePutOptions) {
    expect(options).toEqual({ contentType: "image/png", cacheControl: "private, no-store", condition: { ifNoneMatch: "*" } });
    await this.before(key);
    if (this.stored.has(key)) return { ok: false as const, reason: "precondition_failed" as const };
    this.stored.set(key, body);
    await this.after(key);
    return { ok: true as const, etag: '"1"' };
  }
}

describeWithDatabase("artwork and print jobs of paid orders", (t) => {
  let files: Files;
  let asked: string[];
  const q = async (text: string, ...values: unknown[]) => (await t.sql.query(text, values)).rows;
  const editions = new Map<string, string>();

  beforeAll(async () => {
    for (const [sku, vendor] of [[SKU, "prodigi"], [OTHER_SKU, "cardly"]] as const) {
      const { editionId } = await seedSku(t.sql, { sku, vendor });
      editions.set(sku, editionId);
      await insert(t.sql, "edition_pointers", {
        edition_id: editionId, design_id: uid("design"), bundle_sha256: sha256(editionId), bundle_url: "https://cdn.example.test/bundle", min_shell_version: "1.0.0",
      });
    }
  });
  beforeEach(async () => {
    files = new Files();
    asked = [];
    // What an earlier test left behind is not this one's work.
    await q("update orders set status = 'canceled' where status in ('paid', 'generating')");
  });

  const source = (version = "fronts-1", front: CardArtworkPort["front"] = async () => FRONT): CardArtworkPort =>
    ({ version, front: async (product, options) => { asked.push(product.sku); return front(product, options); } });
  const work = (over: Partial<PrintWork> = {}): PrintWork => ({ artwork: source(), files, linkBase: BASE, qa: { config: CONFIG }, ...over });
  const jobs = (print?: PrintWork, withKeys = keys) => cardJobs(
    { database: t.database, store: new PostgresCardStore(t.database, Buffer.alloc(32, 1)), emailHmacKey: Buffer.alloc(32, 1) },
    { keys: withKeys, ledger: { record: async () => {} }, ...(print && { print }) }, { forMs: 60_000, callTimeoutMs: 200 }, describeError,
  );
  const job = (name: string, print = work(), withKeys = keys) => jobs(print, withKeys).find((one) => one.name === name) as Job;
  const print = (over: Partial<PrintWork> = {}, signal = QUIET) => job("cards-print", work(over)).run(signal);
  const failure = async (running: Promise<unknown>) => {
    const error = await running.then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(JobFailure);
    return ((error as JobFailure).facts["failed"] as unknown[])[0];
  };

  async function order(lines: Record<string, number> = { [SKU]: 1 }, line: Record<string, unknown> = {}) {
    const id = await seedOrder(t.sql);
    for (const [index, [sku, quantity]] of Object.entries(lines).entries()) {
      await insert(t.sql, "order_items", await lineRow(t.sql, id, { line_number: index + 1, quantity, sku, edition_id: editions.get(sku), ...line }));
    }
    await insert(t.sql, "order_recipients", recipientRow(id));
    const payment = await pay(t.sql, id);
    await job("cards-make").run(QUIET);
    await job("cards-switch-on").run(QUIET);
    return { id, ...payment };
  }
  const force = (text: string) => q(`set session_replication_role = replica; ${text}; set session_replication_role = origin`);
  const artworksOf = (id: string) => q("select * from print_artworks where order_id = $1 order by copy_id, revision", id);
  const anHourLater = (id: string) => q(`set session_replication_role = replica;
    update print_artworks set created_at = created_at - interval '61 minutes' where order_id = '${id}';
    set session_replication_role = origin`);
  const cardsOf = (id: string) => q("select * from card_entitlements where order_id = $1 order by copy_id", id);
  const jobsOf = (id: string) => q("select * from print_jobs where order_id = $1 order by vendor", id);
  const itemsOf = (id: string) => q("select copy_id, artwork_sha256 from print_job_items where order_id = $1 order by copy_id", id);
  /** Those that still hold a deletion back. */
  const promotionsOf = (id: string) => q("select final_key from media_promotions where order_id = $1 and released_at is null", id);
  const waiting = async () => (await new PostgresCardStore(t.database, Buffer.alloc(32, 1)).waiting(0, 50)).orders;
  async function decide(id: string, resolution: QaResolution) {
    const queue = new PostgresExceptionQueue(t.database);
    const open = await queue.list({ orderId: id });
    for (const { exceptionId } of open) {
      await queue.claim(exceptionId, "rev-1");
      await queue.resolve(exceptionId, "rev-1", resolution);
    }
    return open.length;
  }

  /** An order with a line of each size, and approved artwork for every card. */
  async function approved(quantities: number[]) {
    // Drawing and checking them all takes too long for a test, so the rows are copied from one real card.
    const cards = quantities.reduce((sum, quantity) => sum + quantity, 0);
    const model = await order();
    await print();
    const id = await seedOrder(t.sql);
    for (const [index, quantity] of quantities.entries()) {
      const { sku, editionId } = await seedSku(t.sql);
      await insert(t.sql, "edition_pointers", {
        edition_id: editionId, design_id: uid("design"), bundle_sha256: sha256(editionId), bundle_url: "https://cdn.example.test/bundle", min_shell_version: "1.0.0",
      });
      await insert(t.sql, "order_items", await lineRow(t.sql, id, { line_number: index + 1, quantity, sku, edition_id: editionId }));
    }
    await insert(t.sql, "order_recipients", recipientRow(id));
    await pay(t.sql, id);
    expect(await job("cards-make").run(QUIET)).toEqual({ orders: 1, cards });
    expect(await job("cards-switch-on").run(QUIET)).toEqual({ orders: 1, cards });
    await q(`insert into print_artworks (copy_id, revision, order_id, order_generation, content_sha256, placement, recipe)
      select c.copy_id, 1, c.order_id, 1, encode(sha256(convert_to(c.copy_id, 'UTF8')), 'hex'), a.placement, a.recipe
      from card_entitlements c, print_artworks a where c.order_id = $1 and a.order_id = $2`, id, model.id);
    await q(`insert into qa_decisions select (jsonb_populate_record(d, jsonb_build_object('decision_id', 'qad_' || a.content_sha256,
        'order_id', a.order_id, 'asset_sha256', a.content_sha256, 'outcome', 'auto_approve', 'reason_codes', '[]'::jsonb))).*
      from qa_decisions d, print_artworks a where d.order_id = $2 and a.order_id = $1`, id, model.id);
    return id;
  }

  it("draws each card with its own link, has it approved by a person, and queues the order once", async () => {
    const { id } = await order({ [SKU]: 3 });
    expect(await print()).toEqual({ orders: 1, cards: 3 });
    expect(asked).toEqual([SKU]); // one front for all cards of a design
    const [cards, artworks] = [await cardsOf(id), await artworksOf(id)];
    const [{ design_id }] = await q("select design_id from edition_pointers where edition_id = $1", editions.get(SKU));
    expect(artworks.map((a) => [a.copy_id, a.revision])).toEqual(cards.map((c) => [c.copy_id, 1]));
    for (const { copy_id, content_sha256 } of artworks) {
      const png = files.stored.get(`orders/${id}/${content_sha256}.png`)!;
      expect(hashOf(png)).toBe(content_sha256);
      const { width, height, data } = PNG.sync.read(Buffer.from(png));
      const secret = keys.secretOf(copy_id);
      expect(decodeQR({ width, height, data })).toBe(`${BASE}/${design_id}/${editions.get(SKU)}#v1.${keys.keyId}.${secret}`);
      for (const table of ["print_artworks", "qa_decisions", "qa_exceptions", "media_promotions"]) {
        expect(await q(`select 1 from ${table} x where strpos(x::text, $1) > 0`, secret)).toEqual([]);
      }
    }
    expect(files.stored.size).toBe(3);

    // Nothing more happens until a person has looked at all of them.
    expect(await print()).toBeNull();
    expect(await waiting()).toEqual([{ orderId: id, reason: "artwork_in_review" }]);
    expect(await decide(id, "approve")).toBe(3);
    expect(await waiting()).toEqual([{ orderId: id, reason: "not_queued" }]);
    expect(await jobsOf(id)).toEqual([]);
    expect(await print()).toEqual({ orders: 1, cards: 3 });
    expect(await jobsOf(id)).toMatchObject([{ vendor: "prodigi", status: "queued", fulfillment_mode: "ship_to_buyer_blank_envelope" }]);
    expect(await itemsOf(id)).toEqual(artworks.map(({ copy_id, content_sha256 }) => ({ copy_id, artwork_sha256: content_sha256 })));
    expect(await waiting()).toEqual([]);
    expect(await print()).toBeNull();
    expect(await jobsOf(id)).toHaveLength(1);
  });

  it("gets a full-size file to the printer with the settings that ship", async () => {
    const { id } = await order();
    const front: CardFront = { ...FRONT, image: mosaic(2175, 1575), codeArea: { x: 1400, y: 900, side: 500 } };
    const shipped = { qa: undefined, artwork: source("fronts-1", async () => front) } as unknown as Partial<PrintWork>;
    expect(await print(shipped)).toEqual({ orders: 1, cards: 1 });
    const [decision] = await q("select outcome, config_version, reason_codes, measurements->'qr' as qr from qa_decisions where order_id = $1", id);
    expect(decision).toMatchObject({ outcome: "exception", config_version: expect.stringContaining(QA_DEFAULT_CONFIG.label) });
    expect(decision.qr).toMatchObject({ outcomes: ["verified"] });
    await decide(id, "approve");
    expect(await print(shipped)).toEqual({ orders: 1, cards: 1 });
    expect(await jobsOf(id)).toHaveLength(1);
  });

  it("makes one job for each printer, and none twice when a product changes its printer", async () => {
    const { id } = await order({ [SKU]: 1, [OTHER_SKU]: 2 });
    await print();
    expect(asked).toEqual([SKU, OTHER_SKU]);
    await decide(id, "approve");
    expect(await print()).toEqual({ orders: 1, cards: 3 });
    expect((await jobsOf(id)).map(({ vendor }) => vendor)).toEqual(["cardly", "prodigi"]);
    await q("update print_inventory set vendor = 'prodigi' where sku = $1", OTHER_SKU);
    try {
      expect(await print()).toBeNull();
      expect(await jobsOf(id)).toHaveLength(2);
    } finally {
      await q("update print_inventory set vendor = 'cardly' where sku = $1", OTHER_SKU);
    }
  });

  it("puts whole lines together into jobs of up to 100 cards", async () => {
    const id = await approved([60, 40, 1]);
    const store = new PostgresArtworkStore(t.database);
    expect(await store.queue(id, await store.cardsToPrint(id))).toBe(101);
    expect(await q("select j.id, j.idempotency_key, count(*)::int as cards from print_jobs j join print_job_items i on i.print_job_id = j.id where j.order_id = $1 group by j.id order by j.id", id))
      .toEqual([{ id: `print_${id}_prodigi_1`, idempotency_key: `print-${id}-prodigi-1`, cards: 100 }, { id: `print_${id}_prodigi_2`, idempotency_key: `print-${id}-prodigi-2`, cards: 1 }]);
  });

  it("sends the order to the printer, and draws the cards again if the settings change before that", async () => {
    const sent: PrintOrder[] = [];
    const vendor: PrintVendorPort = {
      version: "printer-1", lookup: async () => null, cancel: async () => "cancelled", follow: () => Promise.reject(new Error("not in this test")),
      submit: async (one) => { sent.push(one); return { vendorOrderId: uid("vendor"), canceled: false }; },
    };
    const printer = { vendor, links: { sign: async ({ filename }: { filename: string }) => ({ method: "GET" as const, url: `https://files.example.test/${filename}`, expiresAtMs: 0 }) } };
    const { id } = await order({ [SKU]: 2 });
    await print();
    await decide(id, "approve");
    await print();
    const product = CONFIG.products[SKU]!.front!;
    const changed = { qa: { config: { ...CONFIG, products: { ...CONFIG.products, [SKU]: { front: { ...product, requiredDpi: 39 } } } } }, printer };
    const submit = () => job("print-submit", work(changed)).run(QUIET);
    expect(await submit()).toBeNull();
    await force(`update print_jobs set created_at = created_at - interval '61 minutes' where order_id = '${id}'`);
    await anHourLater(id);
    expect(await submit()).toMatchObject({ returnedCount: 1 });
    expect(await print(changed)).toEqual({ orders: 1, cards: 2 });
    expect(await decide(id, "approve")).toBe(2);
    expect(await print(changed)).toEqual({ orders: 1, cards: 2 });
    expect(await submit()).toMatchObject({ submitted: [`print_${id}_prodigi_2`] });
    expect(sent).toHaveLength(1);
    const latest = (await artworksOf(id)).filter(({ revision }) => revision === 2).map(({ copy_id, content_sha256 }) => [copy_id, content_sha256]);
    expect(sent[0]!.items.map((item) => [item.copyId, item.artworkSha256])).toEqual(latest);
    expect(sent[0]!.items.every((item) => item.sku === SKU && item.artworkUrl.endsWith(`/${item.artworkSha256}.png`))).toBe(true);
    expect(await submit()).toEqual({ printing: 1 });
    expect(await q("select status from orders where id = $1", id)).toEqual([{ status: "printing" }]);
    expect(await waiting()).toEqual([]);
  });

  it("goes on after a crash between any two steps", async () => {
    const triggers: [string, string][] = [["print_artworks", "insert"], ["qa_decisions", "insert"], ["qa_exceptions", "insert"], ["print_jobs", "insert"], ["print_job_items", "insert"]];
    await q("create function test_crash() returns trigger language plpgsql as $$ begin raise exception 'crash'; end $$");
    try {
      for (const [table, event] of triggers) {
        const { id } = await order({ [SKU]: 2 });
        const late = table.startsWith("print_job");
        if (late) {
          await print();
          await decide(id, "approve");
        }
        await q(`create trigger test_crash before ${event} on ${table} for each row execute function test_crash()`);
        expect(await failure(print())).toMatchObject({ orderId: id });
        await q(`drop trigger test_crash on ${table}`);
        expect(await jobsOf(id)).toEqual([]);
        expect(await print()).toEqual({ orders: 1, cards: 2 });
        if (!late) {
          expect(await decide(id, "approve")).toBe(2);
          expect(await print()).toEqual({ orders: 1, cards: 2 });
        }
        // The same card gives the same file, so nothing was drawn twice under two names.
        expect((await artworksOf(id)).map(({ revision }) => revision)).toEqual([1, 1]);
        expect([...files.stored.keys()].filter((key) => key.startsWith(`orders/${id}/`))).toHaveLength(2);
        expect(await promotionsOf(id)).toEqual([]);
        expect(await itemsOf(id)).toHaveLength(2);
      }
    } finally {
      await q("drop function test_crash() cascade");
    }
  });

  it("names a storage failure and tries again", async () => {
    const { id } = await order();
    files.before = () => { throw new EdgeStoreError("put", 503, "SlowDown", true); };
    expect(await failure(print())).toEqual({ orderId: id, failure: "storage_put", status: 503 });
    files.before = () => undefined;
    // Written, although the answer was lost.
    files.after = () => { throw new EdgeStoreError("put", null, "timeout", true); };
    expect(await failure(print())).toEqual({ orderId: id, failure: "storage_put", status: null });
    files.after = () => undefined;
    expect(await print()).toEqual({ orders: 1, cards: 1 });
    expect(files.stored.size).toBe(1);
  });

  it("leaves refused artwork alone until the front or the settings change, and then draws only that card again", async () => {
    const { id } = await order({ [SKU]: 2 });
    await print();
    const queue = new PostgresExceptionQueue(t.database);
    const [first] = await queue.list({ orderId: id });
    await queue.claim(first!.exceptionId, "rev-1");
    await queue.resolve(first!.exceptionId, "rev-1", "reject");
    await decide(id, "approve");
    expect(await print()).toBeNull();
    expect(await waiting()).toEqual([{ orderId: id, reason: "artwork_refused" }]);

    const next = { artwork: source("fronts-2") };
    expect(await print(next)).toEqual({ orders: 1, cards: 1 });
    const artworks = await artworksOf(id);
    expect(artworks.map(({ revision }) => revision).sort()).toEqual([1, 1, 2]);
    expect(new Set(artworks.map((a) => a.content_sha256)).size).toBe(3);
    expect(await print(next)).toBeNull();
    await decide(id, "approve");
    expect(await print(next)).toEqual({ orders: 1, cards: 2 });
    expect((await itemsOf(id)).map((i) => i.artwork_sha256)).not.toContain(first!.decision.assetSha256);
  });

  it("does not draw a refused card again while it goes on with the rest of the order", async () => {
    const { id } = await order({ [SKU]: 2 });
    const stop = new AbortController();
    files.after = () => stop.abort();
    await print({}, stop.signal);
    files.after = () => undefined;
    expect(await decide(id, "reject")).toBe(1);
    expect(await print()).toEqual({ orders: 1, cards: 1 });
    expect((await artworksOf(id)).map(({ revision }) => revision)).toEqual([1, 1]);
  });

  it("draws and checks again when the print size changed after the approval, or before the check was finished", async () => {
    const product = CONFIG.products[SKU]!.front!;
    const changed = { qa: { config: { ...CONFIG, products: { ...CONFIG.products, [SKU]: { front: { ...product, requiredDpi: 39 } } } } } };
    const approved = await order();
    await print();
    await decide(approved.id, "approve");
    await anHourLater(approved.id);
    expect(await print(changed)).toEqual({ orders: 1, cards: 1 });
    expect(await jobsOf(approved.id)).toEqual([]);
    expect((await artworksOf(approved.id)).map(({ revision }) => revision)).toEqual([1, 2]);
    expect(await decide(approved.id, "approve")).toBe(1);
    expect(await print(changed)).toEqual({ orders: 1, cards: 1 });
    expect(await itemsOf(approved.id)).toMatchObject([{ artwork_sha256: (await artworksOf(approved.id))[1].content_sha256 }]);

    const cut = await order();
    await q("create function test_crash() returns trigger language plpgsql as $$ begin raise exception 'crash'; end $$");
    await q("create trigger test_crash before insert on qa_exceptions for each row execute function test_crash()");
    try {
      await failure(print());
    } finally {
      await q("drop function test_crash() cascade");
    }
    expect(await print(changed)).toEqual({ orders: 1, cards: 1 });
    expect((await artworksOf(cut.id)).map(({ revision }) => revision)).toEqual([1, 2]);
    expect(await print(changed)).toBeNull();
  });

  it("writes nothing for an order whose deletion began, and holds the deletion up while a file is on its way", async () => {
    const early = await order();
    const fronts = source("fronts-1", async () => { await startDeletion(t.sql, early.id); return FRONT; });
    expect(await failure(print({ artwork: fronts }))).toEqual({ orderId: early.id, failure: "artwork_not_stored" });
    expect([files.stored.size, await artworksOf(early.id), await promotionsOf(early.id)]).toEqual([0, [], []]);
    expect(await print()).toBeNull();

    const late = await order();
    files.before = async (key) => {
      expect(await promotionsOf(late.id)).toMatchObject([{ final_key: key }]);
      await startDeletion(t.sql, late.id);
    };
    expect(await failure(print())).toMatchObject({ orderId: late.id });
    // The file is under the prefix that the second sweep empties, and the promotion no longer holds that sweep back.
    expect([...files.stored.keys()].every((key) => key.startsWith(`orders/${late.id}/`))).toBe(true);
    expect([await artworksOf(late.id), await promotionsOf(late.id), await jobsOf(late.id)]).toEqual([[], [], []]);
    expect(await print()).toBeNull();
  });

  it("says so when the release of a promotion is not confirmed", async () => {
    const { id } = await order();
    const release = PostgresDeletionStore.prototype.releasePromotion;
    PostgresDeletionStore.prototype.releasePromotion = () => Promise.reject(new Error("no answer"));
    try {
      expect(await failure(print())).toEqual({ orderId: id, failure: "promotion_not_released", promotionId: expect.any(String) });
    } finally {
      PostgresDeletionStore.prototype.releasePromotion = release;
    }
    expect(await print()).toEqual({ orders: 1, cards: 1 });
  });

  it("queues nothing after a refund", async () => {
    const { id, intent } = await order();
    await print();
    await decide(id, "approve");
    await insert(t.sql, "payment_restrictions", { event_id: uid("evt"), hold: "refund", stripe_payment_intent_id: intent });
    expect(await print()).toBeNull();
    expect(await jobsOf(id)).toEqual([]);
  });

  it("prints each card once when two workers take the same order", async () => {
    const { id } = await order({ [SKU]: 3 });
    for (const result of await Promise.allSettled([print(), print()])) if (result.status === "rejected") throw result.reason;
    expect((await artworksOf(id)).map(({ revision }) => revision)).toEqual([1, 1, 1]);
    expect(await decide(id, "approve")).toBe(3);
    const results = await Promise.all([print(), print()]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect([(await jobsOf(id)).length, (await itemsOf(id)).length]).toEqual([1, 3]);
  });

  it("queues nothing when something changed after the gate was asked", async () => {
    const store = new PostgresArtworkStore(t.database);
    const ready = async (lines?: Record<string, number>) => {
      const { id, intent } = await order(lines);
      await print();
      await decide(id, "approve");
      return { id, intent, cards: await store.cardsToPrint(id) };
    };
    // The printer of a product changes, and another worker queues the card there. What becomes of that job does not matter.
    for (const end of ["cancelled", "shipped"]) {
      const { id, cards } = await ready();
      await q("update print_inventory set vendor = 'truesense' where sku = $1", SKU);
      try {
        expect(await print()).toEqual({ orders: 1, cards: 1 });
      } finally {
        await q("update print_inventory set vendor = 'prodigi' where sku = $1", SKU);
      }
      if (end === "shipped") {
        await q("update print_jobs set status = 'submitting', attempts = 1, lease_owner = 'w', lease_expires_at = now() + interval '1 minute' where order_id = $1", id);
        await q("update print_jobs set status = 'shipped', vendor_order_id = $2 where order_id = $1", id, uid("vendor"));
      } else await q("update print_jobs set status = 'cancelled' where order_id = $1", id);
      expect(await store.queue(id, cards)).toBe(0);
      expect(await jobsOf(id)).toMatchObject([{ vendor: "truesense", status: end }]);
    }
    // A refund, a withdrawn card.
    const refunded = await ready();
    await insert(t.sql, "payment_restrictions", { event_id: uid("evt"), hold: "refund", stripe_payment_intent_id: refunded.intent });
    expect(await store.queue(refunded.id, refunded.cards)).toBe(0);
    const withdrawn = await ready({ [SKU]: 2 });
    await q("update card_entitlements set status = 'withdrawn' where copy_id = $1", withdrawn.cards[0]!.copyId);
    expect(await store.queue(withdrawn.id, withdrawn.cards)).toBe(0);
    // A newer worker drew another file.
    const redrawn = await ready();
    const old = redrawn.cards[0]!;
    await store.record({ ...old, orderId: redrawn.id, recipe: sha256("newer"), revision: 2, contentSha256: sha256(uid("file")), placement: old.artwork!.placement });
    expect(await store.queue(redrawn.id, redrawn.cards)).toBe(0);
    // Even when that file is approved, because nobody asked the gate about it.
    await q(`insert into qa_decisions select (jsonb_populate_record(d, jsonb_build_object('decision_id', $2::text, 'asset_sha256', a.content_sha256,
      'outcome', 'auto_approve', 'reason_codes', '[]'::jsonb))).* from qa_decisions d, print_artworks a where d.order_id = $1 and a.order_id = $1 and a.revision = 2`, redrawn.id, uid("qad"));
    expect(await store.cardsToPrint(redrawn.id)).toMatchObject([{ state: "approved", artwork: { revision: 2 } }]);
    expect(await store.queue(redrawn.id, redrawn.cards)).toBe(0);
    for (const { id } of [redrawn, refunded, withdrawn]) expect(await jobsOf(id)).toEqual([]);
  });

  it("queues the jobs of all printers or none, so a crash between two leaves no card behind", async () => {
    const { id } = await order({ [SKU]: 1, [OTHER_SKU]: 1 });
    await print();
    await decide(id, "approve");
    await q("create function test_crash() returns trigger language plpgsql as $$ begin if new.vendor = 'cardly' then raise exception 'crash'; end if; return new; end $$");
    await q("create trigger test_crash before insert on print_jobs for each row execute function test_crash()");
    try {
      expect(await failure(print())).toMatchObject({ orderId: id });
    } finally {
      await q("drop function test_crash() cascade");
    }
    expect(await jobsOf(id)).toEqual([]);
    await q("update print_inventory set vendor = 'prodigi' where sku = $1", OTHER_SKU);
    try {
      expect(await print()).toEqual({ orders: 1, cards: 2 });
    } finally {
      await q("update print_inventory set vendor = 'cardly' where sku = $1", OTHER_SKU);
    }
    expect([(await jobsOf(id)).length, (await itemsOf(id)).length]).toEqual([1, 2]);
  });

  it("does not let two versions of the worker draw over each other", async () => {
    const { id } = await order();
    await print();
    await decide(id, "reject");
    const next = { artwork: source("fronts-2") };
    expect(await print(next)).toEqual({ orders: 1, cards: 1 });
    await decide(id, "reject");
    for (const version of [{}, next, {}]) expect(await print(version)).toBeNull();
    const store = new PostgresArtworkStore(t.database);
    for (const { recipe } of await artworksOf(id)) expect(await store.ordersToPrepare(recipe)).toEqual([]);
    expect(await store.ordersToPrepare(sha256("a new one"))).toEqual([id]);
    expect(await artworksOf(id)).toHaveLength(2);
  });

  it("leaves approvals of another version of the worker alone for an hour, and then the one that is left finishes the order", async () => {
    const product = CONFIG.products[SKU]!.front!;
    const other = { qa: { config: { ...CONFIG, products: { ...CONFIG.products, [SKU]: { front: { ...product, requiredDpi: 39 } } } } } };
    // Whichever of the two draws first, and whichever is left.
    for (const [first, second, left] of [[{}, other, other], [other, {}, other], [{}, other, {}], [other, {}, {}]]) {
      const { id } = await order({ [SKU]: 2 });
      const stop = new AbortController();
      files.after = () => stop.abort();
      await print(first, stop.signal);
      files.after = () => undefined;
      expect(await print(second)).toEqual({ orders: 1, cards: 1 });
      expect(await decide(id, "approve")).toBe(2);
      for (const version of [first, second, first, second]) expect(await print(version)).toBeNull();
      expect([(await artworksOf(id)).length, await jobsOf(id)]).toEqual([2, []]);

      await anHourLater(id);
      expect(await print(left)).toEqual({ orders: 1, cards: 1 });
      expect(await decide(id, "approve")).toBe(1);
      expect(await print(left)).toEqual({ orders: 1, cards: 2 });
      expect([(await artworksOf(id)).length, (await itemsOf(id)).length]).toEqual([3, 2]);
    }

    // Also when one of them drew the card and the other had it checked.
    const { id } = await order();
    await q("create function test_crash() returns trigger language plpgsql as $$ begin raise exception 'crash'; end $$");
    await q("create trigger test_crash before insert on qa_decisions for each row execute function test_crash()");
    try {
      await failure(print());
    } finally {
      await q("drop function test_crash() cascade");
    }
    expect(await print(other)).toEqual({ orders: 1, cards: 1 });
    await decide(id, "approve");
    expect(await print()).toBeNull();
    expect(await artworksOf(id)).toHaveLength(1);
    expect(await print(other)).toEqual({ orders: 1, cards: 1 });
    expect(await jobsOf(id)).toHaveLength(1);
  });

  it("stops at the last revision before it stores a file, and says so", async () => {
    const { id } = await order();
    await print();
    await decide(id, "approve");
    await q(`insert into print_artworks (copy_id, revision, order_id, order_generation, content_sha256, placement, recipe)
      select copy_id, n, order_id, order_generation, encode(sha256(convert_to(copy_id || n, 'UTF8')), 'hex'), '{"printArea":"gone"}', recipe
      from print_artworks, generate_series(2, 100) n where order_id = $1 order by n`, id);
    const stored = files.stored.size;
    expect(await failure(print({ artwork: source("fronts-2") }))).toEqual({ orderId: id, failure: "artwork_exhausted" });
    expect(files.stored.size).toBe(stored);
  });

  it("stores no front that the gate could not check, and replaces a file whose print area is gone", async () => {
    const { id } = await order();
    const region = { kind: "text" as const, box: { x: 0, y: 0, width: 0.1, height: 0.1 } };
    const full = source("fronts-1", async () => ({ ...FRONT, regions: Array.from({ length: 100 }, () => region) }));
    expect(await failure(print({ artwork: full }))).toEqual({ orderId: id, failure: "card_front_invalid" });
    expect([files.stored.size, await artworksOf(id)]).toEqual([0, []]);
    const lost = source("fronts-2", async () => ({ ...FRONT, printArea: "inside" }));
    expect(await failure(print({ artwork: lost }))).toEqual({ orderId: id, failure: "qa_unknown_print_area" });
    expect([files.stored.size, await artworksOf(id)]).toEqual([0, []]);

    // Stored before the area was renamed, and not checked yet.
    await q("create function test_crash() returns trigger language plpgsql as $$ begin raise exception 'crash'; end $$");
    await q("create trigger test_crash before insert on qa_decisions for each row execute function test_crash()");
    try {
      await failure(print());
    } finally {
      await q("drop function test_crash() cascade");
    }
    const renamed = { ...CONFIG, products: { ...CONFIG.products, [SKU]: { outside: CONFIG.products[SKU]!.front! } } };
    expect(await print({ qa: { config: renamed }, artwork: source("fronts-3", async () => ({ ...FRONT, printArea: "outside" })) })).toEqual({ orders: 1, cards: 1 });
    expect(await artworksOf(id)).toHaveLength(2);
    expect(await decide(id, "approve")).toBe(1);
  });

  it("does not queue a card again whose print job was cancelled", async () => {
    const { id } = await order();
    await print();
    await decide(id, "approve");
    await print();
    await q("update print_jobs set status = 'cancelled' where order_id = $1", id);
    expect(await print()).toBeNull();
    expect(await jobsOf(id)).toHaveLength(1);
  });

  it("prints no link that another master key made, and goes on with the other orders", async () => {
    const strange = await order();
    const wrong = createCardKeys(Buffer.alloc(32, 8));
    expect(await failure(job("cards-print", work(), wrong).run(QUIET))).toEqual({ orderId: strange.id, failure: "card_key_unknown" });
    expect(files.stored.size).toBe(0);
    expect(await print()).toEqual({ orders: 1, cards: 1 });

    // Nor does it ask a person about a file that it cannot check.
    const cut = await order();
    await q("create function test_crash() returns trigger language plpgsql as $$ begin raise exception 'crash'; end $$");
    await q("create trigger test_crash before insert on qa_decisions for each row execute function test_crash()");
    try {
      await failure(print());
    } finally {
      await q("drop function test_crash() cascade");
    }
    expect(await artworksOf(cut.id)).toHaveLength(1);
    expect(await failure(job("cards-print", work(), wrong).run(QUIET))).toEqual({ orderId: cut.id, failure: "card_key_unknown" });
    expect(await q("select 1 from qa_decisions where order_id = $1", cut.id)).toEqual([]);
  });

  it("names a front that does not fit, and one that never comes", async () => {
    const { id } = await order();
    const tiny = source("fronts-1", async () => ({ ...FRONT, codeArea: { x: 0, y: 0, side: 20 } }));
    expect(await failure(print({ artwork: tiny }))).toEqual({ orderId: id, failure: "card_front_invalid" });
    const silent = source("fronts-1", () => new Promise(() => {}));
    expect(await failure(print({ artwork: silent }))).toMatchObject({ orderId: id });
    expect(files.stored.size).toBe(0);
  });

  it("does a large order in parts and stops between two cards", async () => {
    const { id } = await order({ [SKU]: 27 });
    const stop = new AbortController();
    files.after = () => stop.abort();
    expect(await print({}, stop.signal)).toEqual({ orders: 1, cards: 1 });
    files.after = () => undefined;
    expect(await print()).toEqual({ orders: 1, cards: 25 });
    expect(await print()).toEqual({ orders: 1, cards: 1 });
    expect(await artworksOf(id)).toHaveLength(27);
  });

  it("leaves personalized lines alone and says so", async () => {
    const { id } = await order({ [SKU]: 1 }, { personalized: true });
    expect(await print()).toBeNull();
    expect(await waiting()).toEqual([{ orderId: id, reason: "personalized" }]);
  });

  it("queues the largest cart in one transaction, well within the limit of 10 seconds", async () => {
    const id = await approved(Array.from({ length: 20 }, () => 99));
    const disposition = QaGateService.prototype.disposition;
    QaGateService.prototype.disposition = async () => "printable";
    const queue = PostgresArtworkStore.prototype.queue;
    let took = Infinity;
    PostgresArtworkStore.prototype.queue = async function (...args) {
      const started = performance.now();
      const queued = await queue.apply(this, args);
      took = performance.now() - started;
      return queued;
    };
    try {
      expect(await print()).toEqual({ orders: 1, cards: 1980 });
    } finally {
      QaGateService.prototype.disposition = disposition;
      PostgresArtworkStore.prototype.queue = queue;
    }
    expect(took).toBeLessThan(5_000);
    expect(await itemsOf(id)).toHaveLength(1980);
  }, 30_000);

  it("runs only with a ledger and a print source", () => {
    expect(jobs().map(({ name }) => name)).not.toContain("cards-print");
    expect(jobs(work()).map(({ name }) => name)).toContain("cards-print");
    expect(jobs(work()).map(({ name }) => name)).not.toContain("print-submit");
  });
});
