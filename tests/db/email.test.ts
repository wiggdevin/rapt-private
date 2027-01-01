import { createHmac, randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { EMAIL_TEMPLATE_NAMES } from "../../src/emails/render.js";
import { insert, pay, seedOrder, sha256, startDeletion, uid, type Client, type Row } from "./fixtures.js";
import { describeWithDatabase, expectRefused, twoConnections } from "./support.js";

const fulfillment = ["order_confirmation", "card_shipped", "gift_received", "print_delayed", "card_delivered"];
const lifecycle = ["refund_issued", "order_cancelled", "playback_turned_off"];
const request = "deletion_request_received";
const receipt = "deletion_receipt";

it("accounts for every renderer template exactly once", () => {
  expect([...fulfillment, ...lifecycle, request, receipt].sort()).toEqual([...EMAIL_TEMPLATE_NAMES].sort());
});

describeWithDatabase("transactional email", (t) => {
  const q = (text: string, values: unknown[] = []) => t.sql.query(text, values);
  beforeEach(async () => void await q("set role rapt_app"));
  afterEach(async () => void await q("reset role"));

  const hmacKey = randomBytes(32);
  const hmac = (order: string) => createHmac("sha256", hmacKey).update(`${order}@example.test`).digest("hex");
  const seed = async (lines = 1) => {
    const order = await seedOrder(t.sql, { lines });
    const { intent, charge } = await pay(t.sql, order);
    const { rows } = await q("select id, edition_id from order_items where order_id = $1 order by line_number", [order]);
    for (const { id, edition_id } of rows) {
      const [batch, key, copy] = [uid("batch"), uid("key"), uid("copy")];
      await insert(t.sql, "edition_pointers", {
        edition_id, design_id: uid("design"), bundle_sha256: sha256(edition_id),
        bundle_url: "https://cdn.example.test/art", min_shell_version: "1",
      });
      await insert(t.sql, "card_batches", { id: batch, edition_id, key_id: key, quantity: 1 });
      await insert(t.sql, "card_entitlements", {
        order_id: order, order_generation: 1, order_item_id: id, copy_id: copy,
        edition_id, batch_id: batch, key_id: key, secret_hmac_hex: sha256(copy),
      });
    }
    return { order, intent, charge, item: rows[0].id, edition: rows[0].edition_id };
  };
  const enqueue = async (order: string, template = "order_confirmation", fields: Row = {}) => {
    const id = uid("mail");
    await insert(t.sql, "email_outbox", {
      id, template_name: template, idempotency_key: `${template}/${id}`, order_id: order, order_generation: 1,
      recipient_email: `${order}@example.test`, recipient_email_hmac: hmac(order), ...fields,
    });
    return id;
  };
  const claim = (id: string, duration = "1 minute", c: Client = t.sql, token = uid("lease")) =>
    c.query(`update email_outbox set status = 'sending', attempts = attempts + 1, lease_token = $2,
      lease_expires_at = clock_timestamp() + $3::interval where id = $1 returning attempts, uncertain_since_at, lease_token`,
    [id, token, duration]);
  const change = (id: string, fields: string) => q(`update email_outbox set ${fields} where id = $1`, [id]);
  const acknowledge = (id: string, provider = uid("message")) =>
    q("update email_outbox set status = 'sent', provider_message_id = $2, sent_at = now() where id = $1", [id, provider]);
  const suppress = (order: string, reason: string, c: Client = t.sql) =>
    insert(c, "email_suppressions", { email_hmac_hex: hmac(order), reason });

  it("requires typed references and freezes the relational order, line and generation", async () => {
    const { order, item } = await seed();
    await expectRefused(enqueue(order, "unknown"), "email_outbox_template_check");
    for (const fields of [{ order_id: null }, { order_generation: null }, { order_id: null, order_generation: null }]) {
      await expectRefused(enqueue(order, "gift_received", fields), "email_outbox_generation_check");
    }
    await expectRefused(enqueue(order, "gift_received", { order_generation: 2 }), "order_not_active");
    await expectRefused(enqueue(order, "gift_received", { order_item_id: (await seed()).item }), "email_outbox_item_fk");
    await expectRefused(enqueue(order, "card_shipped", { deletion_receipt_id: "other" }), "email_outbox_receipt_check");
    for (const template_refs of [
      { order_id: "other" }, { orderId: "other" }, { ORDER_ID: order }, { order: "other" }, { order_item_id: item },
      { order_generation: 2 }, { html: "<b>body</b>" }, { request_id: "a@example.test" }, { reason: "free text" },
      { nested: { order_id: order } }, { list: [order] },
    ]) {
      await expectRefused(enqueue(order, "order_confirmation", { template_refs }), "email_outbox_refs_check");
    }
    const { rows: [{ customer_id: buyer }] } = await q("select customer_id from orders where id = $1", [order]);
    const otherOrder = await seed();
    const { rows: [{ customer_id: otherBuyer }] } = await q("select customer_id from orders where id = $1", [otherOrder.order]);
    await expectRefused(enqueue(order, "card_shipped", { customer_id: otherBuyer }), "email_outbox_customer");
    await enqueue(order, "card_shipped", { customer_id: buyer });
    const fields = { order_item_id: item, template_refs: { order_id: order, order_item_id: item }, idempotency_key: uid("key") };
    await enqueue(order, "card_shipped", fields);
    await expectRefused(enqueue(order, "card_shipped", fields), "email_outbox_idempotency_idx");
    const unminted = await seedOrder(t.sql, { lines: 1 });
    await pay(t.sql, unminted);
    await expectRefused(enqueue(unminted), "email_outbox_card_required");
  });

  type Sale = Awaited<ReturnType<typeof seed>>;
  const ineligible = "media_order_ineligible";
  const stops: [string, string, (c: Client, s: Sale) => Promise<unknown>][] = [
    ["refund", ineligible, (c, s) => c.query("update orders set status = 'refunded' where id = $1", [s.order])],
    ["cancellation", ineligible, (c, s) => c.query("update orders set status = 'canceled' where id = $1", [s.order])],
    ["lost dispute", ineligible, (c, s) => insert(c, "disputes", {
      stripe_dispute_id: uid("dp"), stripe_charge_id: s.charge, amount_cents: 900, currency: "USD",
      status: "lost", reason: "general", occurred_at: new Date(),
    })],
    ["refund report", ineligible, (c, s) => insert(c, "refunds", {
      stripe_refund_id: uid("re"), stripe_payment_intent_id: s.intent, amount_cents: 900,
      currency: "USD", status: "succeeded", occurred_at: new Date(),
    })],
    ["charge total", ineligible, (c, s) => insert(c, "refund_totals", {
      event_id: uid("evt"), stripe_charge_id: s.charge, charged_cents: 900, refunded_cents: 900,
      fully_refunded: true, currency: "USD",
    })],
    ["restriction", ineligible, (c, s) => insert(c, "payment_restrictions", { stripe_charge_id: s.charge, hold: "dispute" })],
    ["pending hold", ineligible, (c, s) =>
      insert(c, "pending_restrictions", { event_id: uid("evt"), stripe_payment_intent_id: s.intent, hold: "refund" })],
    ["withdrawn edition", "media_edition_restricted", (c, s) =>
      c.query("update edition_pointers set status = 'withdrawn' where edition_id = $1", [s.edition])],
    ["withdrawn card", "media_card_ineligible", (c, s) =>
      c.query("update card_entitlements set status = 'withdrawn' where order_item_id = $1", [s.item])],
    ["pending withdrawal", "media_card_ineligible", (c, s) =>
      c.query("update card_entitlements set status = 'pending_durable' where order_item_id = $1", [s.item])],
    ["suppression", "email_outbox_suppressed", (c, s) => suppress(s.order, "complaint", c)],
  ];

  it.each(stops)("checks enqueue, claim and expired reclaim after %s", async (_, rule, stop) => {
    const s = await seed();
    const queued = await enqueue(s.order);
    const leased = await enqueue(s.order, "card_delivered", { order_item_id: s.item });
    await claim(leased, "20 milliseconds");
    await stop(t.sql, s);
    await expectRefused(enqueue(s.order, "print_delayed"), rule);
    await expectRefused(claim(queued), rule);
    await q("select pg_sleep(0.025)");
    await expectRefused(claim(leased), rule);
    await change(leased, "status = 'canceled'");
    await acknowledge(leased);
  });

  it("rejects payment_failed even for restored mail queued before the failure", async () => {
    const { order } = await seed();
    const id = await enqueue(order);
    // A paid order cannot reach payment_failed through the application. Model restored history.
    await q("reset role");
    await q("begin");
    try {
      await q("alter table orders disable trigger orders_guard, disable trigger orders_write_once");
      await q("update orders set status = 'payment_failed', paid_at = null where id = $1", [order]);
      await q("alter table orders enable trigger orders_guard, enable trigger orders_write_once");
      await q("commit");
    } catch (error) {
      await q("rollback");
      throw error;
    }
    await q("set role rapt_app");
    await expectRefused(enqueue(order), ineligible);
    await expectRefused(claim(id), ineligible);
  });

  it("checks all lines for order mail and only the addressed line for line mail", async () => {
    const { order, item } = await seed(2);
    const queued = await enqueue(order);
    await q("update card_entitlements set status = 'withdrawn' where order_id = $1 and order_item_id <> $2", [order, item]);
    await expectRefused(claim(queued), "media_card_ineligible");
    await expectRefused(enqueue(order), "media_card_ineligible");
    const line = { order_item_id: item };
    const { rows: [withdrawn] } = await q("select copy_id, edition_id from card_entitlements where order_id = $1 and status = 'withdrawn'", [order]);
    for (const template_refs of [{ copy_id: withdrawn.copy_id }, { edition_id: withdrawn.edition_id }, { line_number: 2 }]) {
      await expectRefused(enqueue(order, "gift_received", { ...line, template_refs }), "email_outbox_refs_check");
      await expectRefused(enqueue(order, "playback_turned_off", { ...line, template_refs }), "email_outbox_refs_check");
      await expectRefused(enqueue(order, request, { ...line, template_refs }), "email_outbox_refs_check");
    }
    const foreign = await seed(1);
    const { rows: [foreignCard] } = await q("select copy_id from card_entitlements where order_id = $1", [foreign.order]);
    for (const name of ["playback_turned_off", request]) {
      await expectRefused(enqueue(order, name, { template_refs: { copy_id: foreignCard.copy_id } }), "email_outbox_refs_check");
    }
    await claim(await enqueue(order, "gift_received", { ...line, template_refs: { line_number: 1 } }));
    // Unminted refunded order still accepts lifecycle mail with matching line_number (left join).
    const unminted = await seedOrder(t.sql, { lines: 1 });
    await pay(t.sql, unminted);
    await q("update orders set status = 'refunded' where id = $1", [unminted]);
    await claim(await enqueue(unminted, "refund_issued", { template_refs: { line_number: 1 } }));
  });

  it.each(["refunded", "canceled", "withdrawn"])("separates fulfillment and lifecycle notices on an ACTIVE %s order", async (state) => {
    const { order, item } = await seed();
    const pending = [];
    for (const name of fulfillment) {
      pending.push(await enqueue(order, name));
      await claim(await enqueue(order, name));
    }
    if (state === "withdrawn") await q("update card_entitlements set status = 'withdrawn' where order_item_id = $1", [item]);
    else await q("update orders set status = $2 where id = $1", [order, state]);
    const rule = state === "withdrawn" ? "media_card_ineligible" : ineligible;
    for (const name of fulfillment) await expectRefused(enqueue(order, name), rule);
    for (const id of pending) await expectRefused(claim(id), rule);
    for (const name of lifecycle) await claim(await enqueue(order, name));
  });

  it("rechecks both enqueue and claim when a suppression follows in the same transaction", async () => {
    const { order } = await seed();
    const id = await enqueue(order);
    for (const write of [() => enqueue(order), () => claim(id)]) {
      await q("begin");
      try {
        await write();
        await suppress(order, "manual");
        await expectRefused(q("commit"), "email_outbox_suppressed");
      } finally {
        await q("rollback");
      }
    }
  });

  it.each(stops)("yields to a concurrent %s before claim or before commit", async (_, rule, stop) => {
    const s = await seed();
    const id = await enqueue(s.order);
    await twoConnections(t, async (worker, writer) => {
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

  const canceled = async (id: string) => {
    const { rows } = await q("select status, recipient_email, recipient_email_hmac, template_refs, lease_token from email_outbox where id = $1", [id]);
    expect(rows).toEqual([{ status: "canceled", recipient_email: null, recipient_email_hmac: null, template_refs: {}, lease_token: null }]);
    await expectRefused(claim(id), "email_outbox_terminal");
  };

  it("serializes a deletion sweep with a claim in either lock order", async () => {
    for (const first of ["claim", "deletion"]) {
      const { order } = await seed();
      const id = await enqueue(order);
      await q("reset role");
      try {
        await twoConnections(t, async (worker, writer, waits) => {
          if (first === "claim") {
            await claim(id, "1 minute", worker);
            const sweep = startDeletion(writer, order);
            await waits(writer);
            // The deferred check cannot lock the changing fence. Aborting releases the mail row.
            await expect(worker.query("commit")).rejects.toMatchObject({ code: "40001" });
            await sweep;
            await writer.query("commit");
          } else {
            await startDeletion(writer, order);
            const refused = expectRefused(claim(id, "1 minute", worker), "email_outbox_terminal");
            await waits(worker);
            await writer.query("commit");
            await refused;
          }
        });
      } finally {
        await q("set role rapt_app");
      }
      await canceled(id);
    }
  });

  it("binds deletion mail to the current generation and the verified receipt revision", async () => {
    const { order } = await seed();
    const pending: string[] = [];
    for (const name of [...fulfillment, ...lifecycle]) pending.push(await enqueue(order, name));
    const sending = await enqueue(order);
    await claim(sending);
    await claim(await enqueue(order, request));
    const stale = await enqueue(order, request);
    const receiptId = uid("receipt");
    const proof = { deletion_receipt_id: receiptId, deletion_receipt_revision: 1 };
    await expectRefused(enqueue(order, receipt, proof), "email_outbox_receipt_check");
    await startDeletion(t.sql, order);
    await q(`insert into deletion_receipt_revisions (order_id, revision, receipt_id, order_generation, status,
      horizon_satisfied, ai_vendor, downloaded_print_composite, print_vendor, issued_at)
      select order_id, 1, $2, 2, 'PROVISIONAL', false, 'not_applicable', 'not_applicable', 'not_applicable',
        deletion_started_at from order_fences where order_id = $1`, [order, receiptId]);
    const generation = { order_generation: 2 };
    const blocked = async () => {
      for (const name of [...fulfillment, ...lifecycle]) {
        await expectRefused(enqueue(order, name, generation), "order_not_active");
      }
      for (const id of pending) await canceled(id);
      await expectRefused(enqueue(order, receipt, { ...generation, ...proof }), "email_outbox_receipt_check");
    };
    await blocked();
    await expectRefused(claim(stale), "email_outbox_generation_check");
    await canceled(sending);
    await acknowledge(sending); // a previously claimed cancellation can still settle
    await claim(await enqueue(order, request, generation));
    const deleting = await enqueue(order, request, generation);

    // Satisfy the durable record, horizon and both sweeps through the real deletion guards.
    await insert(t.sql, "delete_orders", { order_id: order, ...generation, ledger_seq: 1, head_hash: sha256(order), recorded_at: new Date() });
    const sweep = async (seq: number, kind: string) => {
      await q(`insert into deletion_sweeps (order_id, seq, kind, horizon_expires_at, began_at)
        select order_id, $2, $3, horizon_expires_at, rapt_deletion_clock() from order_fences where order_id = $1`, [order, seq, kind]);
      await q("update deletion_sweeps set recorded_at = rapt_deletion_clock(), leftovers = 0 where order_id = $1 and seq = $2", [order, seq]);
    };
    await sweep(1, "first");
    await q(`update order_fences set durable_delete_recorded_at = rapt_deletion_clock(), first_sweep_done_at = rapt_deletion_clock(),
      external_copies_closed_at = rapt_deletion_clock() where order_id = $1`, [order]);
    await sweep(2, "second");
    await q("update order_fences set deletion_state = 'DELETED' where order_id = $1", [order]);
    await q(`insert into deletion_receipt_revisions (order_id, revision, receipt_id, order_generation, status,
      horizon_satisfied, ai_vendor, downloaded_print_composite, print_vendor, issued_at, finalized_at, internal_prefix_empty_verified_at)
      select order_id, 2, $2, 2, 'FINAL', true, 'not_applicable', 'not_applicable', 'not_applicable',
        recorded_at, recorded_at, recorded_at from deletion_sweeps where order_id = $1 and seq = 2`, [order, receiptId]);
    await blocked();
    await expectRefused(enqueue(order, request, generation), "email_outbox_request");
    await canceled(stale);
    await canceled(deleting);
    const final = { ...generation, ...proof, deletion_receipt_revision: 2 };
    await expectRefused(enqueue(order, receipt, { ...final, order_generation: 1 }), "email_outbox_generation_check");
    await expectRefused(enqueue(order, receipt, { ...final, template_refs: { line_number: 2 } }), "email_outbox_refs_check");
    for (const fields of [{ deletion_receipt_id: "wrong" }, { deletion_receipt_revision: 3 }, { deletion_receipt_revision: null }]) {
      await expectRefused(enqueue(order, receipt, { ...final, ...fields }), "email_outbox_receipt_check");
    }
    await claim(await enqueue(order, receipt, final));
    // A verified PROVISIONAL receipt with an outstanding external copy is sendable when it is the latest revision.
    const lateCopy = uid("ext");
    await q("begin");
    try {
      await q(`insert into external_copies (copy_id, order_id, kind, registered_at)
        select $2, order_id, 'ai_vendor', recorded_at from deletion_sweeps where order_id = $1 and seq = 2`, [order, lateCopy]);
      await q(`insert into deletion_incidents (order_id, contradicts_revision, detected_at, external_copy_ids, leftovers)
        select order_id, 2, recorded_at, array[$2], 0 from deletion_sweeps where order_id = $1 and seq = 2`, [order, lateCopy]);
      await q(`insert into deletion_receipt_revisions (order_id, revision, receipt_id, order_generation, status,
        horizon_satisfied, ai_vendor, downloaded_print_composite, print_vendor, issued_at, internal_prefix_empty_verified_at,
        corrects_revision, correction_opened_at)
        select order_id, 3, $2, 2, 'PROVISIONAL', true, 'outstanding', 'not_applicable', 'not_applicable',
          recorded_at, recorded_at, 2, recorded_at from deletion_sweeps where order_id = $1 and seq = 2`, [order, receiptId]);
      await q("commit");
    } catch (error) {
      await q("rollback");
      throw error;
    }
    // Superseded FINAL revision 2 is now refused, while latest verified PROVISIONAL revision 3 succeeds.
    await expectRefused(enqueue(order, receipt, final), "email_outbox_receipt_check");
    const provisional = { ...final, deletion_receipt_revision: 3 };
    await claim(await enqueue(order, receipt, provisional));
    const queued = await enqueue(order, receipt, provisional);
    await suppress(order, "hard_bounce");
    await expectRefused(claim(queued), "email_outbox_suppressed");
    await expectRefused(enqueue(order, receipt, provisional), "email_outbox_suppressed");
  });

  it("requires a due claim, one additional attempt and a fresh lease after expiry", async () => {
    const { order } = await seed();
    const delayed = await enqueue(order, request, { next_attempt_at: new Date(Date.now() + 60_000) });
    await expectRefused(claim(delayed), "email_outbox_not_due");
    await expectRefused(enqueue(order, request, { attempts: 1 }), "email_outbox_start");
    await expectRefused(enqueue(order, request, { lease_token: "partial" }), "email_outbox_lease_check");
    const id = await enqueue(order);
    await expectRefused(acknowledge(id), "email_outbox_unclaimed");
    await expectRefused(change(id, "status = 'sending'"), "email_outbox_attempts_check");
    await expectRefused(claim(id, "-1 minute"), "email_outbox_lease_check");
    const live = await enqueue(order);
    await claim(live);
    await expectRefused(claim(live), "email_outbox_lease_held");
    const { rows: [first] } = await claim(id, "20 milliseconds");
    expect(first).toMatchObject({ attempts: 1, uncertain_since_at: expect.any(Date) });
    await q("select pg_sleep(0.025)");
    await expectRefused(claim(id, "1 minute", t.sql, first.lease_token), "email_outbox_lease_held");
    const { rows: [second] } = await claim(id);
    expect(second).toMatchObject({ attempts: 2, uncertain_since_at: first.uncertain_since_at });
    const settle = (token: string) =>
      q("update email_outbox set status = 'pending' where id = $1 and lease_token = $2 returning id", [id, token]);
    expect((await settle(first.lease_token)).rows).toEqual([]);
    await expectRefused(change(id, "status = 'pending', attempts = 0"), "email_outbox_attempts_check");
    expect((await settle(second.lease_token)).rows).toEqual([{ id }]);
    await expectRefused(change(id, "uncertain_since_at = null"), "email_outbox_uncertainty");
    expect((await claim(id)).rows[0]).toMatchObject({ attempts: 3, uncertain_since_at: first.uncertain_since_at });
    await acknowledge(id);
  });

  it.each(["sent", "failed", "canceled", "suppressed"])("erases both recipient fields on %s and fences terminal changes", async (state) => {
    const { order } = await seed();
    const refs = { order_id: order };
    const id = await enqueue(order, "order_confirmation", { template_refs: refs });
    await claim(id);
    const provider = uid("provider");
    if (state === "sent") await acknowledge(id, provider);
    else await change(id, `status = '${state}'`);
    const read = async () => (await q("select * from email_outbox where id = $1", [id])).rows[0];
    const erased = { lease_token: null, lease_expires_at: null, recipient_email: null, recipient_email_hmac: null };
    expect(await read()).toMatchObject({ ...erased, template_refs: state === "canceled" ? {} : refs });
    await expectRefused(change(id, "status = 'pending'"), "email_outbox_terminal");
    await expectRefused(claim(id), "email_outbox_terminal");
    if (state === "canceled") {
      await acknowledge(id, provider);
      expect(await read()).toMatchObject({ ...erased, status: "sent", provider_message_id: provider, template_refs: {} });
      // An unclaimed canceled row (attempts = 0) must never accept a late acknowledgement.
      const unclaimed = await enqueue(order, "order_confirmation");
      await change(unclaimed, "status = 'canceled'");
      await expectRefused(acknowledge(unclaimed), "email_outbox_terminal");
    }
    await expectRefused(acknowledge(id), "email_outbox_terminal");
    if (state === "sent") {
      const duplicate = await enqueue(order);
      await claim(duplicate);
      await expectRefused(acknowledge(duplicate, provider), "email_outbox_provider_idx");
    }
  });

  it("refuses sending -> pending after restriction while allowing cancel", async () => {
    const { order, charge } = await seed();
    const id = await enqueue(order, "order_confirmation");
    await claim(id);
    await insert(t.sql, "payment_restrictions", { stripe_charge_id: charge, hold: "refund" });
    await expectRefused(change(id, "status = 'pending'"), ineligible);
    await change(id, "status = 'canceled'");
  });

  it("stores event IDs once and allows only the suppression reason to change", async () => {
    const { order } = await seed();
    const event = { provider_event_id: uid("evt"), provider_message_id: uid("msg"), type: "bounced", occurred_at: new Date() };
    await insert(t.sql, "email_events", event);
    await expectRefused(insert(t.sql, "email_events", event), "email_events_pkey");
    await expectRefused(insert(t.sql, "email_events", { ...event, type: "unknown" }), "email_events_type_check");
    await expectRefused(insert(t.sql, "email_suppressions", { email_hmac_hex: "invalid", reason: "manual" }), "email_suppressions_hmac_check");
    await expectRefused(enqueue(order, request, { recipient_email_hmac: null }), "email_outbox_recipient_check");
    await expectRefused(enqueue(order, request, { recipient_email_hmac: "invalid" }), "email_outbox_hmac_check");
    const id = await enqueue(order, request);
    await suppress(order, "manual");
    for (const reason of ["manual", "hard_bounce", "complaint", "unsubscribed"]) {
      await q("update email_suppressions set reason = $2 where email_hmac_hex = $1", [hmac(order), reason]);
      await expectRefused(enqueue(order, request), "email_outbox_suppressed");
      await expectRefused(claim(id), "email_outbox_suppressed");
    }
    await change(id, "status = 'suppressed'");
    for (const table of ["email_events", "email_suppressions", "email_outbox"]) {
      await expect(q(`delete from ${table}`)).rejects.toMatchObject({ code: "42501" });
      await expect(q(`truncate ${table}`)).rejects.toMatchObject({ code: "42501" });
    }
    await expect(q("update email_events set type = 'failed'")).rejects.toMatchObject({ code: "42501" });
    await expect(q("update email_suppressions set email_hmac_hex = email_hmac_hex")).rejects.toMatchObject({ code: "42501" });
    for (const field of ["id", "template_name", "template_refs", "idempotency_key", "order_id", "order_item_id", "order_generation",
      "customer_id", "deletion_receipt_id", "deletion_receipt_revision", "recipient_email", "recipient_email_hmac", "created_at", "updated_at"]) {
      await expect(change(id, `${field} = ${field}`)).rejects.toMatchObject({ code: "42501" });
    }
    await q("reset role");
    await expectRefused(q("delete from email_events"), "append_only");
    await expectRefused(q("delete from email_suppressions"), "no_delete");
    await expectRefused(change(id, "template_name = 'gift_received'"), "email_outbox_frozen");
  });
});
