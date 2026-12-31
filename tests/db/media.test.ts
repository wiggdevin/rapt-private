import { expect, it } from "vitest";
import { PostgresDeletionStore } from "../../src/db/deletion-store.js";
import { DEFAULT_DELETION_HORIZON_LIMITS } from "../../src/deletion/horizon.js";
import { openHarness } from "./deletion-fixture.js";
import { insert, pay, seedOrder, sha256, startDeletion, uid, type Client, type Row } from "./fixtures.js";
import { describeWithDatabase, expectRefused, twoConnections } from "./support.js";

describeWithDatabase("media grants, jobs and copies", (t) => {
  const q = (text: string, values: unknown[] = []) => t.sql.query(text, values);
  const asApp = async (work: () => Promise<void>) => {
    await q("set role rapt_app");
    try {
      await work();
    } finally {
      await q("reset role");
    }
  };
  const change = (id: string, fields: string, c: Client = t.sql) =>
    c.query(`update mode_b_jobs set ${fields} where id = $1`, [id]);
  const status = (id: string, next: string, c: Client = t.sql) =>
    c.query("update mode_b_jobs set status = $2 where id = $1", [id, next]);
  const claim = (id: string, duration = "1 minute", c: Client = t.sql) =>
    c.query(`update mode_b_jobs set status = 'running', lease_owner = 'worker', run_count = run_count + 1,
      lease_expires_at = clock_timestamp() + $2::interval where id = $1`, [id, duration]);
  const renew = "lease_expires_at = clock_timestamp() + interval '2 minutes'";
  const seed = async (paid = true, lines = 1) => {
    const order = await seedOrder(t.sql, { lines });
    const { intent, charge } = paid ? await pay(t.sql, order) : { intent: "", charge: "" };
    const { rows: [line] } = await q("select id, edition_id from order_items where order_id = $1 and line_number = 1", [order]);
    const item = line.id as string;
    const edition = line.edition_id as string;
    const key = (attempt: number) => `staging/${order}/1/${attempt}`;
    const link = { order_id: order, order_generation: 1 };
    const grant = (attempt: number, extra: Row = {}, c: Client = t.sql) =>
      insert(c, "staging_upload_grants", {
        id: uid("grant"), ...link, order_item_id: item, attempt, object_key: key(attempt), max_bytes: 1000,
        expires_at: new Date(Date.now() + 60_000), ...extra,
      });
    const job = async (attempt: number, extra: Row = {}) => {
      const id = uid("job");
      await insert(t.sql, "mode_b_jobs", { id, ...link, attempt, staging_key: key(attempt), ...extra });
      return id;
    };
    const queue = async (attempt: number) => {
      await grant(attempt);
      return job(attempt);
    };
    const promote = (promotion_id = uid("promotion"), c: Client = t.sql) =>
      insert(c, "media_promotions", { ...link, promotion_id, final_key: `orders/${order}/final.png`, registered_at: new Date() });
    return { order, intent, charge, item, edition, link, key, grant, job, queue, promote };
  };
  type Sale = Awaited<ReturnType<typeof seed>>;
  const card = async (s: Sale) => {
    const [batch, key, copy] = [uid("batch"), uid("key"), uid("copy")];
    await insert(t.sql, "edition_pointers", {
      edition_id: s.edition, design_id: uid("design"), bundle_sha256: sha256(s.edition),
      bundle_url: "https://cdn.example.test/art", min_shell_version: "1",
    });
    await insert(t.sql, "card_batches", { id: batch, edition_id: s.edition, key_id: key, quantity: 1 });
    await insert(t.sql, "card_entitlements", {
      ...s.link, order_item_id: s.item, copy_id: copy, batch_id: batch, key_id: key,
      edition_id: s.edition, secret_hmac_hex: sha256(copy),
    });
    return copy;
  };

  const ineligible = "media_order_ineligible";
  const stops: [string, string, (c: Client, s: Sale) => Promise<unknown>][] = [
    ["refund", ineligible, (c, s) => c.query("update orders set status = 'refunded' where id = $1", [s.order])],
    ["lost dispute", ineligible, (c, s) => insert(c, "disputes", {
      stripe_dispute_id: uid("dp"), stripe_charge_id: s.charge, amount_cents: 900, currency: "USD",
      status: "lost", reason: "general", occurred_at: new Date(),
    })],
    ["full refund", ineligible, (c, s) => insert(c, "refunds", {
      stripe_refund_id: uid("re"), stripe_payment_intent_id: s.intent, amount_cents: 900,
      currency: "USD", status: "succeeded", occurred_at: new Date(),
    })],
    ["refunded charge", ineligible, (c, s) => insert(c, "refund_totals", {
      event_id: uid("evt"), stripe_charge_id: s.charge, charged_cents: 900, refunded_cents: 900,
      fully_refunded: true, currency: "USD",
    })],
    ["payment restriction", ineligible, (c, s) =>
      insert(c, "payment_restrictions", { stripe_charge_id: s.charge, hold: "dispute" })],
    ["pending hold", ineligible, (c, s) =>
      insert(c, "pending_restrictions", { event_id: uid("evt"), stripe_payment_intent_id: s.intent, hold: "refund" })],
    ["withdrawn edition", "media_edition_restricted", (c, s) =>
      c.query("update edition_pointers set status = 'withdrawn' where edition_id = $1", [s.edition])],
    ["withdrawn card", "media_card_ineligible", (c, s) =>
      c.query("update card_entitlements set status = 'withdrawn' where order_item_id = $1", [s.item])],
    ["pending card", "media_card_ineligible", (c, s) =>
      c.query("update card_entitlements set status = 'pending_durable' where order_item_id = $1", [s.item])],
    ["deletion", "order_not_active", (c, s) => startDeletion(c, s.order)],
  ];
  const prepare = async (s: Sale) => {
    const queued = await s.queue(1);
    const running = await s.queue(2);
    await claim(running);
    const passed = await s.queue(3);
    await claim(passed);
    await status(passed, "qa_passed");
    const flagged = await s.queue(4);
    await claim(flagged);
    await status(flagged, "qa_flagged");
    const failed = await s.queue(5);
    await status(failed, "failed");
    await s.grant(6);
    return { queued, running, passed, flagged, failed };
  };
  const blocked = async (s: Sale, jobs: Awaited<ReturnType<typeof prepare>>, rule: string) => {
    await expectRefused(s.grant(7), rule);
    await expectRefused(s.job(6), rule);
    await expectRefused(claim(jobs.queued), rule);
    await expectRefused(change(jobs.running, renew), rule);
    await expectRefused(status(jobs.running, "qa_passed"), rule);
    await expectRefused(status(jobs.flagged, "qa_passed"), rule);
    await expectRefused(status(jobs.passed, "promoted"), rule);
    await expectRefused(status(jobs.failed, "queued"), rule);
    await expectRefused(s.promote(), rule);
  };
  const stopJobs = async ({ queued, running, passed }: Awaited<ReturnType<typeof prepare>>) => {
    await status(queued, "cancelled");
    await status(running, "failed");
    await status(passed, "rejected_stale");
    expect((await q(`select status, lease_owner, lease_expires_at, completed_at is not null as done
      from mode_b_jobs where id in ($1, $2, $3) order by status`, [queued, running, passed])).rows).toEqual([
      { status: "cancelled", lease_owner: null, lease_expires_at: null, done: true },
      { status: "failed", lease_owner: null, lease_expires_at: null, done: false },
      { status: "rejected_stale", lease_owner: null, lease_expires_at: null, done: true },
    ]);
  };

  it.each(stops)("blocks grants, progress and final keys after %s but allows stopping and release", async (_, rule, stop) => {
    const s = await seed();
    await card(s);
    await asApp(async () => {
      const jobs = await prepare(s);
      await s.promote("prior");
      await stop(t.sql, s);
      await blocked(s, jobs, rule);
      await stopJobs(jobs);
      await q("update media_promotions set released_at = now() where order_id = $1 and promotion_id = 'prior'", [s.order]);
      await insert(t.sql, "media_promotions", { order_id: s.order, promotion_id: "unused", released_at: new Date() });
    });
  });

  it("refuses unpaid and payment_failed orders before a grant or job can exist", async () => {
    const s = await seed(false);
    for (const state of ["pending_payment", "payment_failed"]) {
      await q("update orders set status = $2 where id = $1", [s.order, state]);
      await expectRefused(s.grant(1), ineligible);
      await expectRefused(s.job(1), ineligible);
      await expectRefused(s.promote(), ineligible);
    }
  });

  it("refuses even pre-existing job progress on a payment_failed order", async () => {
    const s = await seed();
    const jobs = await prepare(s);
    // A paid order cannot normally become payment_failed. Model restored job history in
    // this disposable database, then exercise the ordinary application role and all guards.
    await q("begin");
    try {
      await q("alter table orders disable trigger orders_guard, disable trigger orders_write_once");
      await q("update orders set status = 'payment_failed', paid_at = null where id = $1", [s.order]);
      await q("alter table orders enable trigger orders_guard, enable trigger orders_write_once");
      await q("commit");
    } catch (error) {
      await q("rollback");
      throw error;
    }
    await asApp(() => blocked(s, jobs, ineligible));
  });

  it("keeps registration and release for fences without a sale", async () => {
    const order_id = uid("fence");
    await insert(t.sql, "order_fences", { order_id });
    await asApp(async () => {
      const row = { order_id, promotion_id: "before", order_generation: 1, final_key: `orders/${order_id}/a.png`, registered_at: new Date() };
      await insert(t.sql, "media_promotions", row);
      await startDeletion(t.sql, order_id);
      await expectRefused(insert(t.sql, "media_promotions", { ...row, promotion_id: "after" }), "order_not_active");
      await q("update media_promotions set released_at = now() where order_id = $1", [order_id]);
    });
  });

  it("checks the grant's line, and every line for a final key without a line id", async () => {
    const s = await seed(true, 2);
    await card(s);
    const { rows: [other] } = await q("select id from order_items where order_id = $1 and line_number = 2", [s.order]);
    await q("update edition_pointers set status = 'pending_durable' where edition_id = $1", [s.edition]);
    await expectRefused(s.grant(1), "media_edition_restricted");
    await s.grant(2, { order_item_id: other.id });
    await claim(await s.job(2));
    await expectRefused(s.promote(), "media_edition_restricted");
  });

  it("keeps terminal rows through DELETED and releases a promotion just once", async () => {
    const harness = await openHarness(t, (db, append) => new PostgresDeletionStore(db, append));
    try {
      const { store, clock } = await harness.open();
      const s = await seed();
      const orderId = s.order;
      const limits = DEFAULT_DELETION_HORIZON_LIMITS;
      expect(await store.authorizeStagingGrant({ orderId, limits })).toMatchObject({ ok: true });
      const jobs = await prepare(s);
      const promoted = await s.queue(8);
      await claim(promoted);
      await status(promoted, "qa_passed");
      await status(promoted, "promoted");
      await s.promote("key");
      await store.beginDeletion({ orderId, horizonMs: 1000 });
      await store.releasePromotion(orderId, "key");
      const when = async () => (await q("select released_at from media_promotions where order_id = $1", [orderId])).rows;
      const first = await when();
      expect(first).toEqual([{ released_at: expect.any(Date) }]);
      await clock.advance(100);
      await store.releasePromotion(orderId, "key");
      expect(await when()).toEqual(first);
      await store.recordDurableDeleteOrder(orderId, 2);
      await store.markDurableDeleteRecorded(orderId);
      const sweep = async (kind: "first" | "second") => {
        const begun = await store.beginSweep({ orderId, kind });
        if (!begun.ok) throw new Error(begun.reason);
        return store.recordSweep({ orderId, seq: begun.ticket.seq, leftovers: 0 });
      };
      expect(await sweep("first")).toMatchObject({ ok: true });
      await store.closeExternalCopies({ orderId, copies: [] });
      await clock.advance(3_600_000);
      expect(await sweep("second")).toMatchObject({ ok: true, receipt: { status: "FINAL" } });
      await asApp(async () => {
        await blocked(s, jobs, "order_not_active");
        await stopJobs(jobs);
        for (const id of [promoted, jobs.queued, jobs.passed]) {
          for (const field of ["ai_vendor_job_id = 'late'", "priority = 0", "last_error_code = 'late'", "status = 'failed'"]) {
            await expectRefused(change(id, field), "mode_b_jobs_terminal");
          }
        }
        await expect(q("delete from mode_b_jobs where order_id = $1", [orderId])).rejects.toMatchObject({ code: "42501" });
      });
      await store.releasePromotion(orderId, "unused");
      expect(await store.listPromotions(orderId)).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  it("binds a positive, one-hour grant and a single job to the exact key and line", async () => {
    const s = await seed();
    const other = await seed();
    const issued_at = new Date(Date.now() - 1000);
    const expiry = (ms: number) => ({ issued_at, expires_at: new Date(issued_at.getTime() + ms) });
    await expectRefused(s.grant(1, expiry(0)), "staging_upload_grants_expiry_check");
    await expectRefused(s.grant(1, expiry(3_600_001)), "staging_upload_grants_expiry_check");
    await expectRefused(s.grant(1, { order_item_id: other.item }), "staging_upload_grants_item_fk");
    await expectRefused(s.grant(1, { max_bytes: 0 }), "staging_upload_grants_numbers_check");
    await expectRefused(s.grant(0), "staging_upload_grants_numbers_check");
    await expectRefused(s.grant(1, { object_key: s.key(2) }), "staging_upload_grants_key_check");
    await expectRefused(s.grant(1, { order_generation: 2 }), "order_not_active");
    await expectRefused(s.job(1), "mode_b_jobs_grant_fk");
    await s.grant(1, expiry(3_600_000));
    await expect(s.grant(1)).rejects.toMatchObject({ code: "23505" });
    await expectRefused(s.job(1, { staging_key: other.key(1) }), "mode_b_jobs_staging_key_check");
    await expectRefused(s.job(1, { status: "promoted" }), "mode_b_jobs_start_queued");
    await expectRefused(s.job(1, { run_count: 1 }), "mode_b_jobs_start_queued");
    await expectRefused(s.job(1, { ai_vendor_job_id: "vendor_0" }), "mode_b_jobs_start_queued");
    await expectRefused(s.job(1, { completed_at: new Date() }), "mode_b_jobs_completed_check");
    await expectRefused(s.job(1, { lease_owner: "worker" }), "mode_b_jobs_lease_check");
    await s.job(1);
    await expectRefused(s.job(1), "mode_b_jobs_attempt_idx");
  });

  it("counts claims and expired renewals, freezes identity and only promotes after QA", async () => {
    const s = await seed();
    const id = await s.queue(1);
    for (const field of ["id = 'other'", "order_id = 'other'", "order_generation = 2", "attempt = 2", "staging_key = 'other'", "created_at = now()"]) {
      await expectRefused(change(id, field), "mode_b_jobs_frozen");
    }
    await asApp(async () => {
      await expectRefused(status(id, "promoted"), "mode_b_jobs_transition");
      await expectRefused(status(id, "running"), "mode_b_jobs_runs");
      await expectRefused(change(id, "status = 'running', run_count = 1"), "mode_b_jobs_lease_check");
      await expectRefused(change(id, "last_error_code = 'free text'"), "mode_b_jobs_error_code_check");
      await expectRefused(change(id, "ai_vendor_job_id = 'a@example.test'"), "mode_b_jobs_ids_check");
      await claim(id);
      await change(id, "ai_vendor_job_id = 'vendor_0'");
      await status(id, "failed");
      await status(id, "queued");
      await claim(id, "100 milliseconds");
      await q("select pg_sleep(0.12)");
      await expectRefused(change(id, renew), "mode_b_jobs_runs");
      await expectRefused(status(id, "qa_passed"), "mode_b_jobs_lease_check");
      await claim(id);
      await expectRefused(claim(id), "mode_b_jobs_lease_held");
      await expectRefused(change(id, "lease_owner = 'other'"), "mode_b_jobs_lease_held");
      await expectRefused(change(id, "lease_expires_at = now()"), "mode_b_jobs_lease_held");
      await change(id, renew);
      await expectRefused(change(id, "ai_vendor_job_id = null"), "mode_b_jobs_frozen");
      await expectRefused(change(id, "ai_vendor_job_id = 'vendor_2'"), "mode_b_jobs_frozen");
      await expectRefused(status(id, "promoted"), "mode_b_jobs_transition");
      await status(id, "qa_flagged");
      await expectRefused(change(id, "run_count = 1"), "mode_b_jobs_runs");
      await status(id, "qa_passed");
      await status(id, "promoted");
      await expectRefused(change(id, "status = status"), "mode_b_jobs_terminal");
      expect((await q(`select run_count, lease_owner, lease_expires_at, completed_at is not null as done,
        updated_at > created_at as touched from mode_b_jobs where id = $1`, [id])).rows)
        .toEqual([{ run_count: 3, lease_owner: null, lease_expires_at: null, done: true, touched: true }]);
    });
  });

  it("cannot take over an expired lease after a hold, even with a new run", async () => {
    const s = await seed();
    const id = await s.queue(1);
    await claim(id, "100 milliseconds");
    await insert(t.sql, "payment_restrictions", { stripe_charge_id: s.charge, hold: "refund" });
    await q("select pg_sleep(0.12)");
    await expectRefused(claim(id), ineligible);
    await status(id, "cancelled");
  });

  it("enforces live uniqueness, safe internal keys, digests and one deletion", async () => {
    const s = await seed();
    const id = uid("media");
    const copy = (extra: Row = {}) => insert(t.sql, "registered_media_copies", {
      id, ...s.link, location: "internal", reference: s.key(1), content_sha256: sha256(id), ...extra,
    });
    await expectRefused(copy({ order_item_id: (await seed()).item }), "registered_media_copies_item_fk");
    for (const reference of ["orders/other/a", `orders/${s.order}/../other`, `staging/${s.order}/a@example.test`]) {
      await expectRefused(copy({ reference }), "registered_media_copies_internal_key_check");
    }
    await expectRefused(copy({ content_sha256: "wrong" }), "registered_media_copies_sha256_check");
    await expectRefused(copy({ registered_by: "free text" }), "registered_media_copies_ids_check");
    await expectRefused(copy({ deleted_at: new Date() }), "registered_media_copies_start_live");
    await copy({ order_item_id: s.item });
    await expectRefused(copy({ id: uid("media") }), "registered_media_copies_reference_idx");
    await expectRefused(q("update registered_media_copies set order_item_id = null where id = $1", [id]), "registered_media_copies_frozen");
    await asApp(async () => {
      await q("update registered_media_copies set deleted_at = null where id = $1", [id]);
      const { rows: [stillLive] } = await q("select deleted_at is null as live from registered_media_copies where id = $1", [id]);
      expect(stillLive.live).toBe(true);
      const remove = () => q("update registered_media_copies set deleted_at = '1999-01-01T00:00:00Z' where id = $1", [id]);
      await remove();
      const { rows: [stamped] } = await q("select deleted_at >= registered_at as valid from registered_media_copies where id = $1", [id]);
      expect(stamped.valid).toBe(true);
      await expectRefused(remove(), "registered_media_copies_frozen");
      await expectRefused(q("update registered_media_copies set deleted_at = null where id = $1", [id]), "registered_media_copies_frozen");
      await copy({ id: uid("media") });
      await startDeletion(t.sql, s.order);
      await expectRefused(copy({ id: uid("media"), reference: `orders/${s.order}/file.png` }), "order_not_active");
    });
  });

  it("requires a distinct confirmed external copy for the same order and kind", async () => {
    const s = await seed();
    const other = await seed();
    await asApp(async () => {
      const external = async (order_id: string, kind: string) => {
        const copy_id = uid("ext");
        await insert(t.sql, "external_copies", { copy_id, order_id, kind, registered_at: new Date() });
        return copy_id;
      };
      const id = uid("media");
      const copy = (external_copy_id: string | null, extra: Row = {}) => insert(t.sql, "registered_media_copies", {
        id, ...s.link, location: "ai_vendor", reference: "asset_1", external_copy_id, ...extra,
      });
      const rule = "registered_media_copies_confirmation";
      await expectRefused(copy(null), rule);
      await expectRefused(copy(await external(other.order, "ai_vendor")), rule);
      await expectRefused(copy(await external(s.order, "print_vendor")), rule);
      const first = await external(s.order, "ai_vendor");
      const second = await external(s.order, "ai_vendor");
      await copy(first);
      const remove = () => q("update registered_media_copies set deleted_at = now() where id = $1", [id]);
      const confirm = (key: string) => q(`update external_copies set confirmed_at = rapt_deletion_clock(),
        confirmed_by = 'worker', evidence_ref = 'receipt_1' where copy_id = $1`, [key]);
      await expectRefused(remove(), rule);
      await confirm(second);
      await expectRefused(remove(), rule);
      await confirm(first);
      await remove();
      await expectRefused(copy(first, { id: uid("media") }), "registered_media_copies_external_key");
    });
  });

  it("uses invoker rights, limits updates and retains every table", async () => {
    expect((await q(`select proname from pg_proc where pronamespace = 'public'::regnamespace
      and proname ~ '^rapt_media_' and prosecdef`)).rows).toEqual([]);
    const grants = {
      staging_upload_grants: [],
      registered_media_copies: ["deleted_at"],
      mode_b_jobs: ["ai_vendor_job_id", "available_at", "last_error_code", "lease_expires_at", "lease_owner", "priority", "run_count", "status"],
    };
    for (const [table, columns] of Object.entries(grants)) {
      const result = await q(`select column_name from information_schema.column_privileges
        where table_schema = 'public' and table_name = $1 and grantee = 'rapt_app' and privilege_type = 'UPDATE' order by 1`, [table]);
      expect(result.rows.map(r => r.column_name)).toEqual(columns);
      await asApp(async () => {
        await expect(q(`delete from ${table}`)).rejects.toMatchObject({ code: "42501" });
        await expect(q(`update ${table} set id = id`)).rejects.toMatchObject({ code: "42501" });
      });
    }
  });

  it("checks every timestamp against both calendar bounds, including trigger-maintained dates", async () => {
    for (const table of ["staging_upload_grants", "registered_media_copies", "mode_b_jobs"]) {
      const { rows } = await q(`select column_name from information_schema.columns where table_schema = 'public'
        and table_name = $1 and data_type = 'timestamp with time zone'`, [table]);
      const { rows: [check] } = await q("select pg_get_constraintdef(oid) as rule from pg_constraint where conname = $1", [table + "_times_check"]);
      const columns = rows.map(r => r.column_name);
      await q(`create temp table bounds (${columns.join(" timestamptz, ")} timestamptz, constraint bounds_check ${check.rule})`);
      for (const column of columns) {
        for (const at of ["-infinity", "1969-12-31", "10000-01-01", "infinity"]) {
          await expectRefused(q(`insert into bounds (${column}) values ($1)`, [at]), "bounds_check");
        }
      }
      await q("drop table bounds");
    }
  });

  it("requires READ COMMITTED for all three eligibility paths", async () => {
    const s = await seed();
    const id = await s.queue(1);
    for (const write of [() => s.grant(2), () => claim(id), () => s.promote()]) {
      await q("begin isolation level repeatable read");
      try {
        await expectRefused(write(), "read_committed_required");
      } finally {
        await q("rollback");
      }
    }
  });

  it("rechecks grants, claims, promotions and qa_passed -> promoted at commit", async () => {
    const s = await seed();
    const id = await s.queue(1);
    const passed = await s.queue(2);
    await claim(passed);
    await status(passed, "qa_passed");
    for (const write of [() => s.grant(3), () => claim(id), () => s.promote(), () => status(passed, "promoted")]) {
      await q("begin");
      try {
        await write();
        await insert(t.sql, "payment_restrictions", { stripe_charge_id: s.charge, hold: "refund" });
        await expectRefused(q("commit"), ineligible);
      } finally {
        await q("rollback");
      }
    }
  });

  it("blocks line grants and jobs when an order-bound card is restricted", async () => {
    const s = await seed(true, 2);
    const copyId = uid("copy");
    const batch = uid("batch");
    const key = uid("key");
    await insert(t.sql, "edition_pointers", {
      edition_id: s.edition, design_id: uid("design"), bundle_sha256: sha256(s.edition),
      bundle_url: "https://cdn.example.test/art", min_shell_version: "1",
    });
    await insert(t.sql, "card_batches", { id: batch, edition_id: s.edition, key_id: key, quantity: 1 });
    await insert(t.sql, "card_entitlements", {
      ...s.link, order_item_id: null, copy_id: copyId, batch_id: batch, key_id: key,
      edition_id: s.edition, secret_hmac_hex: sha256(copyId),
    });
    const id = await s.queue(1);
    await q("update card_entitlements set status = 'withdrawn' where copy_id = $1", [copyId]);
    await expectRefused(s.grant(2), "media_card_ineligible");
    await expectRefused(claim(id), "media_card_ineligible");
  });

  it("supports PostgresDeletionStore.registerPromotion on paid orders, replays, restrictions and release immutability", async () => {
    const harness = await openHarness(t, (db, append) => new PostgresDeletionStore(db, append));
    try {
      const { store, overlap, lookups } = await harness.open();
      const s = await seed();
      const req = { orderId: s.order, generation: 1, promotionId: "promo-1", finalKey: `orders/${s.order}/final.png` };
      expect(await store.registerPromotion(req)).toEqual({ ok: true });
      expect(await store.registerPromotion(req)).toEqual({ ok: true });
      await store.releasePromotion(s.order, "released-first");
      await expectRefused(
        q("update media_promotions set order_generation = 1, final_key = $2, registered_at = now() where order_id = $1 and promotion_id = 'released-first'",
          [s.order, `orders/${s.order}/other.png`]),
        "append_only",
      );
      await insert(t.sql, "payment_restrictions", { stripe_charge_id: s.charge, hold: "refund" });
      // Replay of the already-registered row returns before INSERT.
      expect(await store.registerPromotion(req)).toEqual({ ok: true });
      // Fresh promotion after a hold is refused by the new eligibility guard.
      await expectRefused(
        store.registerPromotion({ ...req, promotionId: "promo-2", finalKey: `orders/${s.order}/final-2.png` }),
        ineligible,
      );
      // Store retries 40001 cleanly when a concurrent orders lock is taken just before COMMIT.
      const s2 = await seed();
      await twoConnections(t, async (_worker, writer) => {
        const before = lookups();
        let res: unknown;
        let release: Promise<void> | undefined;
        try {
          const overlapped = await overlap(
            async () => {
              res = await store.registerPromotion({
                orderId: s2.order, generation: 1, promotionId: "promo-retry", finalKey: `orders/${s2.order}/retry.png`,
              });
            },
            async () => {
              await writer.query("select 1 from orders where id = $1 for no key update", [s2.order]);
              release = (async () => {
                const deadline = Date.now() + 2_000;
                while (lookups() < before + 7 && Date.now() < deadline) {
                  await new Promise((resolve) => setTimeout(resolve, 2));
                }
                await writer.query("rollback").catch(() => {});
              })();
            },
            6,
          );
          expect(overlapped).toBe(true);
          expect(lookups()).toBeGreaterThanOrEqual(before + 7);
          expect(res).toEqual({ ok: true });
        } finally {
          await release;
          await writer.query("rollback").catch(() => {});
        }
      });
    } finally {
      await harness.close();
    }
  });

  it("freezes ai_vendor_job_id on a failed job after hold and deletion", async () => {
    const held = await seed();
    const heldId = await held.queue(1);
    await status(heldId, "failed");
    await insert(t.sql, "payment_restrictions", { stripe_charge_id: held.charge, hold: "refund" });
    await asApp(async () => {
      await expectRefused(change(heldId, "ai_vendor_job_id = 'vendor_late'"), "mode_b_jobs_frozen");
    });

    const s = await seed();
    const nullId = await s.queue(1);
    await status(nullId, "failed");
    const keepId = await s.queue(2);
    await claim(keepId);
    await change(keepId, "ai_vendor_job_id = 'vendor_keep'");
    await status(keepId, "failed");
    await startDeletion(t.sql, s.order);
    await asApp(async () => {
      await expectRefused(change(nullId, "ai_vendor_job_id = 'vendor_late'"), "mode_b_jobs_frozen");
      await expectRefused(change(keepId, "ai_vendor_job_id = 'vendor_other'"), "mode_b_jobs_frozen");
    });
  });

  it.each(stops)("yields to a concurrent %s in either order", async (_, rule, stop) => {
    const s = await seed();
    await card(s);
    const id = await s.queue(1);
    await twoConnections(t, async (worker, writer) => {
      await worker.query("set local lock_timeout = '250ms'");
      await stop(writer, s);
      await expect(claim(id, "1 minute", worker)).rejects.toMatchObject({ code: "40001" });
      await writer.query("rollback");
    });
    await twoConnections(t, async (worker, writer) => {
      await writer.query("set local lock_timeout = '250ms'");
      await claim(id, "1 minute", worker);
      await stop(writer, s);
      await writer.query("commit");
      await expectRefused(worker.query("commit"), rule);
    });
  });

  it.each(stops)("yields qa_passed -> promoted to a concurrent %s in either order", async (_, rule, stop) => {
    const s = await seed();
    await card(s);
    const id = await s.queue(1);
    await claim(id);
    await status(id, "qa_passed");
    await twoConnections(t, async (worker, writer) => {
      await worker.query("set local lock_timeout = '250ms'");
      await stop(writer, s);
      await expect(status(id, "promoted", worker)).rejects.toMatchObject({ code: "40001" });
      await writer.query("rollback");
    });
    await twoConnections(t, async (worker, writer) => {
      await writer.query("set local lock_timeout = '250ms'");
      await status(id, "promoted", worker);
      await stop(writer, s);
      await writer.query("commit");
      await expectRefused(worker.query("commit"), rule);
    });
  });

  it("serializes media_promotions inserts against concurrent restriction, order lock at commit, and deletion", async () => {
    // Concurrent restriction held first -> NOWAIT probe raises 40001 (not deadlock).
    await twoConnections(t, async (worker, writer) => {
      const s = await seed();
      await worker.query("set local lock_timeout = '250ms'");
      await insert(writer, "payment_restrictions", { stripe_charge_id: s.charge, hold: "refund" });
      await expect(s.promote(uid("promotion"), worker)).rejects.toMatchObject({ code: "40001" });
      await writer.query("rollback");
    });
    // Concurrent orders lock held first -> NOWAIT probe raises 40001 (not deadlock).
    await twoConnections(t, async (worker, writer) => {
      const s = await seed();
      await worker.query("set local lock_timeout = '250ms'");
      await writer.query("select 1 from orders where id = $1 for no key update", [s.order]);
      await expect(s.promote(uid("promotion"), worker)).rejects.toMatchObject({ code: "40001" });
      await writer.query("rollback");
    });
    // Concurrent orders lock taken AFTER insert, before COMMIT -> deferred trigger raises 40001 at COMMIT.
    await twoConnections(t, async (worker, writer) => {
      const s = await seed();
      await worker.query("set local lock_timeout = '250ms'");
      await s.promote(uid("promotion"), worker);
      await writer.query("select 1 from orders where id = $1 for no key update", [s.order]);
      await expect(worker.query("commit")).rejects.toMatchObject({ code: "40001" });
      await writer.query("rollback");
    });
    // media_promotions_active holds order_fences FOR UPDATE -> concurrent deletion waits/fails cleanly.
    await twoConnections(t, async (worker, writer) => {
      const s = await seed();
      await writer.query("set local lock_timeout = '200ms'");
      await s.promote(uid("promotion"), worker);
      await expect(startDeletion(writer, s.order)).rejects.toMatchObject({ code: "55P03" });
      await worker.query("commit");
    });
    // Concurrent payment restriction commits -> deferred check refuses promotion.
    await twoConnections(t, async (worker, writer) => {
      const s = await seed();
      await writer.query("set local lock_timeout = '250ms'");
      await s.promote(uid("promotion"), worker);
      await insert(writer, "payment_restrictions", { stripe_charge_id: s.charge, hold: "refund" });
      await writer.query("commit");
      await expectRefused(worker.query("commit"), ineligible);
    });
  });
});
