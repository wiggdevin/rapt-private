import { beforeEach, expect, it } from "vitest";
import { PostgresPrintStore } from "../../src/db/index.js";
import { insert, pay, recipientRow, seedOrder, sha256, uid } from "./fixtures.js";
import { describeWithDatabase, expectRefused } from "./support.js";

describeWithDatabase("Postgres print store", (t) => {
  let store: PostgresPrintStore;
  beforeEach(() => { store = new PostgresPrintStore(t.database); });

  const sale = async () => {
    const orderId = await seedOrder(t.sql, { lines: 1 });
    const { charge } = await pay(t.sql, orderId);
    await insert(t.sql, "order_recipients", recipientRow(orderId));
    const { rows: [item] } = await t.sql.query("select id, edition_id from order_items where order_id = $1", [orderId]);
    const edition_id = item.edition_id;
    const [batch, keyId, copyId] = [uid("batch"), uid("key"), uid("copy")];
    await insert(t.sql, "edition_pointers", {
      edition_id, design_id: uid("design"), bundle_sha256: sha256(edition_id),
      bundle_url: "https://cdn.example.test/art", min_shell_version: "1",
    });
    await insert(t.sql, "card_batches", { id: batch, edition_id, key_id: keyId, quantity: 1 });
    await insert(t.sql, "card_entitlements", {
      order_id: orderId, order_generation: 1, order_item_id: item.id, copy_id: copyId,
      edition_id, batch_id: batch, key_id: keyId, secret_hmac_hex: sha256(copyId),
    });
    const job = {
      id: uid("print"), orderId, orderGeneration: 1, vendor: "prodigi", idempotencyKey: uid("key"),
      fulfillmentMode: "ship_to_buyer_blank_envelope", items: [{ orderItemId: item.id, copyId, artworkSha256: sha256(copyId) }],
    };
    const hold = () => insert(t.sql, "payment_restrictions", { stripe_charge_id: charge, hold: "refund" });
    return { job, hold };
  };
  const claim = (leaseMs = 60_000) => store.claimNextPrintJob({ leaseOwner: "worker", leaseMs });
  const read = async (id: string) => (await t.sql.query(`select status, attempts, lease_owner, vendor_order_id,
    submitted_at, shipped_at, delivered_at from print_jobs where id = $1`, [id])).rows[0];

  it("claims once, checks the worker and attempt, and binds progress to the accepted vendor order", async () => {
    const { job } = await sale();
    const { id } = job;
    await store.enqueuePrintJob(job);
    const lease = { id, leaseOwner: "worker", attempts: 1 };
    expect(await claim()).toMatchObject({ ...lease, status: "submitting" });
    expect(await claim()).toBeNull();
    const vendorOrderId = uid("vendor");
    for (const stale of [{ ...lease, leaseOwner: "other" }, { ...lease, attempts: 0 }]) {
      expect(await store.markSubmitting(stale)).toBe(false);
      expect(await store.recordPrintSubmitted({ ...stale, vendorOrderId })).toBe(false);
      expect(await store.recordPrintOutcome({ ...stale, status: "failed", lastErrorCode: "timeout" })).toBe(false);
      expect(await store.cancelPrintJob(stale)).toBe(false);
    }
    expect(await store.markSubmitting({ ...lease, leaseMs: 120_000 })).toBe(true);
    expect(await store.recordPrintSubmitted({ ...lease, vendorOrderId })).toBe(true);
    expect(await store.recordPrintSubmitted({ ...lease, vendorOrderId: uid("other") })).toBe(false);
    expect(await store.recordPrintOutcome({ id, vendorOrderId: uid("other"), status: "shipped" })).toBe(false);
    const firstShip = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
    expect(await store.recordPrintOutcome({ id, vendorOrderId, status: "in_production" })).toBe(true);
    expect(await store.recordPrintOutcome({ id, vendorOrderId, status: "shipped", occurredAt: firstShip })).toBe(true);
    // Duplicate shipped and delayed in_production must not regress status or rewrite shipped_at.
    expect(await store.recordPrintOutcome({ id, vendorOrderId, status: "shipped", occurredAt: new Date(Date.UTC(2026, 0, 3)) })).toBe(false);
    expect(await store.recordPrintOutcome({ id, vendorOrderId, status: "in_production" })).toBe(false);
    expect((await read(id)).shipped_at).toEqual(firstShip);
    expect(await store.recordPrintOutcome({ id, vendorOrderId, status: "delivered" })).toBe(true);
    expect(await read(id)).toEqual({
      status: "delivered", attempts: 1, lease_owner: null, vendor_order_id: vendorOrderId,
      submitted_at: expect.any(Date), shipped_at: firstShip, delivered_at: expect.any(Date),
    });
    expect(await store.cancelPrintJob({ id })).toBe(false);
  });

  it("allows a vendor failure report from shipped status", async () => {
    const { job } = await sale();
    await store.enqueuePrintJob(job);
    const lease = (await claim())!;
    const vendorOrderId = uid("vendor");
    expect(await store.recordPrintSubmitted({ ...lease, vendorOrderId })).toBe(true);
    expect(await store.recordPrintOutcome({ id: job.id, vendorOrderId, status: "shipped" })).toBe(true);
    expect(await store.recordPrintOutcome({ id: job.id, vendorOrderId, status: "failed", lastErrorCode: "carrier_lost" })).toBe(true);
    expect(await read(job.id)).toMatchObject({ status: "failed", lease_owner: null });
  });

  it("skips a locked job, preserves its key across reclaim, and rechecks holds before handoff", async () => {
    const { job, hold } = await sale();
    const { id } = job;
    await store.enqueuePrintJob(job);
    await t.sql.query("begin");
    try {
      await t.sql.query("select id from print_jobs where id = $1 for update", [id]);
      expect(await claim()).toBeNull();
    } finally {
      await t.sql.query("rollback");
    }
    const first = (await claim(100))!;
    await t.sql.query("select pg_sleep(0.11)");
    expect(await store.markSubmitting(first)).toBe(false);
    const next = (await claim())!;
    expect(next).toMatchObject({ id, attempts: 2, idempotencyKey: job.idempotencyKey });
    expect(await store.recordPrintSubmitted({ ...first, vendorOrderId: uid("vendor") })).toBe(false);
    await hold();
    await expectRefused(store.markSubmitting(next), "print_jobs_order_ineligible");
    expect(await store.cancelPrintJob(next)).toBe(true);
    expect(await read(id)).toMatchObject({ status: "cancelled", lease_owner: null });
  });

  it("rolls back invalid lines and defers >maxSkips held queued jobs to claim eligible work", async () => {
    const heldIds: string[] = [];
    for (let i = 0; i < 27; i++) {
      const held = await sale();
      if (i === 0) {
        const wrong = { ...held.job.items[0]!, copyId: uid("other") };
        await expectRefused(store.enqueuePrintJob({ ...held.job, items: [wrong] }), "print_jobs_card_ineligible");
      }
      await store.enqueuePrintJob({ ...held.job, nextAttemptAt: new Date(Date.now() - 10_000) });
      await held.hold();
      heldIds.push(held.job.id);
    }
    const other = await sale();
    await store.enqueuePrintJob({ ...other.job, nextAttemptAt: new Date(Date.now() - 5_000) });
    const skipped: Array<[string, string]> = [];
    expect(await store.claimNextPrintJob({
      leaseOwner: "worker",
      leaseMs: 60_000,
      onSkipped: (skippedId, constraint) => { skipped.push([skippedId, constraint]); },
    })).toMatchObject({ id: other.job.id, status: "submitting", attempts: 1 });
    expect(skipped).toHaveLength(27);
    expect(skipped.every(([, constraint]) => constraint === "print_jobs_order_ineligible")).toBe(true);
    const { rows: deferred } = await t.sql.query(
      "select id, status, attempts, next_attempt_at from print_jobs where id = any($1::text[])",
      [heldIds],
    );
    expect(deferred).toHaveLength(27);
    expect(deferred.every((r) => r.status === "queued" && r.attempts === 0 && r.next_attempt_at.getTime() > Date.now() + 60_000)).toBe(true);
    expect(await store.cancelPrintJob({ id: heldIds[0]! })).toBe(true);
    expect(await store.cancelPrintJob({ id: heldIds[0]! })).toBe(false);
    expect(await store.cancelPrintJob({ id: other.job.id })).toBe(true);
    await t.sql.query("update print_jobs set status = 'cancelled' where id = any($1::text[])", [heldIds.slice(1)]);
  });

  it("leaves a job without an address in the queue and says why", async () => {
    const { job } = await sale();
    await t.sql.query("set session_replication_role = replica");
    await t.sql.query("delete from order_recipients where order_id = $1", [job.orderId]);
    await t.sql.query("set session_replication_role = origin");
    await store.enqueuePrintJob(job);
    const skipped: string[][] = [];
    expect(await store.claimNextPrintJob({ leaseOwner: "worker", leaseMs: 60_000, onSkipped: (...skip) => { skipped.push(skip); } })).toBeNull();
    expect(skipped).toEqual([[job.id, "print_jobs_need_recipient"]]);
    expect(await read(job.id)).toMatchObject({ status: "queued", attempts: 0 });
    expect(await store.cancelPrintJob({ id: job.id })).toBe(true);
  });

  it("accepts a late vendor acknowledgement after a hold", async () => {
    const { job, hold } = await sale();
    await store.enqueuePrintJob(job);
    const lease = (await claim())!;
    await hold();
    expect(await store.recordPrintSubmitted({ ...lease, vendorOrderId: uid("vendor") })).toBe(true);
    expect(await read(job.id)).toMatchObject({ status: "accepted", lease_owner: null });
  });
});
