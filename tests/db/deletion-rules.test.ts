import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PlaneCDatabase } from "../../src/db/client.js";
import { PostgresDeletionStore, type AppendDeleteOrder } from "../../src/db/deletion-store.js";
import { resolveHorizonLimits } from "../../src/deletion/horizon.js";
import type { DurableDeletionStore, ExternalCopyKind } from "../../src/deletion/ports.js";
import { openHarness, TestLedger, type Harness } from "./deletion-fixture.js";
import { describeWithDatabase, expectRefused } from "./support.js";

const LIMITS = JSON.stringify(resolveHorizonLimits());

describeWithDatabase("the guards of the deletion tables", (t) => {
  let store: PostgresDeletionStore;
  beforeAll(() => void (store = new PostgresDeletionStore(t.database, new TestLedger().append())));
  const q = (text: string, values: unknown[] = []) => t.sql.query(text, values);
  /** As the superuser: a rule that only a missing right enforces would let this through. */
  const refuse = (rule: string, text: string, values: unknown[] = []) => expectRefused(q(text, values), rule);
  const fence = (id: string, change: string) => `update order_fences set ${change} where order_id = '${id}'`;
  const DELETING = "deletion_state = 'DELETING', order_generation = 2, deletion_started_at = '2027-01-01', horizon_expires_at = '2027-01-02'";

  type Write = [text: string, values: unknown[]];
  const receipt = (values: Record<string, unknown>): Write => {
    const orderId = values["order_id"] ?? "r1";
    const row = { order_id: orderId, revision: 2, receipt_id: `del-${orderId}-g2`, order_generation: 2, status: "PROVISIONAL", horizon_satisfied: false, ai_vendor: "not_applicable", downloaded_print_composite: "not_applicable", print_vendor: "not_applicable", issued_at: "2100-01-01", ...values };
    const names = Object.keys(row);
    return [`insert into deletion_receipt_revisions (${names.join(", ")}) values (${names.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row)];
  };
  const deleteOrder = (id: string, generation = 2, seq = 1, hash = createHash("sha256").update(id).digest("hex")): Write =>
    ["insert into delete_orders values ($1, $2, $3, $4, now())", [id, generation, seq, hash]];
  const begin = (id: string, seq: number, kind: string, began = "2027-01-02", horizon = "2027-01-02", recorded: string | null = null): Write =>
    ["insert into deletion_sweeps values ($1, $2, $3, $4, $5, $6, $7)", [id, seq, kind, horizon, began, recorded, recorded && 0]];
  const result = (id: string, seq: number, leftovers = 0, refusal: string | null = null): Write =>
    ["update deletion_sweeps set recorded_at = '2027-01-03', leftovers = $3, refusal = $4 where order_id = $1 and seq = $2", [id, seq, leftovers, refusal]];
  const FINAL = { status: "FINAL", horizon_satisfied: true, internal_prefix_empty_verified_at: "2027-01-03", finalized_at: "2100-01-01" };
  const DURABLE = "durable_delete_recorded_at = '2027-01-01'";
  const FIRST = "first_sweep_done_at = '2027-01-01'";
  const CLOSED = "external_copies_closed_at = '2027-01-01'";
  const DELETED = "deletion_state = 'DELETED'";

  it("an order starts ACTIVE and only moves forward, one step and one generation at a time", async () => {
    const row = "insert into order_fences (order_id, deletion_state, order_generation, deletion_started_at, horizon_expires_at) values";
    await refuse("fence_starts_active", `${row} ('f1', 'DELETING', 1, now(), now())`);
    await refuse("fence_starts_active", `${row} ('f1', 'ACTIVE', 2, null, null)`);
    await refuse("order_fences_id_check", `${row} ('a/b', 'ACTIVE', 1, null, null)`);
    await q("insert into order_fences (order_id) values ('f1')");
    await refuse("fence_moves_forward", fence("f1", DELETING.replace("DELETING", "DELETED")));
    await refuse("fence_generation", fence("f1", "order_generation = 2"));
    await refuse("fence_generation", fence("f1", DELETING.replace("= 2", "= 1")));
    await refuse("order_fences_started_check", fence("f1", "deletion_state = 'DELETING', order_generation = 2"));
    await refuse("order_fences_closed_check", fence("f1", "external_copies_closed_at = now()"));
    await q(fence("f1", DELETING));
    await refuse("fence_moves_forward", fence("f1", "deletion_state = 'ACTIVE'"));
    await refuse("fence_deleted", fence("f1", "deletion_state = 'DELETED'"));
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
    await store.createActiveOrder("g1");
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
    await store.createActiveOrder("k1");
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

    await store.declareExternalCopies({ orderId: "k1", copies: [{ copyId: "k1-c1", kind: "ai_vendor" }] });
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
    const changes = ["deletion_sweeps set began_at = now()", "order_fences set order_id = 'x'", "media_promotions set final_key = null", "external_copies set order_id = 'x'", "external_copies set registered_at = now()"];
    for (const change of changes) {
      await expect(t.database.db.execute(`update ${change}`), change).rejects.toMatchObject({ sqlState: "42501" });
    }
  });

  it("a receipt revision follows the last one", async () => {
    await store.createActiveOrder("r1");
    await refuse("receipt_needs_deletion", ...receipt({ revision: 1, order_generation: 1 }));
    await store.beginDeletion({ orderId: "r1", horizonMs: 1_000 });
    for (const wrong of [{ revision: 1 }, { revision: 3 }, { issued_at: "2001-01-01" }, { receipt_id: "del-other" }]) {
      await refuse("receipt_revision_order", ...receipt(wrong));
    }
    await refuse("receipt_needs_deletion", ...receipt({ order_generation: 1 }));
    await refuse("receipt_correction", ...receipt({ corrects_revision: 1, correction_opened_at: "2100-01-01" }));
    await refuse("receipt_proof", ...receipt({ ...FINAL, internal_prefix_empty_verified_at: "2100-01-01" }));
    await refuse("append_only", "update deletion_receipt_revisions set status = 'FINAL'");
    await refuse("append_only", "delete from deletion_receipt_revisions");
  });

  it("a sweep takes the next number and the horizon of its order, and its result is written once", async () => {
    await q("insert into order_fences (order_id) values ('s1')");
    await refuse("sweep_begins", ...begin("s1", 1, "first"));
    await q(fence("s1", DELETING));
    await refuse("sweep_begins", ...begin("s1", 2, "first"));
    await refuse("sweep_begins", ...begin("s1", 1, "first", "2027-01-02", "2027-01-03"));
    await refuse("sweep_begins", ...begin("s1", 1, "first", "2027-01-02", "2027-01-02", "2027-01-03"));
    await refuse("deletion_sweeps_kind_check", ...begin("s1", 1, "third"));
    for (const seq of [1, 2]) await q(...begin("s1", seq, "first"));
    await refuse("deletion_sweeps_result_check", "update deletion_sweeps set recorded_at = now()");
    await refuse("deletion_sweeps_result_check", ...result("s1", 1, -1));
    await refuse("deletion_sweeps_refusal_check", ...result("s1", 1, 3, "horizon_moved"));
    await refuse("deletion_sweeps_refusal_check", ...result("s1", 1, 0, "other"));
    await refuse("deletion_sweeps_refusal_check", "update deletion_sweeps set refusal = 'horizon_moved'");
    await refuse("write_once", "update deletion_sweeps set began_at = now()");
    await q(...result("s1", 1));
    await refuse("append_only", ...result("s1", 1));
    await refuse("append_only", "update deletion_sweeps set refusal = 'horizon_moved' where seq = 1");
    await refuse("no_delete", "delete from deletion_sweeps");
    await q("begin isolation level repeatable read");
    await refuse("read_committed_required", ...begin("s1", 3, "first"));
    await q("rollback");
  });

  it("an entry of the ledger is kept as it was, once per order and generation", async () => {
    await q(...deleteOrder("l1"));
    await refuse("delete_orders_order_id_order_generation_pk", ...deleteOrder("l1", 2, 2, "a".repeat(64)));
    await refuse("delete_orders_head_hash_key", ...deleteOrder("l1", 3));
    await refuse("delete_orders_hash_check", ...deleteOrder("l2", 2, 1, "A".repeat(64)));
    await refuse("delete_orders_numbers_check", ...deleteOrder("l2", 2, 0));
    await refuse("delete_orders_numbers_check", ...deleteOrder("l2", 0));
    await refuse("delete_orders_id_check", ...deleteOrder("a/b"));
    await refuse("append_only", "update delete_orders set ledger_seq = 2");
    await refuse("append_only", "delete from delete_orders");
  });

  it("a step of the deletion is marked as done only when its proof is there", async () => {
    await q("insert into order_fences (order_id) values ('m1')");
    await refuse("order_fences_progress_check", fence("m1", "outdated_up_to_seq = 1"));
    await q(fence("m1", DELETING));
    await refuse("fence_delete_order", fence("m1", DURABLE));
    await q(...deleteOrder("m1", 1));
    await refuse("fence_delete_order", fence("m1", DURABLE));
    await q(...deleteOrder("m1", 2, 2, "b".repeat(64)));
    await q(fence("m1", DURABLE));

    await refuse("fence_first_sweep", fence("m1", FIRST));
    for (const [seq, kind, leftovers, reason] of [[1, "first", 3, null], [2, "first", 0, "horizon_moved"], [3, "second", 0, null]] as const) {
      await q(...begin("m1", seq, kind));
      await q(...result("m1", seq, leftovers, reason));
      await refuse("fence_first_sweep", fence("m1", FIRST));
    }
    await q(...begin("m1", 4, "first"));
    await refuse("fence_first_sweep", fence("m1", FIRST));
    await q(...result("m1", 4));
    await q(fence("m1", FIRST));
    await q(fence("m1", "outdated_up_to_seq = 2"));
    await refuse("fence_outdated", fence("m1", "outdated_up_to_seq = 1"));
    for (const change of ["durable_delete_recorded_at = null", "first_sweep_done_at = now()"]) await refuse("write_once", fence("m1", change));
  });

  /** An order that is ready for DELETED, except for what `instead` replaces. */
  const almostDeleted = async (id: string, instead: Partial<Record<"promotion" | "durable" | "first" | "closed" | "second", () => Promise<unknown>>> = {}) => {
    await q("insert into order_fences (order_id) values ($1)", [id]);
    await instead.promotion?.();
    await q(fence(id, DELETING));
    await q(...deleteOrder(id));
    await q(...begin(id, 1, "first"));
    await q(...result(id, 1));
    await (instead.durable ?? (() => q(fence(id, DURABLE))))();
    await (instead.first ?? (() => q(fence(id, FIRST))))();
    await (instead.closed ?? (() => q(fence(id, CLOSED))))();
    if (instead.second) return void (await instead.second());
    await q(...begin(id, 2, "second"));
    await q(...result(id, 2));
  };
  const nothing = async () => {};
  const second = async (id: string, began?: string, ...outcome: [number?, string?]) => {
    await q(...begin(id, 2, "second", began));
    await q(...result(id, 2, ...outcome));
  };
  it.each<[string, (id: string) => Parameters<typeof almostDeleted>[1]]>([
    ["DELETE_ORDER in the ledger", () => ({ durable: nothing })],
    ["a first sweep", () => ({ first: nothing })],
    ["a closed list of external copies", () => ({ closed: nothing })],
    ["the release of every promotion", (id) => ({ promotion: () => q("insert into media_promotions (order_id, order_generation, promotion_id, final_key, registered_at) values ($1, 1, 'p1', 'orders/' || $1::text || '/a.png', now())", [id]) })],
    ["a second sweep", () => ({ second: nothing })],
    ["a result of the second sweep", (id) => ({ second: () => q(...begin(id, 2, "second")) })],
    ["a second sweep that found nothing", (id) => ({ second: () => second(id, undefined, 1) })],
    ["a second sweep that was not refused", (id) => ({ second: () => second(id, undefined, 0, "clock_behind_receipt") })],
    ["a second sweep that began after the horizon", (id) => ({ second: () => second(id, "2027-01-01") })],
    ["a second sweep for the horizon that holds", (id) => ({ second: async () => (await second(id, "2027-01-05"), await q(fence(id, "horizon_expires_at = '2027-01-04'"))) })],
    ["a second sweep that nothing has outdated", (id) => ({ second: async () => (await second(id), await q(fence(id, "outdated_up_to_seq = 2"))) })],
  ])("DELETED needs %s", async (name, missing) => {
    const id = name.replace(/[^A-Za-z]/g, "-");
    await almostDeleted(id, missing(id));
    await refuse("fence_deleted", fence(id, DELETED));
  });

  it("FINAL needs a DELETED order, its clean second sweep and every copy confirmed, and an incident needs a finding", async () => {
    const orderId = "z1";
    await store.createActiveOrder(orderId);
    await store.declareExternalCopies({ orderId, copies: [{ copyId: "z1-c1", kind: "ai_vendor" }] });
    await q(fence(orderId, DELETING));
    await q(...deleteOrder(orderId));
    await q(...receipt({ order_id: orderId, revision: 1, issued_at: "2027-01-01" }));
    for (const [seq, kind] of [[1, "first"], [2, "second"]] as const) {
      await q(...begin(orderId, seq, kind));
      await q(...result(orderId, seq));
    }
    await q(fence(orderId, `${DURABLE}, ${FIRST}, ${CLOSED}`));
    const final = { ...FINAL, order_id: orderId };
    await refuse("receipt_final", ...receipt(final));
    await q(fence(orderId, DELETED));
    await refuse("receipt_final", ...receipt(final));
    await store.confirmExternalCopy({ orderId, copyId: "z1-c1", confirmedBy: "v", evidenceRef: "e" });
    await refuse("receipt_proof", ...receipt({ ...final, internal_prefix_empty_verified_at: "2027-01-04" }));
    await refuse("deletion_receipt_revisions_final_check", ...receipt({ ...final, revision: 3, horizon_satisfied: false }));
    await q(...receipt({ ...final, revision: 3 }));
    await refuse("fence_moves_forward", fence(orderId, "deletion_state = 'DELETING'"));
    await refuse("fence_horizon", fence(orderId, "horizon_expires_at = '2027-01-09'"));

    const incident = "insert into deletion_incidents (order_id, contradicts_revision, detected_at, external_copy_ids, leftovers) values ('z1', $1, now(), $2, $3)";
    await refuse("deletion_incidents_revision_fk", incident, [9, [], 1]);
    await refuse("deletion_incidents_finding_check", incident, [3, [], 0]);
    await q(incident, [3, [], 1]);
    await refuse("append_only", "update deletion_incidents set leftovers = 2");
    await q(fence(orderId, "outdated_up_to_seq = 2"));
    const correction = { order_id: orderId, corrects_revision: 3, correction_opened_at: "2100-01-01" };
    await q(...receipt({ ...correction, revision: 4 }));
    await refuse("receipt_proof", ...receipt({ ...correction, ...FINAL, revision: 5 }));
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

describeWithDatabase("the deletion store, beyond the kit", (t) => {
  let harness: Harness;
  beforeAll(async () => void (harness = await openHarness(t, (database, append) => new PostgresDeletionStore(database, append))));
  afterAll(() => harness?.close());
  const ids = (names: string[], kind: ExternalCopyKind = "ai_vendor") => names.map((copyId) => ({ copyId, kind }));

  it("gives a contested copy id to one order, and tells the other one", async () => {
    const { store, other, overlap } = await harness.open();
    let sawAnother = 0;
    for (let point = 1; ; point++) {
      const [a, b, x] = [`a${point}`, `b${point}`, `x${point}`];
      for (const id of [a, b]) await store.createActiveOrder(id);
      const answers: unknown[] = [];
      const copy = { copyId: x, kind: "ai_vendor" as const, generation: 1 };
      const reached = await overlap(
        async () => void answers.push(await store.authorizeExternalCopy({ ...copy, orderId: a })),
        async () => void answers.push(await other.authorizeExternalCopy({ ...copy, orderId: b })),
        point,
      );
      if (!reached) break;
      expect(answers).toHaveLength(2);
      expect(answers).toContainEqual({ ok: true });
      expect(answers).toContainEqual({ ok: false, reason: "id_already_used" });
      sawAnother++;
    }
    expect(sawAnother).toBeGreaterThan(4);
  });

  it("adds nothing of a batch if another order takes one of its ids meanwhile", async () => {
    const { store, other, overlap } = await harness.open();
    for (let point = 1; ; point++) {
      const [a, b] = [`batch-a${point}`, `batch-b${point}`];
      for (const id of [a, b]) await store.createActiveOrder(id);
      const outcomes: string[] = [];
      const declare = (from: DurableDeletionStore, orderId: string, names: string[]) =>
        from.declareExternalCopies({ orderId, copies: ids(names.map((name) => `${name}${point}`)) }).then(
          () => void outcomes.push("added"),
          (error: Error) => void outcomes.push(error.message),
        );
      const reached = await overlap(() => declare(store, a, ["only-a", "shared"]), () => declare(other, b, ["only-b", "shared"]), point);
      if (!reached) break;
      expect(outcomes.sort()).toEqual(["An external copy id is already used for another copy", "added"]);
      const counts = [(await store.listExternalCopies(a)).copies.length, (await store.listExternalCopies(b)).copies.length];
      expect(counts.sort()).toEqual([0, 2]);
    }
  });

  it("states every change of the external copies in a new receipt revision", async () => {
    const { store, clock } = await harness.open();
    const orderId = "revised";
    await store.createActiveOrder(orderId);
    await store.beginDeletion({ orderId, horizonMs: 1_000 });
    await store.declareExternalCopies({ orderId, copies: ids(["rev-1", "rev-2"]) });
    await clock.advance(5);
    await store.confirmExternalCopy({ orderId, copyId: "rev-1", confirmedBy: "v", evidenceRef: "e" });
    await store.confirmExternalCopy({ orderId, copyId: "rev-2", confirmedBy: "v", evidenceRef: "e" });
    await clock.advance(-10);
    await store.closeExternalCopies({ orderId, copies: ids(["rev-3"], "print_vendor") });
    const revisions = await store.listReceiptRevisions(orderId);
    const seen = revisions.map(({ revision, externalCopies: { ai_vendor, print_vendor } }) => [revision, ai_vendor, print_vendor]);
    expect(seen).toEqual([
      [1, "not_applicable", "not_applicable"],
      [2, "outstanding", "not_applicable"],
      [3, "confirmed", "not_applicable"],
      [4, "confirmed", "outstanding"],
    ]);
    expect(revisions[3]?.issuedAt).toBe(revisions[2]?.issuedAt);
    expect(await store.getReceipt(orderId)).toEqual(revisions[3]);
  });

  it("keeps the first answer of the ledger, and stores nothing that is not one", async () => {
    let answer: unknown;
    let asked = 0;
    const store = new PostgresDeletionStore(t.database, async () => {
      asked++;
      if (answer instanceof Error) throw answer;
      return answer as Awaited<ReturnType<AppendDeleteOrder>>;
    });
    const stored = async () => (await t.sql.query("select ledger_seq::int as seq, head_hash as hash from delete_orders where order_id = 'led'")).rows;
    const [hash, otherHash] = ["1".repeat(64), "2".repeat(64)];
    await store.createActiveOrder("led");
    await store.beginDeletion({ orderId: "led", horizonMs: 1_000 });
    await expect(store.recordDurableDeleteOrder("a/b", 2)).rejects.toThrow();
    for (const generation of [0, 1.5, "2" as unknown as number]) {
      await expect(store.recordDurableDeleteOrder("led", generation)).rejects.toThrow("Invalid order generation");
    }
    expect(asked).toBe(0);

    const unusable = [{ ledgerSeq: 0, headHash: hash }, { ledgerSeq: "7", headHash: hash }, { ledgerSeq: 7 }, { ledgerSeq: 7, headHash: hash.slice(1) }, { ledgerSeq: 7, headHash: [hash] }];
    for (answer of [new Error("no answer"), ...unusable]) {
      await expect(store.recordDurableDeleteOrder("led", 2)).rejects.toThrow(/no answer|no usable answer/);
      await expect(store.markDurableDeleteRecorded("led")).rejects.toThrow("is not in the durable log");
    }
    expect(await stored()).toEqual([]);

    answer = { ledgerSeq: 7, headHash: hash };
    await store.recordDurableDeleteOrder("led", 2);
    await store.recordDurableDeleteOrder("led", 2);
    for (answer of [{ ledgerSeq: 8, headHash: hash }, { ledgerSeq: 7, headHash: otherHash }]) {
      await expect(store.recordDurableDeleteOrder("led", 2)).rejects.toThrow("names another DELETE_ORDER entry");
    }
    expect(await stored()).toEqual([{ seq: 7, hash }]);
  });

  it("does not take DELETE_ORDER of another generation for the present one", async () => {
    const store = new PostgresDeletionStore(t.database, new TestLedger().append());
    await store.createActiveOrder("older");
    await store.beginDeletion({ orderId: "older", horizonMs: 1_000 });
    await store.recordDurableDeleteOrder("older", 1);
    await expect(store.markDurableDeleteRecorded("older")).rejects.toThrow("is not in the durable log");
    await store.recordDurableDeleteOrder("older", 2);
    await store.markDurableDeleteRecorded("older");
    expect(await store.getOrder("older")).toMatchObject({ orderGeneration: 2, durableDeleteRecorded: true });
  });

  it("holds no connection while it asks the ledger", async () => {
    const single = new PlaneCDatabase({ ...t.connection(), options: "-c role=rapt_app" }, { max: 1, waitTimeoutMs: 2_000 });
    const asked: string[] = [];
    try {
      const store = new PostgresDeletionStore(single, async (orderId) => {
        // Would wait forever for the only connection if the call held it.
        asked.push((await store.getOrder(orderId))!.deletionState);
        expect((await t.sql.query("select from delete_orders where order_id = $1", [orderId])).rowCount).toBe(0);
        return { ledgerSeq: 1, headHash: "3".repeat(64) };
      });
      await store.createActiveOrder("held");
      await store.beginDeletion({ orderId: "held", horizonMs: 1_000 });
      await store.recordDurableDeleteOrder("held", 2);
      expect(asked).toEqual(["DELETING"]);
    } finally {
      await single.close(1_000);
    }
  });
});
