import { beforeEach, expect, it } from "vitest";
import { PostgresMediaStore } from "../../src/db/index.js";
import { insert, pay, seedOrder, startDeletion, uid } from "./fixtures.js";
import { describeWithDatabase, expectRefused } from "./support.js";

describeWithDatabase("Postgres media store", (t) => {
  let store: PostgresMediaStore;
  beforeEach(() => { store = new PostgresMediaStore(t.database); });

  const sale = async () => {
    const orderId = await seedOrder(t.sql, { lines: 1 });
    const { charge } = await pay(t.sql, orderId);
    const { rows: [item] } = await t.sql.query("select id from order_items where order_id = $1", [orderId]);
    const order = { orderId, orderGeneration: 1 };
    const grant = {
      ...order, id: uid("grant"), orderItemId: item.id, attempt: 1, objectKey: `staging/${orderId}/1/1`,
      maxBytes: 4096, expiresAt: new Date(Date.now() + 60_000),
    };
    const job = { ...order, id: uid("job"), stagingKey: grant.objectKey, attempt: 1 };
    return { grant, job, order, charge };
  };
  const claim = (leaseMs = 60_000) => store.claimNextModeBJob({ leaseOwner: "worker", leaseMs });

  it("binds the exact grant, fences worker writes, records one vendor ID and promotes only after QA", async () => {
    const { grant, job } = await sale();
    await expectRefused(store.enqueueModeBJob(job), "mode_b_jobs_grant_fk");
    await expectRefused(store.recordUploadGrant({ ...grant, objectKey: grant.objectKey + "0" }), "staging_upload_grants_key_check");
    await store.recordUploadGrant(grant);
    await store.enqueueModeBJob(job);
    const { id } = job;
    const lease = { id, leaseOwner: "worker", runCount: 1 };
    expect(await claim()).toMatchObject({ ...lease, status: "running" });
    expect(await claim()).toBeNull();
    expect(await store.renewModeBJobLease({ ...lease, leaseMs: 120_000 })).toBe(true);
    for (const stale of [{ ...lease, runCount: 0 }, { ...lease, leaseOwner: "other" }]) {
      expect(await store.renewModeBJobLease({ ...stale, leaseMs: 180_000 })).toBe(false);
      expect(await store.recordVendorJobId({ ...stale, aiVendorJobId: uid("vendor") })).toBe(false);
      expect(await store.transitionModeBJob({ ...stale, status: "qa_passed" })).toBe(false);
    }
    const aiVendorJobId = uid("vendor");
    expect(await store.recordVendorJobId({ ...lease, aiVendorJobId })).toBe(true);
    expect(await store.recordVendorJobId({ ...lease, aiVendorJobId: uid("other") })).toBe(false);
    expect(await store.transitionModeBJob({ id, status: "qa_passed" })).toBe(false);
    await expectRefused(store.transitionModeBJob({ ...lease, status: "promoted" }), "mode_b_jobs_transition");
    expect(await store.transitionModeBJob({ ...lease, status: "qa_passed" })).toBe(true);
    expect(await store.transitionModeBJob({ id, status: "promoted" })).toBe(true);
    expect(await store.transitionModeBJob({ id, status: "cancelled" })).toBe(false);
    const result = await t.sql.query(`select status, run_count, lease_owner, completed_at, ai_vendor_job_id
      from mode_b_jobs where id = $1`, [id]);
    expect(result.rows[0]).toEqual({
      status: "promoted", run_count: 1, lease_owner: null, completed_at: expect.any(Date), ai_vendor_job_id: aiVendorJobId,
    });
  });

  it("returns false when recording a vendor job id after lease expiry so the caller reconciles", async () => {
    const { grant, job } = await sale();
    await store.recordUploadGrant(grant);
    await store.enqueueModeBJob(job);
    const lease = (await claim(250))!;
    await t.sql.query("select pg_sleep(0.30)");
    expect(await store.recordVendorJobId({ ...lease, aiVendorJobId: uid("vendor") })).toBe(false);
    expect(await store.transitionModeBJob({ id: job.id, status: "failed", lastErrorCode: "expired" })).toBe(true);
    expect(await store.transitionModeBJob({ id: job.id, status: "failed", lastErrorCode: "expired" })).toBe(false);
    expect(await store.transitionModeBJob({ id: job.id, status: "cancelled" })).toBe(true);
  });

  it("reclaims expired work and allows a stop after a payment hold or deletion", async () => {
    const { grant, job, charge } = await sale();
    await store.recordUploadGrant(grant);
    await store.enqueueModeBJob(job);
    const { id } = job;
    expect(await claim(100)).toMatchObject({ id, runCount: 1 });
    await t.sql.query("select pg_sleep(0.11)");
    const lease = { id, leaseOwner: "worker", runCount: 2 };
    expect(await claim()).toMatchObject(lease);
    expect(await store.transitionModeBJob({ ...lease, runCount: 1, status: "failed" })).toBe(false);
    await insert(t.sql, "payment_restrictions", { stripe_charge_id: charge, hold: "refund" });
    await expectRefused(store.renewModeBJobLease({ ...lease, leaseMs: 120_000 }), "media_order_ineligible");
    await expectRefused(store.transitionModeBJob({ ...lease, status: "qa_passed" }), "media_order_ineligible");
    await startDeletion(t.sql, job.orderId);
    expect(await store.transitionModeBJob({ id, status: "rejected_stale" })).toBe(true);
  });

  it("skips a locked job and skips a held head job to claim eligible work behind it", async () => {
    const { grant, job, charge } = await sale();
    const other = await sale();
    await store.recordUploadGrant(grant);
    await store.enqueueModeBJob({ ...job, availableAt: new Date(Date.now() - 10_000) });
    await t.sql.query("begin");
    try {
      await t.sql.query("select id from mode_b_jobs where id = $1 for update", [job.id]);
      expect(await claim()).toBeNull();
    } finally {
      await t.sql.query("rollback");
    }
    await insert(t.sql, "payment_restrictions", { stripe_charge_id: charge, hold: "dispute" });
    const skippedOnly: Array<[string, string]> = [];
    expect(await store.claimNextModeBJob({
      leaseOwner: "worker",
      leaseMs: 60_000,
      onSkipped: (id, constraint) => { skippedOnly.push([id, constraint]); },
    })).toBeNull();
    expect(skippedOnly).toEqual([[job.id, "media_order_ineligible"]]);
    await store.recordUploadGrant(other.grant);
    await store.enqueueModeBJob({ ...other.job, availableAt: new Date(Date.now() - 5_000) });
    const skipped: Array<[string, string]> = [];
    const last: Array<[string, string]> = [];
    await expectRefused(store.claimNextModeBJob({
      leaseOwner: "worker", leaseMs: 60_000, maxSkips: 0, onSkipped: (...skip) => { last.push(skip); },
    }), "media_order_ineligible");
    expect(last).toEqual([[job.id, "media_order_ineligible"]]);
    const firstClaim = (await store.claimNextModeBJob({
      leaseOwner: "worker",
      leaseMs: 60_000,
      excludeIds: [job.id],
    }))!;
    expect(firstClaim).toMatchObject({ id: other.job.id, status: "running", runCount: 1 });
    expect(await store.transitionModeBJob({ id: other.job.id, leaseOwner: "worker", runCount: firstClaim.runCount, status: "queued" })).toBe(true);
    expect(await store.claimNextModeBJob({
      leaseOwner: "worker",
      leaseMs: 60_000,
      onSkipped: (id, constraint) => { skipped.push([id, constraint]); },
    })).toMatchObject({ id: other.job.id, status: "running", runCount: 2 });
    expect(skipped).toEqual([[job.id, "media_order_ineligible"]]);
    expect(await store.transitionModeBJob({ id: job.id, status: "cancelled" })).toBe(true);
    expect(await store.transitionModeBJob({ id: job.id, status: "cancelled" })).toBe(false);
    expect(await store.transitionModeBJob({ id: other.job.id, status: "cancelled" })).toBe(true);
  });

  it("records internal deletion once and requires the linked external confirmation", async () => {
    const { order, grant } = await sale();
    const internal = { id: uid("media") };
    await store.registerMediaCopy({ ...internal, ...order, location: "internal", reference: grant.objectKey });
    expect(await store.markMediaCopyDeleted(internal)).toBe(true);
    expect(await store.markMediaCopyDeleted(internal)).toBe(false);
    const externalCopyId = uid("external");
    await insert(t.sql, "external_copies", {
      copy_id: externalCopyId, order_id: order.orderId, kind: "ai_vendor", registered_at: new Date(),
    });
    const external = { id: uid("media") };
    await store.registerMediaCopy({ ...external, ...order, location: "ai_vendor", externalCopyId, reference: uid("asset") });
    await expectRefused(store.markMediaCopyDeleted(external), "registered_media_copies_confirmation");
    await t.sql.query(`update external_copies set confirmed_at = rapt_deletion_clock(), confirmed_by = 'worker',
      evidence_ref = 'receipt_1' where copy_id = $1`, [externalCopyId]);
    expect(await store.markMediaCopyDeleted(external)).toBe(true);
  });
});
