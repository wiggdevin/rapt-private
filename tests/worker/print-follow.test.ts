import { beforeEach, expect, it } from "vitest";
import { PostgresCardStore, PostgresPrinterStore, PostgresPrintStore } from "../../src/db/index.js";
import type { PrintProgress, PrintVendorPort } from "../../src/print/vendor.js";
import { describeError } from "../../src/worker/jobs.js";
import { mailJob } from "../../src/worker/mail.js";
import { Printer } from "../../src/worker/printer.js";
import { JobFailure } from "../../src/worker/runner.js";
import { insert, seedPrintable, startDeletion, uid } from "../db/fixtures.js";
import { describeWithDatabase } from "../db/support.js";

const QUIET = new AbortController().signal;
const KEY = Buffer.alloc(32, 1);
const PARCEL = { id: "shp_1", carrier: "USPS", trackingNumber: "TEST0001", trackingUrl: "https://tools.usps.com/go/TEST0001" };

describeWithDatabase("orders that the printer took", (t) => {
  let answer: (reference: string) => PrintProgress | Promise<PrintProgress>;
  let asked: string[];
  const q = async (text: string, ...values: unknown[]) => (await t.sql.query(text, values)).rows;
  /** Changes rows as no application can, for example to make them older. */
  const force = (text: string) => q(`set session_replication_role = replica; ${text}; set session_replication_role = origin`);
  const never = () => Promise.reject(new Error("not in this test"));

  beforeEach(async () => {
    asked = [];
    answer = () => at("in_production");
    await force(`update print_jobs set status = 'failed', lease_owner = null, lease_expires_at = null, last_error_code = null;
      update orders set status = 'canceled' where status <> 'pending_payment';
      update email_outbox set status = 'canceled', template_refs = '{}', recipient_email = null, recipient_email_hmac = null, lease_token = null, lease_expires_at = null where status in ('pending', 'sending')`);
  });

  const at = (stage: PrintProgress["stage"], parcels: PrintProgress["parcels"] = [], attention: PrintProgress["attention"] = null): PrintProgress => ({ stage, attention, parcels });
  const follow = (signal = QUIET) => {
    const vendor: PrintVendorPort = {
      version: "printer-1", submit: never, lookup: never, cancel: never,
      follow: async ({ reference, vendorOrderId }) => {
        expect((await row(reference)).vendor_order_id).toBe(vendorOrderId);
        asked.push(reference);
        return answer(reference);
      },
    };
    return new Printer(t.database, KEY, { vendor, links: { sign: never }, files: { get: never } }, never, { forMs: 60_000, printerTimeoutMs: 2_000 }, describeError)
      .jobs().find(({ name }) => name === "print-follow")!.run(signal);
  };
  const failed = async (running: Promise<unknown>) => {
    const error = await running.then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(JobFailure);
    return (error as JobFailure).facts;
  };
  const row = async (id: string) => (await q("select * from print_jobs where id = $1", id))[0];
  const orderStatus = async (orderId: string) => (await q("select status from orders where id = $1", orderId))[0].status;
  const mails = (orderId: string) => q("select * from email_outbox where order_id = $1 and template_name = 'card_shipped' order by created_at", orderId);
  const parcels = (orderId: string) => q("select carrier, tracking_number, tracking_url from print_parcels where order_id = $1 order by tracking_number", orderId);
  const waiting = async () => (await new PostgresCardStore(t.database, KEY).waiting(0, 50)).orders;
  /** As if the printer had taken it `age` ago, and as if it was time to ask. */
  const due = (id: string, age = "61 minutes") => force(`update print_jobs set submitted_at = now() - interval '${age}', follow_after = null where id = '${id}'`);

  async function accepted({ wait = false } = {}) {
    const { job, hold } = await seedPrintable(t.sql);
    await q("update card_entitlements set status = 'active' where order_id = $1", job.orderId);
    await new PostgresPrintStore(t.database).enqueuePrintJob(job);
    const store = new PostgresPrinterStore(t.database);
    const claim = (await store.claim({ id: job.id, attempts: 0 }, "worker_test"))!;
    expect(await store.handOver(claim, "a".repeat(64))).toBe(true);
    await store.accept(job.id, { vendorOrderId: uid("vendor"), canceled: false });
    await q("update orders set status = 'printing' where id = $1", job.orderId);
    if (!wait) await due(job.id);
    const [{ customer_id: customerId, email }] = await q("select customer_id, email from orders join customers on customers.id = customer_id where orders.id = $1", job.orderId);
    return { id: job.id, orderId: job.orderId, customerId: customerId as string, email: email as string, hold };
  }

  it("follows an order until it left, and tells the buyer once for each parcel", async () => {
    const { id, orderId, customerId } = await accepted({ wait: true });
    expect(await follow()).toBeNull();
    expect(asked).toEqual([]); // not in the first hour
    await due(id);
    expect(await follow()).toBeNull();
    expect(await row(id)).toMatchObject({ status: "in_production", shipped_at: null });
    expect(await follow()).toBeNull();
    expect(asked).toEqual([id]);

    const second = { id: "shp_2", carrier: null, trackingNumber: null, trackingUrl: null };
    answer = () => at("in_production", [PARCEL]);
    await due(id);
    expect(await follow()).toEqual({ told: 1 });
    answer = () => at("shipped", [PARCEL, second]);
    await due(id);
    expect(await follow()).toEqual({ shipped: [id], shippedCount: 1, told: 1 });
    expect(await row(id)).toMatchObject({ status: "shipped", shipped_at: expect.any(Date) });
    expect(await orderStatus(orderId)).toBe("printing");
    expect(await follow()).toEqual({ shippedOrders: 1 });
    expect(await orderStatus(orderId)).toBe("shipped");

    const queued = await mails(orderId);
    expect(queued).toHaveLength(2);
    expect(queued[0]).toMatchObject({ customer_id: customerId, status: "pending", template_refs: { order_id: orderId } });
    await due(id);
    expect(await follow()).toBeNull();
    expect(asked).toHaveLength(3);
  });

  it("knows a parcel again, and takes what the carrier says later", async () => {
    const { id, orderId } = await accepted();
    const early = { ...PARCEL, trackingNumber: null, trackingUrl: null };
    answer = () => at("in_production", [early, early]);
    expect(await follow()).toEqual({ told: 1 });
    answer = () => at("in_production", [{ ...PARCEL, carrier: null }]);
    await due(id);
    expect(await follow()).toBeNull();
    expect(await parcels(orderId)).toEqual([{ carrier: "USPS", tracking_number: "TEST0001", tracking_url: PARCEL.trackingUrl }]);
    expect(await mails(orderId)).toHaveLength(1);
  });

  it("leaves out carrier text and links that are of no use", async () => {
    const { orderId } = await accepted();
    answer = () => at("in_production", [
      { id: "a", carrier: "x".repeat(81), trackingNumber: " 1 ", trackingUrl: "http://tools.usps.com/1" },
      { id: "b", carrier: " ", trackingNumber: "2", trackingUrl: "https://user:pass@tools.usps.com/2" },
      { id: "c", carrier: "a\nb", trackingNumber: "3", trackingUrl: "not a link" },
    ]);
    expect(await follow()).toEqual({ told: 3 });
    expect(await parcels(orderId)).toEqual(["1", "2", "3"].map((tracking_number) => ({ carrier: null, tracking_number, tracking_url: null })));
  });

  it("asks less often as time goes by, and never stops", async () => {
    const { id } = await accepted();
    for (const [age, hours] of [["61 minutes", 4], ["5 hours", 12], ["20 days", 12], ["22 days", 24], ["2 years", 24]] as const) {
      await due(id, age);
      await follow();
      const [{ pause }] = await q("select extract(epoch from follow_after - now()) / 3600 as pause from print_jobs where id = $1", id);
      expect(Number(pause), age).toBeCloseTo(hours, 1);
    }
    expect(asked).toHaveLength(5);
  });

  it("never goes back a step", async () => {
    const { id } = await accepted();
    await follow();
    answer = () => at("accepted");
    await due(id);
    expect(await follow()).toBeNull();
    expect(await row(id)).toMatchObject({ status: "in_production" });
    // Another answer arrived while this one was on its way.
    answer = async () => {
      await q("update print_jobs set status = 'shipped' where id = $1", id);
      return at("in_production", [PARCEL]);
    };
    await due(id);
    expect(await follow()).toBeNull();
    expect(await row(id)).toMatchObject({ status: "shipped" });
  });

  it("names an order with a problem at the printer, until it is over", async () => {
    const { id, orderId } = await accepted();
    answer = () => at("accepted", [], "asset_download");
    expect(await follow()).toEqual({ needAttention: [id], needAttentionCount: 1 });
    expect(await waiting()).toEqual([{ orderId, reason: "print_attention" }]);
    // Not once the job ended and another one has its cards.
    await force(`update print_jobs set status = 'cancelled' where id = '${id}'; update print_job_items set print_job_id = 'print_other' where print_job_id = '${id}'`);
    expect(await waiting()).toEqual([]);
    await force(`update print_jobs set status = 'accepted' where id = '${id}'; update print_job_items set print_job_id = '${id}' where print_job_id = 'print_other'`);
    answer = () => at("in_production");
    await due(id);
    await follow();
    expect(await waiting()).toEqual([]);
    await due(id, "8 days");
    expect(await waiting()).toEqual([{ orderId, reason: "not_shipped" }]);
    answer = () => at("shipped", [PARCEL], "vendor_issues");
    await follow();
    expect(await row(id)).toMatchObject({ status: "shipped", attention: null });
    expect(await waiting()).toEqual([]);
  });

  it("takes note of an order that the printer stopped on its own", async () => {
    const { id, orderId } = await accepted();
    answer = () => at("cancelled");
    expect(await follow()).toEqual({ canceledByPrinter: [id], canceledByPrinterCount: 1 });
    expect(await row(id)).toMatchObject({ status: "cancelled", withdrawal: "cancelled" });
    expect(await waiting()).toEqual([{ orderId, reason: "print_cancelled" }]);
    expect(await follow()).toBeNull();
    expect(await orderStatus(orderId)).toBe("printing");
  });

  it("keeps what happened when the buyer may not be told", async () => {
    const { id, orderId, hold } = await accepted();
    await hold();
    answer = () => at("shipped", [PARCEL]);
    expect(await follow()).toEqual({ shipped: [id], shippedCount: 1, notTold: 1 });
    expect(await row(id)).toMatchObject({ status: "shipped" });
    expect(await parcels(orderId)).toHaveLength(1);
    expect(await mails(orderId)).toEqual([]);
  });

  it("does not take a fault in queueing the mail for a refusal, and comes back to it", async () => {
    const { id, orderId } = await accepted();
    answer = () => at("shipped", [PARCEL]);
    await q(`create function test_fault() returns trigger language plpgsql as $$ begin perform public.rapt_refuse('email_outbox_refs_check', 'a fault'); end $$;
      create trigger test_fault before insert on email_outbox for each row execute function test_fault()`);
    try {
      expect(await failed(follow())).toMatchObject({ failedCount: 1 });
    } finally {
      await q("drop trigger test_fault on email_outbox; drop function test_fault()");
    }
    expect(await row(id)).toMatchObject({ status: "accepted" });
    expect(await parcels(orderId)).toEqual([]);
    await due(id);
    expect(await follow()).toMatchObject({ shipped: [id], told: 1 });
  });

  it("stores nothing that leads to an address once a deletion began or the buyer is erased", async () => {
    const one = await accepted();
    const two = await accepted();
    answer = () => at("in_production", [PARCEL]);
    expect(await follow()).toEqual({ told: 2 });
    await startDeletion(t.sql, one.orderId);
    await q("select rapt_erase_customer($1, $2)", two.customerId, (await mails(two.orderId))[0].recipient_email_hmac);
    expect(await parcels(two.orderId)).toEqual([]);
    answer = () => at("shipped", [PARCEL, { ...PARCEL, id: "shp_2", trackingNumber: "TEST0002" }]);
    await due(one.id);
    await due(two.id);
    expect(await follow()).toMatchObject({ shippedCount: 2 });
    expect(await parcels(one.orderId)).toHaveLength(1); // from before, and it goes when the deletion ends
    expect(await parcels(two.orderId)).toEqual([]);
    expect(await mails(one.orderId)).toHaveLength(1);
    expect(await mails(two.orderId)).toMatchObject([{ status: "canceled" }]);
  });

  it("does not ask about the next order while the printer is down, and comes back to this one soon", async () => {
    const jobs = [await accepted(), await accepted()];
    answer = () => Promise.reject(new Error("503 for Jamie Example"));
    const facts = await failed(follow());
    expect(facts).toMatchObject({ failure: "print_jobs_failed", failedCount: 1 });
    expect(JSON.stringify(facts)).not.toContain("Jamie");
    expect(asked).toHaveLength(1);
    const [{ soon }] = await q("select follow_after between now() and now() + interval '10 minutes' as soon from print_jobs where id = $1", asked[0]);
    expect(soon).toBe(true);
    answer = () => at("in_production");
    await follow();
    expect(new Set(asked)).toEqual(new Set(jobs.map(({ id }) => id)));
  });

  it("refuses an answer that it does not know, and goes on with the other orders", async () => {
    const [first, second] = [await accepted(), await accepted()];
    await due(first.id, "2 hours");
    const unnamed = { ...PARCEL, id: null };
    for (const wrong of [{ stage: "Complete" }, { parcels: [unnamed] }, { parcels: Array(201).fill(PARCEL) }]) {
      answer = (id) => (id === first.id ? { ...at("accepted"), ...wrong } as never : at("in_production"));
      await force(`update print_jobs set follow_after = null where id in ('${first.id}', '${second.id}')`);
      asked = [];
      expect(await failed(follow())).toMatchObject({ failedCount: 1, failed: [{ printJobId: first.id }] });
      expect(asked).toEqual([first.id, second.id]);
    }
    expect(await row(first.id)).toMatchObject({ status: "accepted" });
    expect(await row(second.id)).toMatchObject({ status: "in_production" });
  });

  it("never keeps the printer's own words about a problem", async () => {
    const { id } = await accepted();
    answer = () => ({ ...at("accepted"), attention: "TEST0001" }) as never;
    expect(await follow()).toMatchObject({ needAttentionCount: 1 });
    expect(await row(id)).toMatchObject({ attention: "unknown_status" });
    await expect(q("update print_jobs set attention = 'TEST0001' where id = $1", id)).rejects.toMatchObject({ constraint: "print_jobs_attention_check" });
  });

  it("goes on asking about an order that left without a parcel", async () => {
    const { id, orderId } = await accepted();
    answer = () => at("shipped");
    expect(await follow()).toEqual({ needAttention: [id], needAttentionCount: 1 });
    expect(await row(id)).toMatchObject({ status: "in_production", attention: "unknown_status", shipped_at: null });
    answer = () => at("shipped", [PARCEL]);
    await due(id);
    expect(await follow()).toMatchObject({ shippedCount: 1, told: 1 });
    expect(await mails(orderId)).toHaveLength(1);
  });

  it("keeps what happened when the address is suppressed just before the mail is stored", async () => {
    const { id, orderId } = await accepted();
    answer = () => at("shipped", [PARCEL]);
    await q(`create function test_late() returns trigger language plpgsql as $$ begin
        insert into email_suppressions (email_hmac_hex, reason) values (new.recipient_email_hmac, 'complaint'); return null; end $$;
      create trigger test_late after insert on email_outbox for each row execute function test_late()`);
    try {
      expect(await follow()).toEqual({ shipped: [id], shippedCount: 1, notTold: 1 });
    } finally {
      await q("drop trigger test_late on email_outbox; drop function test_late()");
    }
    expect(await parcels(orderId)).toHaveLength(1);
    expect(await mails(orderId)).toEqual([]);
  });

  it.each(["deletion", "erasure"])("stores no parcel during a %s that begins at the same moment", async (what) => {
    const { id, orderId, customerId } = await accepted();
    answer = () => at("in_production", [PARCEL]);
    await follow();
    const [mail] = await mails(orderId);
    answer = () => at("shipped", [PARCEL, { ...PARCEL, id: "shp_2", trackingNumber: "TEST0002" }]);
    await due(id);
    await q("begin");
    if (what === "deletion") await startDeletion(t.sql, orderId);
    else await q("select rapt_erase_customer($1, $2)", customerId, mail.recipient_email_hmac);
    const running = follow();
    try {
      await expect.poll(async () => (await q("select from pg_locks where not granted and pg_backend_pid() = any (pg_blocking_pids(pid))")).length).toBe(1);
    } finally {
      await q("commit");
    }
    expect(await running).toMatchObject({ shipped: [id] });
    expect(await parcels(orderId)).toHaveLength(what === "deletion" ? 1 : 0); // the one from before goes when the deletion ends
    expect(await mails(orderId)).toHaveLength(1);
  });

  it("lets one of two workers ask", async () => {
    await accepted();
    answer = () => at("shipped", [PARCEL]);
    const results = await Promise.all([follow(), follow()]);
    expect(results.filter((facts) => facts?.["told"])).toHaveLength(1);
    expect(asked).toHaveLength(1);
  });

  it("waits with the order until all of its cards have left", async () => {
    const { id, orderId } = await accepted();
    const [{ copy_id: copyId }] = await q("select copy_id from print_job_items where print_job_id = $1", id);
    answer = () => at("shipped", [PARCEL]);
    await follow();
    await force(`update print_job_items set print_job_id = 'print_other' where copy_id = '${copyId}'`);
    expect(await follow()).toBeNull();
    expect(await orderStatus(orderId)).toBe("printing");
    await force(`update print_job_items set print_job_id = '${id}' where copy_id = '${copyId}'`);
    // An order without cards has nothing that left.
    await force(`update card_entitlements set order_id = 'order_other' where order_id = '${orderId}'`);
    expect(await follow()).toBeNull();
    await force(`update card_entitlements set order_id = '${orderId}' where order_id = 'order_other'`);
    expect(await follow()).toEqual({ shippedOrders: 1 });
  });

  describeMail();
  function describeMail() {
    interface Request { to: string[]; subject: string; text: string; key: string }
    const send = async () => {
      const requests: Request[] = [];
      const job = mailJob(t.database, KEY, { apiKey: "re_test", replyTo: "help@example.test" }, {
        forMs: 60_000, sleep: async () => undefined, rateLimiter: { take: () => 0 },
        fetch: async (_url, init) => {
          requests.push({ ...JSON.parse(String(init?.body)), key: new Headers(init?.headers).get("idempotency-key") } as Request);
          return Response.json({ id: uid("message").replaceAll("_", "-") });
        },
      });
      const facts = await job.run(QUIET).catch((error: JobFailure) => error.facts);
      return { facts, requests };
    };

    it("sends one mail for a parcel, with the carrier and the link", async () => {
      const { orderId, email } = await accepted();
      answer = () => at("shipped", [PARCEL]);
      await follow();
      const [mail] = await mails(orderId);
      const { facts, requests } = await send();
      expect(facts).toEqual({ sent: 1 });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ to: [email], key: mail.idempotency_key });
      expect(mail.idempotency_key).toMatch(/^card_shipped\/parcel_[0-9a-f]{40}$/);
      for (const part of [orderId, "USPS", "TEST0001", PARCEL.trackingUrl, "1 Test St"]) expect(requests[0]!.text).toContain(part);
      expect((await send()).requests).toEqual([]);
    });

    it("leaves out carrier text that the templates refuse", async () => {
      await accepted();
      answer = () => at("shipped", [{ ...PARCEL, carrier: "www.evil.example" }]);
      await follow();
      const { facts, requests } = await send();
      expect(facts).toEqual({ sent: 1 });
      expect(requests[0]!.text).not.toContain("evil");
    });

    it("never tells a buyer about the parcel of someone else", async () => {
      const [one, two] = [await accepted(), await accepted()];
      answer = () => at("shipped", [PARCEL]);
      await follow();
      const [theirs] = await mails(two.orderId);
      await force(`delete from email_outbox where id = '${theirs.id}'`);
      await force(`update print_parcels set order_id = '${two.orderId}' where order_id = '${one.orderId}'`);
      const { facts, requests } = await send();
      expect(facts).toMatchObject({ notSent: [{ failure: "parcel_gone" }] });
      expect(requests).toEqual([]);
    });

    it("gives up for good when the parcel is gone", async () => {
      const { orderId } = await accepted();
      answer = () => at("shipped", [PARCEL]);
      await follow();
      await force(`delete from print_parcels where order_id = '${orderId}'`);
      const { facts, requests } = await send();
      expect(facts).toMatchObject({ failure: "mail_not_sent", notSent: [{ failure: "parcel_gone" }] });
      expect(requests).toEqual([]);
      expect((await mails(orderId))[0]).toMatchObject({ status: "failed" });
    });
  }

  it("keeps parcels from the application, apart from what a carrier says", async () => {
    const { id, orderId } = await accepted();
    await insert(t.sql, "print_parcels", { id: `parcel_${"c".repeat(40)}`, print_job_id: id, order_id: orderId });
    await q("set role rapt_app");
    try {
      await q("update print_parcels set carrier = 'UPS' where order_id = $1", orderId);
      await expect(q("update print_parcels set order_id = order_id")).rejects.toMatchObject({ code: "42501" });
      await expect(q("delete from print_parcels")).rejects.toMatchObject({ code: "42501" });
    } finally {
      await q("reset role");
    }
  });
});
