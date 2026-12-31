import { expect, it } from "vitest";
import { DEFAULT_DELETION_HORIZON_LIMITS, grantSettledAtMs, MAX_DELETION_LIMITS_SUM_SECONDS, resolveHorizonLimits, type DeletionHorizonLimits } from "../../src/deletion/horizon.js";
import { isFinalKeyOf } from "../../src/deletion/keys.js";
import { stagingGrants } from "../../src/db/schema/deletion.js";
import { describeWithDatabase, expectRefused } from "./support.js";

const LIMITS = JSON.stringify(resolveHorizonLimits());
const LIMIT_NAMES = Object.keys(DEFAULT_DELETION_HORIZON_LIMITS) as Array<keyof DeletionHorizonLimits>;

const DELETION_TABLES = ["order_fences", "staging_grants", "media_promotions", "external_copies", "deletion_receipt_revisions"];
/** Every column of these tables that the application may update. */
const MAY_UPDATE = [
  "external_copies.confirmed_at", "external_copies.confirmed_by", "external_copies.evidence_ref",
  "media_promotions.released_at",
  "order_fences.deletion_started_at", "order_fences.deletion_state", "order_fences.external_copies_closed_at",
  "order_fences.horizon_expires_at", "order_fences.order_generation",
];

describeWithDatabase("the guards of the deletion tables", (t) => {
  const q = (text: string, values: unknown[] = []) => t.sql.query(text, values);
  /** As the superuser: a rule that only a missing right enforces would let this through. */
  const refuse = (rule: string, text: string, values: unknown[] = []) => expectRefused(q(text, values), rule);
  const fence = (id: string, change: string) => `update order_fences set ${change} where order_id = '${id}'`;
  const DELETING = "deletion_state = 'DELETING', order_generation = 2, deletion_started_at = '2027-01-01', horizon_expires_at = '2027-01-02'";

  const active = (id: string) => q("insert into order_fences (order_id) values ($1)", [id]);
  const addCopy = (id: string, orderId: string) =>
    q("insert into external_copies (copy_id, order_id, kind, registered_at) values ($1, $2, 'ai_vendor', now())", [id, orderId]);

  /** What a receipt says once our storage was proven empty. */
  const VERIFIED = { horizon_satisfied: true, internal_prefix_empty_verified_at: "2027-01-01" };
  /** DELETED cannot be reached before the sweeps exist, so this goes past the guards. */
  const seedDeleted = async (id: string) => {
    await q("begin");
    await q("alter table order_fences disable trigger user");
    await q(fence(id, "deletion_state = 'DELETED'"));
    await q("alter table order_fences enable trigger user");
    await q("commit");
  };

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
    await refuse("order_fences_horizon_check", fence("f1", DELETING.replace("2027-01-02", "2026-12-31")));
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
    const changes = ["order_fences set order_id = 'x'", "media_promotions set final_key = null", "external_copies set order_id = 'x'", "external_copies set registered_at = now()"];
    for (const change of changes) {
      await expect(t.database.db.execute(`update ${change}`), change).rejects.toMatchObject({ sqlState: "42501" });
    }
    const { rows } = await q(`select table_name || '.' || column_name as may from information_schema.column_privileges
      where grantee = 'rapt_app' and privilege_type = 'UPDATE' and table_name = any ($1) order by 1`, [DELETION_TABLES]);
    expect(rows.map(({ may }) => may)).toEqual(MAY_UPDATE);
  });

  it("a receipt revision follows the last one, and is not FINAL while the order is not DELETED", async () => {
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
    await q("rollback");
    await q(...receipt(first));
    for (const claim of [VERIFIED, { horizon_satisfied: true }, { ...VERIFIED, horizon_satisfied: false }]) {
      await refuse("receipt_unproven", ...receipt(claim));
    }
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

  it("the application cannot start a deletion with a receipt that claims to be verified", async () => {
    await active("v1");
    await addCopy("v1-c1", "v1");
    const claim = { order_id: "v1", receipt_id: "del-v1-g2", revision: 1, issued_at: "2027-01-01", ai_vendor: "outstanding", ...VERIFIED };
    const [text, values] = receipt(claim);
    const literals = values.map((value) => (typeof value === "string" ? `'${value}'` : String(value)));
    const start = t.database.withTransaction(async (tx) => {
      await tx.execute(fence("v1", DELETING));
      await tx.execute(text.replace(/\$(\d+)/g, (_, n) => literals[Number(n) - 1]!));
    });
    await expectRefused(start, "receipt_unproven");
    expect((await q("select deletion_state from order_fences where order_id = 'v1'")).rows).toEqual([{ deletion_state: "ACTIVE" }]);
  });

  it("the receipts of a DELETED order: FINAL needs every copy, a correction keeps its opening time, a passed horizon stays", async () => {
    await active("e1");
    await addCopy("e1-c1", "e1");
    await q(fence("e1", DELETING));
    const of = (values: Record<string, unknown>) => receipt({ order_id: "e1", receipt_id: "del-e1-g2", ...values });
    await q(...of({ revision: 1, issued_at: "2027-01-01", ai_vendor: "outstanding" }));
    await seedDeleted("e1");
    await refuse("fence_horizon", fence("e1", "horizon_expires_at = '2027-01-03'"));
    const final = { ...VERIFIED, status: "FINAL", issued_at: "2027-01-03", finalized_at: "2027-01-03", internal_prefix_empty_verified_at: "2027-01-03", ai_vendor: "confirmed" };
    await refuse("receipt_final", ...of(final));
    await refuse("receipt_unproven", ...of({ ...VERIFIED, ai_vendor: "outstanding", internal_prefix_empty_verified_at: "2026-12-31" }));
    await q("update external_copies set confirmed_at = now(), confirmed_by = 'v', evidence_ref = 'e' where copy_id = 'e1-c1'");
    await refuse("receipt_unproven", ...of({ ...final, internal_prefix_empty_verified_at: "2026-12-31" }));
    await q(...of(final));
    const again = "2027-01-04";
    await refuse("receipt_final", ...of({ ...final, revision: 3, issued_at: again, finalized_at: again, corrects_revision: 2, correction_opened_at: again }));

    const opened = "2027-02-01";
    const correction = { corrects_revision: 2, horizon_satisfied: true, issued_at: opened };
    await refuse("receipt_correction", ...of({ ...correction, revision: 3, correction_opened_at: "2027-01-31" }));
    await refuse("receipt_horizon", ...of({ ...correction, revision: 3, correction_opened_at: opened, horizon_satisfied: false }));
    // Media was found again: the verification is withdrawn, and the horizon has still passed.
    await q(...of({ ...correction, revision: 3, correction_opened_at: opened }));
    const next = { ...correction, revision: 4, issued_at: "2027-02-02" };
    await refuse("receipt_correction", ...of({ ...next, correction_opened_at: "2027-02-02" }));
    await refuse("receipt_horizon", ...of({ ...next, correction_opened_at: opened, horizon_satisfied: false }));
    await q(...of({ ...next, correction_opened_at: opened }));
    expect((await q("select revision from deletion_receipt_revisions where order_id = 'e1'")).rowCount).toBe(4);

    await active("e2");
    await q(fence("e2", DELETING));
    await seedDeleted("e2");
    await refuse("receipt_unproven", ...receipt({ ...VERIFIED, order_id: "e2", revision: 1, issued_at: "2027-01-01" }));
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
