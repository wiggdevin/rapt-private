import { expect, it } from "vitest";
import { resolveHorizonLimits } from "../../src/deletion/horizon.js";
import { describeWithDatabase, expectRefused } from "./support.js";

const LIMITS = JSON.stringify(resolveHorizonLimits());

describeWithDatabase("the guards of the deletion tables", (t) => {
  const q = (text: string, values: unknown[] = []) => t.sql.query(text, values);
  /** As the superuser: a rule that only a missing right enforces would let this through. */
  const refuse = (rule: string, text: string, values: unknown[] = []) => expectRefused(q(text, values), rule);
  const fence = (id: string, change: string) => `update order_fences set ${change} where order_id = '${id}'`;
  const DELETING = "deletion_state = 'DELETING', order_generation = 2, deletion_started_at = '2027-01-01', horizon_expires_at = '2027-01-02'";

  const active = (id: string) => q("insert into order_fences (order_id) values ($1)", [id]);
  const addCopy = (id: string, orderId: string) =>
    q("insert into external_copies (copy_id, order_id, kind, registered_at) values ($1, $2, 'ai_vendor', now())", [id, orderId]);

  type Write = [text: string, values: unknown[]];
  const receipt = (values: Record<string, unknown>): Write => {
    const row = { order_id: "r1", revision: 2, receipt_id: "del-r1-g2", order_generation: 2, status: "PROVISIONAL", horizon_satisfied: false, ai_vendor: "not_applicable", downloaded_print_composite: "not_applicable", print_vendor: "not_applicable", issued_at: "2100-01-01", ...values };
    const names = Object.keys(row);
    return [`insert into deletion_receipt_revisions (${names.join(", ")}) values (${names.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row)];
  };

  it("an order starts ACTIVE and only moves forward, one step and one generation at a time", async () => {
    const row = "insert into order_fences (order_id, deletion_state, order_generation, deletion_started_at, horizon_expires_at) values";
    await refuse("fence_starts_active", `${row} ('f1', 'DELETING', 1, now(), now())`);
    await refuse("fence_starts_active", `${row} ('f1', 'ACTIVE', 2, null, null)`);
    await refuse("order_fences_id_check", `${row} ('a/b', 'ACTIVE', 1, null, null)`);
    await active("f1");
    await refuse("fence_moves_forward", fence("f1", DELETING.replace("DELETING", "DELETED")));
    await refuse("fence_generation", fence("f1", "order_generation = 2"));
    await refuse("fence_generation", fence("f1", DELETING.replace("= 2", "= 1")));
    await refuse("order_fences_started_check", fence("f1", "deletion_state = 'DELETING', order_generation = 2"));
    await refuse("order_fences_closed_check", fence("f1", "external_copies_closed_at = now()"));
    await q(fence("f1", DELETING));
    await refuse("fence_moves_forward", fence("f1", "deletion_state = 'ACTIVE'"));
    await refuse("fence_moves_forward", fence("f1", "deletion_state = 'DELETED'"));
    await refuse("fence_generation", fence("f1", "order_generation = 3"));
    await refuse("fence_horizon", fence("f1", "horizon_expires_at = '2027-01-01'"));
    await q(fence("f1", "horizon_expires_at = '2027-01-03', external_copies_closed_at = '2027-01-01'"));
    for (const change of ["deletion_started_at = '2027-01-02'", "external_copies_closed_at = null", "order_id = 'f2'"]) {
      await refuse("write_once", fence("f1", change));
    }
  });

  it("a grant or a promotion needs an ACTIVE order at its generation, and waits for a deletion that is starting", async () => {
    const grant = `insert into staging_grants (order_id, order_generation, expires_at, limits) values ($1, $2, now(), '${LIMITS}')`;
    const promotion = "insert into media_promotions (order_id, order_generation, promotion_id, final_key, registered_at) values ($1, $2, 'p1', 'orders/' || $1::text || '/a.png', now())";
    await active("g1");
    for (const write of [grant, promotion]) {
      await refuse("order_not_active", write, ["g1", 2]);
      await refuse("order_not_active", write, ["g0", 1]);
      await q(write, ["g1", 1]);
    }
    await q("begin isolation level repeatable read");
    await refuse("read_committed_required", grant, ["g1", 1]);
    await q("rollback");

    await q("begin");
    await q(fence("g1", DELETING));
    const late = t.open({ max: 1 });
    try {
      const writing = expectRefused(late.db.execute(grant.replace("$1", "'g1'").replace("$2", "1")), "order_not_active");
      await expect.poll(async () => (await q("select from pg_locks where not granted and pg_backend_pid() = any (pg_blocking_pids(pid))")).rowCount).toBe(1);
      await q("commit");
      await writing;
    } finally {
      await late.close(1_000);
    }
  });

  it("what was allowed is kept as it was, and is complete", async () => {
    await active("k1");
    const limits = "insert into staging_grants (order_id, order_generation, expires_at, limits) values ('k1', 1, now(), $1)";
    for (const incomplete of ["{}", "[]", LIMITS.replace("maxJobRuntimeSeconds", "other")]) {
      await refuse("staging_grants_limits_check", limits, [incomplete]);
    }
    await q(limits, [LIMITS]);
    await refuse("append_only", "update staging_grants set expires_at = now()");

    const promotion = "insert into media_promotions (order_id, promotion_id, order_generation, final_key, registered_at, released_at) values ('k1', $1, $2, $3, $4, $5)";
    await refuse("media_promotions_key_check", promotion, ["p1", 1, "orders/k2/a.png", "2027-01-01", null]);
    await refuse("media_promotions_registered_check", promotion, ["p1", null, null, null, null]);
    await refuse("media_promotions_registered_check", promotion, ["p1", 1, "orders/k1/a.png", null, null]);
    await q(promotion, ["p1", 1, "orders/k1/a.png", "2027-01-01", "2027-01-01"]);
    for (const change of ["final_key = 'orders/k1/b.png'", "released_at = null"]) {
      await refuse("write_once", `update media_promotions set ${change} where order_id = 'k1'`);
    }

    await addCopy("k1-c1", "k1");
    const copy = (change: string) => `update external_copies set ${change} where copy_id = 'k1-c1'`;
    await refuse("external_copies_confirmed_check", copy("confirmed_at = now()"));
    await refuse("external_copies_evidence_check", copy("confirmed_at = now(), confirmed_by = 'v', evidence_ref = 'free text'"));
    await q(copy("confirmed_at = now(), confirmed_by = 'v', evidence_ref = 'e'"));
    for (const change of ["evidence_ref = 'f'", "confirmed_at = null, confirmed_by = null, evidence_ref = null", "kind = 'print_vendor'"]) {
      await refuse("write_once", copy(change));
    }
    for (const table of ["order_fences", "media_promotions", "external_copies"]) await refuse("no_delete", `delete from ${table}`);
  });

  it("the application cannot change what identifies a row", async () => {
    const changes = ["order_fences set order_id = 'x'", "media_promotions set final_key = null", "external_copies set order_id = 'x'", "external_copies set registered_at = now()"];
    for (const change of changes) {
      await expect(t.database.db.execute(`update ${change}`), change).rejects.toMatchObject({ sqlState: "42501" });
    }
  });

  it("a receipt revision follows the last one, and is not FINAL while the order is not DELETED", async () => {
    await active("r1");
    await refuse("receipt_needs_deletion", ...receipt({ revision: 1, order_generation: 1 }));
    await q(fence("r1", DELETING));
    await q(...receipt({ revision: 1, issued_at: "2027-01-01" }));
    for (const wrong of [{ revision: 1 }, { revision: 3 }, { issued_at: "2001-01-01" }, { receipt_id: "del-other" }]) {
      await refuse("receipt_revision_order", ...receipt(wrong));
    }
    await refuse("receipt_needs_deletion", ...receipt({ order_generation: 1 }));
    await refuse("receipt_correction", ...receipt({ corrects_revision: 1, correction_opened_at: "2100-01-01" }));
    const final = { status: "FINAL", horizon_satisfied: true, internal_prefix_empty_verified_at: "2100-01-01", finalized_at: "2100-01-01" };
    await refuse("receipt_final", ...receipt(final));
    await refuse("append_only", "update deletion_receipt_revisions set status = 'FINAL'");
    await refuse("append_only", "delete from deletion_receipt_revisions");
  });

  it("reads the time in whole milliseconds, at the moment of the call", async () => {
    await q("begin");
    const read = () => q("select rapt_deletion_clock() as now, extract(microseconds from rapt_deletion_clock())::int % 1000 as micros, abs(extract(epoch from rapt_deletion_clock() - clock_timestamp())) < 1 as real");
    const [first] = (await read()).rows;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const [later] = (await read()).rows;
    await q("commit");
    expect(first).toMatchObject({ micros: 0, real: true });
    expect(later.now.getTime()).toBeGreaterThan(first.now.getTime());
  });
});
