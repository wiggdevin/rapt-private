import { readFile } from "node:fs/promises";
import pg from "pg";
import { beforeEach, expect, it } from "vitest";
import { PostgresCardStore, PostgresDeletionStore, PostgresPrinterStore, PostgresPrintStore } from "../../src/db/index.js";
import { mediaLinkScope, MediaLinkSigner } from "../../src/edge/media-links.js";
import { PrintRejectedError, type PrintOrder, type PrintVendorPort } from "../../src/print/vendor.js";
import { describeError } from "../../src/worker/jobs.js";
import { Printer } from "../../src/worker/printer.js";
import { JobFailure } from "../../src/worker/runner.js";
import { insert, seedPrintable, startDeletion, uid } from "../db/fixtures.js";
import { describeWithDatabase, expectRefused } from "../db/support.js";

const QUIET = new AbortController().signal;
const BUCKET = { accountId: "0123456789abcdef0123456789abcdef", bucket: "test-media", credentials: { accessKeyId: "test", secretAccessKey: "test" } };

/** As the sandbox answers: one order for a key, for good, and a cancelled one is still found. */
class FakePrinter implements PrintVendorPort {
  version = "printer-1";
  readonly orders = new Map<string, { body: string; order: PrintOrder; vendorOrderId: string; canceled: boolean }>();
  readonly calls: string[] = [];
  /** `down` makes nothing, `lost` makes the order and does not say so. */
  submitting: "up" | "down" | "lost" | "rejects" | "hangs" = "up";
  cancelling: "up" | "down" | "refused" = "up";
  looking: "up" | "down" = "up";
  during: () => Promise<unknown> | void = () => undefined;

  async submit(order: PrintOrder) {
    this.calls.push(`submit ${order.reference}`);
    const body = JSON.stringify(order);
    if (this.submitting === "down") throw new Error("503 for Jamie Example, 1 Test St");
    if (this.submitting === "rejects") throw new PrintRejectedError();
    const known = this.orders.get(order.idempotencyKey);
    if (known && known.body !== body) throw new Error("Another order under the same key");
    const made = known ?? { body, order, vendorOrderId: uid("vendor"), canceled: false };
    this.orders.set(order.idempotencyKey, made);
    await this.during();
    if (this.submitting === "lost") throw new Error("socket hang up");
    if (this.submitting === "hangs") await new Promise(() => undefined);
    return { vendorOrderId: made.vendorOrderId, canceled: made.canceled };
  }
  async lookup(reference: string) {
    this.calls.push(`lookup ${reference}`);
    if (this.looking === "down") throw new Error("down");
    const found = this.of(reference);
    return found ? { vendorOrderId: found.vendorOrderId, canceled: found.canceled } : null;
  }
  async cancel({ reference, vendorOrderId }: { reference: string; vendorOrderId: string }) {
    this.calls.push(`cancel ${reference}`);
    if (this.cancelling === "down") throw new Error("down");
    const found = this.of(reference);
    expect(found?.vendorOrderId).toBe(vendorOrderId);
    if (this.cancelling === "refused") return "refused" as const;
    found!.canceled = true;
    return "cancelled" as const;
  }
  async follow() {
    return { stage: "accepted" as const, attention: null, parcels: [] };
  }
  of(reference: string) {
    return [...this.orders.values()].find(({ order }) => order.reference === reference);
  }
}

describeWithDatabase("print jobs at the printer", (t) => {
  let printer: FakePrinter;
  let files: Map<string, Buffer>;
  let gate: (file: { orderId: string }) => Promise<"printable" | "needs_reevaluation" | "blocked">;
  const q = async (text: string, ...values: unknown[]) => (await t.sql.query(text, values)).rows;
  /** Changes rows as no application can, for example to make them older. */
  const force = (text: string) => q(`set session_replication_role = replica; ${text}; set session_replication_role = origin`);

  beforeEach(async () => {
    printer = new FakePrinter();
    gate = async () => "printable";
    files = new Map();
    // What an earlier test left behind is not this one's work.
    await force(`update print_jobs set status = 'failed', lease_owner = null, lease_expires_at = null, last_error_code = null;
      update orders set status = 'canceled' where status <> 'pending_payment'`);
  });

  const links = (now = Date.now) => new MediaLinkSigner({ ...BUCKET, now, orders: new PostgresDeletionStore(t.database, () => Promise.reject(new Error())), allowedHosts: [mediaLinkScope(BUCKET)] });
  const worker = (over: { links?: Pick<MediaLinkSigner, "sign">; timeout?: number } = {}) => {
    const jobs = new Printer(t.database, Buffer.alloc(32, 1), { vendor: printer, links: over.links ?? links(), files: { get: async (key) => { const body = files.get(key); return body ? { body, etag: "test" } : null; } } }, (file) => gate(file), { forMs: 60_000, printerTimeoutMs: over.timeout ?? 2_000 }, describeError).jobs();
    return { submit: (signal = QUIET) => jobs[0]!.run(signal), withdraw: (signal = QUIET) => jobs[1]!.run(signal) };
  };
  const submit = () => worker().submit();
  const withdraw = () => worker().withdraw();
  const failed = async (running: Promise<unknown>) => {
    const error = await running.then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(JobFailure);
    return (error as JobFailure).facts;
  };

  const fileOf = (orderId: string, { artworkSha256 }: { artworkSha256: string }) => `orders/${orderId}/${artworkSha256}.png`;
  async function queued() {
    const { job, hold } = await seedPrintable(t.sql);
    await new PostgresPrintStore(t.database).enqueuePrintJob(job);
    // The fixture takes the hash of the copy id for that of the file.
    files.set(fileOf(job.orderId, job.items[0]!), Buffer.from(job.items[0]!.copyId));
    return { id: job.id, orderId: job.orderId, item: job.items[0]!, hold };
  }
  /** Commits `change` once the work begun meanwhile waits for it. */
  const whileOpen = async <T>(change: string, begin: () => Promise<T>, meanwhile = async () => {}): Promise<T> => {
    await q(`begin; ${change}`);
    const running = begin();
    running.catch(() => {});
    try {
      await expect.poll(async () => (await q("select from pg_locks where not granted and pg_backend_pid() = any (pg_blocking_pids(pid))")).length).toBe(1);
      await meanwhile();
    } finally {
      await q("commit");
    }
    return running;
  };
  const row = async (id: string) => (await q("select * from print_jobs where id = $1", id))[0];
  /** The handover stays when it was, because the links are of that time. `alsoHandover` moves it too. */
  const older = (id: string, age: string, alsoHandover = false) => force(`update print_jobs set ${["created_at", "next_attempt_at", "lease_expires_at", "withdraw_after", ...(alsoHandover ? ["handed_over_at"] : [])]
    .map((column) => `${column} = ${column} - interval '${age}'`).join(", ")} where id = '${id}'`);
  const waiting = async () => (await new PostgresCardStore(t.database, Buffer.alloc(32, 1)).waiting(0, 50)).orders;
  const refunded = (orderId: string) => q(`insert into refund_totals (event_id, stripe_payment_intent_id, stripe_charge_id, charged_cents, refunded_cents, fully_refunded, currency)
    select 'evt_' || order_id, stripe_payment_intent_id, stripe_charge_id, amount_cents, amount_cents, true, currency from payments where order_id = $1`, orderId);

  it("sends an order once, with a link to each file, and moves the order on", async () => {
    const { id, orderId, item } = await queued();
    expect(await submit()).toEqual({ submitted: [id], submittedCount: 1 });
    const { order, vendorOrderId } = printer.of(id)!;
    expect(order).toMatchObject({
      reference: id, generation: 1, fulfillmentMode: "ship_to_buyer_blank_envelope",
      recipient: { name: "Jamie Example", line1: "1 Test St", line2: null, city: "Testville", state: null, postalCode: "00000", countryCode: "US", email: null, phone: null },
      items: [{ copyId: item.copyId, artworkSha256: item.artworkSha256 }],
    });
    expect(Object.keys(order).sort()).toEqual(["fulfillmentMode", "generation", "idempotencyKey", "items", "recipient", "reference"]);
    const url = new URL(order.items[0]!.artworkUrl);
    expect(url.pathname).toBe(`/test-media/orders/${orderId}/${item.artworkSha256}.png`);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("172800");
    const after = await row(id);
    expect(after).toMatchObject({ status: "accepted", vendor_order_id: vendorOrderId, attempts: 1, lease_owner: null, last_error_code: null, withdrawal: null });
    expect(after.submitted_at).not.toBeNull();
    const signed = url.searchParams.get("X-Amz-Date")!.replace(/^(....)(..)(..T..)(..)(..Z)$/, "$1-$2-$3:$4:$5");
    expect(Date.parse(signed)).toBe(Math.floor(after.handed_over_at.getTime() / 1000) * 1000);

    await q("update orders set status = 'generating' where id = $1", orderId);
    expect(await submit()).toEqual({ printing: 1 });
    expect(await q("select status from orders where id = $1", orderId)).toEqual([{ status: "printing" }]);
    expect(await submit()).toBeNull();
    expect(printer.calls).toEqual([`submit ${id}`]);
  });

  it("does not move an order on while one of its cards is at no printer", async () => {
    const { orderId } = await queued();
    await q("update orders set status = 'generating' where id = $1", orderId);
    gate = async () => "blocked";
    expect(await submit()).toBeNull();
    expect(await q("select status from orders where id = $1", orderId)).toEqual([{ status: "generating" }]);
  });

  it("goes on sending while an order that is being deleted is still printed", async () => {
    const { id, orderId } = await queued();
    await submit();
    await q("update orders set status = 'generating' where id = $1", orderId);
    await startDeletion(t.sql, orderId);
    printer.cancelling = "refused";
    await withdraw();
    expect(await row(id)).toMatchObject({ status: "accepted", withdrawal: "refused" });
    const next = await queued();
    expect(await submit()).toEqual({ submitted: [next.id], submittedCount: 1 });
    await q("update orders set status = 'generating' where id = $1", next.orderId);
    expect(await submit()).toEqual({ printing: 1 });
  });

  it("sends nothing but the files that were approved", async () => {
    const [missing, changed, good] = [await queued(), await queued(), await queued()];
    files.delete(fileOf(missing.orderId, missing.item));
    files.set(fileOf(changed.orderId, changed.item), Buffer.from("another"));
    const facts = await failed(submit());
    expect(facts).toMatchObject({ submitted: [good.id], failedCount: 2 });
    expect(facts["failed"]).toEqual(expect.arrayContaining([missing, changed].map(({ id }) => ({ failure: "print_file_changed", printJobId: id }))));
    expect(printer.calls).toEqual([`submit ${good.id}`]);
  });

  it("sends nothing when the lines of the job changed after the gate was asked", async () => {
    const { id } = await queued();
    gate = async () => {
      await force(`update print_job_items set artwork_sha256 = repeat('e', 64) where print_job_id = '${id}'`);
      return "printable";
    };
    expect(await submit()).toBeNull();
    expect(printer.calls).toEqual([]);
    await force(`delete from print_job_items where print_job_id = '${id}'`);
  });

  it.each([
    ["belongs to another order", (id: string, other: string) => q("insert into external_copies (copy_id, order_id, kind, registered_at) values ($1, $2, 'print_vendor', now())", id, other)],
    ["was confirmed as gone", (id: string, _other: string, own: string) => q(`insert into external_copies (copy_id, order_id, kind, registered_at, confirmed_at, confirmed_by, evidence_ref)
      values ($1, $2, 'print_vendor', clock_timestamp(), date_trunc('milliseconds', clock_timestamp()), 'staff', 'mail')`, id, own)],
  ] as const)("sends nothing when its entry for a deletion %s", async (_what, enter) => {
    const [own, other] = [await queued(), await queued()];
    gate = async ({ orderId }) => (orderId === own.orderId ? "printable" : "blocked");
    await enter(own.id, other.orderId, own.orderId);
    expect(await failed(submit())).toMatchObject({ failedCount: 1 });
    expect(printer.calls).toEqual([]);
    expect(await row(own.id)).toMatchObject({ handed_over_at: null });
  });

  it("sends nothing when its entry for a deletion is being confirmed as gone", async () => {
    const { id, orderId } = await queued();
    await q("insert into external_copies (copy_id, order_id, kind, registered_at) values ($1, $2, 'print_vendor', clock_timestamp())", id, orderId);
    const facts = await whileOpen(
      `update external_copies set confirmed_at = date_trunc('milliseconds', clock_timestamp()), confirmed_by = 'staff', evidence_ref = 'mail' where copy_id = '${id}'`,
      () => failed(submit()),
    );
    expect(facts).toMatchObject({ failedCount: 1 });
    expect(printer.calls).toEqual([]);
    expect(await row(id)).toMatchObject({ handed_over_at: null });
  });

  it("lets nobody confirm its entry for a deletion as gone before the handover is stored", async () => {
    const { id, orderId } = await queued();
    await q("insert into external_copies (copy_id, order_id, kind, registered_at) values ($1, $2, 'print_vendor', clock_timestamp())", id, orderId);
    // Holds the handover at its commit, after all of its checks.
    await q(`create function wait_at_commit() returns trigger language plpgsql as $$ begin perform pg_advisory_xact_lock(42); return null; end $$;
      create constraint trigger wait_at_commit after update on print_jobs deferrable initially deferred
        for each row when (old.handed_over_at is null and new.handed_over_at is not null) execute function wait_at_commit()`);
    const other = new pg.Client(t.connection());
    await other.connect();
    try {
      const facts = await whileOpen("select pg_advisory_xact_lock(42)", submit, async () => {
        await expect(other.query(`set lock_timeout = 100; update external_copies set confirmed_at = date_trunc('milliseconds', clock_timestamp()),
          confirmed_by = 'staff', evidence_ref = 'mail' where copy_id = '${id}'`)).rejects.toThrow("lock timeout");
      });
      expect(facts).toMatchObject({ submitted: [id] });
    } finally {
      await other.end();
      await q("drop trigger wait_at_commit on print_jobs; drop function wait_at_commit()");
    }
  });

  it("sends nothing when a deletion begins while the links are signed", async () => {
    const { id, orderId } = await queued();
    const late = { sign: async (...args: Parameters<MediaLinkSigner["sign"]>) => { await startDeletion(t.sql, orderId); return links().sign(...args); } };
    expect(await worker({ links: late }).submit()).toBeNull();
    expect(printer.calls).toEqual([]);
    expect(await row(id)).toMatchObject({ handed_over_at: null });
  });

  it("works with a clock that is behind that of the database", async () => {
    const { id } = await queued();
    const now = Date.now;
    Date.now = () => now() - 5_000;
    try {
      expect(await submit()).toMatchObject({ submitted: [id] });
    } finally {
      Date.now = now;
    }
  });

  it("asks first when an answer was lost, and never sends such an order again", async () => {
    const { id } = await queued();
    printer.submitting = "lost";
    expect(await failed(submit())).toEqual({ failure: "print_jobs_failed", failed: [{ failure: "port_failed", printJobId: id }], failedCount: 1 });
    expect(await row(id)).toMatchObject({ status: "submitting", vendor_order_id: null });
    printer.submitting = "up";
    expect(await submit()).toBeNull(); // the lease, and the pause after a try
    await older(id, "6 minutes");
    expect(await submit()).toEqual({ submitted: [id], submittedCount: 1 });
    expect(printer.calls).toEqual([`submit ${id}`, `lookup ${id}`]);
    expect(await row(id)).toMatchObject({ status: "accepted", vendor_order_id: printer.of(id)!.vendorOrderId, attempts: 2 });
  });

  it("treats a printer that does not answer as unknown", async () => {
    const { id } = await queued();
    printer.submitting = "hangs";
    expect(await failed(worker({ timeout: 50 }).submit())).toMatchObject({ failed: [{ failure: "call_timeout", printJobId: id }] });
    expect(await row(id)).toMatchObject({ status: "submitting" });
  });

  it("sends the very same order again if the printer does not know it, for 23 hours", async () => {
    const { id } = await queued();
    printer.submitting = "down";
    const same = { sign: async () => ({ method: "GET" as const, url: "https://files.example.test/a", expiresAtMs: 0 }) };
    const submit = () => worker({ links: same }).submit();
    await failed(submit());
    const first = await row(id);
    for (const pause of ["6 minutes", "11 minutes"]) {
      await older(id, pause);
      await failed(submit());
    }
    const before = await row(id);
    expect(before).toMatchObject({ attempts: 3, handover_sha256: first.handover_sha256 });
    // 5, 10, then 20 minutes.
    const pause = (await q("select extract(epoch from next_attempt_at - now()) / 60 as minutes from print_jobs where id = $1", id))[0].minutes;
    expect(Number(pause)).toBeGreaterThan(19.5);
    expect(Number(pause)).toBeLessThan(20.1);

    await older(id, "22 hours", true);
    await failed(submit());
    expect(printer.calls.at(-1)).toBe(`submit ${id}`);
    await older(id, "1 hour", true);
    await older(id, "6 hours");
    printer.submitting = "up";
    printer.calls.length = 0;
    expect(await submit()).toBeNull();
    expect(printer.calls).toEqual([`lookup ${id}`]);
    await older(id, "30 hours", true); // the links ended too, and that is no failure
    expect(await worker().submit()).toBeNull();
    expect(printer.calls).toEqual([`lookup ${id}`, `lookup ${id}`]);
    expect(await row(id)).toMatchObject({ status: "submitting", vendor_order_id: null });
    expect(await waiting()).toEqual([{ orderId: first.order_id, reason: "print_unresolved" }]);
  });

  it("recovers once the printer is back", async () => {
    const { id } = await queued();
    printer.submitting = "down";
    await failed(submit());
    await older(id, "6 minutes");
    printer.submitting = "up";
    const later = links(() => Date.now() + 6 * 60_000); // the links are of the first time all the same
    expect(await worker({ links: later }).submit()).toEqual({ submitted: [id], submittedCount: 1 });
    expect(printer.calls).toEqual([`submit ${id}`, `lookup ${id}`, `submit ${id}`]);
  });

  it.each([
    ["the port changed", async () => { printer.version = "printer-2"; }],
    ["the address changed", (orderId: string) => q("update order_recipients set city = 'Elsewhere' where order_id = $1", orderId)],
    ["the gate no longer accepts a file", async () => { gate = async () => "needs_reevaluation"; }],
  ] as const)("sends nothing a second time when %s", async (_what, change) => {
    const { id, orderId } = await queued();
    printer.submitting = "down";
    await failed(submit());
    await older(id, "6 minutes");
    await change(orderId);
    printer.submitting = "up";
    printer.calls.length = 0;
    expect(await submit()).toBeNull();
    expect(printer.calls).toEqual([`lookup ${id}`]);
    expect(await row(id)).toMatchObject({ status: "submitting" });
  });

  it("gives up an order that the printer rejects at once, and names it", async () => {
    const [first, second] = [await queued(), await queued()];
    printer.submitting = "rejects";
    const both = [first.id, second.id].sort();
    expect(await submit()).toEqual({ rejected: expect.arrayContaining(both), rejectedCount: 2 }); // one bad address does not stop the run
    expect(await row(first.id)).toMatchObject({ status: "failed", last_error_code: "printer_rejected", lease_owner: null });
    expect(await waiting()).toEqual(expect.arrayContaining([{ orderId: first.orderId, reason: "print_failed" }]));
  });

  it("does not believe a rejection after a try that may have gone through", async () => {
    const { id } = await queued();
    printer.submitting = "down";
    await failed(submit());
    await older(id, "6 minutes");
    printer.submitting = "rejects";
    expect(await failed(submit())).toMatchObject({ failed: [{ failure: "printer_rejected", printJobId: id }] });
    expect(await row(id)).toMatchObject({ status: "submitting" });
  });

  it("ends the run when the printer is unavailable, and takes the next job in the next run", async () => {
    const ids = [(await queued()).id, (await queued()).id];
    printer.submitting = "down";
    expect(await failed(submit())).toMatchObject({ failedCount: 1 });
    expect(printer.calls).toHaveLength(1);
    await failed(submit());
    expect(new Set(printer.calls)).toEqual(new Set(ids.map((id) => `submit ${id}`)));
  });

  it("does not let a job that fails by itself hold up the others", async () => {
    const [broken, good] = [await queued(), await queued()];
    await older(broken.id, "1 minute");
    gate = async ({ orderId }) => { if (orderId === broken.orderId) throw new Error("damaged"); return "printable"; };
    expect(await failed(submit())).toMatchObject({ submitted: [good.id], failed: [{ failure: "port_failed", printJobId: broken.id }] });
  });

  it.each([["while the gate is asked", "gate"], ["while the links are signed", "links"]] as const)("sends nothing if a dispute opens %s", async (_when, where) => {
    const { id, hold } = await queued();
    if (where === "gate") gate = async () => { await hold(); return "printable"; };
    const signer = links();
    const slow = { sign: async (...args: Parameters<MediaLinkSigner["sign"]>) => { if (where === "links") await hold(); return signer.sign(...args); } };
    expect(await worker({ links: slow }).submit()).toBeNull();
    expect(printer.calls).toEqual([]);
    expect(await row(id)).toMatchObject({ handed_over_at: null });
  });

  it("looks past any number of jobs that are held", async () => {
    for (let n = 0; n < 26; n++) {
      const { id, hold } = await queued();
      await hold();
      // As after a crash between the claim and the handover.
      await force(`update print_jobs set status = 'submitting', attempts = 1, lease_owner = 'gone', lease_expires_at = now() - interval '1 hour', next_attempt_at = now() - interval '1 hour' where id = '${id}'`);
    }
    const { id } = await queued();
    expect(await submit()).toEqual({ submitted: [id], submittedCount: 1 });
  });

  it("lets one of two workers send a job", async () => {
    const { id } = await queued();
    const results = await Promise.all([worker().submit(), worker().submit()]);
    expect(results.filter(Boolean)).toEqual([{ submitted: [id], submittedCount: 1 }]);
    expect(printer.calls).toEqual([`submit ${id}`]);
  });

  it("takes a job back that another version of the worker had an hour to send", async () => {
    const { id, orderId } = await queued();
    await q("update orders set status = 'generating' where id = $1", orderId);
    gate = async () => "needs_reevaluation";
    expect(await submit()).toBeNull();
    expect(await row(id)).toMatchObject({ status: "queued" });
    await older(id, "61 minutes");
    expect(await submit()).toEqual({ returned: [id], returnedCount: 1 });
    expect(await row(id)).toMatchObject({ status: "cancelled", last_error_code: "cards_returned" });
    expect(printer.calls).toEqual([]);
    expect(await waiting()).toEqual([{ orderId, reason: "not_queued" }]);
    expect(await withdraw()).toBeNull();
  });

  it.each(["printable", "needs_reevaluation"] as const)("leaves a job alone that another worker sent while the gate said %s", async (answer) => {
    const { id } = await queued();
    await older(id, "61 minutes");
    printer.submitting = "lost";
    gate = async () => {
      gate = async () => "printable";
      await failed(submit());
      await older(id, "6 minutes");
      return answer;
    };
    expect(await submit()).toBeNull();
    expect(printer.calls).toEqual([`submit ${id}`]);
    expect(await row(id)).toMatchObject({ status: "submitting", attempts: 1 });
    expect(await submit()).toEqual({ submitted: [id], submittedCount: 1 }); // found by asking
    expect(printer.calls).toEqual([`submit ${id}`, `lookup ${id}`]);
  });

  it("names a job that is never sent", async () => {
    const { id, orderId } = await queued();
    gate = async () => "blocked";
    expect(await submit()).toBeNull();
    expect(await waiting()).toEqual([]);
    await older(id, "3 hours");
    expect(await waiting()).toEqual([{ orderId, reason: "not_sent" }]);
  });

  it("keeps the number of an order that was accepted after the job was cancelled, and cancels it there", async () => {
    const { id, orderId } = await queued();
    printer.during = () => new PostgresPrintStore(t.database).cancelPrintJob({ id });
    await submit();
    const { vendorOrderId } = printer.of(id)!;
    expect(await row(id)).toMatchObject({ status: "cancelled", vendor_order_id: vendorOrderId, withdrawal: null });
    expect(await waiting()).toEqual([{ orderId, reason: "print_cancelled" }]);
    expect(await withdraw()).toEqual({ withdrawn: [id], withdrawnCount: 1 });
    expect(await row(id)).toMatchObject({ status: "cancelled", withdrawal: "cancelled" });
    expect(await withdraw()).toBeNull();
    expect(printer.calls).toEqual([`submit ${id}`, `cancel ${id}`]);
  });

  it("ends a job that the printer itself has cancelled", async () => {
    const { id } = await queued();
    printer.submitting = "lost";
    await failed(submit());
    printer.of(id)!.canceled = true;
    await older(id, "6 minutes");
    expect(await submit()).toEqual({ canceledByPrinter: [id], canceledByPrinterCount: 1 });
    expect(await row(id)).toMatchObject({ status: "cancelled", withdrawal: "cancelled", vendor_order_id: printer.of(id)!.vendorOrderId });
    expect(await withdraw()).toBeNull();
  });

  const ends: [string, (order: { orderId: string; item: { copyId: string } }) => Promise<unknown>][] = [
    ["a full refund", ({ orderId }) => refunded(orderId)],
    ["a lost dispute", ({ orderId }) => q(`insert into disputes (stripe_dispute_id, stripe_payment_intent_id, stripe_charge_id, amount_cents, currency, reason, status, occurred_at)
      select 'dp_' || order_id, stripe_payment_intent_id, stripe_charge_id, amount_cents, currency, 'general', 'lost', now() from payments where order_id = $1`, orderId)],
    ["a cancelled order", ({ orderId }) => q("update orders set status = 'canceled' where id = $1", orderId)],
    ["a deletion", ({ orderId }) => startDeletion(t.sql, orderId)],
    ["a withdrawn card", ({ item }) => q("update card_entitlements set status = 'withdrawn' where copy_id = $1", item.copyId)],
  ];
  it.each(ends)("stops a job here and at the printer after %s", async (_cause, end) => {
    const [waits, sent] = [await queued(), await queued()];
    await older(sent.id, "1 minute");
    gate = async ({ orderId }) => (orderId === sent.orderId ? "printable" : "blocked");
    await submit();
    await end(waits);
    await end(sent);
    const result = await withdraw();
    expect(result).toEqual({ stopped: [waits.id], stoppedCount: 1, withdrawn: [sent.id], withdrawnCount: 1 });
    expect(await row(waits.id)).toMatchObject({ status: "cancelled", handed_over_at: null, withdrawal: null });
    expect(await row(sent.id)).toMatchObject({ status: "cancelled", withdrawal: "cancelled" });
    expect(printer.calls).toEqual([`submit ${sent.id}`, `cancel ${sent.id}`]);
  });

  it.each<[string, (order: { orderId: string; item: { copyId: string }; hold: () => Promise<unknown> }) => Promise<unknown>]>([
    ["an open dispute or refund", ({ hold }) => hold()],
    ["a withdrawn edition", ({ item }) => q("update edition_pointers set status = 'withdrawn' where edition_id = (select edition_id from card_entitlements where copy_id = $1)", item.copyId)],
    ["an erased address", ({ orderId }) => force(`delete from order_recipients where order_id = '${orderId}'`)],
  ])("only waits after %s, which can end or is not about the order", async (_cause, happen) => {
    const [waits, sent] = [await queued(), await queued()];
    await older(sent.id, "1 minute");
    gate = async ({ orderId }) => (orderId === sent.orderId ? "printable" : "blocked");
    await submit();
    await happen(waits);
    await happen(sent);
    gate = async () => "printable";
    expect(await submit()).toBeNull();
    expect(await withdraw()).toBeNull();
    expect(await row(waits.id)).toMatchObject({ status: "queued" });
    expect(await row(sent.id)).toMatchObject({ status: "accepted" });
  });

  it("stops an order whose answer was lost, in one run", async () => {
    const { id, orderId } = await queued();
    printer.submitting = "lost";
    await failed(submit());
    await refunded(orderId);
    expect(await withdraw()).toBeNull(); // somebody may still be sending it
    await older(id, "6 minutes");
    expect(await withdraw()).toEqual({ stopped: [id], stoppedCount: 1, withdrawn: [id], withdrawnCount: 1 });
    expect(await row(id)).toMatchObject({ status: "cancelled", withdrawal: "cancelled", vendor_order_id: printer.of(id)!.vendorOrderId });
  });

  it("asks for a day before it says that the printer never had an order", async () => {
    const { id, orderId } = await queued();
    printer.submitting = "down";
    await failed(submit());
    await refunded(orderId);
    await older(id, "6 minutes");
    expect(await withdraw()).toEqual({ stopped: [id], stoppedCount: 1 });
    expect(await withdraw()).toBeNull();
    expect(printer.calls.filter((call) => call.startsWith("lookup"))).toHaveLength(1); // the pause between two questions
    await older(id, "24 hours", true);
    expect(await withdraw()).toEqual({ notAtPrinter: [id], notAtPrinterCount: 1 });
    expect(await row(id)).toMatchObject({ status: "cancelled", withdrawal: "not_found" });
    expect(await withdraw()).toBeNull();
  });

  it("says so if it is too late, and asks once", async () => {
    const { id, orderId } = await queued();
    await submit();
    await refunded(orderId);
    printer.cancelling = "refused";
    expect(await withdraw()).toEqual({ notWithdrawn: [id], notWithdrawnCount: 1 });
    expect(await row(id)).toMatchObject({ status: "accepted", withdrawal: "refused" });
    await older(id, "1 hour");
    expect(await withdraw()).toBeNull();
  });

  it("tries a withdrawal again later if the printer is unavailable", async () => {
    const { id, orderId } = await queued();
    await submit();
    await refunded(orderId);
    printer.cancelling = "down";
    expect(await failed(withdraw())).toMatchObject({ failed: [{ failure: "port_failed", printJobId: id }] });
    printer.cancelling = "up";
    expect(await withdraw()).toBeNull();
    await older(id, "11 minutes");
    expect(await withdraw()).toEqual({ withdrawn: [id], withdrawnCount: 1 });
  });

  it("stops between two jobs when the worker shuts down", async () => {
    await queued();
    await queued();
    const stop = new AbortController();
    printer.during = () => stop.abort();
    expect(await worker().submit(stop.signal)).toMatchObject({ submittedCount: 1 });
    expect(printer.calls).toHaveLength(1);
  });

  it("names every order that went to a printer as a copy outside when the order is deleted", async () => {
    const [sent, waits] = [await queued(), await queued()];
    gate = async ({ orderId }) => (orderId === sent.orderId ? "printable" : "blocked");
    printer.submitting = "down";
    await failed(submit()); // it may have arrived
    for (const { orderId } of [sent, waits]) await startDeletion(t.sql, orderId);
    const store = new PostgresDeletionStore(t.database, () => Promise.reject(new Error()));
    const own = { copyId: uid("external"), kind: "ai_vendor" as const };
    await withdraw();
    const { copies } = await store.closeExternalCopies({ orderId: sent.orderId, copies: [own] });
    expect(copies.map(({ copyId, kind }) => ({ copyId, kind }))).toEqual(expect.arrayContaining([own, { copyId: sent.id, kind: "print_vendor" }]));
    expect(copies).toHaveLength(2);
    expect((await store.closeExternalCopies({ orderId: sent.orderId, copies: [{ copyId: sent.id, kind: "print_vendor" }] })).copies).toHaveLength(2);
    expect((await store.closeExternalCopies({ orderId: waits.orderId, copies: [] })).copies).toEqual([]);
  });

  it("never says that an order is not there when its number is known", async () => {
    const { id } = await queued();
    await submit();
    await q("update print_jobs set status = 'cancelled' where id = $1", id);
    const store = new PostgresPrinterStore(t.database);
    expect(await store.endWithdrawal(id, "not_found")).toBe(false);
    expect(await row(id)).toMatchObject({ withdrawal: null });
    expect(await withdraw()).toEqual({ withdrawn: [id], withdrawnCount: 1 });
  });

  it("does not migrate a database in which somebody claimed a job of this printer by hand", async () => {
    const [check] = (await readFile("drizzle/0020_print_handover.sql", "utf8")).split("--> statement-breakpoint");
    await force("delete from print_job_items; delete from print_jobs");
    await queued();
    await q(check!);
    await q("update print_jobs set status = 'submitting', attempts = 1, lease_owner = 'w', lease_expires_at = now() + interval '5 minutes'");
    await expect(q(check!)).rejects.toThrow("settle it first");

    // A claim that commits while the migration waits for it.
    await force("update print_jobs set status = 'queued', attempts = 0, lease_owner = null, lease_expires_at = null");
    const other = new pg.Client(t.connection());
    await other.connect();
    try {
      await expect(whileOpen(
        "update print_jobs set status = 'submitting', attempts = 1, lease_owner = 'w', lease_expires_at = now() + interval '5 minutes'",
        () => other.query(check!),
      )).rejects.toThrow("settle it first");
    } finally {
      await other.end();
    }
  });

  it("keeps the facts of a handover in the database", async () => {
    const { id, orderId } = await queued();
    const hash = "a".repeat(64);
    const set = (what: string) => q(`update print_jobs set ${what} where id = $1`, id);
    await expectRefused(set(`handed_over_at = now(), handover_sha256 = '${hash}'`), "print_jobs_handover");
    await expectRefused(set("handed_over_at = now()"), "print_jobs_handover");
    await expectRefused(set("withdrawal = 'cancelled'"), "print_jobs_withdrawal_check");
    await expectRefused(set("withdraw_after = now()"), "print_jobs_withdrawal_check");
    await expectRefused(set("last_error_code = 'cards_returned'"), "print_jobs_returned_check");
    await set("status = 'submitting', attempts = 1, lease_owner = 'w', lease_expires_at = now() + interval '5 minutes'");
    await expectRefused(set("handed_over_at = clock_timestamp()"), "print_jobs_handover_check");
    await expectRefused(set(`handed_over_at = clock_timestamp() - interval '11 minutes', handover_sha256 = '${hash}'`), "print_jobs_handover");
    await expectRefused(set(`handed_over_at = clock_timestamp() + interval '1 minute', handover_sha256 = '${hash}'`), "print_jobs_handover");
    await set(`handed_over_at = clock_timestamp(), handover_sha256 = '${hash}'`);
    await expectRefused(set(`handover_sha256 = '${"b".repeat(64)}'`), "print_jobs_frozen");
    await expectRefused(set("handed_over_at = null, handover_sha256 = null"), "print_jobs_frozen");
    await expectRefused(set("status = 'cancelled', last_error_code = 'cards_returned'"), "print_jobs_returned_check");
    await set("status = 'cancelled', withdrawal = 'refused'");
    await expectRefused(set("withdrawal = 'cancelled'"), "print_jobs_frozen");
    const [line] = await q("select * from print_jobs where id = $1", id);
    await expectRefused(insert(t.sql, "print_jobs", { ...line, id: uid("print"), idempotency_key: uid("key"), status: "queued", attempts: 0, withdrawal: null, order_id: orderId }), "print_jobs_start_queued");
  });
});
