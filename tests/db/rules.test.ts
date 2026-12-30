import { expect, it, describe } from "vitest";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { runStripeEventOnce } from "../../src/db/stripe-events.js";
import { writeAudit } from "../../src/db/audit.js";
import * as schema from "../../src/db/schema.js";
import { customers } from "../../src/db/schema.js";
import {
  envelope,
  finishDeletion,
  insert,
  seedGrant,
  seedOrder,
  seedSku,
  seedUser,
  sha256,
  startDeletion,
  uid,
  type Row,
} from "./fixtures.js";
import { describeWithDatabase, expectRefused } from "./support.js";

const tableNames = Object.values<unknown>(schema)
  .filter((v): v is PgTable => v instanceof PgTable)
  .map((t) => getTableConfig(t).name)
  .sort();

describeWithDatabase("schema rules", (t) => {
  const q = (text: string, values: unknown[] = []) => t.sql.query(text, values);
  const refuse = (rule: string, text: string, values: unknown[] = []) => expectRefused(q(text, values), rule);
  const refuseInsert = (rule: string, table: string, row: Row) => expectRefused(insert(t.sql, table, row), rule);

  describe("order deletion fence", () => {
    it("moves ACTIVE -> DELETING -> DELETED and never back", async () => {
      const { orderId } = await seedOrder(t.sql);
      await refuse("orders_deletion_transition", "update orders set deletion_state = 'DELETED' where id = $1", [orderId]);
      await startDeletion(t.sql, orderId);
      await refuse("orders_deletion_transition", "update orders set deletion_state = 'ACTIVE', deletion_started_at = null, deletion_horizon_expires_at = null where id = $1", [orderId]);
      await finishDeletion(t.sql, orderId);
      for (const state of ["ACTIVE", "DELETING"]) {
        await refuse("orders_deletion_transition", "update orders set deletion_state = $2 where id = $1", [orderId, state]);
      }
      await refuse("no_delete", "delete from orders where id = $1", [orderId]);
      // A repurchase cannot reuse the id.
      await expect(insert(t.sql, "orders", { id: orderId, customer_id: "x", subtotal_cents: 0, total_cents: 0 })).rejects.toMatchObject({ code: "23505" });
    });

    it("advances order_generation by exactly one, only when deletion starts", async () => {
      const { orderId } = await seedOrder(t.sql);
      await refuse("orders_generation_fence", "update orders set order_generation = 2 where id = $1", [orderId]);
      for (const step of [0, 2]) {
        await refuse("orders_generation_fence", "update orders set deletion_state = 'DELETING', order_generation = order_generation + $2, deletion_started_at = now(), deletion_horizon_expires_at = now() where id = $1", [orderId, step]);
      }
      await startDeletion(t.sql, orderId);
      await refuse("orders_generation_fence", "update orders set order_generation = 3 where id = $1", [orderId]);
      await refuse("orders_generation_fence", "update orders set order_generation = 1 where id = $1", [orderId]);
    });

    it("refuses DELETED until the delete is durable, promotions drained, horizon passed and copies gone", async () => {
      const { orderId } = await seedOrder(t.sql);
      await q("update orders set in_flight_promotions = 1 where id = $1", [orderId]);
      const key = await seedGrant(t.sql, orderId);
      await insert(t.sql, "registered_media_copies", { id: uid("copy"), order_id: orderId, order_generation: 1, location: "internal", reference: key });
      await startDeletion(t.sql, orderId, 0);
      const finish = "update orders set deletion_state = 'DELETED' where id = $1";
      await refuse("orders_durable_delete_first", finish, [orderId]);
      await q("update orders set durable_delete_recorded_at = now() where id = $1", [orderId]);
      await refuse("orders_promotions_drained", finish, [orderId]);
      await refuse("orders_no_promotion_after_delete", "update orders set in_flight_promotions = 2 where id = $1", [orderId]);
      await q("update orders set in_flight_promotions = 0 where id = $1", [orderId]);
      // The live grant pushed the horizon out past the value we asked for.
      await refuse("orders_horizon_elapsed", finish, [orderId]);
      await refuse("orders_horizon_monotonic", "update orders set deletion_horizon_expires_at = now() where id = $1", [orderId]);
    });

    it("refuses DELETED while an internal copy is not marked deleted", async () => {
      const { orderId } = await seedOrder(t.sql);
      await insert(t.sql, "registered_media_copies", { id: uid("copy"), order_id: orderId, order_generation: 1, location: "internal", reference: `orders/${orderId}/a.webp` });
      await startDeletion(t.sql, orderId);
      await expectRefused(finishDeletion(t.sql, orderId), "orders_internal_copies_deleted");
      await q("update registered_media_copies set deleted_at = now() where order_id = $1", [orderId]);
      await finishDeletion(t.sql, orderId);
      await refuse("registered_media_copies_frozen", "update registered_media_copies set deleted_at = null where order_id = $1", [orderId]);
    });

    it("removes the address and gift message the moment the order is DELETED", async () => {
      const { orderId } = await seedOrder(t.sql);
      const recipient = { order_id: orderId, recipient_name: "Test Person", address_line1: "1 Test St", city: "Test", postal_code: "00000", country_code: "US", gift_message: "hi" };
      await insert(t.sql, "order_recipients", recipient);
      await startDeletion(t.sql, orderId);
      await finishDeletion(t.sql, orderId);
      expect((await q("select 1 from order_recipients where order_id = $1", [orderId])).rowCount).toBe(0);
      await refuseInsert("order_must_be_active", "order_recipients", recipient);
    });

    it("accepts no grant, job, print job or internal copy once deletion starts, or for a stale generation", async () => {
      const { orderId } = await seedOrder(t.sql);
      await expectRefused(seedGrant(t.sql, orderId, 1, 2), "order_generation_stale");
      const key = await seedGrant(t.sql, orderId);
      await startDeletion(t.sql, orderId);
      await expectRefused(seedGrant(t.sql, orderId, 2, 1), "order_must_be_active");
      await refuseInsert("order_must_be_active", "mode_b_jobs", { id: uid("job"), order_id: orderId, order_generation: 1, attempt: 1, staging_key: key });
      await refuseInsert("order_must_be_active", "print_jobs", { id: uid("pj"), order_id: orderId, vendor: "prodigi", idempotency_key: uid("k"), fulfillment_mode: "direct_gift_mail" });
      await refuseInsert("order_must_be_active", "registered_media_copies", { id: uid("copy"), order_id: orderId, order_generation: 2, location: "internal", reference: `orders/${orderId}/x` });
      // A copy discovered at a vendor can still be recorded.
      await insert(t.sql, "registered_media_copies", { id: uid("copy"), order_id: orderId, order_generation: 1, location: "print_vendor", reference: "asset" });
    });

    it("serialises a grant against a concurrent deletion", async () => {
      const { orderId } = await seedOrder(t.sql);
      const other = await t.open({ max: 1 });
      await q("begin");
      await startDeletion(t.sql, orderId);
      const grant = other.withTransaction(async (tx) => {
        await tx.insert(schema.stagingUploadGrants).values({
          id: uid("grant"),
          orderId,
          orderGeneration: 1,
          attempt: 1,
          objectKey: `staging/${orderId}/1/1`,
          maxBytes: 1,
          expiresAt: new Date(Date.now() + 60_000),
        });
      });
      const refused = expectRefused(grant, "order_must_be_active");
      await new Promise((r) => setTimeout(r, 100));
      await q("commit");
      await refused;
      await other.close();
    });

    it("refuses a staging key that does not match order, generation and attempt", async () => {
      const { orderId } = await seedOrder(t.sql);
      const grant = { id: uid("grant"), order_id: orderId, order_generation: 1, attempt: 1, max_bytes: 1, expires_at: new Date(Date.now() + 60_000) };
      await refuseInsert("staging_upload_grants_key_check", "staging_upload_grants", { ...grant, object_key: `staging/other/1/1` });
      await refuseInsert("staging_upload_grants_expiry_check", "staging_upload_grants", { ...grant, object_key: `staging/${orderId}/1/1`, expires_at: new Date(Date.now() + 2 * 3_600_000) });
      await refuseInsert("orders_id_check", "orders", { id: "../escape", customer_id: "x", subtotal_cents: 0, total_cents: 0 });
    });
  });

  describe("deletion receipts", () => {
    const deleted = async () => {
      const { orderId } = await seedOrder(t.sql);
      await startDeletion(t.sql, orderId);
      await finishDeletion(t.sql, orderId);
      return orderId;
    };
    const issue = async (orderId: string, status: string, copies: Record<string, string>) => {
      const receiptId = `del-${orderId}-g2`;
      await q("begin");
      try {
        await insert(t.sql, "deletion_receipts", { receipt_id: receiptId, order_id: orderId, order_generation: 2, status, internal_prefix_empty_verified_at: new Date(), finalized_at: status === "FINAL" ? new Date() : null });
        for (const [kind, s] of Object.entries(copies)) {
          await insert(t.sql, "deletion_external_copies", { receipt_id: receiptId, copy_kind: kind, status: s, confirmed_at: s === "confirmed" ? new Date() : null });
        }
        await q("commit");
      } catch (error) {
        await q("rollback");
        throw error;
      }
      return receiptId;
    };

    it("stays PROVISIONAL until every copy is confirmed, then FINAL for good", async () => {
      const receiptId = await issue(await deleted(), "PROVISIONAL", { ai_vendor: "outstanding", downloaded_print_composite: "outstanding", print_vendor: "not_applicable" });
      const confirm = "update deletion_external_copies set status = 'confirmed', confirmed_at = now() where receipt_id = $1 and copy_kind = $2";
      const final = "update deletion_receipts set status = 'FINAL', finalized_at = now() where receipt_id = $1";
      await refuse("deletion_receipts_status_matches_copies", final, [receiptId]);
      await q(confirm, [receiptId, "ai_vendor"]);
      // Confirming the last copy without finalising is refused too.
      await refuse("deletion_receipts_status_matches_copies", confirm, [receiptId, "downloaded_print_composite"]);
      await q("begin");
      await q(confirm, [receiptId, "downloaded_print_composite"]);
      await q(final, [receiptId]);
      await q("commit");
      await refuse("deletion_receipts_final", "update deletion_receipts set status = 'PROVISIONAL', finalized_at = null where receipt_id = $1", [receiptId]);
      await refuse("deletion_external_copies_transition", "update deletion_external_copies set status = 'outstanding', confirmed_at = null where receipt_id = $1 and copy_kind = 'ai_vendor'", [receiptId]);
    });

    it("refuses a missing copy row, a false FINAL, and a receipt for an order that is not DELETED", async () => {
      await expectRefused(issue(await deleted(), "FINAL", { ai_vendor: "not_applicable", print_vendor: "not_applicable" }), "deletion_receipts_all_copies");
      await expectRefused(issue(await deleted(), "FINAL", { ai_vendor: "outstanding", downloaded_print_composite: "not_applicable", print_vendor: "not_applicable" }), "deletion_receipts_status_matches_copies");
      const { orderId } = await seedOrder(t.sql);
      await expectRefused(issue(orderId, "FINAL", {}), "deletion_receipts_after_deletion");
    });

    it("refuses not_applicable for a copy we registered", async () => {
      const orderId = await deleted();
      await insert(t.sql, "registered_media_copies", { id: uid("copy"), order_id: orderId, order_generation: 1, location: "ai_vendor", reference: "asset" });
      await expectRefused(issue(orderId, "FINAL", { ai_vendor: "not_applicable", downloaded_print_composite: "not_applicable", print_vendor: "not_applicable" }), "deletion_external_copies_registered");
    });
  });

  describe("orders and payments", () => {
    it("refuses totals that do not add up, unpaid 'paid' orders and SKU/edition mismatches", async () => {
      await expectRefused(seedOrder(t.sql, { total_cents: 1 }), "orders_money_check");
      await expectRefused(seedOrder(t.sql, { paid_at: null }), "orders_paid_check");
      const { orderId } = await seedOrder(t.sql);
      const [a, b] = [await seedSku(t.sql), await seedSku(t.sql)];
      await refuseInsert("order_items_sku_edition_fk", "order_items", { id: uid("item"), order_id: orderId, line_number: 1, sku: a.sku, edition_id: b.editionId, quantity: 1, unit_price_cents: 900 });
    });

    const pay = async (overrides: Row = {}) => {
      const { orderId } = await seedOrder(t.sql);
      const id = uid("pay");
      await insert(t.sql, "payments", { id, order_id: orderId, stripe_payment_intent_id: uid("pi"), amount_cents: 900, status: "succeeded", ...overrides });
      return { id, orderId };
    };
    const refund = (paymentId: string, amount: number): Row => ({ id: uid("ref"), payment_id: paymentId, idempotency_key: uid("k"), amount_cents: amount });

    it("allows one successful payment per order and treats it as final", async () => {
      const { id, orderId } = await pay();
      await refuseInsert("payments_one_success_per_order_idx", "payments", { id: uid("pay"), order_id: orderId, stripe_payment_intent_id: uid("pi"), amount_cents: 900, status: "succeeded" });
      await refuse("payments_succeeded_final", "update payments set status = 'failed' where id = $1", [id]);
    });

    it("never refunds more than was paid, even concurrently", async () => {
      const { id } = await pay();
      await insert(t.sql, "refunds", refund(id, 500));
      await refuseInsert("refunds_within_payment", "refunds", refund(id, 401));
      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () =>
          t.database.db.insert(schema.refunds).values({ id: uid("ref"), paymentId: id, idempotencyKey: uid("k"), amountCents: 200 }),
        ),
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
      const failed = await pay({ status: "failed" });
      await refuseInsert("refunds_need_succeeded_payment", "refunds", refund(failed.id, 1));
    });

    it("erases a customer's personal data without losing the order", async () => {
      const { customerId } = await seedOrder(t.sql);
      await refuse("customers_erasure_check", "update customers set erased_at = now() where id = $1", [customerId]);
      await q("update customers set erased_at = now(), email = null, name = null where id = $1", [customerId]);
      await refuse("customers_erasure_final", "update customers set erased_at = null, email = 'a@example.test' where id = $1", [customerId]);
    });
  });

  describe("stripe events", () => {
    const event = () => ({ eventId: uid("evt"), type: "checkout.session.completed", livemode: false, createdAt: new Date() });

    it("applies an event once under 25 concurrent deliveries", async () => {
      const e = event();
      let applied = 0;
      const outcomes = await Promise.all(
        Array.from({ length: 25 }, () =>
          runStripeEventOnce(t.database, e, async (tx) => {
            applied++;
            await tx.insert(customers).values({ id: `c-${e.eventId}`, email: `${e.eventId}@example.test` });
          }),
        ),
      );
      expect(applied).toBe(1);
      expect(outcomes.filter((o) => o === "processed")).toHaveLength(1);
      expect(outcomes.filter((o) => o === "duplicate")).toHaveLength(24);
    });

    it("records nothing when the effects fail, so the retry works", async () => {
      const e = event();
      await expect(runStripeEventOnce(t.database, e, () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
      expect(await runStripeEventOnce(t.database, e, async () => {})).toBe("processed");
      expect(await runStripeEventOnce(t.database, event(), null)).toBe("ignored");
    });
  });

  describe("inventory", () => {
    const stocked = async (qty: number) => {
      const { sku } = await seedSku(t.sql, { stock_mode: "physical_stock" });
      await insert(t.sql, "inventory_movements", { id: uid("mov"), sku, delta: qty, kind: "received", idempotency_key: uid("k") });
      return sku;
    };
    const stock = async (sku: string) => (await q("select on_hand_qty as on_hand, reserved_qty as reserved from print_inventory where sku = $1", [sku])).rows[0];

    it("cannot be oversold by concurrent reservations", async () => {
      const sku = await stocked(3);
      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () => t.database.db.insert(schema.inventoryReservations).values({ id: uid("res"), sku, reference: uid("cart"), quantity: 1 })),
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
      expect(await stock(sku)).toEqual({ on_hand: 3, reserved: 3 });
    });

    it("commits and releases exactly once, and refuses direct edits", async () => {
      const sku = await stocked(5);
      const [sold, dropped] = [uid("res"), uid("res")];
      for (const id of [sold, dropped]) await insert(t.sql, "inventory_reservations", { id, sku, reference: id, quantity: 2 });
      await q("update inventory_reservations set status = 'committed', settled_at = now() where id = $1", [sold]);
      await q("update inventory_reservations set status = 'released', settled_at = now() where id = $1", [dropped]);
      expect(await stock(sku)).toEqual({ on_hand: 3, reserved: 0 });
      await refuse("inventory_reservations_final", "update inventory_reservations set status = 'released' where id = $1", [sold]);
      await refuse("print_inventory_quantities_derived", "update print_inventory set on_hand_qty = 99 where sku = $1", [sku]);
      await refuse("append_only", "delete from inventory_movements where sku = $1", [sku]);
    });

    it("keeps print-on-demand SKUs out of stock tracking", async () => {
      const { sku } = await seedSku(t.sql);
      await refuseInsert("inventory_physical_stock_only", "inventory_reservations", { id: uid("res"), sku, reference: uid("cart"), quantity: 1 });
    });
  });

  describe("printing", () => {
    const job = (orderId: string, overrides: Row = {}): Row => ({ id: uid("pj"), order_id: orderId, vendor: "prodigi", idempotency_key: uid("k"), fulfillment_mode: "direct_gift_mail", ...overrides });

    it("cannot print one line twice, at one vendor or across two", async () => {
      const { orderId } = await seedOrder(t.sql);
      const { sku, editionId } = await seedSku(t.sql);
      const itemId = uid("item");
      await insert(t.sql, "order_items", { id: itemId, order_id: orderId, line_number: 1, sku, edition_id: editionId, quantity: 1, unit_price_cents: 900 });
      const first = job(orderId);
      await insert(t.sql, "print_jobs", first);
      await insert(t.sql, "print_job_items", { print_job_id: first.id, order_item_id: itemId, order_id: orderId, copies: 1 });
      await refuseInsert("print_jobs_one_open_idx", "print_jobs", job(orderId));
      await refuseInsert("print_jobs_idempotency_idx", "print_jobs", job(orderId, { vendor: "cardly", idempotency_key: first.idempotency_key }));
      const fallback = job(orderId, { vendor: "truesense" });
      await insert(t.sql, "print_jobs", fallback);
      const line = { print_job_id: fallback.id, order_item_id: itemId, order_id: orderId, copies: 1 };
      await refuseInsert("print_item_single_open_job", "print_job_items", line);
      await q("update print_jobs set status = 'cancelled' where id = $1", [first.id]);
      await insert(t.sql, "print_job_items", line);
      await refuse("print_jobs_terminal", "update print_jobs set status = 'queued' where id = $1", [first.id]);
    });

    it("records a vendor event once, for the vendor that owns the job", async () => {
      const { orderId } = await seedOrder(t.sql);
      const j = job(orderId);
      await insert(t.sql, "print_jobs", j);
      await refuse("print_jobs_vendor_order_check", "update print_jobs set status = 'accepted' where id = $1", [j.id]);
      const event = { id: uid("pe"), print_job_id: j.id, vendor: "prodigi", vendor_event_id: uid("v"), status: "accepted", occurred_at: new Date() };
      await insert(t.sql, "print_events", event);
      await refuseInsert("print_events_vendor_event_idx", "print_events", { ...event, id: uid("pe") });
      await refuseInsert("print_events_job_vendor_fk", "print_events", { ...event, id: uid("pe"), vendor: "cardly" });
      await refuse("append_only", "update print_events set status = 'failed' where id = $1", [event.id]);
    });
  });

  describe("cards and editions", () => {
    it("stores only a keyed hash of a card, tied to its batch's edition and key", async () => {
      const [a, b] = [await seedSku(t.sql), await seedSku(t.sql)];
      const batch = uid("batch");
      await insert(t.sql, "card_batches", { id: batch, edition_id: a.editionId, key_id: "k1", quantity: 10 });
      const card = { copy_id: uid("copy"), edition_id: a.editionId, batch_id: batch, key_id: "k1", secret_hmac_hex: sha256(batch) };
      await refuseInsert("card_entitlements_hmac_check", "card_entitlements", { ...card, secret_hmac_hex: "RAW-CODE-1234" });
      await refuseInsert("card_entitlements_batch_fk", "card_entitlements", { ...card, edition_id: b.editionId });
      await insert(t.sql, "card_entitlements", card);
      await refuseInsert("card_entitlements_hmac_idx", "card_entitlements", { ...card, copy_id: uid("copy") });
      await refuse("card_entitlements_media_prefix_check", "update card_entitlements set personalized_media_prefix = 'orders/other/' where copy_id = $1", [card.copy_id]);
    });

    it("never moves an edition pointer backwards or swaps a bundle silently", async () => {
      const { editionId } = await seedSku(t.sql);
      await q("update edition_pointers set publication_rev = 5, release_epoch = 5 where edition_id = $1", [editionId]);
      await refuse("edition_pointers_monotonic", "update edition_pointers set publication_rev = 4 where edition_id = $1", [editionId]);
      await refuse("edition_pointers_monotonic", "update edition_pointers set release_epoch = 4 where edition_id = $1", [editionId]);
      await refuse("edition_pointers_monotonic", "update edition_pointers set bundle_sha256 = $2 where edition_id = $1", [editionId, sha256("new")]);
    });
  });

  describe("publication approvals", () => {
    const propose = async (proposer: string) => {
      const row = { approval_id: uid("apr"), nonce: uid("nonce"), pre_signed_rollback_targets: "[]", proposer_id: proposer, ...envelope() };
      await insert(t.sql, "publication_approvals", row);
      return row;
    };
    const approve = (id: string, approver: string, ttl = "4 hours") =>
      q(`update publication_approvals set status = 'approved', approver_id = $2, envelope_digest = $3, signature = '{}', decided_at = now(), expires_at = now() + $4::interval where approval_id = $1`, [id, approver, sha256(id), ttl]);
    const consumption = (row: Row): Row => {
      const { pre_signed_rollback_targets: _t, proposer_id: _p, ...rest } = row;
      return { ...rest, consumed_by: "coordinator" };
    };

    it("needs a different, human, enabled owner within four hours", async () => {
      const [agent, owner, other, operator] = [await seedUser(t.sql, "agent"), await seedUser(t.sql, "owner"), await seedUser(t.sql, "owner"), await seedUser(t.sql, "operator")];
      const own = await propose(owner);
      await expectRefused(approve(own.approval_id, owner), "publication_approvals_separation_check");
      await expectRefused(approve(own.approval_id, agent), "publication_approvals_owner_only");
      await expectRefused(approve(own.approval_id, operator), "publication_approvals_owner_only");
      await expectRefused(approve(own.approval_id, other, "4 hours 1 minute"), "publication_approvals_expiry_check");
      await refuse("publication_approvals_envelope_frozen", "update publication_approvals set git_sha = 'bbbbbbb' where approval_id = $1", [own.approval_id]);
      await approve(own.approval_id, other);
      await refuse("publication_approvals_final", "update publication_approvals set expires_at = now() + interval '1 hour' where approval_id = $1", [own.approval_id]);
    });

    it("is consumed only when approved, unexpired, unchanged and unused", async () => {
      const [agent, owner] = [await seedUser(t.sql, "agent"), await seedUser(t.sql, "owner")];
      const row = await propose(agent);
      await refuseInsert("consumed_approvals_must_be_approved", "consumed_approvals", consumption(row));
      await approve(row.approval_id, owner);
      for (const field of ["edition_id", "git_sha", "deployment_id", "env_config_digest", "bundle_sha256", "receipt_id", "nonce"]) {
        await refuseInsert("consumed_approvals_envelope_fk", "consumed_approvals", { ...consumption(row), [field]: "changed" });
      }
      for (const field of ["release_epoch", "release_rev", "rights_rev"]) {
        await refuseInsert("consumed_approvals_envelope_fk", "consumed_approvals", { ...consumption(row), [field]: 99 });
      }
      await insert(t.sql, "consumed_approvals", consumption(row));
      await refuseInsert("consumed_approvals_pkey", "consumed_approvals", consumption(row));
      await refuse("append_only", "delete from consumed_approvals where approval_id = $1", [row.approval_id]);

      const late = await propose(agent);
      await approve(late.approval_id, owner, "30 milliseconds");
      await new Promise((r) => setTimeout(r, 60));
      await refuseInsert("consumed_approvals_not_expired", "consumed_approvals", consumption(late));
    });
  });

  describe("QA", () => {
    const decide = async (decision: string, reasons: string[]) => {
      const { orderId } = await seedOrder(t.sql);
      const key = await seedGrant(t.sql, orderId);
      const jobId = uid("job");
      await insert(t.sql, "mode_b_jobs", { id: jobId, order_id: orderId, order_generation: 1, attempt: 1, staging_key: key });
      const id = uid("qa");
      await insert(t.sql, "qa_decisions", { id, mode_b_job_id: jobId, order_id: orderId, decision, composite_score: 80, reason_codes: JSON.stringify(reasons), safety_pass: decision !== "auto_rejected" });
      return id;
    };

    it("queues exceptions only, and only a human can review one", async () => {
      const approved = await decide("auto_approved", []);
      await refuseInsert("qa_exception_queue_escalation_fk", "qa_exception_queue", { id: uid("ex"), qa_decision_id: approved });
      await refuseInsert("qa_exception_queue_escalated_only_check", "qa_exception_queue", { id: uid("ex"), qa_decision_id: approved, decision: "auto_approved" });
      await expectRefused(decide("escalate_human_exception", []), "qa_decisions_reasons_check");
      const escalated = await decide("escalate_human_exception", ["dpi_below_300:250"]);
      const id = uid("ex");
      await insert(t.sql, "qa_exception_queue", { id, qa_decision_id: escalated });
      const claim = "update qa_exception_queue set status = 'claimed', claimed_at = now(), reviewer_id = $2 where id = $1";
      await refuse("qa_exception_queue_human_reviewer_fk", claim, [id, await seedUser(t.sql, "agent")]);
      await q(claim, [id, await seedUser(t.sql, "operator")]);
      await refuse("qa_exception_queue_shape_check", "update qa_exception_queue set status = 'resolved', resolved_at = now() where id = $1", [id]);
      await q("update qa_exception_queue set status = 'resolved', resolved_at = now(), resolution = 'approved' where id = $1", [id]);
      await refuse("qa_exception_queue_final", "update qa_exception_queue set resolution = 'rejected' where id = $1", [id]);
    });
  });

  describe("email, CRM and content", () => {
    it("clears the recipient once an email is final and refuses personal data in refs", async () => {
      const id = uid("em");
      const row = { id, template_name: "order_confirmation", idempotency_key: uid("k"), recipient_email: "a@example.test" };
      await insert(t.sql, "email_outbox", row);
      await refuseInsert("email_outbox_idempotency_idx", "email_outbox", { ...row, id: uid("em") });
      await refuseInsert("email_outbox_refs_check", "email_outbox", { ...row, id: uid("em"), idempotency_key: uid("k"), template_refs: '{"to":"a@example.test"}' });
      await q("update email_outbox set status = 'sent', sent_at = now() where id = $1", [id]);
      expect((await q("select recipient_email from email_outbox where id = $1", [id])).rows).toEqual([{ recipient_email: null }]);
      await refuse("email_outbox_final", "update email_outbox set status = 'pending', sent_at = null, recipient_email = 'a@example.test' where id = $1", [id]);
    });

    it("keeps one copy of a customer's email and deletes a contact's history with it", async () => {
      const { customerId } = await seedOrder(t.sql);
      const contact = { id: uid("con"), kind: "customer", display_name: "Test", customer_id: customerId };
      await refuseInsert("crm_contacts_email_check", "crm_contacts", { ...contact, email: "a@example.test" });
      await insert(t.sql, "crm_contacts", contact);
      await insert(t.sql, "crm_notes", { id: uid("note"), contact_id: contact.id, author_id: await seedUser(t.sql, "operator"), body: "hello" });
      await q("delete from crm_contacts where id = $1", [contact.id]);
      expect((await q("select 1 from crm_notes where contact_id = $1", [contact.id])).rowCount).toBe(0);
    });

    it("schedules a post only with another human's approval of that exact revision", async () => {
      const [author, reviewer, agent] = [await seedUser(t.sql, "operator"), await seedUser(t.sql, "owner"), await seedUser(t.sql, "agent")];
      const item = uid("ci");
      await insert(t.sql, "content_items", { id: item, kind: "social_post", title: "t", created_by: author });
      for (const revision of [1, 2]) await insert(t.sql, "content_revisions", { content_item_id: item, revision, body: "b", author_id: author });
      const approval = { id: uid("ca"), content_item_id: item, revision: 1, author_id: author, reviewer_id: reviewer, decision: "approved" };
      await refuseInsert("content_approvals_separation_check", "content_approvals", { ...approval, reviewer_id: author });
      await refuseInsert("content_approvals_human_reviewer_fk", "content_approvals", { ...approval, reviewer_id: agent });
      await insert(t.sql, "content_approvals", approval);
      const post = { id: uid("post"), content_item_id: item, revision: 1, channel: "instagram", status: "scheduled", scheduled_for: new Date(), idempotency_key: uid("k") };
      await refuseInsert("content_posts_approval_required_check", "content_posts", post);
      await refuseInsert("content_posts_approval_fk", "content_posts", { ...post, revision: 2, approval_id: approval.id });
      await insert(t.sql, "content_posts", { ...post, approval_id: approval.id });
      const rejected = { ...approval, id: uid("ca"), revision: 2, decision: "rejected" };
      await insert(t.sql, "content_approvals", rejected);
      await refuseInsert("content_posts_approval_fk", "content_posts", { ...post, id: uid("post"), idempotency_key: uid("k"), revision: 2, approval_id: rejected.id });
    });
  });

  describe("identity", () => {
    it("gives an agent user no session, passkey or invite, whatever the application does", async () => {
      const agent = await seedUser(t.sql, "agent");
      const expires = new Date(Date.now() + 60_000);
      const session = { id: uid("s"), token: uid("t"), user_id: agent, expires_at: expires };
      await refuseInsert("auth_sessions_human_user_fk", "auth_sessions", session);
      await refuseInsert("auth_sessions_human_only_check", "auth_sessions", { ...session, user_kind: "agent" });
      const passkey = { id: uid("pk"), user_id: agent, public_key: "x", credential_id: uid("c"), counter: 0, device_type: "singleDevice", backed_up: false };
      await refuseInsert("auth_passkeys_human_user_fk", "auth_passkeys", passkey);
      await refuseInsert("auth_enrollment_invites_human_user_fk", "auth_enrollment_invites", { id: uid("i"), token_sha256: sha256("t"), user_id: agent, expires_at: expires });
      const human = await seedUser(t.sql, "operator");
      await insert(t.sql, "auth_sessions", { ...session, user_id: human });
      // A signed-in human cannot be turned into an agent while the session exists.
      await refuse("auth_sessions_human_user_fk", "update auth_users set role = 'agent' where id = $1", [human]);
      await refuseInsert("auth_accounts_no_password_check", "auth_accounts", { id: uid("a"), account_id: human, provider_id: "credential", user_id: human, password: "x" });
    });
  });

  describe("audit log and grants", () => {
    it("accepts inserts only, stamps its own time, and refuses personal data", async () => {
      await writeAudit(t.database.db, { actor: { id: "u1", kind: "human", role: "owner" }, action: "order.refund", outcome: "allowed", target: { type: "order", id: "o1" } });
      await refuse("append_only", "update audit_log set action = 'x.y'");
      await refuse("append_only", "delete from audit_log");
      await refuse("append_only", "truncate audit_log");
      await q("insert into audit_log (occurred_at, actor_kind, action, outcome) values ('2001-01-01', 'anonymous', 'test.time', 'denied')");
      const { rows } = await q("select occurred_at > now() - interval '1 minute' as recent from audit_log where action = 'test.time'");
      expect(rows).toEqual([{ recent: true }]);
      await refuse("audit_log_details_check", `insert into audit_log (actor_kind, action, outcome, details) values ('anonymous', 'test.pii', 'denied', '{"e":"a@example.test"}')`);
    });

    it("protects every table with row security and gives rapt_app no way to rewrite history", async () => {
      const { rows } = await q("select relname as name, relrowsecurity as rls from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' order by relname collate \"C\"");
      expect(rows).toEqual(tableNames.map((name) => ({ name, rls: true })));
      const grants = await q("select table_name as t, string_agg(privilege_type, ',' order by privilege_type) as p from information_schema.role_table_grants where grantee = 'rapt_app' and table_schema = 'public' group by 1");
      const by = new Map(grants.rows.map((r: { t: string; p: string }) => [r.t, r.p]));
      expect([...by.keys()].sort()).toEqual(tableNames);
      for (const t of ["audit_log", "stripe_events", "consumed_approvals", "inventory_movements", "print_events", "qa_decisions", "ledger_entries", "content_revisions", "content_approvals", "email_events"]) {
        expect([t, by.get(t)]).toEqual([t, "INSERT,SELECT"]);
      }
      expect(by.get("orders")).toBe("INSERT,SELECT,UPDATE");
      const publicGrants = await q("select 1 from information_schema.role_table_grants where grantee = 'PUBLIC' and table_schema = 'public'");
      expect(publicGrants.rowCount).toBe(0);
    });

    it("lets rapt_app run the triggers it depends on, and nothing destructive", async () => {
      await q("begin");
      try {
        await q("set local role rapt_app");
        const { orderId } = await seedOrder(t.sql);
        const { sku } = await seedSku(t.sql, { stock_mode: "physical_stock" });
        await insert(t.sql, "inventory_movements", { id: uid("mov"), sku, delta: 2, kind: "received", idempotency_key: uid("k") });
        await insert(t.sql, "inventory_reservations", { id: uid("res"), sku, reference: orderId, quantity: 1 });
        await insert(t.sql, "order_recipients", { order_id: orderId, recipient_name: "n", address_line1: "a", city: "c", postal_code: "p", country_code: "US" });
        await startDeletion(t.sql, orderId);
        await finishDeletion(t.sql, orderId);
        await q("insert into audit_log (actor_kind, action, outcome) values ('anonymous', 'test.role', 'denied')");
        await q("savepoint s");
        await expect(q("delete from audit_log")).rejects.toMatchObject({ code: "42501" });
        await q("rollback to s");
        await expect(q("alter table orders disable trigger all")).rejects.toMatchObject({ code: "42501" });
      } finally {
        await q("rollback");
      }
    });
  });
});
