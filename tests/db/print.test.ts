import { expect, it } from "vitest";
import { PostgresDeletionStore } from "../../src/db/deletion-store.js";
import { openHarness } from "./deletion-fixture.js";
import { insert, pay, recipientRow, seedOrder, sha256, startDeletion, uid, type Client, type Row } from "./fixtures.js";
import { describeWithDatabase, expectRefused, twoConnections } from "./support.js";

describeWithDatabase("card-bound printing", (t) => {
  const q = (text: string, values: unknown[] = []) => t.sql.query(text, values);
  const job = async (order_id: string, extra: Row = {}) => {
    const id = uid("job");
    await insert(t.sql, "print_jobs", {
      id, order_id, order_generation: 1, vendor: "prodigi", idempotency_key: uid("key"),
      fulfillment_mode: "ship_to_buyer_blank_envelope", ...extra,
    });
    return id;
  };
  const claim = (id: string, client: Client = t.sql, duration = "1 minute") =>
    client.query(`update print_jobs set status = 'submitting', attempts = attempts + 1,
      lease_owner = 'worker', lease_expires_at = clock_timestamp() + $2::interval where id = $1`, [id, duration]);
  const change = (id: string, fields: string) => q(`update print_jobs set ${fields} where id = $1`, [id]);
  const cardFor = async (order: string, id: string, number: number) => {
    const { rows: [item] } = await q("select id, edition_id from order_items where order_id = $1 and line_number = $2", [order, number]);
    const edition = item.edition_id as string;
    const [batch, key] = [uid("batch"), uid("key")];
    await insert(t.sql, "edition_pointers", {
      edition_id: edition, design_id: uid("design"), bundle_sha256: sha256(edition),
      bundle_url: "https://cdn.example.test/bundle", min_shell_version: "1.0.0",
    });
    await insert(t.sql, "card_batches", { id: batch, edition_id: edition, key_id: key, quantity: 10 });
    const card = async (extra: Row = {}) => {
      const copy = uid("copy");
      await insert(t.sql, "card_entitlements", {
        copy_id: copy, order_id: order, order_item_id: item.id, order_generation: 1, edition_id: edition,
        batch_id: batch, key_id: key, secret_hmac_hex: sha256(uid("hmac")), ...extra,
      });
      return copy;
    };
    const copy = await card();
    const line = (bound = copy, extra: Row = {}) => ({
      print_job_id: id, order_item_id: item.id, order_id: order, copy_id: bound, artwork_sha256: sha256(bound), ...extra,
    });
    return { edition, copy, line, card };
  };
  const seed = async (withLine = true, lines = 1) => {
    const order = await seedOrder(t.sql, { lines });
    const { intent, charge } = await pay(t.sql, order);
    await insert(t.sql, "order_recipients", recipientRow(order));
    const id = await job(order);
    const first = await cardFor(order, id, 1);
    if (withLine) await insert(t.sql, "print_job_items", first.line());
    return { id, order, intent, charge, ...first };
  };

  it("checks the order before requiring lines, including orders that cannot activate a card", async () => {
    const order = await seedOrder(t.sql, { lines: 1 });
    await expectRefused(job(order, { order_generation: 2 }), "order_not_active");
    await expectRefused(job(order, { attempts: 1 }), "print_jobs_start_queued");
    const id = await job(order);
    await expectRefused(claim(id), "print_jobs_order_ineligible");
    await q("update orders set status = 'payment_failed' where id = $1", [order]);
    await expectRefused(claim(id), "print_jobs_order_ineligible");
  });

  it("refuses both deleting and deleted generations, but still records cancellation", async () => {
    const harness = await openHarness(t, (database, append) => new PostgresDeletionStore(database, append));
    try {
      const { store, clock } = await harness.open();
      const { order: orderId, id } = await seed();
      await store.beginDeletion({ orderId, horizonMs: 1_000 });
      await expectRefused(claim(id), "order_not_active");
      await store.recordDurableDeleteOrder(orderId, 2);
      await store.markDurableDeleteRecorded(orderId);
      const sweep = async (kind: "first" | "second") => {
        const begun = await store.beginSweep({ orderId, kind });
        if (!begun.ok) throw new Error(begun.reason);
        return store.recordSweep({ orderId, seq: begun.ticket.seq, leftovers: 0 });
      };
      expect(await sweep("first")).toMatchObject({ ok: true });
      await store.closeExternalCopies({ orderId, copies: [] });
      await clock.advance(1_000);
      expect(await sweep("second")).toMatchObject({ ok: true, receipt: { status: "FINAL" } });
      await expectRefused(claim(id), "order_not_active");
      await change(id, "status = 'cancelled'");
    } finally {
      await harness.close();
    }
  });

  it("binds artwork to one physical copy and allows a replacement on a new job", async () => {
    const { id, order, copy, card, line } = await seed();
    const other = await job(order);
    const replacement = await card();
    const add = (bound: string, extra: Row = {}) =>
      insert(t.sql, "print_job_items", line(bound, { print_job_id: other, ...extra }));
    await expectRefused(add(replacement), "print_item_single_open_job");
    await expectRefused(insert(t.sql, "print_job_items", line(replacement)), "print_job_items_quantity");
    await q("update card_entitlements set status = 'withdrawn' where copy_id = $1", [copy]);
    await expectRefused(claim(id), "print_jobs_card_ineligible");
    await change(id, "status = 'cancelled'");
    await expectRefused(add(copy), "print_jobs_card_ineligible");
    await expectRefused(add((await seed()).copy), "print_jobs_card_ineligible");
    await expectRefused(add(await card({ order_item_id: null })), "print_jobs_card_ineligible");
    await expectRefused(add(await card({ status: "pending_durable" })), "print_jobs_card_ineligible");
    await expectRefused(add(replacement, { artwork_sha256: sha256(copy) }), "print_job_items_artwork_bound");
    await add(replacement);
    await claim(other);
  });

  it("holds off an erasure while a claim is open, and the claim while an erasure is", async () => {
    const [claimed, erased] = [await seed(), await seed()];
    const left = await seed();
    const buyer = async (order: string) => (await q("select customer_id as id from orders where id = $1", [order])).rows[0].id as string;
    const erase = (client: Client, id: string) => client.query("select rapt_erase_customer($1, $2)", [id, sha256(id)]);
    const buyers = [await buyer(claimed.order), await buyer(erased.order)] as const;
    await twoConnections(t, async (worker, eraser) => {
      await claim(claimed.id, worker);
      await expect(erase(eraser, buyers[0])).rejects.toMatchObject({ code: "40001" });
      await worker.query("commit");
    });
    await twoConnections(t, async (worker, eraser) => {
      await erase(eraser, buyers[1]);
      await expect(claim(erased.id, worker)).rejects.toMatchObject({ code: "40001" });
      await eraser.query("commit");
    });
    await expectRefused(claim(erased.id), "print_jobs_need_recipient");

    // After a claim as well: no longer lease, and no second attempt. What the vendor took still counts.
    await claim(left.id, t.sql, "300 milliseconds");
    await erase(t.sql, await buyer(left.order));
    await expectRefused(change(left.id, "lease_expires_at = lease_expires_at + interval '1 minute'"), "print_jobs_need_recipient");
    await q("select pg_sleep(0.31)");
    await expectRefused(claim(left.id), "print_jobs_need_recipient");
    await change(left.id, "status = 'accepted', vendor_order_id = 'vendor_left'");
  });

  it("requires an active edition at insert and on every attempt", async () => {
    const { id, edition, line } = await seed();
    await claim(id, t.sql, "100 milliseconds");
    await q("update edition_pointers set status = 'pending_durable' where edition_id = $1", [edition]);
    await expectRefused(insert(t.sql, "print_job_items", line()), "print_jobs_edition_restricted");
    await q("select pg_sleep(0.11)");
    await expectRefused(claim(id), "print_jobs_edition_restricted");
    await change(id, "status = 'accepted', vendor_order_id = 'vendor_late'");
  });

  it("requires READ COMMITTED and validates every line of a multi-edition job", async () => {
    const { id, order, line } = await seed(false, 2);
    await expectRefused(claim(id), "print_jobs_need_items");
    await q("begin isolation level repeatable read");
    try {
      await expectRefused(claim(id), "read_committed_required");
    } finally {
      await q("rollback");
    }
    await expectRefused(insert(t.sql, "print_job_items", line(undefined, { copies: 2 })), "print_job_items_copies_check");
    await insert(t.sql, "print_job_items", line());
    const second = await cardFor(order, id, 2);
    await insert(t.sql, "print_job_items", second.line());
    await q("update card_entitlements set status = 'pending_durable' where copy_id = $1", [second.copy]);
    await expectRefused(claim(id), "print_jobs_card_ineligible");
    await expectRefused(job(order, { vendor_order_id: "free text" }), "print_jobs_ids_check");
    await expectRefused(change(id, "last_error_code = 'free text'"), "print_jobs_error_code_check");
  });

  it("checks the combined amount of successful refunds even before the order status changes", async () => {
    const { id, intent } = await seed();
    const refund = (amount_cents: number) => insert(t.sql, "refunds", {
      stripe_refund_id: uid("re"), stripe_payment_intent_id: intent, status: "succeeded",
      amount_cents, currency: "USD", occurred_at: new Date(),
    });
    await refund(450);
    await claim(id);
    await refund(450);
    await expectRefused(change(id, "lease_expires_at = lease_expires_at + interval '1 minute'"), "print_jobs_order_ineligible");
  });

  it("increments attempts only on claim, protects leases and accepts only forward vendor transitions", async () => {
    const { id } = await seed();
    const refused = (fields: string, rule: string) => expectRefused(change(id, fields), rule);
    await refused("status = 'accepted'", "print_jobs_transition");
    await refused("attempts = 1", "print_jobs_attempts");
    await refused("status = 'submitting', attempts = 1", "print_jobs_lease_check");
    await refused("status = 'submitting', attempts = 2", "print_jobs_attempts");
    await claim(id, t.sql, "100 milliseconds");
    await q("select pg_sleep(0.11)");
    await refused("lease_expires_at = now() + interval '1 minute'", "print_jobs_attempts");
    await claim(id);
    await expectRefused(claim(id), "print_jobs_lease_held");
    await refused("lease_owner = 'other'", "print_jobs_attempts");
    await refused("lease_expires_at = now()", "print_jobs_lease_check");
    await refused("status = 'queued'", "print_jobs_no_requeue");
    await change(id, "lease_expires_at = lease_expires_at + interval '1 minute'");
    await refused("attempts = 1", "print_jobs_attempts");
    await refused("status = 'accepted'", "print_jobs_vendor_order_check");
    await change(id, "status = 'accepted', vendor_order_id = 'vendor_ok'");
    expect((await q("select attempts, lease_owner, lease_expires_at from print_jobs where id = $1", [id])).rows)
      .toEqual([{ attempts: 2, lease_owner: null, lease_expires_at: null }]);
    await refused("vendor_order_id = 'other'", "print_jobs_frozen");
    await change(id, "status = 'in_production'");
    await refused("status = 'accepted'", "print_jobs_transition");
    await change(id, "status = 'shipped'");
    await change(id, "status = 'delivered'");
    await refused("status = 'cancelled'", "print_jobs_terminal");
  });

  it("allows only the listed application updates and keeps both tables", async () => {
    expect((await q(`select proname from pg_proc where pronamespace = 'public'::regnamespace
      and proname ~ '^rapt_print_' and prosecdef`)).rows).toEqual([]);
    const writable = async (table: string) => (await q(`select column_name from information_schema.column_privileges
      where table_schema = 'public' and table_name = $1 and grantee = 'rapt_app' and privilege_type = 'UPDATE'
      order by column_name`, [table])).rows.map((r) => r.column_name);
    expect(await writable("print_jobs")).toEqual(["attempts", "attention", "cost_cents", "delivered_at", "follow_after", "fulfillment_mode",
      "handed_over_at", "handover_sha256", "last_error_code", "lease_expires_at", "lease_owner", "next_attempt_at", "shipped_at",
      "status", "submitted_at", "vendor_order_id", "withdraw_after", "withdrawal"]);
    expect(await writable("print_job_items")).toEqual(["artwork_sha256"]);
    const { id, copy, line } = await seed(false);
    await q("set role rapt_app");
    try {
      await insert(t.sql, "print_job_items", line(copy, { artwork_sha256: null }));
      await expectRefused(claim(id), "print_jobs_need_artwork");
      const bind = (digest: string) => q("update print_job_items set artwork_sha256 = $2 where print_job_id = $1", [id, digest]);
      await bind(sha256(copy));
      await expectRefused(bind(sha256("different")), "print_job_items_frozen");
      await claim(id);
      await expectRefused(bind(sha256(copy)), "print_job_items_frozen");
      for (const table of ["print_jobs", "print_job_items"]) {
        await expect(q(`delete from ${table} where false`)).rejects.toMatchObject({ code: "42501" });
      }
      await expect(change(id, "order_generation = 2")).rejects.toMatchObject({ code: "42501" });
      await expect(q("update print_job_items set copy_id = copy_id where false")).rejects.toMatchObject({ code: "42501" });
    } finally {
      await q("reset role");
    }
  });

  type Sale = Awaited<ReturnType<typeof seed>>;
  const stops: [string, string, (client: Client, sale: Sale) => Promise<unknown>][] = [
    ["card withdrawal", "print_jobs_card_ineligible", (c, s) =>
      c.query("update card_entitlements set status = 'withdrawn' where copy_id = $1", [s.copy])],
    ["edition withdrawal", "print_jobs_edition_restricted", (c, s) =>
      c.query("update edition_pointers set status = 'withdrawn' where edition_id = $1", [s.edition])],
    ["deletion", "order_not_active", (c, s) => startDeletion(c, s.order)],
    ["canceled order", "print_jobs_order_ineligible", (c, s) =>
      c.query("update orders set status = 'canceled' where id = $1", [s.order])],
    ["refunded order", "print_jobs_order_ineligible", (c, s) =>
      c.query("update orders set status = 'refunded' where id = $1", [s.order])],
    ["pending restriction", "print_jobs_order_ineligible", (c, s) =>
      insert(c, "pending_restrictions", { event_id: uid("evt"), stripe_payment_intent_id: s.intent, hold: "refund" })],
    ["permanent restriction", "print_jobs_order_ineligible", (c, s) =>
      insert(c, "payment_restrictions", { stripe_charge_id: s.charge, hold: "dispute" })],
    ["lost dispute", "print_jobs_order_ineligible", (c, s) => insert(c, "disputes", {
      stripe_dispute_id: uid("dp"), stripe_charge_id: s.charge, status: "lost", reason: "general",
      amount_cents: 900, currency: "USD", occurred_at: new Date(),
    })],
    ["full refund", "print_jobs_order_ineligible", (c, s) => insert(c, "refunds", {
      stripe_refund_id: uid("re"), stripe_payment_intent_id: s.intent, status: "succeeded",
      amount_cents: 900, currency: "USD", occurred_at: new Date(),
    })],
    ["refunded charge", "print_jobs_order_ineligible", (c, s) => insert(c, "refund_totals", {
      event_id: uid("evt"), stripe_charge_id: s.charge, charged_cents: 900, refunded_cents: 900,
      fully_refunded: true, currency: "USD",
    })],
  ];
  it.each(stops)("yields immediately to a concurrent %s and refuses after commit", async (_, rule, stop) => {
    const sale = await seed();
    await twoConnections(t, async (writer, worker) => {
      await worker.query("set local lock_timeout = '250ms'");
      await stop(writer, sale);
      await expect(claim(sale.id, worker)).rejects.toMatchObject({ code: "40001" });
      await writer.query("commit");
    });
    await expectRefused(claim(sale.id), rule);
  });

  it.each(stops)("lets a %s overtake an uncommitted claim", async (_, rule, stop) => {
    const sale = await seed();
    await twoConnections(t, async (worker, writer) => {
      await writer.query("set local lock_timeout = '250ms'");
      await claim(sale.id, worker);
      await stop(writer, sale);
      await writer.query("commit");
      await expectRefused(worker.query("commit"), rule);
    });
    expect((await q("select status, attempts from print_jobs where id = $1", [sale.id])).rows)
      .toEqual([{ status: "queued", attempts: 0 }]);
  });
});
