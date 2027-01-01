import { sql } from "drizzle-orm";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { AppendDeleteOrder } from "../../src/db/deletion-store.js";
import { emailAddressHmac, PostgresDeletionRequests, PostgresDeletionStore, PostgresMailOutbox, PostgresPrintStore } from "../../src/db/index.js";
import { PostgresDeletionWork } from "../../src/db/deletion-work.js";
import { identityKeyOf } from "../../src/deletion/bucket-identity.js";
import { DEFAULT_DELETION_HORIZON_LIMITS, effectiveHorizonMs, InMemoryMediaBucket, RaceFreeDeletionFence, type StoredMedia } from "../../src/deletion/fence.js";
import { BucketError } from "../../src/deletion/s3-bucket.js";
import { MAX_GRANT_HORIZON_MS } from "../../src/server/config.js";
import { createWorkerJobs } from "../../src/worker/jobs.js";
import { mailJob } from "../../src/worker/mail.js";
import { JobFailure, type JobFacts } from "../../src/worker/runner.js";
import { replaceClock, TestLedger } from "../db/deletion-fixture.js";
import { insert, pay, seedCustomer, seedOrder, seedPrintable, sha256 } from "../db/fixtures.js";
import { describeWithDatabase } from "../db/support.js";

const QUIET = new AbortController().signal;
const KEY = Buffer.alloc(32, 1);
const HOUR = 3_600_000;
const IDENTITY = "a".repeat(64);
const HORIZON = effectiveHorizonMs(DEFAULT_DELETION_HORIZON_LIMITS, MAX_GRANT_HORIZON_MS);
const hooks = { authorize: async () => {}, onStart: async () => {} };

describeWithDatabase("deletions", (t) => {
  const q = async (text: string, ...values: unknown[]) => (await t.sql.query(text, values)).rows;
  /** The application cannot remove these. */
  const asOwner = (text: string) => q("set session_replication_role = replica").then(() => q(text)).finally(() => q("set session_replication_role = origin"));
  let setClock: (now: Date | string) => Promise<void>;
  let now = 0;
  const pass = async (ms: number) => setClock(new Date(now += ms));
  let media: InMemoryMediaBucket;
  let ledger: TestLedger;
  let append: AppendDeleteOrder;

  beforeAll(async () => {
    setClock = await replaceClock(t);
    await insert(t.sql, "media_bucket_identity", { identity: IDENTITY, bucket_sha256: sha256("bucket") });
  });
  beforeEach(async () => {
    now = Date.now();
    await pass(0);
    media = new InMemoryMediaBucket();
    await media.putObject(identityKeyOf(IDENTITY), "x");
    ledger = new TestLedger();
    append = ledger.append();
    // Only what a test starts itself is due.
    await asOwner("delete from email_outbox; delete from orders; delete from order_fences");
  });

  const jobs = (extra: object = {}) => createWorkerJobs({
    database: t.database, restricting: {}, config: { emailHmacKey: KEY, callTimeoutMs: 1_000, livemode: false, sessionIdleMinutes: 30 },
    deletions: { bucket: { media, sha256: sha256("bucket") }, append: (...entry: Parameters<AppendDeleteOrder>) => append(...entry) }, ...extra,
  } as unknown as Parameters<typeof createWorkerJobs>[0]);
  const job = () => jobs().find(({ name }) => name === "order-deletions")!;
  const run = () => job().run(QUIET);
  const failureOf = (running: Promise<unknown>): Promise<JobFacts> =>
    running.then(() => { throw new Error("The run was good"); }, (error: unknown) => {
      if (error instanceof JobFailure) return error.facts;
      throw error;
    });
  const store = () => new PostgresDeletionStore(t.database, append);
  const filesOf = async (orderId: string) => (await media.keys()).filter((key) => key.includes(orderId));
  const mailOf = (orderId: string) => q("select idempotency_key as key, status from email_outbox where order_id = $1 order by created_at, id", orderId);

  /** A paid order with a file under each root. */
  async function withMedia(overrides: Record<string, unknown> = {}) {
    const orderId = await seedOrder(t.sql, { lines: 1, ...overrides });
    await pay(t.sql, orderId);
    for (const root of ["orders", "staging", "tmp"]) await media.putObject(`${root}/${orderId}/file.jpg`, "x");
    return orderId;
  }
  /** As the owner does it: look, then confirm. */
  async function startedByOwner(orderId: string) {
    const requests = new PostgresDeletionRequests(t.database, HORIZON);
    const look = await requests.request(orderId, undefined, hooks);
    if (look?.result !== "preview") throw new Error("There is nothing to confirm");
    expect(await requests.request(orderId, look.confirm, hooks)).toMatchObject({ result: "started", state: "DELETING" });
  }
  const begun = async (overrides?: Record<string, unknown>) => {
    const orderId = await withMedia(overrides);
    await startedByOwner(orderId);
    return orderId;
  };

  it("removes everything, waits for the horizon, removes what came late and tells the buyer twice", async () => {
    const orderId = await begun();
    const other = await withMedia();
    expect(await run()).toEqual({ started: 1, told: 1 });
    expect(await filesOf(orderId)).toEqual([]);
    expect(ledger.generationsOf(orderId)).toEqual([[2], [2]]);
    expect(await run()).toBeNull();

    await pass(HORIZON - 1);
    expect(await run()).toBeNull();
    await media.putObject(`staging/${orderId}/late.jpg`, "x");
    media.startMultipartUpload(`staging/${orderId}/later.jpg`);
    await pass(1);
    expect(await run()).toEqual({ finished: 1, told: 1 });
    expect(await filesOf(orderId)).toEqual([]);
    expect(await filesOf(other)).toHaveLength(3);
    expect(await store().getReceipt(orderId)).toMatchObject({ status: "FINAL", horizonSatisfied: true });
    expect(await mailOf(orderId)).toEqual([
      // Nobody sent it in time, and then it was no longer true.
      { key: `deletion_request_received/${orderId}`, status: "canceled" },
      { key: `deletion_receipt/del-${orderId}-g2/final`, status: "pending" },
    ]);
    expect(await run()).toBeNull();
  });

  it("sends both mails with what is known then, and without a name that the templates refuse", async () => {
    const sent: { subject: string; text: string }[] = [];
    const send = async () => mailJob(t.database, KEY, { apiKey: `re_${"a".repeat(24)}`, replyTo: "help@example.test" }, {
      forMs: 5_000, sleep: async () => {},
      rateLimiter: { take: () => 0 },
      fetch: async (_url, init) => {
        sent.push(JSON.parse(String(init!.body)));
        return new Response(JSON.stringify({ id: `mail-${sent.length}` }), { status: 200, headers: { "content-type": "application/json" } });
      },
    }).run(QUIET);
    const orderId = await withMedia({ customer_id: await seedCustomer(t.sql, { name: "https://example.test/x" }) });
    await q("insert into external_copies (order_id, copy_id, kind, registered_at) values ($1, $2, 'print_vendor', date_trunc('milliseconds', rapt_deletion_clock()))", orderId, `copy-${orderId}`);
    await startedByOwner(orderId);
    await run();
    await send();
    await pass(HORIZON);
    expect(await run()).toMatchObject({ finished: 1, told: 1 });
    await send();
    expect(sent.map(({ subject }) => subject)).toEqual([
      `Media deletion started for order ${orderId}`, `Deletion receipt for order ${orderId} (provisional)`,
    ]);
    expect(sent[0]!.text).toContain("Our storage: Not yet verified empty");
    expect(sent[1]!.text).toContain("Print partner: Not yet confirmed deleted");
    for (const { text } of sent) expect(text).not.toContain("example.test/x");
    expect((await mailOf(orderId)).map(({ status }) => status)).toEqual(["sent", "sent"]);
  });

  it("never starts a deletion, whatever became of the order", async () => {
    const orderId = await withMedia();
    await q("update orders set status = 'canceled' where id = $1", orderId);
    expect(await run()).toBeNull();
    expect(await store().getOrder(orderId)).toMatchObject({ deletionState: "ACTIVE" });
    expect(await filesOf(orderId)).toHaveLength(3);
  });

  it("starts none even if it is handed an order that nobody confirmed", async () => {
    const orderId = await withMedia();
    const due = vi.spyOn(PostgresDeletionWork.prototype, "due").mockImplementation(async ({ only, without = [] }) => only || without.includes(orderId) ? [] : [orderId]);
    try {
      await run();
      expect(due).toHaveBeenCalled();
    } finally {
      due.mockRestore();
    }
    expect(await store().getOrder(orderId)).toMatchObject({ deletionState: "ACTIVE" });
  });

  it("is started by nobody who lost the right to, even with the right answer", async () => {
    const orderId = await withMedia();
    const requests = new PostgresDeletionRequests(t.database, HORIZON);
    const look = await requests.request(orderId, undefined, hooks);
    if (look?.result !== "preview") throw new Error("There is nothing to confirm");
    const authorize = async () => { throw new Error("no longer allowed"); };
    await expect(requests.request(orderId, look.confirm, { ...hooks, authorize })).rejects.toThrow("no longer allowed");
    expect(await store().getOrder(orderId)).toMatchObject({ deletionState: "ACTIVE" });
  });

  it("waits for the longest print link, also after a start with a shorter horizon", async () => {
    const orderId = await withMedia();
    await store().beginDeletion({ orderId, horizonMs: 1_000 });
    await run();
    const order = await store().getOrder(orderId);
    expect(order!.horizonExpiresAtMs! - order!.deletionStartedAtMs!).toBeGreaterThanOrEqual(HORIZON);
  });

  it("sends no second receipt by itself when a final one had to be corrected", async () => {
    const orderId = await begun();
    await run();
    await pass(HORIZON);
    expect(await run()).toMatchObject({ finished: 1, told: 1 });
    await media.putObject(`orders/${orderId}/back.jpg`, "x");
    const fence = new RaceFreeDeletionFence({ media, others: [] }, store(), { maxGrantHorizonMs: MAX_GRANT_HORIZON_MS });
    await pass(1_000);
    expect(await fence.scanForOrphans()).toMatchObject({ cleaned: [orderId] });
    await pass(1_000);
    expect(await fence.finalizeSweepAndIssueReceipt({ orderId })).toMatchObject({ status: "FINAL", correctsRevision: expect.any(Number) });
    // As if the first one had never been queued: its key would hide the correction.
    await asOwner("delete from email_outbox");
    expect(await run()).toBeNull();
  });

  it("neither lists nor removes in a bucket that is not the one of this database", async () => {
    const orderId = await begun();
    const right = media;
    const marks: Record<string, string[]> = {
      none: [], another: ["b".repeat(64)], both: [IDENTITY, "b".repeat(64)],
    };
    for (const identities of Object.values(marks)) {
      media = new InMemoryMediaBucket();
      for (const identity of identities) await media.putObject(identityKeyOf(identity), "x");
      await media.putObject(`orders/${orderId}/file.jpg`, "x");
      expect(await failureOf(run())).toMatchObject({ failure: "orders_failed", failed: [{ orderId, failure: "wrong_bucket" }] });
      expect(await filesOf(orderId)).toHaveLength(1);
    }
    // An unfinished upload under that name is not the mark.
    media = new InMemoryMediaBucket();
    media.startMultipartUpload(identityKeyOf(IDENTITY));
    expect(await failureOf(run())).toMatchObject({ failed: [{ failure: "wrong_bucket" }] });
    expect(await store().listSweeps(orderId)).not.toContainEqual(expect.objectContaining({ result: expect.anything() }));

    media = right;
    expect(await run()).toMatchObject({ started: 1 });
  });

  it("does nothing in a database that no bucket was bound to", async () => {
    const orderId = await begun();
    await asOwner("delete from media_bucket_identity");
    try {
      expect(await failureOf(run())).toMatchObject({ failed: [{ orderId, failure: "bucket_not_bound" }] });
      expect(await filesOf(orderId)).toHaveLength(3);
    } finally {
      await insert(t.sql, "media_bucket_identity", { identity: IDENTITY, bucket_sha256: sha256("bucket") });
    }
  });

  it("removes nothing before both logs have the deletion, and still tells the buyers", async () => {
    const orderId = await begun();
    const works = append;
    append = async () => { throw new Error("secret of the ledger"); };
    const failure = await failureOf(run());
    expect(failure).toMatchObject({ failure: "orders_failed", told: 1, failed: [{ orderId }] });
    expect(JSON.stringify(failure)).not.toContain("secret");
    expect(await filesOf(orderId)).toHaveLength(3);
    append = works;
    expect(await run()).toEqual({ started: 1 });
  });

  it("one order that fails keeps no other, and a file that stays is no finished sweep", async () => {
    const [stuck, fine] = [await begun(), await begun()];
    const remove = media.removeMedia.bind(media);
    media.removeMedia = async (items: readonly StoredMedia[]) => {
      if (items.some(({ key }) => key.includes(stuck))) throw new BucketError("remove", 503, "SlowDown");
      await remove(items);
    };
    expect(await failureOf(run())).toMatchObject({
      started: 1, told: 2, failedCount: 1,
      failed: [{ orderId: stuck, failure: "deletion_media_remains", cause: { failure: "bucket_remove", status: 503, code: "SlowDown" } }],
    });
    expect(await store().getOrder(fine)).toHaveProperty("firstSweepDoneAtMs", expect.any(Number));
    expect((await store().getOrder(stuck))?.firstSweepDoneAtMs).toBeUndefined();
    media.removeMedia = remove;
    expect(await run()).toEqual({ started: 1 });
  });

  it("names what a deletion waits for, and goes on once that is over", async () => {
    const orderId = await withMedia();
    const finalKey = `orders/${orderId}/late.jpg`;
    expect(await store().registerPromotion({ orderId, generation: 1, promotionId: "promotion-1", finalKey })).toMatchObject({ ok: true });
    await startedByOwner(orderId);
    expect(await run()).toEqual({ started: 1, told: 1 });
    await pass(HORIZON);
    expect(await run()).toEqual({ waiting: [{ orderId, reason: "promotions_in_flight" }], waitingCount: 1 });
    await media.putObject(finalKey, "x");
    await store().releasePromotion(orderId, "promotion-1");
    expect(await run()).toMatchObject({ finished: 1 });
    expect(await filesOf(orderId)).toEqual([]);
  });

  it("goes on after a stop between any two steps", async () => {
    const orderId = await begun();
    for (const at of ["ledger", "first sweep", "second sweep"]) {
      const stop = new AbortController();
      if (at === "ledger") {
        const works = append;
        append = async (...entry) => { stop.abort(); append = works; return works(...entry); };
      } else {
        const list = media.listMedia.bind(media);
        media.listMedia = (prefix) => { stop.abort(); return list(prefix); };
        if (at === "second sweep") await pass(HORIZON);
      }
      await job().run(stop.signal);
      if (at !== "ledger") media.listMedia = InMemoryMediaBucket.prototype.listMedia.bind(media);
    }
    await run();
    expect(await store().getReceipt(orderId)).toMatchObject({ status: "FINAL" });
    expect(await filesOf(orderId)).toEqual([]);
  });

  it("gives one result when two workers do the same", async () => {
    const orderIds = [await begun(), await begun(), await begun()];
    await Promise.all([run(), run()]);
    await pass(HORIZON);
    await Promise.all([run(), run()]);
    for (const orderId of orderIds) {
      expect(await store().getReceipt(orderId)).toMatchObject({ status: "FINAL" });
      expect(ledger.generationsOf(orderId)).toEqual([[2], [2]]);
      expect((await mailOf(orderId)).map(({ key }) => key)).toEqual([`deletion_request_received/${orderId}`, `deletion_receipt/del-${orderId}-g2/final`]);
    }
  });

  it("finishes without a mail for an erased buyer, and asks once about a blocked address", async () => {
    const gone = await withMedia();
    const [buyer] = await q("select c.id, c.email from customers c join orders o on o.customer_id = c.id where o.id = $1", gone);
    await startedByOwner(gone);
    await q("select rapt_erase_customer($1, $2)", buyer.id, emailAddressHmac(buyer.email, KEY));
    const blocked = await begun();
    const [{ email }] = await q("select c.email from customers c join orders o on o.customer_id = c.id where o.id = $1", blocked);
    await insert(t.sql, "email_suppressions", { email_hmac_hex: emailAddressHmac(email, KEY), reason: "manual" });
    expect(await run()).toEqual({ started: 2 });
    await pass(HORIZON);
    expect(await run()).toEqual({ finished: 2 });
    for (const orderId of [gone, blocked]) expect(await mailOf(orderId)).toEqual([]);
  });

  it("is no failed mail when the deletion went on between the claim and the text", async () => {
    const orderId = await begun();
    expect(await run()).toMatchObject({ started: 1, told: 1 });
    const { claimNext } = PostgresMailOutbox.prototype;
    const claim = vi.spyOn(PostgresMailOutbox.prototype, "claimNext").mockImplementationOnce(async function (this: PostgresMailOutbox, options) {
      const claimed = await claimNext.call(this, options);
      await pass(HORIZON);
      await store().closeExternalCopies({ orderId, copies: [] });
      const sweep = await store().beginSweep({ orderId, kind: "second" });
      if (!sweep.ok) throw new Error(sweep.reason);
      expect(await store().recordSweep({ orderId, seq: sweep.ticket.seq, leftovers: 0 })).toMatchObject({ ok: true });
      return claimed;
    });
    try {
      expect(await mailJob(t.database, KEY, { apiKey: `re_${"a".repeat(24)}`, replyTo: "help@example.test" }, {
        forMs: 5_000, sleep: async () => {}, rateLimiter: { take: () => 0 }, fetch: async () => { throw new Error("Nothing may be sent"); },
      }).run(QUIET)).toMatchObject({ canceled: [{ reason: "erased_or_ineligible" }] });
    } finally {
      claim.mockRestore();
    }
    expect(await mailOf(orderId)).toEqual([{ key: `deletion_request_received/${orderId}`, status: "canceled" }]);
  });

  it("does not call a mail canceled that another worker has now", async () => {
    const orderId = await begun();
    expect(await run()).toMatchObject({ started: 1, told: 1 });
    const { claimNext } = PostgresMailOutbox.prototype;
    const claim = vi.spyOn(PostgresMailOutbox.prototype, "claimNext").mockImplementationOnce(async function (this: PostgresMailOutbox, options) {
      const claimed = await claimNext.call(this, options);
      await asOwner("delete from order_fences; update email_outbox set lease_token = 'another_worker'");
      return claimed;
    });
    try {
      const facts = await failureOf(mailJob(t.database, KEY, { apiKey: `re_${"a".repeat(24)}`, replyTo: "help@example.test" }, {
        forMs: 5_000, sleep: async () => {}, rateLimiter: { take: () => 0 }, fetch: async () => { throw new Error("Nothing may be sent"); },
      }).run(QUIET));
      expect(facts).toMatchObject({ notSent: [{ orderId, failure: "deletion_gone" }] });
      expect(facts).not.toHaveProperty("canceled");
    } finally {
      claim.mockRestore();
    }
    expect((await mailOf(orderId))[0]).toMatchObject({ status: "sending" });
  });

  it("goes on through a dispute and with a job at the printer, whose copy stays open", async () => {
    const print = { ...(await seedPrintable(t.sql)).job, vendor: "cardly" };
    const { orderId } = print;
    const queue = new PostgresPrintStore(t.database);
    await queue.enqueuePrintJob(print as never);
    expect(await queue.claimNextPrintJob({ leaseOwner: "worker", leaseMs: 60_000 })).toMatchObject({ id: print.id, status: "submitting" });
    // Nobody wrote down that the sheet went out.
    expect(await q("select 1 from external_copies where order_id = $1", orderId)).toEqual([]);
    const look = await new PostgresDeletionRequests(t.database, HORIZON).request(orderId, undefined, hooks);
    expect(look).toMatchObject({ wouldLose: { copiesElsewhere: [{ kind: "print_vendor", count: 1 }] } });
    await startedByOwner(orderId);
    expect(await q("select copy_id, kind from external_copies where order_id = $1", orderId)).toEqual([{ copy_id: print.id, kind: "print_vendor" }]);
    expect(await run()).toMatchObject({ started: 1 });
    const [payment] = await q("select stripe_payment_intent_id as intent, stripe_charge_id as charge from payments where order_id = $1", orderId);
    await insert(t.sql, "payment_restrictions", { stripe_charge_id: payment.charge, hold: "dispute" });
    await pass(HORIZON);
    expect(await run()).toMatchObject({ finished: 1 });
    expect(await store().getReceipt(orderId)).toMatchObject({ status: "PROVISIONAL", horizonSatisfied: true, externalCopies: { print_vendor: "outstanding" } });
  });

  it("counts a sheet that somebody took before the job was canceled, and none that nobody took", async () => {
    const queue = new PostgresPrintStore(t.database);
    const [taken, unsent, known, waiting] = [
      { ...(await seedPrintable(t.sql)).job, vendor: "cardly" }, (await seedPrintable(t.sql)).job, (await seedPrintable(t.sql)).job, { ...(await seedPrintable(t.sql)).job, vendor: "cardly" },
    ] as const;
    // The worker took two for Prodigi. One order was stopped before it was sent, and the printer has given the other a number.
    for (const job of [taken, unsent, known]) {
      await queue.enqueuePrintJob(job as never);
      const lease = await queue.claimNextPrintJob({ leaseOwner: "somebody", leaseMs: 60_000 });
      expect(lease).toMatchObject({ id: job.id });
      if (job === known) expect(await queue.recordPrintSubmitted({ ...lease!, vendorOrderId: `vendor-${job.id}` })).toBe(true);
      await q("update print_jobs set status = 'cancelled', lease_owner = null, lease_expires_at = null where id = $1", job.id);
    }
    await queue.enqueuePrintJob(waiting as never);
    for (const { orderId } of [taken, unsent, known, waiting]) await startedByOwner(orderId);
    await run();
    await pass(HORIZON);
    await run();
    for (const { orderId } of [taken, known]) expect(await store().getReceipt(orderId)).toMatchObject({ status: "PROVISIONAL" });
    for (const { orderId } of [unsent, waiting]) expect(await store().getReceipt(orderId)).toMatchObject({ status: "FINAL" });
  });

  it("does not start while another order has the copy id of a printed sheet", async () => {
    const queue = new PostgresPrintStore(t.database);
    const job = { ...(await seedPrintable(t.sql)).job, vendor: "cardly" };
    await queue.enqueuePrintJob(job as never);
    await queue.claimNextPrintJob({ leaseOwner: "staff", leaseMs: 60_000 });
    await insert(t.sql, "external_copies", { copy_id: job.id, order_id: await withMedia(), kind: "print_vendor", registered_at: new Date(now) });
    await expect(startedByOwner(job.orderId)).rejects.toThrow("printed sheet");
    expect(await store().getOrder(job.orderId)).toMatchObject({ deletionState: "ACTIVE" });
  });

  /** A finished deletion whose receipt waits for these copies. */
  async function waitingFor(kinds: Record<string, string>) {
    const orderId = await withMedia();
    for (const [name, kind] of Object.entries(kinds)) {
      await insert(t.sql, "external_copies", { copy_id: `${name}-${orderId}`, order_id: orderId, kind, registered_at: new Date(now) });
    }
    await startedByOwner(orderId);
    await run();
    await pass(HORIZON);
    expect(await run()).toEqual({ finished: 1, told: 1 });
    const confirm = (name: string) => store().confirmExternalCopy({ orderId, copyId: `${name}-${orderId}`, confirmedBy: "owner", evidenceRef: "ticket-1" });
    return { orderId, confirm };
  }
  const due = () => new PostgresDeletionWork(t.database, KEY).due({});
  const receiptKeys = async (orderId: string) => (await q(
    "select idempotency_key as key, status from email_outbox where order_id = $1 and template_name = 'deletion_receipt' order by created_at, id", orderId,
  )).map(({ key, status }) => `${key.split("/").slice(2).join("/")} ${status}`);

  it("finishes the receipt after the last copy elsewhere is confirmed", async () => {
    const { orderId, confirm } = await waitingFor({ sheet: "print_vendor", second: "print_vendor" });
    await pass(1_000);
    await confirm("sheet");
    expect(await due()).toEqual([]);
    expect(await run()).toBeNull();
    await confirm("second");
    expect(await due()).toEqual([orderId]);
    await pass(1_000);
    expect(await run()).toEqual({ confirmed: 1, told: 1 });
    expect(await store().getReceipt(orderId)).toMatchObject({ status: "FINAL", externalCopies: { print_vendor: "confirmed" } });
    expect(await receiptKeys(orderId)).toEqual(["provisional/r2 pending", "final pending"]);
    expect(await run()).toBeNull();
  });

  it("does not finish a receipt when media turned up again, and leaves it to a person", async () => {
    const { orderId, confirm } = await waitingFor({ sheet: "print_vendor" });
    await media.putObject(`orders/${orderId}/late.jpg`, "x");
    await pass(1_000);
    await confirm("sheet");
    expect(await failureOf(run())).toMatchObject({ failure: "orders_failed", failed: [{ orderId }] });
    expect(await filesOf(orderId)).toEqual([]);
    await pass(1_000);
    expect(await due()).toEqual([]);
    expect(await store().getReceipt(orderId)).toMatchObject({ status: "PROVISIONAL", internalPrefixEmptyVerifiedAt: null });
  });

  it.each(["DELETED", "DELETING"])("does not finish a receipt when another process finds media while this one holds an order that was %s", async (state) => {
    const scanner = () => new RaceFreeDeletionFence({ media, others: [] }, store(), { maxGrantHorizonMs: MAX_GRANT_HORIZON_MS });
    let orderId: string;
    if (state === "DELETED") {
      const waiting = await waitingFor({ sheet: "print_vendor" });
      orderId = waiting.orderId;
      await pass(1_000);
      await waiting.confirm("sheet");
    } else {
      orderId = await begun();
      await run();
      await pass(HORIZON);
    }
    const real = PostgresDeletionStore.prototype.beginSweep;
    const late = vi.spyOn(PostgresDeletionStore.prototype, "beginSweep").mockImplementationOnce(async function (this: PostgresDeletionStore, request) {
      if (state === "DELETING") await scanner().finalizeSweepAndIssueReceipt({ orderId });
      await media.putObject(`orders/${orderId}/late.jpg`, "x");
      await pass(1_000);
      expect(await scanner().scanForOrphans()).toMatchObject({ cleaned: [orderId] });
      await pass(1_000);
      return real.call(this, request);
    });
    try {
      // Nothing of this run was recorded, so it does not say that the storage was empty.
      expect(await run() ?? {}).not.toHaveProperty("emptyAgain");
    } finally {
      late.mockRestore();
    }
    expect(await store().getReceipt(orderId)).toMatchObject({ status: "PROVISIONAL", internalPrefixEmptyVerifiedAt: null });
  });

  it("records media that came late also when another process made the receipt FINAL in the meantime", async () => {
    const orderId = await begun();
    await run();
    await pass(HORIZON);
    const other = new RaceFreeDeletionFence({ media, others: [] }, store(), { maxGrantHorizonMs: MAX_GRANT_HORIZON_MS });
    const real = PostgresDeletionStore.prototype.beginSweep;
    const underway = vi.spyOn(PostgresDeletionStore.prototype, "beginSweep").mockImplementationOnce(async function (this: PostgresDeletionStore, request) {
      const ticket = await real.call(this, request);
      expect(await other.finalizeSweepAndIssueReceipt({ orderId })).toMatchObject({ status: "FINAL" });
      await media.putObject(`orders/${orderId}/late.jpg`, "x");
      return ticket;
    });
    try {
      expect(await failureOf(run())).toMatchObject({ failure: "orders_failed", failed: [{ orderId }] });
    } finally {
      underway.mockRestore();
    }
    expect(await filesOf(orderId)).toEqual([]);
    expect(await store().getReceipt(orderId)).toMatchObject({ status: "PROVISIONAL", internalPrefixEmptyVerifiedAt: null });
  });

  const review = async (orderId: string) => {
    const requests = new PostgresDeletionRequests(t.database, HORIZON);
    const { finding } = (await requests.copies(orderId, hooks.authorize))!;
    return requests.reviewFinding({ orderId, finding: finding!.id, reviewedBy: "owner", evidenceRef: "ticket-1" }, { authorize: hooks.authorize, onReview: async () => {} });
  };
  const named = (name: string, extra?: object) => jobs(extra).find((one) => one.name === name)!;
  const scan = () => named("deletion-orphans").run(QUIET);
  const watch = (extra?: object) => named("deletions-watch", extra).run(QUIET);

  it("looks again after a person knows why, and once for each finding", async () => {
    const { orderId, confirm } = await waitingFor({ sheet: "print_vendor" });
    await media.putObject(`orders/${orderId}/late.jpg`, "x");
    await pass(1_000);
    expect(await scan()).toEqual({ alert: true, cleaned: 1 });
    expect(await filesOf(orderId)).toEqual([]);
    expect(await run()).toBeNull();
    expect(await review(orderId)).toEqual({ result: "reviewed" });
    await media.putObject(`orders/${orderId}/later.jpg`, "x");
    await pass(1_000);
    expect(await failureOf(run())).toMatchObject({ failure: "orders_failed", failed: [{ orderId }] });
    // That was another one, so the first answer does not count for it.
    expect(await due()).toEqual([]);
    expect(await review(orderId)).toEqual({ result: "reviewed" });
    await pass(1_000);
    // The copy elsewhere is still open.
    expect(await run()).toEqual({ emptyAgain: 1 });
    expect(await store().getReceipt(orderId)).toMatchObject({ status: "PROVISIONAL", internalPrefixEmptyVerifiedAt: expect.any(String) });
    expect(await due()).toEqual([]);
    await confirm("sheet");
    await pass(1_000);
    expect(await run()).toEqual({ confirmed: 1, told: 1 });
    expect(await store().getReceipt(orderId)).toMatchObject({ status: "FINAL" });
  });

  it.each([["the older", 0], ["the younger", 1]])("a review does not count for a sweep that began before it and found more after it, %s one", async (_, first) => {
    const { orderId } = await waitingFor({ sheet: "print_vendor" });
    await pass(1_000);
    const begin = async () => {
      const begun = await store().beginSweep({ orderId, kind: "second" });
      if (!begun.ok) throw new Error(begun.reason);
      return begun.ticket.seq;
    };
    const tickets = [await begin(), await begin()];
    const finding = async () => (await new PostgresDeletionRequests(t.database, HORIZON).copies(orderId, hooks.authorize))!.finding;
    await store().recordSweep({ orderId, seq: tickets[first]!, leftovers: 1 });
    const seen = (await finding())!;
    expect(await review(orderId)).toEqual({ result: "reviewed" });
    expect(await due()).toEqual([orderId]);
    await pass(1_000);
    await store().recordSweep({ orderId, seq: tickets[1 - first]!, leftovers: 1 });
    expect(await due()).toEqual([]);
    expect(await watch()).toMatchObject({ findings: [{ orderId, reviewed: false }] });
    const now = (await finding())!;
    expect(now).toMatchObject({ id: seen.id + 1, reviewed: false });
    expect(Date.parse(now.foundAt) - Date.parse(seen.foundAt)).toBeGreaterThanOrEqual(1_000);
    const requests = new PostgresDeletionRequests(t.database, HORIZON);
    expect(await requests.reviewFinding({ orderId, finding: seen.id, reviewedBy: "owner", evidenceRef: "t" }, { authorize: hooks.authorize, onReview: async () => {} }))
      .toEqual({ result: "no_finding" });
    // Nor can anybody answer for one that is still to come.
    await expect(t.database.db.execute(sql`insert into deletion_reviews (order_id, finding, reviewed_by, evidence_ref) values (${orderId}, ${now.id + 1}, 'owner', 't')`))
      .rejects.toMatchObject({ constraint: "deletion_reviews_latest" });
  });

  it("names a receipt that nobody finished after the last copy was confirmed", async () => {
    const { orderId, confirm } = await waitingFor({ sheet: "print_vendor" });
    await pass(3 * HOUR);
    expect(await watch()).toBeNull();
    await confirm("sheet");
    await pass(HOUR - 1_000);
    expect(await watch()).toBeNull();
    await pass(2_000);
    expect(await watch({ deletions: undefined })).toEqual({
      alert: true, standingStillCount: 1, standingStill: [{ orderId, step: "receipt", since: expect.stringMatching(/Z$/) }],
    });
    await run();
    expect(await watch()).toBeNull();
  });

  it("scans for media of finished deletions, and leaves every other folder alone", async () => {
    const [active, deleting] = [await withMedia(), await begun()];
    expect(await scan()).toBeNull();
    const orderId = await begun();
    await run();
    await pass(HORIZON);
    await run();
    await media.putObject(`tmp/${orderId}/late.jpg`, "x");
    await media.putObject(`orders/${deleting}/late.jpg`, "x");
    await media.putObject("orders/nobody/file.jpg", "x");
    await pass(1_000);
    expect(await scan()).toEqual({ alert: true, cleaned: 2, unknownOrders: 1 });
    expect(await filesOf(orderId)).toEqual([]);
    expect(await filesOf(active)).toHaveLength(3);
    expect(await filesOf("nobody")).toHaveLength(1);
    expect(await store().getReceipt(orderId)).toMatchObject({ status: "PROVISIONAL", internalPrefixEmptyVerifiedAt: null });
  });

  it("scans again soon when it could not remove what it found, and stops when the worker does", async () => {
    const { orderId } = await waitingFor({ sheet: "print_vendor" });
    await media.putObject(`tmp/${orderId}/late.jpg`, "x");
    await pass(1_000);
    await expect(named("deletion-orphans").run(AbortSignal.abort())).rejects.toThrow("abort");
    expect(await filesOf(orderId)).toHaveLength(1);
    const broken = vi.spyOn(media, "removeMedia").mockRejectedValue(new Error("down"));
    expect(await failureOf(scan())).toEqual({ failure: "orphans_not_settled", alert: true, failed: 1 });
    broken.mockRestore();
    await pass(1_000);
    expect(await scan()).toEqual({ alert: true, cleaned: 1 });
  });

  it("names the deletions that stand still, also without the bucket and the ledger", async () => {
    const without = { deletions: undefined };
    const orderId = await begun();
    await pass(HOUR - 1_000);
    expect(await watch(without)).toBeNull();
    await pass(2_000);
    expect(await watch(without)).toEqual({ alert: true, standingStillCount: 1, standingStill: [{ orderId, step: "begin", since: expect.stringMatching(/Z$/) }] });
    await run();
    await pass(HORIZON - HOUR - 2_000);
    expect(await watch(without)).toBeNull();
    await pass(2 * HOUR + 2_000);
    expect(await watch(without)).toMatchObject({ alert: true, standingStill: [{ orderId, step: "end" }] });
    await run();
    expect(await watch(without)).toBeNull();
  });

  it("names copies that nobody confirmed for two weeks, and media that turned up again until the receipt goes on", async () => {
    const { orderId, confirm } = await waitingFor({ sheet: "print_vendor", second: "print_vendor" });
    expect(await watch()).toBeNull();
    await pass(14 * 24 * HOUR - HORIZON - 1_000);
    expect(await watch()).toBeNull();
    await pass(2_000);
    expect(await watch()).toEqual({ alert: true, copiesOpen: [{ orderId, copies: 2 }], copiesOpenCount: 1 });
    await confirm("sheet");
    await confirm("second");
    await media.putObject(`orders/${orderId}/late.jpg`, "x");
    await scan();
    expect(await watch()).toEqual({ alert: true, findings: [{ orderId, reviewed: false }], findingsCount: 1 });
    await review(orderId);
    expect(await watch()).toMatchObject({ findings: [{ orderId, reviewed: true }] });
    await pass(1_000);
    await run();
    expect(await watch()).toBeNull();
  });

  it("names failed mail of a deletion for a week, and no other mail", async () => {
    const orderId = await begun();
    await run();
    const [{ id }] = await q("select id from email_outbox where order_id = $1", orderId);
    const mail = (set: string) => asOwner(`update email_outbox set ${set} where id = '${id}'`);
    expect(await watch()).toBeNull();
    await mail("status = 'failed', recipient_email = null, recipient_email_hmac = null, updated_at = now() - interval '6 days'");
    expect(await watch()).toEqual({ alert: true, mailFailed: [{ mailId: id, orderId, template: "deletion_request_received" }], mailFailedCount: 1 });
    await mail("updated_at = now() - interval '8 days'");
    expect(await watch()).toBeNull();
    await mail("template_name = 'order_confirmation', updated_at = now()");
    expect(await watch()).toBeNull();
  });

  it("names the media of erased buyers as a fault and that of refunded orders as a fact", async () => {
    const withGrant = async (orderId: string) => {
      await insert(t.sql, "staging_grants", { order_id: orderId, order_generation: 1, expires_at: new Date(now), limits: DEFAULT_DELETION_HORIZON_LIMITS });
      return orderId;
    };
    const refunded = await withGrant(await withMedia());
    const erased = await withGrant(await withMedia({ customer_id: await seedCustomer(t.sql) }));
    await withGrant(await withMedia());
    const empty = await withMedia();
    await asOwner(`update orders set status = 'refunded' where id in ('${refunded}', '${erased}', '${empty}')`);
    expect(await watch()).toEqual({ refundedWithMedia: [{ orderId: erased }, { orderId: refunded }].sort((a, b) => (a.orderId < b.orderId ? -1 : 1)), refundedWithMediaCount: 2 });
    await asOwner(`update customers set erased_at = now(), name = null, stripe_customer_id = null, email = 'erased-' || encode(convert_to(id, 'UTF8'), 'hex') || '@erased.invalid' where id = (select customer_id from orders where id = '${erased}')`);
    expect(await watch()).toEqual({
      alert: true, erasedWithMedia: [{ orderId: erased }], erasedWithMediaCount: 1, refundedWithMedia: [{ orderId: refunded }], refundedWithMediaCount: 1,
    });
    for (const orderId of [refunded, erased]) await startedByOwner(orderId);
    expect(await watch()).toBeNull();
  });

  it("tells of a later open receipt only if the mail about the one before never left", async () => {
    const { orderId, confirm } = await waitingFor({ sheet: "print_vendor", draft: "ai_vendor" });
    await pass(1_000);
    await confirm("draft");
    // The first one may still leave, so there is no second one.
    expect(await run()).toBeNull();
    await q("update email_outbox set status = 'canceled' where order_id = $1 and status = 'pending'", orderId);
    // Canceled after an attempt that may have reached the buyer.
    await asOwner("update email_outbox set uncertain_since_at = now() where status = 'canceled' and template_name = 'deletion_receipt'");
    expect(await run()).toBeNull();
    await asOwner("update email_outbox set uncertain_since_at = null where status = 'canceled'");
    expect(await run()).toEqual({ told: 1 });
    expect(await receiptKeys(orderId)).toEqual(["provisional/r2 canceled", "provisional/r3 pending"]);
    expect(await run()).toBeNull();
  });

  it("marks the copies in our own storage as deleted once the last sweep found nothing", async () => {
    const orderId = await withMedia();
    await insert(t.sql, "registered_media_copies", {
      id: `copy-${orderId}`, order_id: orderId, order_generation: 1, location: "internal", reference: `orders/${orderId}/file.jpg`,
    });
    const deletedAt = async () => (await q("select deleted_at from registered_media_copies where order_id = $1", orderId))[0].deleted_at;
    await startedByOwner(orderId);
    await run();
    expect(await deletedAt()).toBeNull();
    await pass(HORIZON);
    await run();
    expect(await deletedAt()).not.toBeNull();
  });

  it("lets an order that waits take its turn behind the others", async () => {
    const stuck = await withMedia();
    await store().registerPromotion({ orderId: stuck, generation: 1, promotionId: "promotion-1", finalKey: `orders/${stuck}/late.jpg` });
    await startedByOwner(stuck);
    await pass(HORIZON);
    const same = job();
    await same.run(QUIET);
    // In every second run one of those that wait comes first.
    await same.run(QUIET);
    const newcomer = await begun();
    const order = new Set<string>();
    const { getOrder } = PostgresDeletionStore.prototype;
    const seen = vi.spyOn(PostgresDeletionStore.prototype, "getOrder").mockImplementation(function (this: PostgresDeletionStore, id) {
      order.add(id);
      return getOrder.call(this, id);
    });
    try {
      expect(await same.run(QUIET)).toMatchObject({ started: 1, waiting: [{ orderId: stuck }] });
    } finally {
      seen.mockRestore();
    }
    expect([...order]).toEqual([newcomer, stuck]);
  });

  it("tells the buyers even when the sweeps used up the run", async () => {
    await begun();
    expect(await jobs({ drainForMs: 300, deletions: { bucket: { media, sha256: sha256("bucket") }, append: async (...entry: Parameters<AppendDeleteOrder>) => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return append(...entry);
    } } }).find(({ name }) => name === "order-deletions")!.run(QUIET)).toMatchObject({ told: 1 });
  });

  it("leaves the other jobs working in a database that has no place for the bucket yet", async () => {
    await q("alter table media_bucket_identity rename to not_there_yet");
    try {
      const others = jobs({ deletions: undefined }).filter(({ name }) => name.startsWith("orders-") || name === "mail-expire" || name === "sign-in-cleanup");
      expect(others).toHaveLength(5);
      for (const other of others) await other.run(QUIET);
    } finally {
      await q("alter table not_there_yet rename to media_bucket_identity");
    }
  });

  it("is not there without the bucket and the ledger, and then nothing may be printed either", () => {
    const names = (extra: object) => jobs(extra).map(({ name }) => name);
    expect(names({})).toContain("order-deletions");
    expect(names({ deletions: undefined })).not.toContain("order-deletions");
    expect(names({ deletions: undefined })).not.toContain("deletion-orphans");
    expect(() => jobs({ deletions: undefined, cards: { print: {} } })).toThrow("Printing needs the deletions");
  });
});
