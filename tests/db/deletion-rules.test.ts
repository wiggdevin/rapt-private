import { createHash } from "node:crypto";
import { beforeAll, expect, it } from "vitest";
import { DEFAULT_DELETION_HORIZON_LIMITS, grantSettledAtMs, MAX_DELETION_LIMITS_SUM_SECONDS, resolveHorizonLimits, type DeletionHorizonLimits } from "../../src/deletion/horizon.js";
import { isFinalKeyOf } from "../../src/deletion/keys.js";
import { stagingGrants } from "../../src/db/schema/deletion.js";
import { replaceClock } from "./deletion-fixture.js";
import { describeWithDatabase, expectRefused } from "./support.js";

const LIMITS = JSON.stringify(resolveHorizonLimits());
const LIMIT_NAMES = Object.keys(DEFAULT_DELETION_HORIZON_LIMITS) as Array<keyof DeletionHorizonLimits>;

const DELETION_TABLES = ["order_fences", "staging_grants", "media_promotions", "external_copies", "deletion_receipt_revisions", "delete_orders", "deletion_sweeps", "deletion_incidents"];
/** Every column of these tables that the application may update. */
const MAY_UPDATE = [
  "deletion_sweeps.leftovers", "deletion_sweeps.recorded_at", "deletion_sweeps.refusal",
  "external_copies.confirmed_at", "external_copies.confirmed_by", "external_copies.evidence_ref",
  "media_promotions.released_at",
  "order_fences.deletion_started_at", "order_fences.deletion_state", "order_fences.durable_delete_recorded_at",
  "order_fences.external_copies_closed_at", "order_fences.first_sweep_done_at", "order_fences.horizon_expires_at", "order_fences.order_generation",
];

describeWithDatabase("the guards of the deletion tables", (t) => {
  let setClock: Awaited<ReturnType<typeof replaceClock>>;
  beforeAll(async () => void (setClock = await replaceClock(t)));
  /** When the deletions here start, and the time of a write that states none. */
  const START = "2027-01-01";
  const q = async (text: string, values: unknown[] = [], at = START) => {
    await setClock(at);
    return t.sql.query(text, values);
  };
  /** As the superuser: a rule that only a missing right enforces would let this through. */
  const refuse = (rule: string, text: string, values: unknown[] = [], at?: string) => expectRefused(q(text, values, at), rule);
  const fence = (id: string, change: string) => `update order_fences set ${change} where order_id = '${id}'`;
  const DELETING = "deletion_state = 'DELETING', order_generation = 2, deletion_started_at = '2027-01-01', horizon_expires_at = '2027-01-02'";

  /** What a receipt says once our storage was proven empty. */
  const VERIFIED = { horizon_satisfied: true, internal_prefix_empty_verified_at: "2027-01-01" };
  type Write = [text: string, values: unknown[], at?: string];
  /** Written when it is issued, or at the time `at`. */
  const receipt = (values: Record<string, unknown>, at?: string): Write => {
    const orderId = values["order_id"] ?? "r1";
    const row = { order_id: orderId, revision: 2, receipt_id: `del-${orderId}-g2`, order_generation: 2, status: "PROVISIONAL", horizon_satisfied: false, ai_vendor: "not_applicable", downloaded_print_composite: "not_applicable", print_vendor: "not_applicable", issued_at: "2100-01-01", ...values };
    const names = Object.keys(row);
    return [`insert into deletion_receipt_revisions (${names.join(", ")}) values (${names.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row), at ?? String(row.issued_at)];
  };
  const deleteOrder = (id: string, generation = 2, seq = 1, hash = createHash("sha256").update(id).digest("hex")): Write =>
    ["insert into delete_orders values ($1, $2, $3, $4, now())", [id, generation, seq, hash]];
  const begin = (id: string, seq: number, kind: string, began = "2027-01-02", horizon = "2027-01-02", recorded: string | null = null): Write =>
    ["insert into deletion_sweeps values ($1, $2, $3, $4, $5, $6, $7)", [id, seq, kind, horizon, began, recorded, recorded && 0], began];
  const result = (id: string, seq: number, leftovers = 0, refusal: string | null = null, at = "2027-01-03"): Write =>
    ["update deletion_sweeps set recorded_at = $5, leftovers = $3, refusal = $4 where order_id = $1 and seq = $2", [id, seq, leftovers, refusal, at], at];
  const FINAL = { status: "FINAL", horizon_satisfied: true, internal_prefix_empty_verified_at: "2027-01-03", finalized_at: "2100-01-01" };
  const DURABLE = "durable_delete_recorded_at = '2027-01-01'";
  const FIRST = "first_sweep_done_at = '2027-01-01'";
  const CLOSED = "external_copies_closed_at = '2027-01-01'";
  const DELETED = "deletion_state = 'DELETED'";

  const active = (id: string) => q("insert into order_fences (order_id) values ($1)", [id]);
  /** Goes past the rules that DELETED has to meet. */
  const seedDeleted = async (id: string) => {
    await q("begin");
    await q("alter table order_fences disable trigger user");
    await q(fence(id, DELETED));
    await q("alter table order_fences enable trigger user");
    await q("commit");
  };
  /** A sweep that the rules for its beginning refuse. */
  const beginUnguarded = async (rule: string, ...sweep: Parameters<typeof begin>) => {
    await refuse(rule, ...begin(...sweep));
    await q("alter table deletion_sweeps disable trigger deletion_sweeps_rules");
    await q(...begin(...sweep));
    await q("alter table deletion_sweeps enable trigger deletion_sweeps_rules");
  };
  const addCopy = (id: string, orderId: string) =>
    q("insert into external_copies (copy_id, order_id, kind, registered_at) values ($1, $2, 'ai_vendor', now())", [id, orderId]);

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
    await refuse("order_fences_horizon_check", fence("f1", DELETING.replace("2027-01-02", "2026-12-31")));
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
    await active("g1");
    for (const write of [grant, promotion]) {
      await refuse("order_not_active", write, ["g1", 2]);
      await refuse("order_not_active", write, ["g0", 1]);
      await q(write, ["g1", 1]);
    }
    await q("begin isolation level repeatable read");
    await refuse("read_committed_required", grant, ["g1", 1]);
    await t.sql.query("rollback");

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
    // The generation is the current one, so only the state can refuse these.
    for (const write of [grant, promotion]) await refuse("order_not_active", write, ["g1", 2]);
    await seedDeleted("g1");
    for (const write of [grant, promotion]) await refuse("order_not_active", write, ["g1", 2]);
  });

  it("the database gives the id of a grant, whatever the caller supplies", async () => {
    await active("grant-ids");
    const connection = t.open({ max: 1 });
    const insert = async (client: Pick<typeof connection.db, "execute">, chosen?: number) => {
      const [column, value] = chosen === undefined ? ["", ""] : ["id, ", `${chosen}, `];
      const { rows } = await client.execute(`insert into staging_grants (${column}order_id, order_generation, expires_at, limits)
        overriding system value values (${value}'grant-ids', 1, now(), '${LIMITS}') returning id`);
      return Number(rows[0]!.id);
    };
    try {
      const first = await insert(connection.db, 900_000);
      expect(first).toBeLessThan(1_000);
      expect(await insert(connection.db, first)).toBeGreaterThan(first);
      let drawn = 0;
      await expect(connection.withTransaction(async (tx) => {
        drawn = await insert(tx);
        throw new Error("rolled back");
      })).rejects.toThrow("rolled back");
      expect(await insert(connection.db, drawn)).toBeGreaterThan(drawn);
      const grant = { orderId: "grant-ids", orderGeneration: 1, expiresAt: new Date(), limits: resolveHorizonLimits() };
      const [row] = await connection.db.insert(stagingGrants).values(grant).returning({ id: stagingGrants.id });
      expect((await q("select max(id)::int as id from staging_grants where order_id = 'grant-ids'")).rows).toEqual([row]);
    } finally {
      await connection.close(1_000);
    }
  });

  it("what was allowed is kept as it was, and is complete", async () => {
    await active("k1");
    const limits = "insert into staging_grants (order_id, order_generation, expires_at, limits) values ('k1', 1, now(), $1)";
    await q(limits, [LIMITS]);
    await refuse("append_only", "update staging_grants set expires_at = now()");

    const promotion = "insert into media_promotions (order_id, promotion_id, order_generation, final_key, registered_at, released_at) values ('k1', $1, $2, $3, $4, $5)";
    await refuse("media_promotions_registered_check", promotion, ["p1", null, null, null, null]);
    await refuse("media_promotions_registered_check", promotion, ["p1", 1, "orders/k1/a.png", null, null]);
    await q(promotion, ["p1", 1, "orders/k1/a.png", "2027-01-01", "2027-01-01"]);
    for (const change of ["final_key = 'orders/k1/b.png'", "released_at = null"]) {
      await refuse("write_once", `update media_promotions set ${change} where order_id = 'k1'`);
    }

    // An id that was only released stays without a file, also when the order is not ACTIVE any more.
    await q(promotion, ["p2", null, null, null, "2027-01-01"]);
    const registration = ["final_key = 'orders/k1/c.png'", "order_generation = 1", "registered_at = '2027-01-01'"];
    for (const change of [...registration, registration.join(", ")]) {
      await refuse("append_only", `update media_promotions set ${change} where order_id = 'k1' and promotion_id = 'p2'`);
    }

    await addCopy("k1-c1", "k1");
    const copy = (change: string) => `update external_copies set ${change} where copy_id = 'k1-c1'`;
    await refuse("external_copies_confirmed_check", copy("confirmed_at = '2027-01-01'"));
    await refuse("external_copies_evidence_check", copy("confirmed_at = '2027-01-01', confirmed_by = 'v', evidence_ref = 'free text'"));
    await q(copy("confirmed_at = '2027-01-01', confirmed_by = 'v', evidence_ref = 'e'"));
    for (const change of ["evidence_ref = 'f'", "confirmed_at = null, confirmed_by = null, evidence_ref = null", "kind = 'print_vendor'"]) {
      await refuse("write_once", copy(change));
    }
    for (const table of ["order_fences", "media_promotions", "external_copies"]) await refuse("no_delete", `delete from ${table}`);
  });

  it("every grant that is accepted can be read by grantSettledAtMs", async () => {
    await active("u1");
    const write = "insert into staging_grants (order_id, order_generation, expires_at, limits) values ('u1', 1, $1, $2)";
    const changed = (name: string, json: string) => `{${LIMIT_NAMES.map((n) => `"${n}":${n === name ? json : DEFAULT_DELETION_HORIZON_LIMITS[n]}`).join(",")}}`;
    const soon = "2027-01-01";
    for (const name of LIMIT_NAMES) {
      const without = JSON.stringify({ ...DEFAULT_DELETION_HORIZON_LIMITS, [name]: undefined });
      for (const bad of ["null", '"60"', "1.5", "1.0", "-1", "31536001", "100000000", "1e400", "true", "[1]", "{}"]) {
        await refuse("staging_grants_limits_check", write, [soon, changed(name, bad)]);
      }
      await refuse("staging_grants_limits_check", write, [soon, without]);
      for (const good of ["1", "1e2", "31000000"]) await q(write, [soon, changed(name, good)]);
      // Zero is accepted for the same limits as in src/deletion/horizon.ts.
      const zero = q(write, [soon, changed(name, "0")]);
      let mayBeZero = true;
      try {
        resolveHorizonLimits({ [name]: 0 });
      } catch {
        mayBeZero = false;
      }
      await (mayBeZero ? zero : expectRefused(zero, "staging_grants_limits_check"));
    }
    for (const bad of ["{}", "[]", "null", '"x"', LIMITS.replace("}", ',"other":1}'), LIMITS.replace("maxJobRuntimeSeconds", "other")]) {
      await refuse("staging_grants_limits_check", write, [soon, bad]);
    }
    const summing = (seconds: number) =>
      JSON.stringify(Object.fromEntries(LIMIT_NAMES.map((name, i) => [name, i === 0 ? seconds - (LIMIT_NAMES.length - 1) * 1000 : 1000])));
    const largest = summing(MAX_DELETION_LIMITS_SUM_SECONDS);
    await refuse("staging_grants_limits_check", write, [soon, summing(MAX_DELETION_LIMITS_SUM_SECONDS + 1)]);
    for (const never of ["infinity", "-infinity", "1969-12-31 23:59:59.999Z", "9999-01-01Z", "20000-01-01Z"]) {
      await refuse("staging_grants_expires_check", write, [never, largest]);
    }
    for (const expiry of ["1970-01-01Z", "9998-12-31 23:59:59.999Z"]) await q(write, [expiry, largest]);

    const { rows } = await q("select expires_at, limits from staging_grants where order_id = 'u1'");
    expect(rows).toHaveLength(19);
    for (const { expires_at, limits } of rows as Array<{ expires_at: Date; limits: DeletionHorizonLimits }>) {
      for (const startedAtMs of [0, Date.now()]) {
        expect(grantSettledAtMs(startedAtMs, { expiresAtMs: expires_at.getTime(), limits })).toBeGreaterThan(expires_at.getTime());
      }
    }
  });

  it("a promotion takes the keys that isFinalKeyOf accepts for its order, and no other", async () => {
    await active("n1");
    const names = ["a.png", "A", "0_-.x", "x".repeat(128), "x".repeat(129), "", "sub/file.png", ".hidden", "-x", "a b", "a.png\n", "\na", "é.png", "..", "a%2f"];
    const keys = [...names.map((name) => `orders/n1/${name}`), "orders/n2/a.png", "orders/n1", "staging/n1/a.png", "xorders/n1/a.png", "Orders/n1/a.png"];
    let accepted = 0;
    for (const [i, key] of keys.entries()) {
      const write = q("insert into media_promotions (order_id, order_generation, promotion_id, final_key, registered_at) values ('n1', 1, $1, $2, now())", [`p${i}`, key]);
      if (!isFinalKeyOf(key, "n1")) await expectRefused(write, "media_promotions_key_check");
      else accepted += (await write).rowCount!;
    }
    expect(accepted).toBe(4);
  });

  it("the application cannot change what identifies a row", async () => {
    const changes = ["deletion_sweeps set began_at = now()", "order_fences set outdated_up_to_seq = 1", "order_fences set deleted_in_transaction = null", "order_fences set order_id = 'x'", "media_promotions set final_key = null", "external_copies set order_id = 'x'", "external_copies set registered_at = now()"];
    for (const change of changes) {
      await expect(t.database.db.execute(`update ${change}`), change).rejects.toMatchObject({ sqlState: "42501" });
    }
    const { rows } = await q(`select table_name || '.' || column_name as may from information_schema.column_privileges
      where grantee = 'rapt_app' and privilege_type = 'UPDATE' and table_name = any ($1) order by 1`, [DELETION_TABLES]);
    expect(rows.map(({ may }) => may)).toEqual(MAY_UPDATE);
  });

  it("a receipt revision follows the last one", async () => {
    await active("r1");
    await refuse("receipt_needs_deletion", ...receipt({ revision: 1, order_generation: 1 }));
    await q(fence("r1", DELETING));
    const first = { revision: 1, issued_at: "2027-01-01" };
    await refuse("receipt_first", ...receipt({ ...first, issued_at: "2027-01-01 00:00:00.001" }));
    await refuse("receipt_first", ...receipt({ ...first, issued_at: "2026-12-31" }));
    await refuse("receipt_first", ...receipt({ ...first, ...VERIFIED, status: "FINAL", finalized_at: "2027-01-01" }));
    for (const receipt_id of ["", "a/b", "a b", "x\n", "x".repeat(129)]) {
      await refuse("deletion_receipt_revisions_receipt_id_check", ...receipt({ ...first, receipt_id }));
    }
    for (const claim of [VERIFIED, { horizon_satisfied: true }, { ...VERIFIED, horizon_satisfied: false }]) {
      await refuse("receipt_unproven", ...receipt({ ...first, ...claim }));
    }
    await q("begin isolation level repeatable read");
    await refuse("read_committed_required", ...receipt(first));
    await t.sql.query("rollback");
    await q(...receipt(first));
    for (const claim of [VERIFIED, { horizon_satisfied: true }, { ...VERIFIED, horizon_satisfied: false }]) {
      await refuse("receipt_unproven", ...receipt(claim));
    }
    for (const wrong of [{ revision: 1 }, { revision: 3 }, { issued_at: "2001-01-01" }, { receipt_id: "del-other" }]) {
      await refuse("receipt_revision_order", ...receipt(wrong));
    }
    await refuse("receipt_needs_deletion", ...receipt({ order_generation: 1 }));
    await refuse("receipt_correction", ...receipt({ corrects_revision: 1, correction_opened_at: "2100-01-01" }));
    await refuse("receipt_final", ...receipt({ ...FINAL, internal_prefix_empty_verified_at: "2100-01-01" }));
    await refuse("append_only", "update deletion_receipt_revisions set status = 'FINAL'");
    await refuse("append_only", "delete from deletion_receipt_revisions");
  });

  it("a sweep takes the next number and the horizon of its order, and its result is written once", async () => {
    await active("s1");
    await refuse("sweep_begins", ...begin("s1", 1, "first"));
    await q(fence("s1", DELETING));
    await refuse("sweep_begins", ...begin("s1", 2, "first"));
    await refuse("sweep_begins", ...begin("s1", 1, "first", "2027-01-02", "2027-01-03"));
    await refuse("sweep_begins", ...begin("s1", 1, "first", "2027-01-02", "2027-01-02", "2027-01-03"));
    await refuse("deletion_sweeps_kind_check", ...begin("s1", 1, "third"));
    for (const seq of [1, 2]) await q(...begin("s1", seq, "first"));
    await refuse("deletion_sweeps_result_check", "update deletion_sweeps set recorded_at = '2027-01-01'");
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
    await t.sql.query("rollback");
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
    await active("m1");
    await refuse("fence_outdated", fence("m1", "outdated_up_to_seq = 1"));
    await refuse("order_fences_progress_check", "insert into order_fences (order_id, outdated_up_to_seq) values ('m0', 1)");
    await refuse("order_fences_progress_check", "insert into order_fences (order_id, deleted_in_transaction) values ('m0', '7')");
    await q(fence("m1", DELETING));
    await refuse("fence_delete_order", fence("m1", DURABLE));
    await q(...deleteOrder("m1", 1));
    await refuse("fence_delete_order", fence("m1", DURABLE));
    await q(...deleteOrder("m1", 2, 2, "b".repeat(64)));
    await q(fence("m1", DURABLE));

    await refuse("fence_first_sweep", fence("m1", FIRST));
    for (const [seq, kind, leftovers, reason] of [[1, "first", 3, null], [2, "first", 0, "horizon_moved"], [3, "second", 0, null]] as const) {
      await (kind === "first" ? q(...begin("m1", seq, kind)) : beginUnguarded("sweep_second", "m1", seq, kind));
      await q(...result("m1", seq, leftovers, reason));
      await refuse("fence_first_sweep", fence("m1", FIRST));
    }
    await q(...begin("m1", 4, "first"));
    await refuse("fence_first_sweep", fence("m1", FIRST));
    await q(...result("m1", 4));
    await q(fence("m1", FIRST));
    // The finding on sweep 1 outdated only that one.
    expect((await q("select outdated_up_to_seq as seq from order_fences where order_id = 'm1'")).rows).toEqual([{ seq: 1 }]);
    await refuse("fence_outdated", fence("m1", "outdated_up_to_seq = 5"));
    await q(fence("m1", "outdated_up_to_seq = 4"));
    await refuse("fence_outdated", fence("m1", "outdated_up_to_seq = 3"));
    for (const change of ["durable_delete_recorded_at = null", "first_sweep_done_at = now()"]) await refuse("write_once", fence("m1", change));
  });

  /** An order that is ready for DELETED, except for what `instead` replaces. */
  const almostDeleted = async (id: string, instead: Partial<Record<"promotion" | "durable" | "first" | "closed" | "second", () => Promise<unknown>>> = {}) => {
    await active(id);
    await instead.promotion?.();
    await q(fence(id, DELETING));
    await q(...deleteOrder(id));
    await q(...begin(id, 1, "first"));
    await q(...result(id, 1));
    await (instead.durable ?? (() => q(fence(id, DURABLE))))();
    await (instead.first ?? (() => q(fence(id, FIRST))))();
    await (instead.closed ?? (() => q(fence(id, CLOSED))))();
    if (instead.second) return void (await instead.second());
    if (instead.durable || instead.first || instead.closed) await beginUnguarded("sweep_second", id, 2, "second");
    else await q(...begin(id, 2, "second"));
    await q(...result(id, 2));
  };
  const nothing = async () => {};
  const second = async (id: string, began?: string, ...outcome: [number?, string?, string?]) => {
    await q(...begin(id, 2, "second", began));
    await q(...result(id, 2, ...outcome));
  };
  const unguardedSecond = async (rule: string, id: string, began?: string) => {
    await beginUnguarded(rule, id, 2, "second", began);
    await q(...result(id, 2));
  };
  it.each<[string, (id: string) => Parameters<typeof almostDeleted>[1]]>([
    ["DELETE_ORDER in the ledger", () => ({ durable: nothing })],
    ["a first sweep", () => ({ first: nothing })],
    ["a closed list of external copies", () => ({ closed: nothing })],
    ["the release of every promotion", (id) => ({ second: () => unguardedSecond("sweep_promotions", id), promotion: () => q("insert into media_promotions (order_id, order_generation, promotion_id, final_key, registered_at) values ($1, 1, 'p1', 'orders/' || $1::text || '/a.png', now())", [id]) })],
    ["a second sweep", () => ({ second: nothing })],
    ["a result of the second sweep", (id) => ({ second: () => q(...begin(id, 2, "second")) })],
    ["a second sweep that found nothing", (id) => ({ second: () => second(id, undefined, 1) })],
    ["a second sweep that was not refused", (id) => ({ second: () => second(id, undefined, 0, "clock_behind_receipt") })],
    ["a second sweep that began after the horizon", (id) => ({ second: () => unguardedSecond("sweep_second", id, "2027-01-01 23:59:59.999") })],
    ["a second sweep that was recorded after the horizon", (id) => ({ second: () => second(id, undefined, 0, undefined, "2027-01-01 23:59:59.999") })],
    ["a second sweep for the horizon that holds", (id) => ({ second: async () => (await second(id, "2027-01-05", 0, undefined, "2027-01-05"), await q(fence(id, "horizon_expires_at = '2027-01-04'"))) })],
    ["a second sweep that nothing has outdated", (id) => ({ second: async () => (await q(...begin(id, 2, "second")), await q(...begin(id, 3, "second")), await q(...result(id, 2)), await q(...result(id, 3, 1))) })],
  ])("DELETED needs %s", async (name, missing) => {
    const id = name.replace(/[^A-Za-z]/g, "-");
    await almostDeleted(id, missing(id));
    await refuse("fence_deleted", fence(id, DELETED));
  });

  /** Everything but the horizon is right for DELETED. */
  const provenUntil = async (id: string, grants: Array<[expiresAt: string, limits: DeletionHorizonLimits]>, horizon: string) => {
    const later = "2027-01-09";
    await active(id);
    for (const [expiresAt, limits] of grants) {
      await q("insert into staging_grants (order_id, order_generation, expires_at, limits) values ($1, 1, $2, $3)", [id, expiresAt, limits]);
    }
    await q(fence(id, DELETING.replace("2027-01-02", horizon)));
    await q(...deleteOrder(id));
    const { rows } = await q("select horizon_expires_at::text as horizon from order_fences where order_id = $1", [id]);
    for (const [seq, kind] of [[1, "first"], [2, "second"]] as const) {
      await q(...begin(id, seq, kind, later, rows[0].horizon));
      await q(...result(id, seq, 0, null, later));
      if (seq === 1) await q(fence(id, [DURABLE, FIRST, CLOSED].join(", ")));
    }
  };
  const limitsOf = (life: number, job: number): DeletionHorizonLimits =>
    ({ maxTokenLifeSeconds: life, maxJobRuntimeSeconds: job, maxUploadTransferSeconds: 5, clockSkewSeconds: 7, transactionDelaySeconds: 11 });

  // The deletion starts at midnight, so a life of 60 seconds ends at 00:01.
  it.each<[string, Array<[string, DeletionHorizonLimits]>]>([
    ["a link that expired before the deletion could have stopped it", [["2027-01-01 00:00:59.999", limitsOf(60, 3)]]],
    ["a link that expires when its life after the start ends", [["2027-01-01 00:01:00", limitsOf(60, 3)]]],
    ["a link that expires after that", [["2027-01-01 00:01:00.001", limitsOf(60, 3)]]],
    ["a link that expires much later", [["2027-01-03 12:34:56.789", limitsOf(60, 0)]]],
    ["a link that expired long ago", [["1970-01-01 00:00:00Z", limitsOf(86_400, 0)]]],
    ["an expiry with parts of a millisecond that are rounded down", [["2027-01-02 00:00:00.0004", limitsOf(60, 3)]]],
    ["an expiry with parts of a millisecond that are rounded up", [["2027-01-02 00:00:00.0005", limitsOf(60, 3)]]],
    ["several links, where the first one takes longest", [["2027-01-02", limitsOf(60, 900)], ["2027-01-02 00:00:01", limitsOf(60, 3)], ["2027-01-01", limitsOf(120, 1)]]],
    ["no link", []],
  ])("the horizon waits as long as grantSettledAtMs says, for %s", async (name, grants) => {
    const id = name.replace(/[^A-Za-z]/g, "-").slice(0, 60);
    await active(`${id}-0`);
    for (const [expiresAt, limits] of grants) {
      await q("insert into staging_grants (order_id, order_generation, expires_at, limits) values ($1, 1, $2, $3)", [`${id}-0`, expiresAt, limits]);
    }
    const { rows } = await q("select expires_at, limits from staging_grants where order_id = $1", [`${id}-0`]);
    const startedAtMs = (await q("select $1::timestamptz as at", [START])).rows[0].at.getTime();
    const settledMs = Math.max(startedAtMs, ...rows.map((row) => grantSettledAtMs(startedAtMs, { expiresAtMs: row.expires_at.getTime(), limits: row.limits })));
    // Postgres stores the horizon in whole milliseconds too, and rounds what is given.
    const micros = (us: number) => new Date(settledMs - 1).toISOString().replace("Z", `${String(us).padStart(3, "0")}Z`);
    for (const [n, horizon] of [new Date(settledMs).toISOString(), micros(500), new Date(settledMs + 1).toISOString()].entries()) {
      await provenUntil(`${id}-a${n}`, grants, horizon);
      await q(fence(`${id}-a${n}`, DELETED));
    }
    if (grants.length === 0) return;
    for (const [n, horizon] of [new Date(settledMs - 1).toISOString(), micros(499)].entries()) {
      await provenUntil(`${id}-b${n}`, grants, horizon);
      await refuse("fence_deleted", fence(`${id}-b${n}`, DELETED));
    }
  });

  it("a grant that misses a limit refuses the proof", async () => {
    const id = "unread";
    await provenUntil(id, [["2027-01-01", limitsOf(60, 3)]], "2027-01-05");
    const without = (name: string) => ({ ...limitsOf(60, 3), [name]: undefined });
    const nothing = [null, [], "x", {}, ...LIMIT_NAMES.map(without), ...LIMIT_NAMES.map((name) => ({ ...without(name), [name]: null }))];
    for (const limits of nothing) {
      await q("begin");
      await q("alter table staging_grants disable trigger user");
      await q("alter table staging_grants drop constraint staging_grants_limits_check");
      await q("insert into staging_grants (order_id, order_generation, expires_at, limits) values ($1, 1, $2, $3::jsonb)", [id, "2027-01-01", JSON.stringify(limits)]);
      await refuse("fence_deleted", fence(id, DELETED));
      await t.sql.query("rollback");
    }
    // Without such a grant the same order is DELETED.
    await q(fence(id, DELETED));
  });

  it("the application cannot start a deletion with a receipt that claims to be verified", async () => {
    await active("v1");
    await addCopy("v1-c1", "v1");
    const claim = { order_id: "v1", receipt_id: "del-v1-g2", revision: 1, issued_at: "2027-01-01", ai_vendor: "outstanding", ...VERIFIED };
    const [text, values] = receipt(claim);
    const literals = values.map((value) => (typeof value === "string" ? `'${value}'` : String(value)));
    await setClock(START);
    const start = t.database.withTransaction(async (tx) => {
      await tx.execute(fence("v1", DELETING));
      await tx.execute(text.replace(/\$(\d+)/g, (_, n) => literals[Number(n) - 1]!));
    });
    await expectRefused(start, "receipt_unproven");
    expect((await q("select deletion_state from order_fences where order_id = 'v1'")).rows).toEqual([{ deletion_state: "ACTIVE" }]);
  });

  it("the receipts of a DELETED order: FINAL needs proof and every copy, and a correction needs an incident and keeps its opening time", async () => {
    await almostDeleted("e1");
    for (const copy of ["e1-c1", "e1-c2"]) await addCopy(copy, "e1");
    const of = (values: Record<string, unknown>, at?: string) => receipt({ order_id: "e1", ...values }, at);
    const confirm = (copy: string, at: string) => q("update external_copies set confirmed_at = $2, confirmed_by = 'v', evidence_ref = 'e' where copy_id = $1", [copy, at], at);
    await q(...of({ revision: 1, issued_at: "2027-01-01", ai_vendor: "outstanding" }));
    const final = { ...FINAL, issued_at: "2027-01-05", finalized_at: "2027-01-05", ai_vendor: "confirmed" };
    await confirm("e1-c1", "2027-01-03");
    await refuse("receipt_final", ...of(final));
    await q(fence("e1", DELETED));
    await refuse("fence_horizon", fence("e1", "horizon_expires_at = '2027-01-03'"));
    await refuse("receipt_final", ...of(final));
    await refuse("receipt_unproven", ...of({ ...VERIFIED, ai_vendor: "outstanding", internal_prefix_empty_verified_at: "2026-12-31" }));
    await confirm("e1-c2", "2027-01-03 00:00:00.001");
    await refuse("receipt_unproven", ...of({ ...final, internal_prefix_empty_verified_at: "2026-12-31" }));
    // The sweep was recorded before the last confirmation. A new one may have begun before it.
    await refuse("receipt_proof", ...of(final));
    await q(...begin("e1", 3, "second"));
    await q(...result("e1", 3, 0, null, "2027-01-04"));
    const proven = { ...final, internal_prefix_empty_verified_at: "2027-01-04" };
    await refuse("receipt_proof", ...of({ ...final, internal_prefix_empty_verified_at: "2027-01-05" }));
    await refuse("deletion_receipt_revisions_final_check", ...of({ ...proven, horizon_satisfied: false }));
    await refuse("deletion_receipt_revisions_finalized_check", ...of({ ...proven, finalized_at: "2027-01-04 23:59:59.999" }));
    // Issued at the time of revision 1, as if the clock had gone back since.
    const late = { ...proven, issued_at: "2027-01-01" };
    for (const finalized_at of ["2026-12-31", "2027-01-03 23:59:59.999"]) await refuse("receipt_final", ...of({ ...late, finalized_at }, finalized_at));
    await refuse("receipt_final", ...of({ ...late, finalized_at: "2026-12-31", internal_prefix_empty_verified_at: null }, "2026-12-31"));
    await refuse("deletion_receipt_revisions_verified_check", ...of({ ...proven, status: "PROVISIONAL", finalized_at: null, horizon_satisfied: false }));
    await q(...of(proven));
    await refuse("fence_moves_forward", fence("e1", "deletion_state = 'DELETING'"));
    await refuse("fence_horizon", fence("e1", "horizon_expires_at = '2027-01-09'"));
    // FINAL directly after FINAL.
    const directly = { ...proven, revision: 3, issued_at: "2027-01-06", finalized_at: "2027-01-06", corrects_revision: 2, correction_opened_at: "2027-01-06" };
    await refuse("receipt_final", ...of(directly));

    const opened = "2027-02-01";
    const correction = { corrects_revision: 2, horizon_satisfied: true, issued_at: opened };
    const third = { ...correction, revision: 3, correction_opened_at: opened };
    await refuse("receipt_incident", ...of(third));
    const incident = "insert into deletion_incidents (order_id, contradicts_revision, detected_at, external_copy_ids, leftovers) values ('e1', $1, '2027-02-01', $2, $3)";
    await refuse("deletion_incidents_revision_fk", incident, [9, [], 1], opened);
    await refuse("deletion_incidents_finding_check", incident, [2, [], 0], opened);
    // Media was found again: the verification is withdrawn, and the horizon has still passed. An incident is recorded
    // together with the correction, so what is refused after it goes back to there.
    await q("begin");
    await q(incident, [2, [], 1], opened);
    await q("savepoint found");
    for (const [rule, ...write] of [
      ["append_only", "update deletion_incidents set leftovers = 2", []],
      ["receipt_correction", ...of({ ...third, correction_opened_at: "2027-01-31" })],
      ["receipt_horizon", ...of({ ...third, horizon_satisfied: false })],
    ] satisfies Array<[string, ...Write]>) {
      await refuse(rule, ...write);
      await t.sql.query("rollback to savepoint found");
    }
    await q(...of(third));
    await q("commit");
    const next = { ...correction, revision: 4, issued_at: "2027-02-02" };
    await refuse("receipt_correction", ...of({ ...next, correction_opened_at: "2027-02-02" }));
    await refuse("receipt_horizon", ...of({ ...next, correction_opened_at: opened, horizon_satisfied: false }));
    // The incident has outdated the sweep that proved the first FINAL.
    const again = { ...proven, ...next, correction_opened_at: opened, finalized_at: "2027-02-02" };
    await refuse("receipt_proof", ...of(again));
    await q(...begin("e1", 4, "second"));
    await q(...result("e1", 4, 0, null, "2027-02-02"));
    await q(...of({ ...again, internal_prefix_empty_verified_at: "2027-02-02" }));

    // A list of copies that is still open: only a fence that went past its own rules can be DELETED with one.
    await almostDeleted("e3", { closed: nothing });
    await q(...receipt({ order_id: "e3", revision: 1, issued_at: "2027-01-01" }));
    await seedDeleted("e3");
    const open = receipt({ ...FINAL, order_id: "e3", issued_at: "2027-01-05", finalized_at: "2027-01-05" });
    await refuse("receipt_final", ...open);
    await q(fence("e3", CLOSED));
    await q(...open);

    await almostDeleted("e2");
    await q(fence("e2", DELETED));
    const claim = { order_id: "e2", revision: 1, issued_at: "2027-01-01" };
    await refuse("receipt_unproven", ...receipt({ ...VERIFIED, ...claim }));
    await refuse("receipt_first", ...receipt({ ...FINAL, ...claim }));
  });
});

describeWithDatabase("the clock of the deletion store", (t) => {
  it("reads the time in whole milliseconds, at the moment of the call", async () => {
    const q = (text: string) => t.sql.query(text);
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
