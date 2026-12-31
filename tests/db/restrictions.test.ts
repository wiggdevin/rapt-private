import { sql } from "drizzle-orm";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import {
  acquireSlot,
  claimPrintJob,
  disputeOf,
  finishDeletion,
  insert,
  mailFor,
  moveModeBJob,
  refundOf,
  reinstate,
  releaseSlot,
  seedCard,
  seedItem,
  seedModeBJob,
  seedOrder,
  seedPrintJob,
  seedSku,
  seedUser,
  startDeletion,
  uid,
  type Row,
} from "./fixtures.js";
import { describeWithDatabase, expectRefused, type TestDatabase } from "./support.js";

const tools = (t: TestDatabase) => {
  const q = (text: string, values: unknown[] = []) => t.sql.query(text, values);
  return {
    q,
    refuse: (rule: string, text: string, values: unknown[] = []) => expectRefused(q(text, values), rule),
    refuseInsert: (rule: string, table: string, row: Row) => expectRefused(insert(t.sql, table, row), rule),
    one: async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0] as Row | undefined,
    /**
     * `first` runs in an open transaction on the main connection. `second` starts on another one, and
     * the first commits only when that is waiting for it, or already through. Returns how `second` ended.
     */
    race: async (first: () => Promise<unknown>, second: (client: pg.Client) => Promise<unknown>) => {
      let outcome = "";
      await t.second(async (client) => {
        await q("begin");
        await first();
        const running = second(client).then(() => "committed", (e: unknown) => (e as pg.DatabaseError).constraint ?? (e as pg.DatabaseError).code ?? String(e));
        await t.waitingOrDone(client, running);
        await q("commit");
        outcome = await running;
      });
      return outcome;
    },
  };
};

describeWithDatabase("nothing stopped comes back", (t) => {
  const { q, refuse, refuseInsert, one, race } = tools(t);
  let line = 50;
  const personalCard = async (order: { orderId: string }, overrides: Row = {}) => seedCard(t.sql, { orderId: order.orderId, itemId: await seedItem(t.sql, order.orderId, ++line) }, overrides);

  describe("printing", () => {
    const stops: Array<[string, string, (o: Awaited<ReturnType<typeof seedOrder>>) => Promise<unknown>]> = [
      ["refunded", "order_not_paid", (o) => q("update orders set status = 'refunded' where id = $1", [o.orderId])],
      ["canceled", "order_not_paid", (o) => q("update orders set status = 'canceled' where id = $1", [o.orderId])],
      ["payment failed", "order_not_paid", (o) => q("update orders set status = 'payment_failed' where id = $1", [o.orderId])],
      ["fully refunded, status not yet changed", "order_payment_restricted", (o) => insert(t.sql, "refunds", refundOf(o.paymentId))],
      ["refunded in two parts", "order_payment_restricted", async (o) => {
        await insert(t.sql, "refunds", refundOf(o.paymentId, 400));
        await insert(t.sql, "refunds", refundOf(o.paymentId, 500));
      }],
      ["disputed", "order_payment_restricted", (o) => insert(t.sql, "disputes", disputeOf(o.paymentId))],
      ["disputed and won", "order_payment_restricted", async (o) => {
        const dispute = disputeOf(o.paymentId);
        await insert(t.sql, "disputes", dispute);
        await q("update disputes set status = 'won' where id = $1", [dispute.id]);
      }],
      ["refund whose payment arrived later", "order_payment_restricted", (o) => insert(t.sql, "payment_restrictions", { id: uid("prs"), stripe_payment_intent_id: o.intentId, kind: "refund", provider_ref: uid("re") })],
      ["of an erased customer", "customer_erased", (o) => q("update customers set erased_at = now(), email = null, name = null where id = $1", [o.customerId])],
      ["being deleted", "order_must_be_active", (o) => startDeletion(t.sql, o.orderId)],
    ];
    it.each(stops)("is not submitted for an order that is %s", async (_name, rule, stop) => {
      const order = await seedOrder(t.sql);
      const { jobId } = await seedPrintJob(t.sql, order.orderId);
      const sent = await seedPrintJob(t.sql, order.orderId);
      await claimPrintJob(t.sql, sent.jobId, -1);
      await stop(order);
      await expectRefused(claimPrintJob(t.sql, jobId), rule);
      await expectRefused(claimPrintJob(t.sql, sent.jobId), rule); // a retry is another submission
      // Stopping one job and recording what the vendor says about the other always work.
      await q("update print_jobs set status = 'cancelled' where id = $1", [jobId]);
      await q("update print_jobs set status = 'accepted', vendor_order_id = $2 where id = $1", [sent.jobId, uid("v")]);
      await q("update print_jobs set status = 'cancelled' where id = $1", [sent.jobId]);
    });

    it("needs the money, not only the status", async () => {
      const unpaid = await seedOrder(t.sql, {}, { unpaid: true });
      await expectRefused(claimPrintJob(t.sql, (await seedPrintJob(t.sql, unpaid.orderId)).jobId), "order_not_paid");
      await insert(t.sql, "payments", { id: uid("pay"), order_id: unpaid.orderId, stripe_payment_intent_id: uid("pi"), amount_cents: 899, status: "succeeded" });
      const { jobId } = await seedPrintJob(t.sql, unpaid.orderId);
      await expectRefused(claimPrintJob(t.sql, jobId), "order_not_paid");
      const waiting = await seedOrder(t.sql, { status: "pending_payment", paid_at: null }, { unpaid: true });
      await expectRefused(claimPrintJob(t.sql, (await seedPrintJob(t.sql, waiting.orderId)).jobId), "order_not_paid");
      // A partial refund leaves the order printable.
      const partial = await seedOrder(t.sql);
      await insert(t.sql, "refunds", refundOf(partial.paymentId, 899));
      await claimPrintJob(t.sql, (await seedPrintJob(t.sql, partial.orderId)).jobId);
    });

    it("lets a refund and a submission of the same order not both go through", async () => {
      const refundFirst = await seedOrder(t.sql);
      const a = await seedPrintJob(t.sql, refundFirst.orderId);
      expect(await race(() => insert(t.sql, "refunds", refundOf(refundFirst.paymentId)), (c) => claimPrintJob(c, a.jobId))).toBe("order_payment_restricted");
      const disputeFirst = await seedOrder(t.sql);
      const b = await seedPrintJob(t.sql, disputeFirst.orderId);
      expect(await race(() => insert(t.sql, "disputes", disputeOf(disputeFirst.paymentId)), (c) => claimPrintJob(c, b.jobId))).toBe("order_payment_restricted");
      // The other way round the vendor already has it, and the refund is never refused.
      const submitFirst = await seedOrder(t.sql);
      const c = await seedPrintJob(t.sql, submitFirst.orderId);
      expect(await race(() => claimPrintJob(t.sql, c.jobId), (client) => insert(client, "refunds", refundOf(submitFirst.paymentId)))).toBe("committed");
    });

    it("gives one worker at a time the job, for as long as its lease lasts", async () => {
      const { orderId } = await seedOrder(t.sql);
      const { jobId } = await seedPrintJob(t.sql, orderId);
      await refuse("print_jobs_lease_check", "update print_jobs set status = 'submitting', attempts = 1 where id = $1", [jobId]);
      await claimPrintJob(t.sql, jobId, 60, "a");
      await expectRefused(claimPrintJob(t.sql, jobId, 60, "b"), "print_jobs_lease_held");
      await refuse("print_jobs_attempts", "update print_jobs set lease_owner = 'b' where id = $1", [jobId]);
      await q("update print_jobs set lease_expires_at = now() - interval '1 second' where id = $1", [jobId]); // its holder gives up early
      await refuse("print_jobs_attempts", "update print_jobs set attempts = attempts + 2, lease_owner = 'b' where id = $1", [jobId]);
      await claimPrintJob(t.sql, jobId, 60, "b");
      await q("update print_jobs set status = 'accepted', vendor_order_id = $2 where id = $1", [jobId, uid("v")]);
      expect(await one("select lease_owner, lease_expires_at from print_jobs where id = $1", [jobId])).toEqual({ lease_owner: null, lease_expires_at: null });
    });

    it("moves only along its own steps", async () => {
      const { orderId } = await seedOrder(t.sql);
      const { jobId } = await seedPrintJob(t.sql, orderId);
      const to = (status: string) => `update print_jobs set status = '${status}', vendor_order_id = coalesce(vendor_order_id, 'v_${jobId}') where id = $1`;
      await refuse("print_jobs_transition", to("accepted"), [jobId]);
      await claimPrintJob(t.sql, jobId);
      await q(to("in_production"), [jobId]);
      await refuse("print_jobs_transition", to("accepted"), [jobId]);
      await refuse("print_jobs_transition", to("queued"), [jobId]);
      await expectRefused(claimPrintJob(t.sql, jobId), "print_jobs_transition");
      await q(to("shipped"), [jobId]);
      await refuse("print_jobs_transition", to("in_production"), [jobId]);
      await q(to("delivered"), [jobId]);
      await refuse("print_jobs_terminal", to("cancelled"), [jobId]);
    });

    it("keeps what the vendor was asked to make, and where to send it", async () => {
      const { orderId } = await seedOrder(t.sql);
      const address = { order_id: orderId, recipient_name: "n", address_line1: "a", city: "c", postal_code: "p", country_code: "US" };
      await insert(t.sql, "order_recipients", address);
      const { jobId, itemId } = await seedPrintJob(t.sql, orderId);
      await q("update order_items set quantity = 2 where id = $1", [itemId]);
      await q("update order_recipients set city = 'd' where order_id = $1", [orderId]);
      await q("update print_jobs set fulfillment_mode = 'ship_to_buyer_blank_envelope' where id = $1", [jobId]);
      await claimPrintJob(t.sql, jobId);
      await refuse("order_items_frozen", "update order_items set quantity = 1 where id = $1", [itemId]);
      await refuse("order_recipients_frozen", "update order_recipients set city = 'e' where order_id = $1", [orderId]);
      await refuse("print_jobs_frozen", "update print_jobs set fulfillment_mode = 'direct_gift_mail' where id = $1", [jobId]);
      await refuse("print_jobs_frozen", "update print_jobs set order_generation = 2 where id = $1", [jobId]);
      await q("update print_jobs set status = 'cancelled' where id = $1", [jobId]);
      await q("update order_recipients set city = 'e' where order_id = $1", [orderId]);
      await q("update order_items set quantity = 1 where id = $1", [itemId]);
      await refuseInsert("order_generation_stale", "print_jobs", { id: uid("pj"), order_id: orderId, order_generation: 2, vendor: "prodigi", idempotency_key: uid("k"), fulfillment_mode: "direct_gift_mail" });
    });
  });

  describe("printing a withdrawn edition", () => {
    const set = "update edition_pointers set status = $2 where edition_id = $1";
    const job = async () => {
      const { orderId } = await seedOrder(t.sql);
      const { jobId, itemId } = await seedPrintJob(t.sql, orderId);
      return { orderId, jobId, editionId: (await one("select edition_id from order_items where id = $1", [itemId]))!["edition_id"] as string };
    };

    it.each(["withdrawn", "pending_durable"])("does not submit or retry one that was made %s, until it is reinstated", async (off) => {
      const { orderId, jobId, editionId } = await job();
      await claimPrintJob(t.sql, jobId, -1);
      await q(set, [editionId, off]);
      await expectRefused(claimPrintJob(t.sql, jobId), "print_jobs_edition_restricted");
      await claimPrintJob(t.sql, (await seedPrintJob(t.sql, orderId)).jobId); // the order's other lines still print
      await q("begin");
      await reinstate(t.sql, "edition", editionId, await seedUser(t.sql, "owner"));
      await q(set, [editionId, "active"]);
      await q("commit");
      await q("set role rapt_app");
      try {
        await claimPrintJob(t.sql, jobId, -1);
      } finally {
        await q("reset role");
      }
      await q(set, [editionId, "withdrawn"]);
      await q("update print_jobs set status = 'cancelled' where id = $1", [jobId]);
    });

    it("prints one that has never been live", async () => {
      const { orderId } = await seedOrder(t.sql);
      const [editionId, sku, jobId, itemId] = [uid("edition"), uid("sku"), uid("pj"), uid("item")];
      await insert(t.sql, "edition_pointers", { edition_id: editionId, design_id: "design", bundle_sha256: "a".repeat(64), bundle_url: "https://cdn.example.test/b", min_shell_version: "1.0.0", status: "pending_durable" });
      await insert(t.sql, "print_inventory", { sku, edition_id: editionId, vendor: "prodigi", unit_cost_cents: 150, retail_price_cents: 900 });
      await insert(t.sql, "order_items", { id: itemId, order_id: orderId, line_number: 1, sku, edition_id: editionId, quantity: 1, unit_price_cents: 900 });
      await insert(t.sql, "print_jobs", { id: jobId, order_id: orderId, order_generation: 1, vendor: "prodigi", idempotency_key: uid("k"), fulfillment_mode: "direct_gift_mail" });
      await insert(t.sql, "print_job_items", { print_job_id: jobId, order_item_id: itemId, order_id: orderId, copies: 1 });
      await claimPrintJob(t.sql, jobId);
    });

    it("does not let a submission slip past a withdrawal that is committing", async () => {
      const [a, b] = [await job(), await job()];
      expect(await race(() => q(set, [a.editionId, "withdrawn"]), (c) => claimPrintJob(c, a.jobId))).toBe("40001"); // to be tried again
      await expectRefused(claimPrintJob(t.sql, a.jobId), "print_jobs_edition_restricted");
      expect(await race(() => claimPrintJob(t.sql, b.jobId), (c) => c.query(set, [b.editionId, "withdrawn"]))).toBe("committed");
    });
  });

  it("lets the transaction that withdraws an edition cancel its job, while a worker claims it", async () => {
    const { orderId } = await seedOrder(t.sql);
    const { jobId, itemId } = await seedPrintJob(t.sql, orderId);
    const edition = (await one("select edition_id from order_items where id = $1", [itemId]))!["edition_id"];
    const claimed = await race(
      () => q("update edition_pointers set status = 'withdrawn' where edition_id = $1", [edition]),
      async (c) => {
        await expect(claimPrintJob(c, jobId)).rejects.toMatchObject({ code: "40001" });
        await t.second(async (other) => {
          // Nothing the claim held is left in the way.
          await other.query("set lock_timeout = '1s'");
          await other.query("select 1 from print_jobs where id = $1 for update", [jobId]);
        });
      },
    );
    expect(claimed).toBe("committed");
    await q("update print_jobs set status = 'cancelled' where id = $1", [jobId]);
  });

  it("retries a claim that met a change to its edition", async () => {
    const { orderId } = await seedOrder(t.sql);
    const { jobId, itemId } = await seedPrintJob(t.sql, orderId);
    const edition = (await one("select edition_id from order_items where id = $1", [itemId]))!["edition_id"];
    let tries = 0;
    await q("begin");
    await q("update edition_pointers set min_shell_version = '1.0.1' where edition_id = $1", [edition]);
    await t.database.withTransaction(async (tx) => {
      if (++tries === 2) await q("commit");
      await tx.execute(sql`update print_jobs set status = 'submitting', attempts = attempts + 1, lease_owner = 'w', lease_expires_at = now() + interval '1 minute' where id = ${jobId}`);
    });
    expect(tries).toBe(2);
  });

  describe("editions and cards", () => {
    const edition = "update edition_pointers set status = $2 where edition_id = $1";
    const card = "update card_entitlements set status = $2 where copy_id = $1";

    it.each(["withdrawn", "pending_durable"])("keeps an edition or a card off once it was made %s, until an owner reinstates it", async (off) => {
      const owner = await seedUser(t.sql, "owner");
      const { editionId } = await seedSku(t.sql);
      const copyId = await seedCard(t.sql, null);
      for (const [text, kind, id] of [[edition, "edition", editionId], [card, "copy", copyId]] as const) {
        await reinstate(t.sql, kind, id, owner); // a decision from before the restriction is worth nothing
        await q(text, [id, off]);
        await refuse("reinstatement_required", text, [id, "active"]);
        await reinstate(t.sql, kind, id, owner); // nor is one from an earlier transaction
        await refuse("reinstatement_required", text, [id, "active"]);
        await q("begin");
        await reinstate(t.sql, kind, id, owner);
        await q(text, [id, "active"]);
        await q("commit");
        await q("begin"); // and one decision does not cover the next restriction
        await reinstate(t.sql, kind, id, owner);
        await q(text, [id, off]);
        await refuse("reinstatement_required", text, [id, "active"]);
        await q("rollback");
        await q(text, [id, "withdrawn"]);
        if (off === "withdrawn") await refuse("reinstatement_required", text, [id, "pending_durable"]);
      }
    });

    it("counts restricting something again as a new restriction, and an unrelated change as none", async () => {
      const owner = await seedUser(t.sql, "owner");
      const { editionId } = await seedSku(t.sql);
      const copyId = await seedCard(t.sql, null);
      for (const [text, kind, id, unrelated] of [
        [edition, "edition", editionId, "update edition_pointers set min_shell_version = '1.0.1' where edition_id = $1"],
        [card, "copy", copyId, "update card_entitlements set personalized_media_prefix = null where copy_id = $1"],
      ] as const) {
        await q(text, [id, "withdrawn"]);
        await q("begin");
        await reinstate(t.sql, kind, id, owner);
        await q(text, [id, "withdrawn"]);
        await refuse("reinstatement_required", text, [id, "active"]);
        await q("rollback");
        // Somebody withdraws it again after the owner's decision was written, and before it is used.
        await t.second(async (client) => {
          await client.query("begin");
          await reinstate(client, kind, id, owner);
          await q("begin");
          await q(text, [id, "withdrawn"]);
          const activation = expectRefused(client.query(text, [id, "active"]), "reinstatement_required");
          await t.waitingOrDone(client, activation);
          await q("commit");
          await activation;
        });
        await q("begin");
        await reinstate(t.sql, kind, id, owner);
        await q(unrelated, [id]);
        await q(text, [id, "active"]);
        await q("commit");
      }
    });

    it("does not let the decision name the other kind, an operator, or a disabled owner", async () => {
      const [owner, operator, gone, agent] = [await seedUser(t.sql, "owner"), await seedUser(t.sql, "operator"), await seedUser(t.sql, "owner"), await seedUser(t.sql, "agent")];
      await q("update auth_users set disabled_at = now() where id = $1", [gone]);
      const copyId = await seedCard(t.sql, null, { status: "withdrawn" });
      for (const who of [operator, gone, agent]) await expectRefused(reinstate(t.sql, "copy", copyId, who), "reinstatements_current_owner");
      await q("begin");
      await reinstate(t.sql, "edition", copyId, owner);
      await refuse("reinstatement_required", card, [copyId, "active"]);
      await q("rollback");
    });

    it("lets a new edition or card go live from pending_durable without one", async () => {
      const { editionId } = await seedSku(t.sql);
      await insert(t.sql, "edition_pointers", { edition_id: `${editionId}_b`, design_id: "design", bundle_sha256: "a".repeat(64), bundle_url: "https://cdn.example.test/b", min_shell_version: "1.0.0", status: "pending_durable" });
      await q(edition, [`${editionId}_b`, "active"]);
      const copyId = await seedCard(t.sql, null, { status: "pending_durable" });
      await q(card, [copyId, "active"]);
      await refuse("edition_pointers_frozen", "update edition_pointers set design_id = 'other' where edition_id = $1", [editionId]);
    });

    it("does not let an activation that read an old state undo a withdrawal", async () => {
      const copyId = await seedCard(t.sql, null, { status: "pending_durable" });
      expect(await race(() => q(card, [copyId, "withdrawn"]), (c) => c.query(card, [copyId, "active"]))).toBe("reinstatement_required");
      expect(await one("select status from card_entitlements where copy_id = $1", [copyId])).toEqual({ status: "withdrawn" });
    });

    it("never binds a card to another order, or to one that is going away", async () => {
      const live = await seedOrder(t.sql);
      const copyId = await personalCard(live, { status: "pending_durable" });
      const other = await seedOrder(t.sql);
      const otherItem = await seedItem(t.sql, other.orderId);
      const move = "update card_entitlements set order_id = $2, order_item_id = $3 where copy_id = $1";
      await refuse("card_entitlements_frozen", move, [copyId, other.orderId, otherItem]);
      await refuse("card_entitlements_frozen", "update card_entitlements set secret_hmac_hex = $2 where copy_id = $1", [copyId, "b".repeat(64)]);
      const loose = await seedCard(t.sql, null);
      await refuse("card_entitlements_frozen", "update card_entitlements set order_id = $2, order_item_id = $3, order_generation = 1 where copy_id = $1", [loose, other.orderId, otherItem]);
      for (const status of ["active", "pending_durable", "withdrawn"]) {
        const going = await seedOrder(t.sql);
        const itemId = await seedItem(t.sql, going.orderId);
        await startDeletion(t.sql, going.orderId);
        await expectRefused(seedCard(t.sql, { orderId: going.orderId, itemId }, { status }), "order_must_be_active");
        await finishDeletion(t.sql, going.orderId);
        await expectRefused(seedCard(t.sql, { orderId: going.orderId, itemId }, { status }), "order_must_be_active");
      }
      await expectRefused(personalCard(live, { order_generation: 2 }), "order_generation_stale");
    });

    it("turns a personal card on only for an order that may play, and off in any state", async () => {
      const prefix = "update card_entitlements set personalized_media_prefix = $2 where copy_id = $1";
      for (const [stop, rule] of [
        [(o: { paymentId: string }) => insert(t.sql, "refunds", refundOf(o.paymentId)), "order_payment_restricted"],
        [(o: { orderId: string }) => q("update orders set status = 'payment_failed' where id = $1", [o.orderId]), "order_not_paid"],
        [(o: { orderId: string }) => startDeletion(t.sql, o.orderId), "order_must_be_active"],
      ] as const) {
        const order = await seedOrder(t.sql);
        const waiting = await personalCard(order, { status: "pending_durable" });
        const itemId = await seedItem(t.sql, order.orderId);
        const playing = await seedCard(t.sql, { orderId: order.orderId, itemId }, { personalized_media_prefix: `orders/${order.orderId}/a/` });
        await stop(order);
        await refuse(rule, card, [waiting, "active"]);
        await refuse(rule, prefix, [playing, `orders/${order.orderId}/b/`]);
        await q(prefix, [playing, null]);
        await q(card, [playing, "withdrawn"]);
        await q(card, [waiting, "withdrawn"]);
        if (rule !== "order_must_be_active") await expectRefused(seedCard(t.sql, { orderId: order.orderId, itemId }), rule);
      }
    });
  });

  describe("promotions", () => {
    it("does not let a deletion hide a promotion that started just before it", async () => {
      const { orderId } = await seedOrder(t.sql);
      const start = `update orders set deletion_state = 'DELETING', order_generation = 2, in_flight_promotions = 0, deletion_started_at = now(), deletion_horizon_expires_at = now() where id = '${orderId}'`;
      expect(await race(() => acquireSlot(t.sql, orderId), (c) => c.query(start))).toBe("orders_promotion_counter");
      await startDeletion(t.sql, orderId);
      expect(await one("select in_flight_promotions as n from orders where id = $1", [orderId])).toEqual({ n: 1 });
      await expectRefused(finishDeletion(t.sql, orderId), "orders_promotions_drained");
      expect(await releaseSlot(t.sql, orderId)).toBe(true);
      expect(await releaseSlot(t.sql, orderId)).toBe(false);
      await finishDeletion(t.sql, orderId);
    });

    it("takes a slot only for an ACTIVE order on the expected generation, one at a time", async () => {
      const { orderId } = await seedOrder(t.sql);
      expect(await acquireSlot(t.sql, orderId, 2)).toBe(false);
      expect(await acquireSlot(t.sql, "unknown")).toBe(false);
      expect(await acquireSlot(t.sql, orderId)).toBe(true);
      await refuse("orders_promotion_counter", "update orders set in_flight_promotions = 3 where id = $1", [orderId]);
      await refuse("orders_promotion_counter", "update orders set deletion_state = 'DELETING', order_generation = 2, in_flight_promotions = 0, deletion_started_at = now(), deletion_horizon_expires_at = now() where id = $1", [orderId]);
      await startDeletion(t.sql, orderId);
      expect(await acquireSlot(t.sql, orderId, 2)).toBe(false);
      await refuse("orders_no_promotion_after_delete", "update orders set in_flight_promotions = 2 where id = $1", [orderId]);
      await expect(t.database.db.execute(`update orders set in_flight_promotions = 0 where id = '${orderId}'`)).rejects.toMatchObject({ sqlState: "42501" });
      await t.database.db.execute(`select rapt_release_promotion_slot('${orderId}')`);
    });
  });

  describe("artwork jobs", () => {
    it("promotes nothing for an order that is being deleted or gone", async () => {
      const { orderId } = await seedOrder(t.sql);
      const job = await seedModeBJob(t.sql, orderId);
      const queued = await seedModeBJob(t.sql, orderId, 2);
      const running = await seedModeBJob(t.sql, orderId, 3);
      for (const status of ["running", "qa_passed"]) await moveModeBJob(t.sql, job, status);
      await moveModeBJob(t.sql, running, "running");
      await startDeletion(t.sql, orderId);
      for (const [id, status] of [[job, "promoted"], [queued, "running"], [running, "qa_passed"]] as const) await expectRefused(moveModeBJob(t.sql, id, status), "order_must_be_active");
      await refuse("order_must_be_active", "update mode_b_jobs set lease_expires_at = now() + interval '1 hour' where id = $1", [running]);
      await finishDeletion(t.sql, orderId);
      await expectRefused(moveModeBJob(t.sql, job, "promoted"), "order_must_be_active");
      await moveModeBJob(t.sql, job, "rejected_stale");
      await moveModeBJob(t.sql, queued, "cancelled");
      await moveModeBJob(t.sql, running, "failed");
    });

    it("moves only along its own steps, and keeps its history while the order lives", async () => {
      const { orderId } = await seedOrder(t.sql);
      const job = await seedModeBJob(t.sql, orderId);
      await expectRefused(moveModeBJob(t.sql, job, "promoted"), "mode_b_jobs_transition");
      await moveModeBJob(t.sql, job, "running");
      await moveModeBJob(t.sql, job, "qa_flagged");
      await expectRefused(moveModeBJob(t.sql, job, "promoted"), "mode_b_jobs_transition");
      await moveModeBJob(t.sql, job, "qa_passed");
      await moveModeBJob(t.sql, job, "promoted");
      for (const status of ["queued", "cancelled"]) await expectRefused(moveModeBJob(t.sql, job, status), "mode_b_jobs_terminal");
      const dropped = await seedModeBJob(t.sql, orderId, 2);
      await moveModeBJob(t.sql, dropped, "cancelled");
      await expectRefused(moveModeBJob(t.sql, dropped, "queued"), "mode_b_jobs_terminal");
      await refuse("mode_b_jobs_frozen", "update mode_b_jobs set attempt = 3 where id = $1", [dropped]);
      const third = await seedModeBJob(t.sql, orderId, 3);
      await refuseInsert("mode_b_jobs_start_queued", "mode_b_jobs", { id: uid("job"), order_id: orderId, order_generation: 1, attempt: 4, staging_key: `staging/${orderId}/1/4`, status: "promoted" });
      await refuse("mode_b_jobs_history", "delete from mode_b_jobs where id = $1", [third]);
      await refuse("no_delete", "truncate mode_b_jobs");
      await startDeletion(t.sql, orderId);
      await q("delete from mode_b_jobs where order_id = $1", [orderId]);
    });
  });

  it("cancels artwork jobs, running ones too, with nothing but the status", async () => {
    const { orderId } = await seedOrder(t.sql);
    const jobs = [await seedModeBJob(t.sql, orderId), await seedModeBJob(t.sql, orderId, 2), await seedModeBJob(t.sql, orderId, 3)];
    await moveModeBJob(t.sql, jobs[0]!, "running");
    await moveModeBJob(t.sql, jobs[1]!, "running");
    await q("update mode_b_jobs set status = 'cancelled' where id = $1", [jobs[0]]);
    await q("update mode_b_jobs set status = 'cancelled' where order_id = $1 and status <> 'cancelled'", [orderId]);
    expect((await q("select distinct status, lease_owner, lease_expires_at from mode_b_jobs where order_id = $1", [orderId])).rows).toEqual([{ status: "cancelled", lease_owner: null, lease_expires_at: null }]);
  });

  describe("email", () => {
    const claim = "update email_outbox set status = 'sending', attempts = attempts + 1, lease_expires_at = now() + interval '1 minute' where id = $1";

    it("sends nothing about an order from the moment its deletion starts", async () => {
      const { orderId } = await seedOrder(t.sql);
      const [waiting, claimed] = [mailFor({ order_id: orderId, template_refs: '{"order_id":"o1"}' }), mailFor({ order_id: orderId })];
      for (const mail of [waiting, claimed]) await insert(t.sql, "email_outbox", mail);
      await q(claim, [claimed.id]);
      await startDeletion(t.sql, orderId);
      expect((await q("select status, recipient_email as to, template_refs as refs from email_outbox where order_id = $1", [orderId])).rows).toEqual([
        { status: "canceled", to: null, refs: {} },
        { status: "canceled", to: null, refs: {} },
      ]);
      await refuse("email_outbox_final", claim.replace("set ", "set recipient_email = 'a@example.test', "), [waiting.id]);
      await q("update email_outbox set status = 'sent', sent_at = now(), provider_message_id = $2 where id = $1", [claimed.id, uid("m")]); // the provider already had it
      await refuseInsert("order_must_be_active", "email_outbox", mailFor({ order_id: orderId, order_generation: 2 }));
      await refuseInsert("order_generation_stale", "email_outbox", mailFor({ order_id: orderId }));
      await finishDeletion(t.sql, orderId);
      await refuseInsert("order_must_be_active", "email_outbox", mailFor({ order_id: orderId, order_generation: 2 }));
    });

    it("does not let an email or a claim slip past a deletion that is committing", async () => {
      const queue = await seedOrder(t.sql);
      expect(await race(() => startDeletion(t.sql, queue.orderId), (c) => insert(c, "email_outbox", mailFor({ order_id: queue.orderId })))).toBe("order_generation_stale");
      const claimed = await seedOrder(t.sql);
      const mail = mailFor({ order_id: claimed.orderId });
      await insert(t.sql, "email_outbox", mail);
      await race(() => startDeletion(t.sql, claimed.orderId), (c) => c.query(claim, [mail.id]));
      expect(await one("select status, recipient_email as to from email_outbox where id = $1", [mail.id])).toEqual({ status: "canceled", to: null });
    });

    it("mails a deletion receipt only for the receipt of that deleted order", async () => {
      const { orderId } = await seedOrder(t.sql);
      const receiptId = `del-${orderId}-g2`;
      const mail = (overrides: Row = {}) => mailFor({ order_id: orderId, order_generation: 2, template_name: "deletion_receipt", deletion_receipt_id: receiptId, ...overrides });
      await startDeletion(t.sql, orderId);
      await refuseInsert("email_outbox_valid_receipt", "email_outbox", mail());
      await finishDeletion(t.sql, orderId);
      await refuseInsert("email_outbox_valid_receipt", "email_outbox", mail());
      await refuseInsert("email_outbox_valid_receipt", "email_outbox", mail({ deletion_receipt_id: null }));
      await q("begin");
      await insert(t.sql, "deletion_receipts", { receipt_id: receiptId, order_id: orderId, order_generation: 2, status: "FINAL", internal_prefix_empty_verified_at: new Date(), finalized_at: new Date() });
      for (const kind of ["ai_vendor", "downloaded_print_composite", "print_vendor"]) await insert(t.sql, "deletion_external_copies", { receipt_id: receiptId, copy_kind: kind, status: "not_applicable" });
      await q("commit");
      const good = mail();
      await insert(t.sql, "email_outbox", good);
      await q(claim, [good.id]);
      await refuseInsert("order_must_be_active", "email_outbox", mail({ template_name: "order_shipped" }));
      const other = await seedOrder(t.sql);
      await startDeletion(t.sql, other.orderId);
      await finishDeletion(t.sql, other.orderId);
      await refuseInsert("email_outbox_valid_receipt", "email_outbox", mail({ order_id: other.orderId }));
    });

    it("writes nothing to an erased customer, not even while the erasure commits", async () => {
      const erase = (id: string) => q("update customers set erased_at = now(), email = null, name = null where id = $1", [id]);
      const { orderId, customerId } = await seedOrder(t.sql);
      expect(await race(() => erase(customerId), (c) => insert(c, "email_outbox", mailFor({ customer_id: customerId })))).toBe("customer_erased");
      await refuseInsert("customer_erased", "email_outbox", mailFor({ order_id: orderId }));
    });

    it("goes one way, and stays bound to what it was queued for", async () => {
      const { orderId, customerId } = await seedOrder(t.sql);
      const mail = mailFor({ order_id: orderId, customer_id: customerId });
      await refuseInsert("email_outbox_start_pending", "email_outbox", { ...mail, status: "sending" });
      await refuseInsert("email_outbox_start_pending", "email_outbox", { ...mail, attempts: 1 });
      await refuseInsert("order_generation_stale", "email_outbox", { ...mail, order_generation: null });
      await refuseInsert("email_outbox_generation_check", "email_outbox", { ...mail, order_id: null });
      await refuseInsert("email_outbox_receipt_check", "email_outbox", mailFor({ template_name: "deletion_receipt" }));
      await insert(t.sql, "email_outbox", mail);
      const other = await seedOrder(t.sql);
      for (const change of [`order_id = '${other.orderId}'`, "order_generation = 2", "customer_id = null", "template_name = 'other_mail'", "idempotency_key = 'x'"]) {
        await refuse("email_outbox_frozen", `update email_outbox set ${change} where id = $1`, [mail.id]);
      }
      await refuse("email_outbox_claim_first", "update email_outbox set status = 'sent', sent_at = now() where id = $1", [mail.id]);
      await q(claim, [mail.id]);
      await q("update email_outbox set provider_message_id = $2 where id = $1", [mail.id, uid("m")]);
      await refuse("email_outbox_frozen", "update email_outbox set provider_message_id = 'other' where id = $1", [mail.id]);
      await q("update email_outbox set status = 'pending' where id = $1", [mail.id]);
      await refuseInsert("email_outbox_recipient_check", "email_outbox", { ...mail, id: uid("em"), idempotency_key: uid("k"), recipient_email: null });
    });
  });
});

describeWithDatabase("payments", (t) => {
  const { q, refuse, refuseInsert, one } = tools(t);

  it("takes no order from a stopped state back to a live one, and stops one from any", async () => {
    const live = ["paid", "generating", "qa_flagged", "printing", "shipped", "delivered"];
    for (const stopped of ["refunded", "canceled", "payment_failed"]) {
      for (const from of live) {
        const { orderId } = await seedOrder(t.sql, { status: from });
        await q("update orders set status = $2 where id = $1", [orderId, stopped]);
        for (const back of live) await refuse("orders_status_transition", "update orders set status = $2 where id = $1", [orderId, back]);
      }
    }
    const { orderId } = await seedOrder(t.sql, { status: "pending_payment", paid_at: null }, { unpaid: true });
    await refuse("orders_status_transition", "update orders set status = 'printing', paid_at = now() where id = $1", [orderId]);
    await q("update orders set status = 'payment_failed' where id = $1", [orderId]);
    const { orderId: moving } = await seedOrder(t.sql);
    for (const status of ["generating", "qa_flagged", "generating", "printing", "qa_flagged", "printing", "shipped", "delivered"]) await q("update orders set status = $2 where id = $1", [moving, status]);
    await refuse("orders_status_transition", "update orders set status = 'printing' where id = $1", [moving]);
  });

  it("keeps provider ids once they are known, and a canceled payment canceled", async () => {
    const { orderId, paymentId } = await seedOrder(t.sql);
    await q("update payments set stripe_charge_id = $2 where id = $1", [paymentId, uid("ch")]);
    await refuse("payments_frozen", "update payments set stripe_charge_id = 'ch_other' where id = $1", [paymentId]);
    await refuse("payments_frozen", "update payments set stripe_charge_id = null where id = $1", [paymentId]);
    await refuse("payments_frozen", "update payments set stripe_payment_intent_id = 'pi_other' where id = $1", [paymentId]);
    await refuse("payments_frozen", "update payments set order_id = $2 where id = $1", [paymentId, (await seedOrder(t.sql)).orderId]);
    const other = uid("pay");
    await insert(t.sql, "payments", { id: other, order_id: orderId, stripe_payment_intent_id: uid("pi"), amount_cents: 900, status: "pending" });
    await q("update payments set status = 'failed' where id = $1", [other]);
    await q("update payments set status = 'pending' where id = $1", [other]);
    await q("update payments set status = 'canceled' where id = $1", [other]);
    for (const status of ["succeeded", "pending", "failed"]) await refuse("payments_transition", "update payments set status = $2 where id = $1", [other, status]);
  });

  it("returns a payment once, whatever becomes of the refund", async () => {
    const { paymentId, intentId } = await seedOrder(t.sql);
    const refund = refundOf(paymentId, 900, { status: "succeeded", stripe_refund_id: uid("re") });
    await insert(t.sql, "refunds", refund);
    await refuseInsert("refunds_within_payment", "refunds", refundOf(paymentId, 900));
    await refuse("refunds_frozen", "update refunds set status = 'failed', stripe_refund_id = null where id = $1", [refund.id]);
    await refuse("refunds_transition", "update refunds set status = 'failed' where id = $1", [refund.id]);
    await refuse("refunds_frozen", "update refunds set stripe_refund_id = 're_other' where id = $1", [refund.id]);
    for (const change of ["amount_cents = 1", "idempotency_key = 'x'"]) await refuse("refunds_frozen", `update refunds set ${change} where id = $1`, [refund.id]);
    expect(await one("select kind, provider_ref from payment_restrictions where stripe_payment_intent_id = $1", [intentId])).toEqual({ kind: "refund", provider_ref: refund.id });
  });

  it("restricts a payment while its refund is only requested, and keeps that if the refund fails", async () => {
    const { paymentId, intentId } = await seedOrder(t.sql);
    const refund = refundOf(paymentId);
    await insert(t.sql, "refunds", refund);
    await q("update refunds set status = 'failed' where id = $1", [refund.id]);
    await refuse("refunds_transition", "update refunds set status = 'pending' where id = $1", [refund.id]);
    await q("update refunds set status = 'succeeded', stripe_refund_id = $2 where id = $1", [refund.id, uid("re")]);
    expect((await q("select 1 from payment_restrictions where stripe_payment_intent_id = $1", [intentId])).rowCount).toBe(1);
    await refuse("append_only", "delete from payment_restrictions where stripe_payment_intent_id = $1", [intentId]);
    await refuse("append_only", "update payment_restrictions set stripe_payment_intent_id = 'x' where stripe_payment_intent_id = $1", [intentId]);
  });

  it("keeps a dispute on its payment, and a decided one decided", async () => {
    const { paymentId } = await seedOrder(t.sql);
    const other = await seedOrder(t.sql);
    const dispute = disputeOf(paymentId, { status: "warning_needs_response" });
    await insert(t.sql, "disputes", dispute);
    const to = "update disputes set status = $2 where id = $1";
    await refuse("disputes_frozen", "update disputes set payment_id = $2, status = 'won' where id = $1", [dispute.id, other.paymentId]);
    await refuse("disputes_frozen", "update disputes set stripe_dispute_id = 'dp_other' where id = $1", [dispute.id]);
    for (const status of ["warning_under_review", "needs_response", "under_review"]) await q(to, [dispute.id, status]);
    await refuse("disputes_transition", to, [dispute.id, "warning_closed"]);
    await q(to, [dispute.id, "lost"]);
    for (const status of ["won", "under_review"]) await refuse("disputes_transition", to, [dispute.id, status]);
  });

  it("finds a refund or a dispute that arrived before its order", async () => {
    const intentId = uid("pi");
    const early = { id: uid("prs"), stripe_payment_intent_id: intentId, kind: "dispute", provider_ref: uid("dp") };
    await insert(t.sql, "payment_restrictions", early);
    await refuseInsert("payment_restrictions_source_idx", "payment_restrictions", { ...early, id: uid("prs") });
    const { orderId } = await seedOrder(t.sql, {}, { unpaid: true });
    await insert(t.sql, "payments", { id: uid("pay"), order_id: orderId, stripe_payment_intent_id: intentId, amount_cents: 900, status: "succeeded" });
    expect(await one("select rapt_order_block_reason($1, 1) as reason", [orderId])).toEqual({ reason: "order_payment_restricted" });
    expect(await one("select rapt_order_block_reason($1, 1) as reason", [(await seedOrder(t.sql)).orderId])).toEqual({ reason: null });
  });
});
