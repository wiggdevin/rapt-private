import { readFileSync } from "node:fs";
import { expect, it, describe } from "vitest";
import { eq } from "drizzle-orm";
import pg from "pg";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { writeAudit } from "../../src/db/audit.js";
import * as schema from "../../src/db/schema.js";
import {
  acquireSlot,
  claimPrintJob,
  disputeOf,
  envelope,
  finishDeletion,
  insert,
  mailFor,
  refundOf,
  releaseSlot,
  seedCard,
  seedGrant,
  seedItem,
  seedPasskey,
  seedOrder,
  seedPrintJob,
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
      await acquireSlot(t.sql, orderId);
      const key = await seedGrant(t.sql, orderId);
      await insert(t.sql, "registered_media_copies", { id: uid("copy"), order_id: orderId, order_generation: 1, location: "internal", reference: key });
      await startDeletion(t.sql, orderId, 0);
      const finish = "update orders set deletion_state = 'DELETED' where id = $1";
      await refuse("orders_durable_delete_first", finish, [orderId]);
      await q("update orders set durable_delete_recorded_at = now() where id = $1", [orderId]);
      await refuse("orders_promotions_drained", finish, [orderId]);
      await releaseSlot(t.sql, orderId);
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
      await refuseInsert("order_must_be_active", "print_jobs", { id: uid("pj"), order_id: orderId, order_generation: 2, vendor: "prodigi", idempotency_key: uid("k"), fulfillment_mode: "direct_gift_mail" });
      await refuseInsert("order_must_be_active", "registered_media_copies", { id: uid("copy"), order_id: orderId, order_generation: 2, location: "internal", reference: `orders/${orderId}/x` });
      // A copy discovered at a vendor can still be recorded.
      await insert(t.sql, "registered_media_copies", { id: uid("copy"), order_id: orderId, order_generation: 1, location: "print_vendor", reference: "asset" });
    });

    it("serialises a grant against a concurrent deletion", async () => {
      const { orderId } = await seedOrder(t.sql);
      const orderItemId = await seedItem(t.sql, orderId);
      const other = await t.open({ max: 1 });
      await q("begin");
      await startDeletion(t.sql, orderId);
      const grant = other.withTransaction(async (tx) => {
        await tx.insert(schema.stagingUploadGrants).values({
          id: uid("grant"),
          orderId,
          orderItemId,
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
      const grant = { id: uid("grant"), order_id: orderId, order_item_id: await seedItem(t.sql, orderId), order_generation: 1, attempt: 1, max_bytes: 1, expires_at: new Date(Date.now() + 60_000) };
      await refuseInsert("staging_upload_grants_key_check", "staging_upload_grants", { ...grant, object_key: `staging/other/1/1` });
      await refuseInsert("staging_upload_grants_expiry_check", "staging_upload_grants", { ...grant, object_key: `staging/${orderId}/1/1`, expires_at: new Date(Date.now() + 2 * 3_600_000) });
      const other = await seedOrder(t.sql);
      await refuseInsert("staging_upload_grants_item_fk", "staging_upload_grants", { ...grant, object_key: `staging/${orderId}/1/1`, order_item_id: await seedItem(t.sql, other.orderId) });
      await insert(t.sql, "staging_upload_grants", { ...grant, object_key: `staging/${orderId}/1/1` });
      // The deletion horizon is computed from this row, so it can be neither shortened nor revived.
      await refuse("append_only", "update staging_upload_grants set expires_at = now() where id = $1", [grant.id]);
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

    it("takes only a receipt id that the audit log can name", async () => {
      const orderId = await deleted();
      const row = { order_id: orderId, order_generation: 2, status: "PROVISIONAL", internal_prefix_empty_verified_at: new Date() };
      for (const id of ["", "del:1", "del 1", "-del", "jamie@example.test", "a".repeat(129)]) await refuseInsert("deletion_receipts_id_check", "deletion_receipts", { ...row, receipt_id: id });
    });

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
      for (const change of ["status = 'PROVISIONAL', finalized_at = null", "finalized_at = now() - interval '1 day'", "internal_prefix_empty_verified_at = now()"]) {
        await refuse("deletion_receipts_final", `update deletion_receipts set ${change} where receipt_id = $1`, [receiptId]);
      }
      for (const change of ["issued_at = now()", "order_generation = 3"]) await refuse("deletion_receipts_frozen", `update deletion_receipts set ${change} where receipt_id = $1`, [receiptId]);
      for (const change of ["confirmed_at = now() - interval '1 day'", "confirmed_by = 'someone-else'", "evidence_ref = 'other'"]) {
        await refuse("deletion_external_copies_frozen", `update deletion_external_copies set ${change} where receipt_id = $1 and copy_kind = 'ai_vendor'`, [receiptId]);
      }
      await refuse("deletion_receipts_final", "update deletion_receipts set status = 'PROVISIONAL', finalized_at = null where receipt_id = $1", [receiptId]);
      await refuse("deletion_external_copies_transition", "update deletion_external_copies set status = 'outstanding' where receipt_id = $1 and copy_kind = 'print_vendor'", [receiptId]);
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

  describe("copies found after a receipt was issued", () => {
    const none = { ai_vendor: "not_applicable", downloaded_print_composite: "not_applicable", print_vendor: "not_applicable" };
    const receipt = async (client: Pick<typeof t.sql, "query">, status = "FINAL", copies: Record<string, string> = none) => {
      const { orderId } = await seedOrder(t.sql);
      await startDeletion(t.sql, orderId);
      await finishDeletion(t.sql, orderId);
      const receiptId = `del-${orderId}`;
      const issue = async () => {
        await insert(client, "deletion_receipts", { receipt_id: receiptId, order_id: orderId, order_generation: 2, status, internal_prefix_empty_verified_at: new Date(), finalized_at: status === "FINAL" ? new Date() : null });
        for (const [kind, s] of Object.entries(copies)) await insert(client, "deletion_external_copies", { receipt_id: receiptId, copy_kind: kind, status: s, confirmed_at: s === "confirmed" ? new Date() : null });
      };
      return { orderId, receiptId, issue };
    };
    const issued = async (status?: string, copies?: Record<string, string>) => {
      const r = await receipt(t.sql, status, copies);
      await q("begin");
      await r.issue();
      await q("commit");
      return r;
    };
    const copy = (orderId: string, location = "ai_vendor", overrides: Row = {}): Row => ({ id: uid("copy"), order_id: orderId, order_generation: 1, location, reference: uid("asset"), ...overrides });
    const state = async (receiptId: string, kind = "ai_vendor") =>
      (await q("select r.status as receipt, r.finalized_at is not null as final, c.status as line from deletion_receipts r join deletion_external_copies c using (receipt_id) where receipt_id = $1 and copy_kind = $2", [receiptId, kind])).rows[0];
    const confirmCopy = (copyId: unknown, overrides: Row = {}) =>
      insert(t.sql, "copy_deletion_confirmations", { copy_id: copyId, confirmed_at: new Date(), confirmed_by: "operator_1", evidence_ref: "vendor-ticket:1", ...overrides });
    /** Confirms each copy found there, then the line, then the receipt. */
    const confirm = async (receiptId: string, kind = "ai_vendor") => {
      await q("begin");
      const { rows } = await q("select c.id from registered_media_copies c join deletion_receipts r using (order_id) where r.receipt_id = $1 and c.location = $2 and c.deleted_at is null", [receiptId, kind]);
      for (const { id } of rows) await confirmCopy(id);
      await q("update deletion_external_copies set status = 'confirmed', confirmed_at = now() where receipt_id = $1 and copy_kind = $2", [receiptId, kind]);
      await q("update deletion_receipts set status = 'FINAL', finalized_at = now() where receipt_id = $1", [receiptId]);
      await q("commit");
    };

    it("reopens a FINAL receipt, from not_applicable and from confirmed, and records it", async () => {
      const { orderId, receiptId } = await issued();
      for (const _round of ["not_applicable", "confirmed"]) {
        const found = copy(orderId);
        await insert(t.sql, "registered_media_copies", found);
        expect(await state(receiptId)).toEqual({ receipt: "PROVISIONAL", final: false, line: "outstanding" });
        await confirm(receiptId);
        expect(await state(receiptId)).toEqual({ receipt: "FINAL", final: true, line: "confirmed" });
        expect((await q("select deleted_at is not null as gone from registered_media_copies where id = $1", [found.id])).rows).toEqual([{ gone: true }]);
      }
      const { rows } = await q("select details->>'line_was' as was from audit_log where action = 'deletion_receipt.reopen' and target_id = $1 order by id", [receiptId]);
      expect(rows).toEqual([{ was: "not_applicable" }, { was: "confirmed" }]);
      // Every earlier version of the receipt, with its evidence, is still there.
      const revisions = await q("select revision, status, jsonb_path_query_array(lines, '$[*] ? (@.copy_kind == \"ai_vendor\").copies[*].evidence_ref') as evidence from deletion_receipt_revisions where receipt_id = $1 order by revision", [receiptId]);
      expect(revisions.rows).toEqual([
        { revision: 1, status: "FINAL", evidence: [] },
        { revision: 2, status: "PROVISIONAL", evidence: [null] },
        { revision: 3, status: "FINAL", evidence: ["vendor-ticket:1"] },
        { revision: 4, status: "PROVISIONAL", evidence: ["vendor-ticket:1", null] },
        { revision: 5, status: "FINAL", evidence: ["vendor-ticket:1", "vendor-ticket:1"] },
      ]);
      await refuse("append_only", "delete from deletion_receipt_revisions where receipt_id = $1", [receiptId]);
      await expect(t.database.db.insert(schema.deletionReceiptRevisions).values({ receiptId, revision: 9, status: "FINAL", internalPrefixEmptyVerifiedAt: new Date(), lines: [] })).rejects.toMatchObject({ sqlState: "42501" });
    });

    it("confirms each copy by itself, with evidence and not in the future", async () => {
      const { orderId, receiptId } = await issued();
      const [a, b] = [copy(orderId), copy(orderId)];
      for (const found of [a, b]) await insert(t.sql, "registered_media_copies", found);
      const line = "update deletion_external_copies set status = 'confirmed', confirmed_at = now() where receipt_id = $1 and copy_kind = 'ai_vendor'";
      await expectRefused(confirmCopy(a.id, { confirmed_at: new Date(Date.now() + 86_400_000) }), "not_in_the_future");
      await expect(confirmCopy(a.id, { evidence_ref: null })).rejects.toMatchObject({ code: "23502" });
      await expectRefused(confirmCopy(a.id, { evidence_ref: "a person's words" }), "copy_deletion_confirmations_evidence_check");
      await confirmCopy(a.id);
      await refuse("append_only", "update copy_deletion_confirmations set confirmed_at = now() where copy_id = $1", [a.id]);
      await refuse("registered_media_copies_confirmation", "update registered_media_copies set deleted_at = now() where id = $1", [b.id]);
      await refuseInsert("registered_media_copies_confirmation", "registered_media_copies", copy(orderId, "ai_vendor", { deleted_at: new Date() }));
      await q("begin");
      await q(line, [receiptId]);
      await q("update deletion_receipts set status = 'FINAL', finalized_at = now() where receipt_id = $1", [receiptId]);
      await expectRefused(q("commit"), "deletion_external_copies_registered");
      expect((await q("select id, deleted_at is not null as gone from registered_media_copies where order_id = $1 order by registered_at", [orderId])).rows).toEqual([{ id: a.id, gone: true }, { id: b.id, gone: false }]);
      await confirm(receiptId);
      expect((await state(receiptId)).receipt).toBe("FINAL");
      const { orderId: live } = await seedOrder(t.sql);
      const inside = copy(live, "internal", { reference: `orders/${live}/a` });
      await insert(t.sql, "registered_media_copies", inside);
      await expectRefused(confirmCopy(inside.id), "copy_confirmations_external_only");
    });

    it("works for the application role, and issuing again does nothing", async () => {
      const { orderId, receiptId } = await issued("PROVISIONAL", { ...none, print_vendor: "outstanding" });
      await t.database.db.insert(schema.registeredMediaCopies).values({ id: uid("copy"), orderId, orderGeneration: 1, location: "ai_vendor", reference: "a" });
      expect((await state(receiptId)).line).toBe("outstanding");
      await t.database.db.insert(schema.deletionExternalCopies).values({ receiptId, copyKind: "ai_vendor", status: "not_applicable" }).onConflictDoNothing();
      expect((await state(receiptId)).line).toBe("outstanding");
    });

    it("reopens when an asset the vendor said was gone turns up again under the same id", async () => {
      const { orderId, receiptId } = await issued();
      const asset = copy(orderId);
      await insert(t.sql, "registered_media_copies", asset);
      await refuseInsert("registered_media_copies_reference_idx", "registered_media_copies", { ...asset, id: uid("copy") });
      await confirm(receiptId);
      await insert(t.sql, "registered_media_copies", { ...asset, id: uid("copy") });
      expect(await state(receiptId)).toEqual({ receipt: "PROVISIONAL", final: false, line: "outstanding" });
    });

    it("does not let a confirmation cover a copy found after the vendor gave it", async () => {
      const { orderId, receiptId } = await issued();
      // A backdated registration is stamped with the real time, so it cannot slip under one either.
      const found = copy(orderId, "ai_vendor", { registered_at: new Date(0) });
      await insert(t.sql, "registered_media_copies", found);
      await expectRefused(confirmCopy(found.id, { confirmed_at: new Date(Date.now() - 60_000) }), "copy_confirmations_after_registration");
      expect(await state(receiptId)).toEqual({ receipt: "PROVISIONAL", final: false, line: "outstanding" });
      await confirm(receiptId);
      expect((await state(receiptId)).receipt).toBe("FINAL");
    });

    it("lets two transactions each register an internal and a vendor copy without a deadlock", async () => {
      const { orderId } = await seedOrder(t.sql);
      const second = new pg.Client(t.connection());
      await second.connect();
      try {
        const both = async (client: Pick<typeof t.sql, "query">) => {
          await client.query("begin");
          await insert(client, "registered_media_copies", copy(orderId, "internal", { reference: `orders/${orderId}/${uid("k")}` }));
          await new Promise((r) => setTimeout(r, 50));
          await insert(client, "registered_media_copies", copy(orderId));
          await client.query("commit");
        };
        await Promise.all([both(t.sql), both(second)]);
      } finally {
        await second.end();
      }
    });

    it.each(["receipt", "copy"])("never leaves a FINAL receipt beside a live copy when both commit at once (%s first)", async (first) => {
      const second = new pg.Client(t.connection());
      await second.connect();
      try {
        const { orderId, receiptId, issue } = await receipt(second);
        const addCopy = () => insert(t.sql, "registered_media_copies", copy(orderId));
        const pause = () => new Promise((r) => setTimeout(r, 100));
        await q("begin");
        await second.query("begin");
        // Whoever goes first holds the order row, so the other one waits for its commit.
        if (first === "copy") {
          await addCopy();
          const issuing = issue();
          await pause();
          await q("commit");
          await issuing;
          await expectRefused(second.query("commit"), "deletion_external_copies_registered");
        } else {
          await issue();
          const adding = addCopy();
          await pause();
          await second.query("commit");
          await adding;
          await q("commit");
        }
        const { rows } = await q("select status from deletion_receipts where receipt_id = $1", [receiptId]);
        // Either the receipt was refused, or it was reopened.
        expect(rows).toEqual(first === "copy" ? [] : [{ status: "PROVISIONAL" }]);
      } finally {
        await second.end();
      }
    });
  });

  describe("isolation levels", () => {
    const under = (level: "repeatable read" | "serializable", text: string, values: unknown[]) => async () => {
      await q(`begin isolation level ${level}`);
      try {
        await expectRefused(q(text, values), "read_committed_required");
      } finally {
        await q("rollback");
      }
    };

    it.each(["repeatable read", "serializable"] as const)("refuses rules that read after locking under %s", async (level) => {
      const { orderId, customerId } = await seedOrder(t.sql);
      const itemId = await seedItem(t.sql, orderId);
      const payId = uid("pay");
      await insert(t.sql, "payments", { id: payId, order_id: orderId, stripe_payment_intent_id: uid("pi"), amount_cents: 900, status: "succeeded" });
      const jobId = uid("pj");
      await insert(t.sql, "print_jobs", { id: jobId, order_id: orderId, order_generation: 1, vendor: "prodigi", idempotency_key: uid("k"), fulfillment_mode: "direct_gift_mail" });
      await under(level, "insert into refunds (id, payment_id, idempotency_key, amount_cents) values ($1, $2, $1, 1)", [uid("ref"), payId])();
      await under(level, "insert into print_job_items (print_job_id, order_item_id, order_id, copies) values ($1, $2, $3, 1)", [jobId, itemId, orderId])();
      await under(level, "insert into registered_media_copies (id, order_id, order_generation, location, reference) values ($1, $2, 1, 'ai_vendor', 'x')", [uid("copy"), orderId])();
      await under(level, "update orders set deletion_state = 'DELETING', order_generation = 2, deletion_started_at = now(), deletion_horizon_expires_at = now() where id = $1", [orderId])();
      await under(level, "update customers set erased_at = now(), email = null, name = null where id = $1", [customerId])();
      // Ordinary changes are still allowed.
      await q(`begin isolation level ${level}`);
      await q("update orders set status = 'paid' where id = $1", [orderId]);
      await q("commit");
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

    it("keeps an order's start, customer and payment time as they were", async () => {
      await expectRefused(seedOrder(t.sql, { order_generation: 2 }, { unpaid: true }), "orders_start_active");
      const [a, b] = [await seedOrder(t.sql), await seedOrder(t.sql)];
      await refuse("orders_identity_frozen", "update orders set customer_id = $2 where id = $1", [a.orderId, b.customerId]);
      await refuse("orders_paid_at_frozen", "update orders set paid_at = paid_at + interval '1 second' where id = $1", [a.orderId]);
      await refuse("orders_paid_at_frozen", "update orders set paid_at = null, status = 'canceled' where id = $1", [a.orderId]);
    });

    it("records a refund as succeeded only with the provider's id", async () => {
      const { paymentId } = await seedOrder(t.sql);
      await refuseInsert("refunds_stripe_id_check", "refunds", refundOf(paymentId, 1, { status: "succeeded" }));
      const refund = refundOf(paymentId, 300);
      await insert(t.sql, "refunds", refund);
      await refuse("refunds_frozen", "update refunds set amount_cents = 200 where id = $1", [refund.id]);
    });

    const pay = async (overrides: Row = {}) => {
      const { orderId } = await seedOrder(t.sql, {}, { unpaid: true });
      const id = uid("pay");
      await insert(t.sql, "payments", { id, order_id: orderId, stripe_payment_intent_id: uid("pi"), amount_cents: 900, status: "succeeded", ...overrides });
      return { id, orderId };
    };
    const refund = (paymentId: string, amount: number): Row => ({ id: uid("ref"), payment_id: paymentId, idempotency_key: uid("k"), amount_cents: amount });

    it("records a second captured charge so it can be refunded, and treats a payment as final", async () => {
      const { id, orderId } = await pay();
      const duplicate = uid("pay");
      await insert(t.sql, "payments", { id: duplicate, order_id: orderId, stripe_payment_intent_id: uid("pi"), amount_cents: 900, status: "succeeded" });
      await insert(t.sql, "refunds", refund(duplicate, 900));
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
      const { customerId, orderId } = await seedOrder(t.sql);
      await insert(t.sql, "email_outbox", { id: uid("em"), template_name: "order_confirmation", idempotency_key: customerId, customer_id: customerId, recipient_email: "a@example.test" });
      // This one names only the order.
      const byOrder = uid("em");
      await insert(t.sql, "email_outbox", { id: byOrder, template_name: "order_shipped", idempotency_key: byOrder, order_id: orderId, order_generation: 1, recipient_email: "a@example.test" });
      await refuse("customers_erasure_check", "update customers set erased_at = now() where id = $1", [customerId]);
      await q("update customers set erased_at = now(), email = null, name = null where id = $1", [customerId]);
      expect((await q("select status, recipient_email from email_outbox where customer_id = $1", [customerId])).rows).toEqual([{ status: "canceled", recipient_email: null }]);
      expect((await q("select status, recipient_email from email_outbox where id = $1", [byOrder])).rows).toEqual([{ status: "canceled", recipient_email: null }]);
      await refuse("customers_erasure_final", "update customers set erased_at = null, email = 'a@example.test' where id = $1", [customerId]);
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

    it("takes only movements and holds whose facts agree", async () => {
      const sku = await stocked(5);
      for (const wrong of [{ kind: "sold", delta: 1 }, { kind: "received", delta: -1 }]) {
        await refuseInsert("inventory_movements_delta_check", "inventory_movements", { id: uid("mov"), sku, idempotency_key: uid("k"), ...wrong });
      }
      const hold = { id: uid("res"), sku, reference: uid("cart"), quantity: 1 };
      await refuseInsert("inventory_reservations_settled_check", "inventory_reservations", { ...hold, settled_at: new Date() });
      await insert(t.sql, "inventory_reservations", hold);
      await refuse("inventory_reservations_settled_check", "update inventory_reservations set settled_at = now() where id = $1", [hold.id]);
      await q("update inventory_reservations set status = 'released', settled_at = now() where id = $1", [hold.id]);
      for (const change of ["settled_at = now() + interval '1 second'", "expires_at = now()", "created_at = now()"]) {
        await refuse("inventory_reservations_final", `update inventory_reservations set ${change} where id = $1`, [hold.id]);
      }
    });

    it("allows a new hold after a release, and one live hold at a time", async () => {
      const sku = await stocked(5);
      const hold = (): Row => ({ id: uid("res"), sku, reference: "cart", quantity: 1 });
      const first = hold();
      await insert(t.sql, "inventory_reservations", first);
      await refuseInsert("inventory_reservations_reference_idx", "inventory_reservations", hold());
      await q("update inventory_reservations set status = 'released', settled_at = now() where id = $1", [first.id]);
      await insert(t.sql, "inventory_reservations", hold());
      expect(await stock(sku)).toEqual({ on_hand: 5, reserved: 1 });
    });

    it("gives rapt_app no way around the ledger, not even through its own trigger", async () => {
      const sku = await stocked(5);
      const attempts = [
        `update print_inventory set on_hand_qty = 99 where sku = '${sku}'`,
        `create temp table probe (sku text, delta integer); create trigger probe after insert on probe for each row execute function public.rapt_apply_inventory_movement()`,
        `create temp table probe (sku text); create function pg_temp.f() returns trigger language plpgsql as $$ begin update print_inventory set on_hand_qty = 99 where sku = new.sku; return null; end $$; create trigger probe after insert on probe for each row execute function pg_temp.f(); insert into probe values ('${sku}')`,
      ];
      for (const attempt of attempts) {
        await q("begin; set local role rapt_app");
        await expect(q(attempt)).rejects.toMatchObject({ code: "42501" });
        await q("rollback");
      }
      await t.database.db.update(schema.printInventory).set({ reorderThreshold: 1 }); // the rest stays editable
      expect(await stock(sku)).toEqual({ on_hand: 5, reserved: 0 });
    });

    it("keeps print-on-demand SKUs out of stock tracking", async () => {
      const { sku } = await seedSku(t.sql);
      await refuseInsert("inventory_physical_stock_only", "inventory_reservations", { id: uid("res"), sku, reference: uid("cart"), quantity: 1 });
    });
  });

  describe("printing", () => {
    const job = (orderId: string, overrides: Row = {}): Row => ({ id: uid("pj"), order_id: orderId, order_generation: 1, vendor: "prodigi", idempotency_key: uid("k"), fulfillment_mode: "direct_gift_mail", ...overrides });

    it("cannot print one line twice, at one vendor or across two", async () => {
      const { orderId } = await seedOrder(t.sql);
      const itemId = await seedItem(t.sql, orderId);
      const first = job(orderId);
      await insert(t.sql, "print_jobs", first);
      await insert(t.sql, "print_job_items", { print_job_id: first.id, order_item_id: itemId, order_id: orderId, copies: 1 });
      // A second line can go to the same vendor in its own job.
      const second = job(orderId);
      await insert(t.sql, "print_jobs", second);
      await insert(t.sql, "print_job_items", { print_job_id: second.id, order_item_id: await seedItem(t.sql, orderId, 2), order_id: orderId, copies: 1 });
      await refuseInsert("print_jobs_idempotency_idx", "print_jobs", job(orderId, { vendor: "cardly", idempotency_key: first.idempotency_key }));
      const fallback = job(orderId, { vendor: "truesense" });
      await insert(t.sql, "print_jobs", fallback);
      const line = { print_job_id: fallback.id, order_item_id: itemId, order_id: orderId, copies: 1 };
      await refuseInsert("print_item_single_open_job", "print_job_items", line);
      await q("update print_jobs set status = 'cancelled' where id = $1", [first.id]);
      await insert(t.sql, "print_job_items", line);
      await refuse("print_jobs_terminal", "update print_jobs set status = 'queued' where id = $1", [first.id]);
    });

    const queued = async () => {
      const { orderId } = await seedOrder(t.sql);
      const itemId = await seedItem(t.sql, orderId);
      const j = job(orderId);
      await insert(t.sql, "print_jobs", j);
      const line = { print_job_id: j.id, order_item_id: itemId, order_id: orderId, copies: 1 };
      await insert(t.sql, "print_job_items", line);
      return { orderId, itemId, jobId: j.id as string, line };
    };

    it("never puts a job the vendor may have back in the queue, and still accepts a late answer", async () => {
      const { orderId, jobId } = await queued();
      await refuse("print_jobs_attempts", "update print_jobs set status = 'submitting', lease_owner = 'w', lease_expires_at = now() + interval '1 minute' where id = $1", [jobId]);
      await claimPrintJob(t.sql, jobId, -1);
      await refuse("print_jobs_no_requeue", "update print_jobs set status = 'queued' where id = $1", [jobId]);
      await q("update print_jobs set next_attempt_at = now() + interval '1 minute', last_error_code = 'timeout' where id = $1", [jobId]);
      await claimPrintJob(t.sql, jobId);
      await refuse("print_jobs_attempts", "update print_jobs set attempts = 0 where id = $1", [jobId]);
      await startDeletion(t.sql, orderId);
      await q("update print_jobs set status = 'accepted', vendor_order_id = $2 where id = $1", [jobId, uid("v")]);
      await q("update print_jobs set status = 'shipped', shipped_at = now() where id = $1", [jobId]);
    });

    it("needs a queued start and at least one line, and freezes the lines on submission", async () => {
      const { orderId } = await seedOrder(t.sql);
      await refuseInsert("print_jobs_start_queued", "print_jobs", job(orderId, { status: "accepted", vendor_order_id: "v" }));
      await refuseInsert("print_jobs_start_queued", "print_jobs", job(orderId, { attempts: 1 }));
      const empty = job(orderId);
      await insert(t.sql, "print_jobs", empty);
      await expectRefused(claimPrintJob(t.sql, String(empty.id)), "print_jobs_need_items");

      const { jobId, line } = await queued();
      await q("update print_job_items set copies = 2 where print_job_id = $1", [jobId]);
      await claimPrintJob(t.sql, jobId);
      await refuse("print_job_items_frozen", "update print_job_items set copies = 1 where print_job_id = $1", [jobId]);
      await refuse("print_job_items_frozen", "delete from print_job_items where print_job_id = $1", [jobId]);
      await refuseInsert("print_job_items_frozen", "print_job_items", { ...line, order_item_id: await seedItem(t.sql, line.order_id, 2) });
    });

    it("records a vendor event once, for the vendor that owns the job", async () => {
      const { jobId } = await queued();
      await claimPrintJob(t.sql, jobId);
      await refuse("print_jobs_vendor_order_check", "update print_jobs set status = 'accepted' where id = $1", [jobId]);
      const event = { id: uid("pe"), print_job_id: jobId, vendor: "prodigi", vendor_event_id: uid("v"), status: "accepted", occurred_at: new Date() };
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
      const { orderId } = await seedOrder(t.sql);
      const itemId = await seedItem(t.sql, orderId);
      const bound = (overrides: Row = {}): Row => ({ ...card, copy_id: uid("copy"), secret_hmac_hex: sha256(uid("h")), order_id: orderId, order_item_id: itemId, order_generation: 1, ...overrides });
      for (const bad of ["orders/other/", `orders/${orderId}`, `orders/${orderId}x/`, `orders/${orderId}/../other/`]) {
        await refuseInsert("card_entitlements_media_prefix_check", "card_entitlements", bound({ personalized_media_prefix: bad }));
      }
      await refuseInsert("card_entitlements_item_fk", "card_entitlements", bound({ order_id: (await seedOrder(t.sql)).orderId }));
      await refuseInsert("card_entitlements_item_check", "card_entitlements", bound({ order_id: null, order_generation: null }));
      await refuseInsert("card_entitlements_generation_check", "card_entitlements", bound({ order_id: null, order_item_id: null }));
      // Two personalised lines in one order can have different media.
      await insert(t.sql, "card_entitlements", bound({ personalized_media_prefix: `orders/${orderId}/${itemId}/` }));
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
    const approve = async (id: string, approver: string, ttl = "4 hours") => {
      const { rows } = await q("select credential_id from auth_passkeys where user_id = $1", [approver]);
      const signature = JSON.stringify({ credentialId: rows[0]?.credential_id ?? "none" });
      return q(`update publication_approvals set status = 'approved', approver_id = $2, envelope_digest = $3, signature = $5, decided_at = now(), expires_at = now() + $4::interval where approval_id = $1`, [id, approver, sha256(id), ttl, signature]);
    };
    const seedOwner = async () => {
      const id = await seedUser(t.sql, "owner");
      await seedPasskey(t.sql, id);
      return id;
    };
    const consumption = (row: Row): Row => {
      const { pre_signed_rollback_targets: _t, proposer_id: _p, ...rest } = row;
      return { ...rest, consumed_by: "coordinator" };
    };

    it("needs a different, human, enabled owner within four hours", async () => {
      const [agent, owner, other, operator, keyless] = [await seedUser(t.sql, "agent"), await seedOwner(), await seedOwner(), await seedUser(t.sql, "operator"), await seedUser(t.sql, "owner")];
      await seedPasskey(t.sql, operator);
      const own = await propose(owner);
      await expectRefused(approve(own.approval_id, owner), "publication_approvals_separation_check");
      for (const id of [agent, operator, keyless]) await expectRefused(approve(own.approval_id, id), "publication_approvals_current_owner");
      await expectRefused(approve(own.approval_id, other, "4 hours 1 minute"), "publication_approvals_expiry_check");
      await refuse("publication_approvals_envelope_frozen", "update publication_approvals set git_sha = 'bbbbbbb' where approval_id = $1", [own.approval_id]);
      await approve(own.approval_id, other);
      await refuse("publication_approvals_final", "update publication_approvals set expires_at = now() + interval '1 hour' where approval_id = $1", [own.approval_id]);
    });

    it("is consumed only when approved, unexpired, unchanged and unused", async () => {
      const [agent, owner] = [await seedUser(t.sql, "agent"), await seedOwner()];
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

  describe("withdrawn publication approvals", () => {
    const approved = async () => {
      const [agent, owner] = [await seedUser(t.sql, "agent"), await seedUser(t.sql, "owner")];
      const passkey = await seedPasskey(t.sql, owner);
      const row = { approval_id: uid("apr"), nonce: uid("nonce"), ...envelope() };
      await insert(t.sql, "publication_approvals", { ...row, pre_signed_rollback_targets: "[]", proposer_id: agent });
      await q("update publication_approvals set status = 'approved', approver_id = $2, envelope_digest = $3, signature = $4, decided_at = now(), expires_at = now() + interval '1 hour' where approval_id = $1", [row.approval_id, owner, sha256("d"), JSON.stringify({ credentialId: passkey.credentialId })]);
      return { owner, passkey, consumption: { ...row, consumed_by: "publisher" } as Row };
    };
    const revoke = "update publication_approvals set status = 'revoked', revoked_at = now(), revoked_by = $2 where approval_id = $1";

    it("cannot be spent once the approver, their role or their passkey is gone", async () => {
      for (const [text, key] of [
        ["update auth_users set disabled_at = now() where id = $1", "owner"],
        ["update auth_users set role = 'operator' where id = $1", "owner"],
        ["delete from auth_passkeys where id = $1", "passkey"],
      ] as const) {
        const a = await approved();
        await q(text, [key === "owner" ? a.owner : a.passkey.id]);
        await refuseInsert("consumed_approvals_approver_current", "consumed_approvals", a.consumption);
      }
    });

    it("can be withdrawn until it is spent, and not brought back", async () => {
      const a = await approved();
      await refuse("publication_approvals_envelope_frozen", revoke.replace("set ", "set expires_at = now() + interval '2 hours', "), [a.consumption.approval_id, a.owner]);
      await q(revoke, [a.consumption.approval_id, a.owner]);
      await refuseInsert("consumed_approvals_must_be_approved", "consumed_approvals", a.consumption);
      await refuse("publication_approvals_final", "update publication_approvals set status = 'approved', revoked_at = null, revoked_by = null where approval_id = $1", [a.consumption.approval_id]);
      const spent = await approved();
      await insert(t.sql, "consumed_approvals", spent.consumption);
      await refuse("publication_approvals_consumed", revoke, [spent.consumption.approval_id, spent.owner]);
    });

    it("is either spent or withdrawn when both happen at once", async () => {
      const a = await approved();
      const other = t.open({ max: 1 });
      await q("begin");
      await insert(t.sql, "consumed_approvals", a.consumption);
      const withdrawing = expectRefused(other.db.update(schema.publicationApprovals).set({ status: "revoked", revokedAt: new Date(), revokedBy: a.owner }).where(eq(schema.publicationApprovals.approvalId, String(a.consumption.approval_id))), "publication_approvals_consumed");
      await new Promise((r) => setTimeout(r, 100));
      await q("commit");
      await withdrawing;
      await other.close();
    });
  });

  describe("email, CRM and content", () => {
    it("clears the recipient once an email is final and refuses personal data in refs", async () => {
      const id = uid("em");
      const row = { id, template_name: "order_confirmation", idempotency_key: uid("k"), recipient_email: "a@example.test" };
      await insert(t.sql, "email_outbox", row);
      await refuseInsert("email_outbox_idempotency_idx", "email_outbox", { ...row, id: uid("em") });
      await refuseInsert("email_outbox_refs_typed", "email_outbox", { ...row, id: uid("em"), idempotency_key: uid("k"), template_refs: '{"to":"a@example.test"}' });
      await q("update email_outbox set status = 'sending', attempts = 1, lease_expires_at = now() + interval '1 minute' where id = $1", [id]);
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

    it("erases everything written about a customer, linked to them or to their address, and lets nothing back in", async () => {
      const { customerId, orderId } = await seedOrder(t.sql);
      const email = `${customerId.toLowerCase()}@example.test`;
      const operator = await seedUser(t.sql, "operator");
      const [linked, sharing, other] = [uid("con"), uid("con"), uid("con")];
      await insert(t.sql, "crm_contacts", { id: linked, kind: "customer", display_name: "Jamie Example", company: "Example Co", customer_id: customerId });
      await insert(t.sql, "crm_contacts", { id: sharing, kind: "press", display_name: "Jamie E.", email });
      await insert(t.sql, "crm_contacts", { id: other, kind: "press", display_name: "Somebody Else", email: `${other.toLowerCase()}@example.test` });
      const talk = (contact: string, overrides: Row = {}): Row => ({ id: uid("int"), contact_id: contact, channel: "email", direction: "inbound", summary: "Jamie asked about the gift", occurred_at: new Date(), ...overrides });
      for (const contact of [linked, sharing, other]) {
        await insert(t.sql, "crm_interactions", talk(contact));
        await insert(t.sql, "crm_notes", { id: uid("note"), contact_id: contact, author_id: operator, body: "Jamie likes cats" });
      }
      await insert(t.sql, "crm_interactions", talk(other, { order_id: orderId }));
      await insert(t.sql, "order_recipients", { order_id: orderId, recipient_name: "Jamie", address_line1: "1 Test St", city: "Test", postal_code: "00000", country_code: "US" });
      const mail = mailFor({ recipient_email: email.toUpperCase(), template_refs: JSON.stringify({ order_id: orderId }) });
      await insert(t.sql, "email_outbox", mail);

      await refuse("crm_contacts_customer_frozen", "update crm_contacts set customer_id = null where id = $1", [linked]);
      await q("update customers set erased_at = now(), email = null, name = null where id = $1", [customerId]);

      const erased = { display_name: "Erased contact", company: null, email: null };
      expect((await q("select display_name, company, email from crm_contacts where id = any($1)", [[linked, sharing]])).rows).toEqual([erased, erased]);
      expect((await q("select display_name from crm_contacts where id = $1", [other])).rows).toEqual([{ display_name: "Somebody Else" }]);
      expect((await q("select 1 from crm_notes where contact_id = any($1)", [[linked, sharing]])).rowCount).toBe(0);
      expect((await q("select summary, count(*)::int as n from crm_interactions where contact_id = any($1) group by 1 order by 1", [[linked, sharing, other]])).rows).toEqual([
        { summary: "Jamie asked about the gift", n: 1 },
        { summary: "[erased]", n: 3 },
      ]);
      expect((await q("select 1 from order_recipients where order_id = $1", [orderId])).rowCount).toBe(0);
      expect((await q("select status, recipient_email, template_refs from email_outbox where id = $1", [mail.id])).rows).toEqual([{ status: "canceled", recipient_email: null, template_refs: {} }]);

      await refuse("customer_erased", "update crm_contacts set display_name = 'Jamie' where id = $1", [linked]);
      await refuseInsert("customer_erased", "crm_contacts", { id: uid("con"), kind: "customer", display_name: "Jamie", customer_id: customerId });
      await refuseInsert("customer_erased", "crm_notes", { id: uid("note"), contact_id: linked, author_id: operator, body: "Jamie" });
      await refuseInsert("customer_erased", "crm_interactions", talk(other, { order_id: orderId }));
      await refuse("customer_erased", "update crm_contacts set customer_id = $2 where id = $1", [other, customerId]);
      // The contact that only shared the address stays empty too.
      for (const change of ["display_name = 'Jamie'", "company = 'Example Co'", "email = 'jamie@example.test'", "erased_at = null"]) await refuse("customer_erased", `update crm_contacts set ${change} where id = $1`, [sharing]);
      await refuseInsert("customer_erased", "crm_notes", { id: uid("note"), contact_id: sharing, author_id: operator, body: "Jamie" });
      await refuseInsert("customer_erased", "crm_interactions", talk(sharing));
      await q("update crm_contacts set kind = 'other' where id = $1", [sharing]);
    });

    it("erases a customer whose contact was erased before, and marks no contact erased that still says something", async () => {
      const [a, b] = [await seedOrder(t.sql), await seedOrder(t.sql)];
      const contact = uid("con");
      await insert(t.sql, "crm_contacts", { id: contact, kind: "press", display_name: "Jamie", email: `${a.customerId.toLowerCase()}@example.test` });
      await refuse("crm_contacts_erased_check", "update crm_contacts set erased_at = now() where id = $1", [contact]);
      const erase = (customerId: string) => q("update customers set erased_at = now(), email = null, name = null where id = $1", [customerId]);
      await erase(a.customerId);
      const at = async () => (await q("select erased_at from crm_contacts where id = $1", [contact])).rows[0].erased_at as Date;
      const first = await at();
      await q("update crm_contacts set customer_id = $2 where id = $1", [contact, b.customerId]);
      await erase(b.customerId);
      expect(await at()).toEqual(first);
    });

    it("leaves no note behind that was being written while the contact was erased", async () => {
      const operator = await seedUser(t.sql, "operator");
      for (const first of ["erasure", "note"]) {
        const { customerId } = await seedOrder(t.sql);
        const contact = uid("con");
        await insert(t.sql, "crm_contacts", { id: contact, kind: "press", display_name: "Jamie", email: `${customerId.toLowerCase()}@example.test` });
        const erase = (c: pg.Client) => c.query("update customers set erased_at = now(), email = null, name = null where id = $1", [customerId]);
        const note = (c: pg.Client) => insert(c, "crm_notes", { id: uid("note"), contact_id: contact, author_id: operator, body: "Jamie" });
        await t.second(async (client) => {
          await q("begin");
          await (first === "erasure" ? erase(t.sql) : note(t.sql));
          const second = first === "erasure" ? expectRefused(note(client), "customer_erased") : erase(client);
          await t.waitingOrDone(client, second);
          await q("commit");
          await second;
        });
        expect((await q("select 1 from crm_notes where contact_id = $1", [contact])).rowCount).toBe(0);
      }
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
      const human = await seedUser(t.sql, "operator");
      const key = await seedPasskey(t.sql, human);
      const session = { id: uid("s"), token: uid("t"), user_id: agent, passkey_id: key.id, expires_at: expires };
      // Refused twice over: an agent has no passkey, and a session needs a human. Either may answer first.
      await expect(insert(t.sql, "auth_sessions", session)).rejects.toMatchObject({ code: "23503" });
      await refuseInsert("auth_sessions_human_only_check", "auth_sessions", { ...session, user_kind: "agent" });
      const passkey = { id: uid("pk"), user_id: agent, public_key: "x", credential_id: uid("c"), counter: 0, device_type: "singleDevice", backed_up: false };
      await refuseInsert("auth_passkeys_human_user_fk", "auth_passkeys", passkey);
      await refuseInsert("auth_enrollment_invites_human_user_fk", "auth_enrollment_invites", { id: uid("i"), token_sha256: sha256("t"), user_id: agent, expires_at: expires });
      await refuseInsert("auth_sessions_passkey_fk", "auth_sessions", { ...session, user_id: await seedUser(t.sql, "operator") });
      await insert(t.sql, "auth_sessions", { ...session, user_id: human });
      // A signed-in human cannot be turned into an agent while the session exists.
      await expect(q("update auth_users set role = 'agent' where id = $1", [human])).rejects.toMatchObject({ code: "23503" });
      await q("delete from auth_passkeys where id = $1", [key.id]);
      expect((await q("select 1 from auth_sessions where user_id = $1", [human])).rowCount).toBe(0);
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
      await refuse("audit_log_details_typed", `insert into audit_log (actor_kind, action, outcome, details) values ('anonymous', 'test.pii', 'denied', '{"e":"a@example.test"}')`);
      for (const details of ['{"order_id":"Jamie Example"}', '{"reason":"Jamie called"}', '{"order_id":"a@example.test"}', '{"count":"3"}', '{"count":{"name":"Jamie"}}', '{"automatic":"yes"}', '["Jamie"]', '{"order_id":null}']) {
        await refuse("audit_log_details_typed", "insert into audit_log (actor_kind, action, outcome, details) values ('anonymous', 'test.pii', 'denied', $1)", [details]);
      }
      await q(`insert into audit_log (actor_kind, action, outcome, details) values ('anonymous', 'test.ok', 'denied', '{"order_id":"ord_1","reason":"stale","count":3,"automatic":true}')`);
      for (const target of ["a@example.test", "Jamie Example", "1 Test St"]) {
        await expect(q("insert into audit_log (actor_kind, action, outcome, target_type, target_id) values ('anonymous', 'test.pii', 'denied', 'order', $1)", [target])).rejects.toMatchObject({ code: "23514" });
      }
      await expect(q("insert into audit_log (actor_kind, action, outcome, target_type, target_id) values ('anonymous', 'test.pii', 'denied', 'jamie', 'x')")).rejects.toMatchObject({ code: "23514" });
    });

    it("protects every table with row security and gives rapt_app no way to rewrite history", async () => {
      const { rows } = await q("select relname as name, relrowsecurity as rls from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' order by relname collate \"C\"");
      expect(rows).toEqual(tableNames.map((name) => ({ name, rls: true })));
      const grants = await q("select table_name as t, string_agg(privilege_type, ',' order by privilege_type) as p from information_schema.role_table_grants where grantee = 'rapt_app' and table_schema = 'public' group by 1");
      const by = new Map(grants.rows.map((r: { t: string; p: string }) => [r.t, r.p]));
      expect([...by.keys()].sort()).toEqual(tableNames);
      for (const t of ["audit_log", "consumed_approvals", "inventory_movements", "print_events", "ledger_entries", "content_revisions", "content_approvals", "email_events", "staging_upload_grants", "payment_restrictions", "reinstatements", "copy_deletion_confirmations"]) {
        expect([t, by.get(t)]).toEqual([t, "INSERT,SELECT"]);
      }
      expect(by.get("deletion_receipt_revisions")).toBe("SELECT");
      expect(by.get("payments")).toBe("INSERT,SELECT,UPDATE");
      // The promotion counter moves only through its two functions.
      expect(by.get("orders")).toBe("INSERT,SELECT");
      const columns = await q("select column_name as c from information_schema.columns where table_name = 'orders' and not has_column_privilege('rapt_app', 'public.orders', column_name, 'UPDATE')");
      expect(columns.rows).toEqual([{ c: "in_flight_promotions" }]);
      const publicGrants = await q("select 1 from information_schema.role_table_grants where grantee = 'PUBLIC' and table_schema = 'public'");
      expect(publicGrants.rowCount).toBe(0);
    });

    it("leaves a table alone that this project does not own", async () => {
      const files = ["0000_plane_c_base.sql", "0001_plane_c_rules.sql"].map((f) => readFileSync(new URL(`../../drizzle/${f}`, import.meta.url), "utf8"));
      const name = `rapt_foreign_${uid("db").toLowerCase()}`;
      await q(`create database ${name}`);
      const client = new pg.Client({ ...t.connection(), database: name });
      await client.connect();
      try {
        await client.query("create table somebody_elses (id text primary key, updated_at timestamptz)");
        for (const file of files) for (const statement of file.split("--> statement-breakpoint")) await client.query(statement);
        const { rows } = await client.query(`select relrowsecurity as rls,
          (select count(*)::int from pg_trigger where tgrelid = c.oid) as triggers,
          has_table_privilege('rapt_app', c.oid, 'select') as readable from pg_class c where relname = 'somebody_elses'`);
        expect(rows).toEqual([{ rls: false, triggers: 0, readable: false }]);
      } finally {
        await client.end();
        await q(`drop database ${name}`);
      }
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
