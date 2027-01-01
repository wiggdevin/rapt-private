import { sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { PlaneCDatabase, type PlaneCQueryable } from "../../src/db/client.js";
import { receiptRow } from "../../src/db/deletion-rows.js";
import { PostgresDeletionStore } from "../../src/db/deletion-store.js";
import { deletionReceiptRevisions } from "../../src/db/schema/deletion.js";
import { DEFAULT_DELETION_HORIZON_LIMITS } from "../../src/deletion/horizon.js";
import type { DeletionReceiptRecord, ExternalCopyKind } from "../../src/deletion/ports.js";
import { firstReceiptRevision } from "../../src/deletion/receipts.js";
import { openHarness, type Harness } from "./deletion-fixture.js";
import { describeWithDatabase, expectRefused } from "./support.js";

/**
 * A faulty application against the guards of the tables. The store prepares each order, and what the fault would write
 * goes past the store, with the rights of the application.
 */
describeWithDatabase("the guards of a deletion against a faulty application", (t) => {
  let harness: Harness;
  beforeAll(async () => void (harness = await openHarness(t, (database, append) => new PostgresDeletionStore(database, append))));
  afterAll(() => harness?.close());

  const HORIZON_MS = 3_000;
  /** Seq 1 is a first sweep that is still running, seq 2 the clean one. The next one is 3. */
  const LATE = 1;

  const prepare = async (orderId: string, copies: string[] = []) => {
    const { store, clock, overlap } = await harness.open();
    const { database } = t;
    const app = (statement: SQL) => database.db.execute(statement);
    await store.createActiveOrder(orderId);
    const begin = async (kind: "first" | "second") => {
      const begun = await store.beginSweep({ orderId, kind });
      if (!begun.ok) throw new Error(begun.reason);
      return begun.ticket.seq;
    };
    const sweep = async (kind: "first" | "second") => {
      const decision = await store.recordSweep({ orderId, seq: await begin(kind), leftovers: 0 });
      if (!decision.ok) throw new Error(decision.reason);
      return decision.receipt;
    };
    const now = () => new Date(clock.nowMs());
    /** The revision that would follow the current one, with these changes. */
    const revise = async (changes: Partial<DeletionReceiptRecord>, db: PlaneCQueryable = database.db) => {
      const current = (await store.getReceipt(orderId))!;
      const { finalizedAt: _, ...rest } = current;
      const next = { ...rest, revision: current.revision + 1, issuedAt: now().toISOString(), ...changes };
      return db.insert(deletionReceiptRevisions).values(receiptRow(next));
    };
    const final = (at = now()): Partial<DeletionReceiptRecord> => ({
      status: "FINAL",
      internalPrefixEmptyVerifiedAt: at.toISOString(),
      horizonSatisfied: true,
      finalizedAt: now().toISOString(),
      externalCopies: { ai_vendor: copies.length > 0 ? "confirmed" : "not_applicable", downloaded_print_composite: "not_applicable", print_vendor: "not_applicable" },
    });
    const start = () => store.beginDeletion({ orderId, horizonMs: HORIZON_MS });
    return {
      store,
      clock,
      overlap,
      now,
      app,
      begin,
      sweep,
      revise,
      final,
      start,
      /** Every step up to the second sweep. */
      async ready(begun: () => Promise<unknown> = start) {
        await begun();
        await store.recordDurableDeleteOrder(orderId, 2);
        await store.markDurableDeleteRecorded(orderId);
        await begin("first");
        await sweep("first");
        await store.closeExternalCopies({ orderId, copies: copies.map((copyId) => ({ copyId, kind: "ai_vendor" as const })) });
        await clock.advance(HORIZON_MS);
      },
      confirm: (copyId: string) => store.confirmExternalCopy({ orderId, copyId, confirmedBy: "v", evidenceRef: "e" }),
      insertSweep: (kind: string, at = now(), db: PlaneCQueryable = database.db) =>
        db.execute(sql`insert into deletion_sweeps (order_id, seq, kind, horizon_expires_at, began_at)
          select ${orderId}, (select coalesce(max(seq), 0) + 1 from deletion_sweeps where order_id = ${orderId}), ${kind}, horizon_expires_at, ${at}
          from order_fences where order_id = ${orderId}`),
      result: (seq: number, leftovers = 0, at = now()) =>
        sql`update deletion_sweeps set recorded_at = ${at}, leftovers = ${leftovers} where order_id = ${orderId} and seq = ${seq}`,
      incident: ({ at = now(), leftovers = 1, copyIds = "{}", status = "FINAL" } = {}) =>
        sql`insert into deletion_incidents (order_id, contradicts_revision, detected_at, external_copy_ids, leftovers)
          select order_id, max(revision), ${at}, ${copyIds}, ${leftovers} from deletion_receipt_revisions where order_id = ${orderId} and status = ${status} group by order_id`,
      copy: (copyId: string, kind: ExternalCopyKind = "ai_vendor") =>
        sql`insert into external_copies (copy_id, order_id, kind, registered_at) values (${copyId}, ${orderId}, ${kind}, ${now()})`,
      deleted: sql`update order_fences set deletion_state = 'DELETED' where order_id = ${orderId}`,
    };
  };

  it("refuses DELETED together with a finding that outdates its proof, in one statement and in one transaction", async () => {
    const order = await prepare("cte-1");
    await order.ready();
    const seq = await order.begin("second");
    await order.app(order.result(seq));
    const both = sql`with found as (${order.result(LATE, 4)} returning order_id)
      update order_fences set deletion_state = 'DELETED' where order_id = (select order_id from found)`;
    await expectRefused(order.app(both), "fence_deleted");
    const steps = [order.deleted, order.result(LATE, 4)];
    await expectRefused(t.database.withTransaction(async (tx) => { for (const step of steps) await tx.execute(step); }), "fence_deleted");
    expect(await order.store.getOrder("cte-1")).toMatchObject({ deletionState: "DELETING" });
  });

  it("refuses a finding in the transaction that made its order DELETED, whenever the constraints are checked", async () => {
    const [immediate, deferred] = ["immediate", "deferred"].map((when) => sql.raw(`set constraints all ${when}`)) as [SQL, SQL];
    const [mark, back, release] = ["savepoint here", "rollback to savepoint here", "release savepoint here"].map((text) => sql.raw(text)) as [SQL, SQL, SQL];
    const orders: Array<(deleted: SQL, finding: SQL) => Array<SQL | "fails">> = [
      (deleted, finding) => [immediate, deleted, finding],
      (deleted, finding) => [immediate, deleted, deferred, finding, immediate],
      (deleted, finding) => [deleted, immediate, finding],
      (deleted, finding) => [mark, deleted, release, immediate, finding],
      (deleted, finding) => [immediate, deleted, mark, "fails", back, finding],
      (deleted, finding) => [immediate, deleted, mark, finding],
    ];
    for (const [n, steps] of orders.entries()) {
      for (const found of ["leftovers", "incident"]) {
        const orderId = `${found}-${n}`;
        const order = await prepare(orderId);
        await order.ready();
        await order.app(order.result(await order.begin("second")));
        const write = t.database.withTransaction(async (tx) => {
          for (const step of steps(order.deleted, order.result(LATE, 4))) {
            if (step === "fails") await expect(tx.execute(order.result(LATE, -1))).rejects.toMatchObject({ constraint: "deletion_sweeps_result_check" });
            else if (found === "incident" && step !== order.deleted && ![immediate, deferred, mark, back, release].includes(step)) {
              await order.revise(order.final(), tx);
              await tx.execute(order.incident({ leftovers: 0, copyIds: "{x}" }));
            } else await tx.execute(step);
          }
        });
        await expectRefused(write, "fence_deleted");
        expect(await order.store.getOrder(orderId)).toMatchObject({ deletionState: "DELETING" });
        expect(await order.store.listReceiptRevisions(orderId)).toHaveLength(1);
      }
    }
  });

  it("refuses that finding also when the receipt already calls the horizon satisfied", async () => {
    const order = await prepare("claimed", ["claimed-a"]);
    await order.ready();
    await order.app(order.result(await order.begin("second")));
    const { revision } = (await order.store.getReceipt("claimed"))!;
    const write = t.database.withTransaction(async (tx) => {
      await tx.execute(sql`set constraints all immediate`);
      await tx.execute(order.deleted);
      await order.revise({ revision: revision + 1, horizonSatisfied: true, internalPrefixEmptyVerifiedAt: order.now().toISOString() }, tx);
      await order.revise({ revision: revision + 2, horizonSatisfied: true }, tx);
      await tx.execute(order.result(LATE, 4));
    });
    await expectRefused(write, "fence_deleted");
    expect(await order.store.getReceipt("claimed")).toMatchObject({ revision });
  });

  it("takes a finding after DELETED was rolled back, and in a later transaction", async () => {
    const order = await prepare("undone");
    await order.ready();
    await order.app(order.result(await order.begin("second")));
    await t.database.withTransaction(async (tx) => {
      for (const step of [sql`savepoint here`, order.deleted, sql`rollback to savepoint here`, order.result(LATE, 4)]) await tx.execute(step);
    });
    expect(await order.store.getOrder("undone")).toMatchObject({ deletionState: "DELETING" });
    await expectRefused(order.app(order.deleted), "fence_deleted");
    const late = await order.begin("second");
    await order.app(order.result(await order.begin("second")));
    await order.app(order.deleted);
    await order.app(order.result(late, 1));
    expect(await order.store.getOrder("undone")).toMatchObject({ deletionState: "DELETED" });
  });

  it("takes a finding in a transaction that shares only its number, or only its start, with the one that made the order DELETED", async () => {
    // The number can come back after a restore into another server. The start is not unique among parallel transactions.
    const [number, start] = [sql`split_part(deleted_in_transaction, ' ', 1)`, sql`split_part(deleted_in_transaction, ' ', 2)`];
    const own = { number: sql`pg_current_xact_id()::text`, start: sql`extract(epoch from transaction_timestamp())::text` };
    const cases = { number: [own.number, start], start: [number, own.start], both: [own.number, own.start] } as const;
    for (const [shared, [first, second]] of Object.entries(cases)) {
      const order = await prepare(`shared-${shared}`);
      await order.ready();
      await order.app(order.result(await order.begin("second")));
      await order.app(order.deleted);
      const owner = drizzle(t.sql);
      const write = owner.transaction(async (tx) => {
        // Only the owner can prepare such a row, and only past the triggers.
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(sql`update order_fences set deleted_in_transaction = ${first} || ' ' || ${second} where order_id = ${`shared-${shared}`}`);
        await tx.execute(sql`set local session_replication_role = origin`);
        await tx.execute(sql`set local role rapt_app`);
        await tx.execute(order.result(LATE, 1));
      });
      if (shared === "both") await expectRefused(write, "fence_deleted");
      else await write;
      const [late] = await order.store.listSweeps(`shared-${shared}`);
      expect(late?.result?.leftovers).toBe(shared === "both" ? undefined : 1);
    }
  });

  it("refuses FINAL together with a finding that outdates its proof", async () => {
    const order = await prepare("cte-2", ["cte-2-a"]);
    await order.ready();
    await order.sweep("second");
    await order.confirm("cte-2-a");
    await order.app(order.result(await order.begin("second")));
    const both = sql`with found as (${order.result(LATE, 4)} returning order_id)
      insert into deletion_receipt_revisions (order_id, revision, receipt_id, order_generation, status, internal_prefix_empty_verified_at,
        horizon_satisfied, ai_vendor, downloaded_print_composite, print_vendor, issued_at, finalized_at)
      select order_id, max(revision) + 1, min(receipt_id), 2, 'FINAL', ${order.now()}, true, 'confirmed', 'not_applicable', 'not_applicable', ${order.now()}, ${order.now()}
      from deletion_receipt_revisions where order_id = (select order_id from found) group by order_id`;
    await expectRefused(order.app(both), "receipt_finding");
    expect(await order.store.getReceipt("cte-2")).toMatchObject({ status: "PROVISIONAL" });
  });

  it("never commits an outstanding copy beside FINAL, wherever it meets the result of the sweep", async () => {
    const seen = new Set<string>();
    for (let point = 1; ; point++) {
      const orderId = `meets-${point}`;
      const order = await prepare(orderId);
      await order.ready();
      const seq = await order.begin("second");
      let refusal = "none";
      const reached = await order.overlap(
        async () => void (await order.store.recordSweep({ orderId, seq, leftovers: 0 })),
        () => order.app(order.copy(`${orderId}-a`)).then(() => {}, (error: { constraint?: string }) => void (refusal = error.constraint ?? "other")),
        point,
      );
      if (!reached) break;
      const status = (await order.store.getReceipt(orderId))!.status;
      seen.add(`${status} ${refusal}`);
    }
    expect([...seen].sort()).toEqual(["FINAL receipt_proof", "PROVISIONAL none"]);
  });

  it("refuses an incident, leftovers or a copy that leave FINAL as it was", async () => {
    const order = await prepare("alone");
    await order.ready();
    expect(await order.sweep("second")).toMatchObject({ status: "FINAL" });
    await expectRefused(order.app(order.incident()), "receipt_finding");
    const copyOnly = order.incident({ leftovers: 0, copyIds: "{alone-a}" });
    await expectRefused(order.app(copyOnly), "receipt_proof");
    await expectRefused(order.app(order.copy("alone-a")), "receipt_proof");
    await expectRefused(order.app(order.result(LATE, 1)), "receipt_finding");
    // Checked at once if the application asks for that, and never skipped.
    for (const when of ["immediate", "deferred"]) {
      const write = t.database.withTransaction(async (tx) => {
        await tx.execute(sql.raw(`set constraints all ${when}`));
        await tx.execute(copyOnly);
      });
      await expectRefused(write, "receipt_proof");
    }
    expect(await order.store.listIncidents("alone")).toEqual([]);
    // The store commits the same finding together with the correction.
    expect(await order.store.recordSweep({ orderId: "alone", seq: LATE, leftovers: 1 })).toMatchObject({ ok: true, receipt: { status: "PROVISIONAL" } });
  });

  it("refuses leftovers beside a verification time that they contradict", async () => {
    const order = await prepare("beside", ["beside-a"]);
    await order.ready();
    expect(await order.sweep("second")).toMatchObject({ status: "PROVISIONAL", horizonSatisfied: true });
    await expectRefused(order.app(order.result(LATE, 1)), "receipt_finding");
    expect(await order.store.recordSweep({ orderId: "beside", seq: LATE, leftovers: 1 })).toMatchObject({ receipt: { internalPrefixEmptyVerifiedAt: null } });
    // A new claim needs a new proof, also while a copy is outstanding.
    for (const at of [order.now(), new Date(order.clock.nowMs() - 1)]) {
      await expectRefused(order.revise({ internalPrefixEmptyVerifiedAt: at.toISOString() }), "receipt_proof");
    }
    expect(await order.sweep("second")).toMatchObject({ internalPrefixEmptyVerifiedAt: order.now().toISOString() });
  });

  it("refuses a new verification time from before the last revision or the last confirmation, also while a copy is outstanding", async () => {
    const order = await prepare("claim", ["claim-a", "claim-b"]);
    await order.ready();
    await order.sweep("second");
    const claim = (at: Date) => order.revise({ internalPrefixEmptyVerifiedAt: at.toISOString() });
    // Clean results that the application records without a revision.
    const early = await order.begin("second");
    await order.clock.advance(5);
    const before = order.now();
    await order.app(order.result(early));
    await order.clock.advance(5);
    await order.revise({});
    await expectRefused(claim(before), "receipt_proof");
    await order.app(order.result(await order.begin("second")));
    await order.app(sql`update external_copies set confirmed_at = ${order.now()}, confirmed_by = 'v', evidence_ref = 'e' where copy_id = 'claim-a'`);
    await expectRefused(claim(order.now()), "receipt_proof");
    await order.app(order.result(await order.begin("second")));
    await claim(order.now());
  });

  it("refuses a horizon that is called satisfied without the proof, also without a verification time", async () => {
    const order = await prepare("satisfied", ["satisfied-a"]);
    await order.ready();
    await order.app(order.result(await order.begin("second")));
    await order.app(order.deleted);
    await expectRefused(order.revise({ horizonSatisfied: true }), "receipt_proof");
    await order.app(order.result(LATE, 1));
    await expectRefused(order.revise({ horizonSatisfied: true }), "receipt_proof");
    expect(await order.sweep("second")).toMatchObject({ status: "PROVISIONAL", horizonSatisfied: true });
  });

  it("refuses a verification time that is not one", async () => {
    const order = await prepare("endless", ["endless-a"]);
    await order.ready();
    await order.app(order.result(await order.begin("second")));
    await order.app(order.deleted);
    for (const at of ["infinity", "-infinity"]) {
      const claim = sql`insert into deletion_receipt_revisions (order_id, revision, receipt_id, order_generation, status, internal_prefix_empty_verified_at,
          horizon_satisfied, ai_vendor, downloaded_print_composite, print_vendor, issued_at)
        select order_id, revision + 1, receipt_id, 2, 'PROVISIONAL', ${at}::timestamptz, true, 'outstanding', 'not_applicable', 'not_applicable', ${order.now()}
        from deletion_receipt_revisions where order_id = 'endless' order by revision desc limit 1`;
      await expectRefused(order.app(claim), at === "infinity" ? "receipt_proof" : "receipt_unproven");
    }
  });

  it("takes only usable times, in every column of its tables", async () => {
    const TIMES = ["delete_orders", "deletion_incidents", "deletion_receipt_revisions", "deletion_sweeps", "external_copies", "media_promotions", "order_fences", "staging_grants"];
    const { rows: columns } = await t.sql.query<{ table_name: string; column_name: string }>(
      "select table_name, column_name from information_schema.columns where table_schema = 'public' and data_type = 'timestamp with time zone' and table_name = any ($1)",
      [TIMES],
    );
    expect(columns).toHaveLength(19);
    for (const { table_name: table, column_name: column } of columns) {
      const isExpiry = table === "staging_grants";
      const { rows } = await t.sql.query("select pg_get_constraintdef(oid) as rule from pg_constraint where conname = $1", [
        `${table}_${isExpiry ? "expires" : "times"}_check`,
      ]);
      // The rule alone, on a table without any other.
      const others = columns.filter((other) => other.table_name === table).map((other) => `${other.column_name} timestamptz`);
      await t.sql.query(`create temp table alone (${others.join(", ")}, constraint alone_check ${rows[0].rule})`);
      const insert = (at: string) => t.sql.query(`insert into alone (${column}) values ($1)`, [at]);
      for (const at of ["infinity", "-infinity", "1969-12-31 23:59:59.999+00", "10000-01-01 00:00:00+00"]) {
        await expect(insert(at), `${table}.${column} ${at}`).rejects.toMatchObject({ constraint: "alone_check" });
      }
      for (const at of ["1970-01-01 00:00:00+00", `${isExpiry ? 9998 : 9999}-12-31 23:59:59.999+00`]) await insert(at);
      await t.sql.query("drop table alone");
    }
  });

  it("takes a clean result, and no other step of a sweep, from a transaction with another isolation level", async () => {
    const order = await prepare("levels");
    await order.ready();
    const seq = await order.begin("second");
    const write = (statement: SQL) => t.database.withTransaction((tx) => tx.execute(statement), { isolation: "repeatable read" });
    await expectRefused(write(order.result(seq, 1)), "read_committed_required");
    await write(order.result(seq));
    await order.app(order.deleted);
    // For a copy, this is checked at the commit only.
    await expectRefused(write(order.copy("levels-a")), "read_committed_required");
  });

  it("refuses an incident with leftovers beside a verification time, also when a correction is open", async () => {
    const order = await prepare("open");
    await order.ready();
    await order.sweep("second");
    await order.store.declareExternalCopies({ orderId: "open", copies: [{ copyId: "open-a", kind: "ai_vendor" }] });
    expect(await order.store.getReceipt("open")).toMatchObject({ status: "PROVISIONAL", internalPrefixEmptyVerifiedAt: expect.any(String) });
    await expectRefused(order.app(order.incident()), "receipt_finding");
    await order.app(order.incident({ leftovers: 0, copyIds: "{open-a}" }));
  });

  it("refuses an incident that contradicts no FINAL revision, or names no copy", async () => {
    const order = await prepare("names");
    await order.ready();
    await order.sweep("second");
    await expectRefused(order.app(order.incident({ status: "PROVISIONAL" })), "incident_final");
    for (const copyIds of ["{}", "{null}", "{names-a,null}", '{""}', '{names-a,""}']) {
      await expectRefused(order.app(order.incident({ leftovers: 0, copyIds })), "deletion_incidents_finding_check");
    }
    // Nor one that names a revision of the same statement which is not FINAL. The incident is written first.
    await order.store.declareExternalCopies({ orderId: "names", copies: [{ copyId: "names-a", kind: "ai_vendor" }] });
    const at = order.now();
    const together = sql`with revised as (
        insert into deletion_receipt_revisions (order_id, revision, receipt_id, order_generation, status, internal_prefix_empty_verified_at,
          horizon_satisfied, ai_vendor, downloaded_print_composite, print_vendor, issued_at, corrects_revision, correction_opened_at)
        select order_id, 4, receipt_id, 2, 'PROVISIONAL', null, true, 'outstanding', 'not_applicable', 'not_applicable', ${at}, 2, ${at}
        from deletion_receipt_revisions where order_id = 'names' and revision = 3)
      insert into deletion_incidents (order_id, contradicts_revision, detected_at, external_copy_ids, leftovers) values ('names', 4, ${at}, '{x}', 0)`;
    await expectRefused(order.app(together), "incident_final");
  });

  it("starts a deletion only in a transaction that sees every grant that others committed", async () => {
    const order = await prepare("isolated");
    const start = sql`update order_fences set deletion_state = 'DELETING', order_generation = 2, deletion_started_at = ${order.now()}, horizon_expires_at = ${order.now()} where order_id = 'isolated'`;
    const write = t.database.withTransaction(async (tx) => {
      expect((await tx.execute(sql`select from staging_grants where order_id = 'isolated'`)).rows).toEqual([]);
      expect(await order.store.authorizeStagingGrant({ orderId: "isolated", limits: DEFAULT_DELETION_HORIZON_LIMITS })).toMatchObject({ ok: true });
      await tx.execute(start);
    }, { isolation: "repeatable read" });
    await expectRefused(write, "read_committed_required");
    expect(await order.store.getOrder("isolated")).toMatchObject({ deletionState: "ACTIVE" });
  });

  it("outdates a sweep that another transaction begins while the finding waits for it", async () => {
    const order = await prepare("waits");
    await order.ready();
    const another = new PlaneCDatabase({ ...t.connection(), options: "-c role=rapt_app" }, { max: 1 });
    try {
      const finding = await t.database.withTransaction(async (tx) => {
        await order.insertSweep("second", order.now(), tx);
        const written = another.withTransaction((other) => other.execute(order.result(LATE, 1)));
        await vi.waitFor(async () => {
          const waiting = "select from pg_stat_activity where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0";
          expect((await t.sql.query(waiting)).rows).toHaveLength(1);
        }, { timeout: 4_000, interval: 5 });
        return { written };
      });
      await finding.written;
    } finally {
      await another.close(1_000);
    }
    expect((await order.app(sql`select outdated_up_to_seq as seq from order_fences where order_id = 'waits'`)).rows).toEqual([{ seq: 3 }]);
    await order.app(order.result(3));
    await expectRefused(order.app(order.deleted), "fence_deleted");
  });

  it("takes no finding from a transaction that cannot see what others committed", async () => {
    const order = await prepare("stale");
    await order.ready();
    const later = await order.begin("second");
    await order.sweep("second");
    // Every sweep that this transaction could see is outdated already, so it would have nothing to write.
    await order.store.recordSweep({ orderId: "stale", seq: LATE, leftovers: 1 });
    for (const finding of [order.incident(), order.result(later, 1)]) {
      // Refused where it is written, and not only at the commit.
      const write = t.database.withTransaction(async (tx) => {
        await expectRefused(tx.execute(finding), "read_committed_required");
        throw new Error("refused at once");
      }, { isolation: "repeatable read" });
      await expect(write).rejects.toThrow("refused at once");
    }
  });

  it("refuses a time that is not now, for every step that a proof depends on", async () => {
    const order = await prepare("times", ["times-a"]);
    const { clock } = order;
    const wrong = () => [clock.nowMs() + 1, clock.nowMs() + 86_400_000, clock.nowMs() - 60_001].map((ms) => new Date(ms));
    for (const at of wrong()) {
      const start = sql`update order_fences set deletion_state = 'DELETING', order_generation = 2, deletion_started_at = ${at}, horizon_expires_at = ${at} where order_id = 'times'`;
      await expectRefused(order.app(start), "deletion_time");
    }
    await order.ready();
    for (const at of wrong()) await expectRefused(order.insertSweep("second", at), "deletion_time");
    // A minute is still taken, and a millisecond more is not.
    await order.insertSweep("first", new Date(clock.nowMs() - 60_000));
    const seq = await order.begin("second");
    for (const at of wrong()) await expectRefused(order.app(order.result(seq, 0, at)), "deletion_time");
    for (const at of wrong()) {
      await expectRefused(order.app(sql`update external_copies set confirmed_at = ${at}, confirmed_by = 'v', evidence_ref = 'e' where copy_id = 'times-a'`), "deletion_time");
      const confirmed = sql`insert into external_copies values ('times-b', 'times', 'ai_vendor', ${at}, ${at}, 'v', 'e')`;
      await expectRefused(order.app(confirmed), "deletion_time");
      const issuedAt = at.toISOString();
      if (at.getTime() > clock.nowMs()) await expectRefused(order.revise({ issuedAt }), "deletion_time");
    }
    await order.confirm("times-a");
    expect(await order.store.recordSweep({ orderId: "times", seq, leftovers: 0 })).toMatchObject({ receipt: { status: "FINAL" } });
    for (const at of wrong()) await expectRefused(order.app(order.incident({ at })), "deletion_time");
  });

  it("refuses FINAL that is finalized in the future", async () => {
    const order = await prepare("ahead", ["ahead-a"]);
    await order.ready();
    await order.sweep("second");
    await order.confirm("ahead-a");
    await order.app(order.result(await order.begin("second")));
    await expectRefused(order.revise({ ...order.final(), finalizedAt: new Date(order.clock.nowMs() + 1).toISOString() }), "deletion_time");
    await order.revise(order.final());
  });

  it("refuses FINAL when a copy was confirmed after the clean result, also in the same millisecond or with an earlier time", async () => {
    for (const ms of [0, -1]) {
      const orderId = `after${ms}`;
      const order = await prepare(orderId, [`${orderId}-a`, `${orderId}-b`]);
      await order.ready();
      await order.confirm(`${orderId}-a`);
      const early = await order.begin("second");
      const receipt = await order.sweep("second");
      const verifiedAt = new Date(receipt.internalPrefixEmptyVerifiedAt!);
      await order.clock.advance(ms);
      await order.confirm(`${orderId}-b`);
      await order.clock.advance(-ms);
      await expectRefused(order.revise(order.final(verifiedAt)), "receipt_proof");
      // A ticket that is older than the confirmation proves it, once its result comes after the confirmation.
      await order.app(order.result(early));
      await order.revise(order.final());
    }
  });

  it("refuses a verification time before a confirmation, also when that confirmation was counted", async () => {
    const order = await prepare("ahead-of", ["ahead-of-a", "ahead-of-b"]);
    await order.ready();
    const confirm = (copyId: string) =>
      order.app(sql`update external_copies set confirmed_at = ${order.now()}, confirmed_by = 'v', evidence_ref = 'e' where copy_id = ${copyId}`);
    await order.clock.advance(5);
    await confirm("ahead-of-a");
    await order.clock.advance(-4);
    await confirm("ahead-of-b");
    const prove = async () => order.app(order.result(await order.begin("second")));
    await prove();
    await order.app(order.deleted);
    const claims = () => [order.final(), { horizonSatisfied: true, internalPrefixEmptyVerifiedAt: order.now().toISOString() }];
    for (const claim of claims()) await expectRefused(order.revise(claim), "receipt_proof");
    await order.clock.advance(4);
    await prove();
    for (const claim of claims().reverse()) await order.revise(claim);
  });

  it("dates the start of a deletion with its own clock, and moves the horizon with it", async () => {
    const order = await prepare("set-back");
    const stated = order.clock.nowMs() - 60_000;
    await order.app(sql`update order_fences set deletion_state = 'DELETING', order_generation = 2, deletion_started_at = ${new Date(stated)},
      horizon_expires_at = ${new Date(stated + HORIZON_MS)} where order_id = 'set-back'`);
    const nowMs = order.clock.nowMs();
    expect(await order.store.getOrder("set-back")).toMatchObject({ deletionStartedAtMs: nowMs, horizonExpiresAtMs: nowMs + HORIZON_MS });
  });

  it("reads the clock once to date the start of a deletion", async () => {
    const order = await prepare("one-read");
    const stated = order.now();
    await t.sql.query("begin");
    try {
      // Each read is 1 ms earlier than the one before.
      await t.sql.query("create temporary sequence reads");
      await t.sql.query(`create or replace function rapt_deletion_clock() returns timestamptz language sql volatile
        set search_path = pg_catalog, pg_temp
        as $$ select now - nextval('pg_temp.reads') * interval '1 ms' + interval '1 ms' from public.test_clock $$`);
      const { rows } = await t.sql.query(
        `update order_fences set deletion_state = 'DELETING', order_generation = 2, deletion_started_at = $1, horizon_expires_at = $1
          where order_id = 'one-read' returning deletion_started_at, horizon_expires_at`,
        [stated],
      );
      expect(rows).toEqual([{ deletion_started_at: stated, horizon_expires_at: stated }]);
    } finally {
      await t.sql.query("rollback");
    }
  });

  it("refuses a clean result that was recorded before the horizon", async () => {
    const order = await prepare("early");
    await order.ready();
    const seq = await order.begin("second");
    await order.clock.advance(-1);
    await order.app(order.result(seq));
    await expectRefused(order.app(order.deleted), "fence_deleted");
    await order.clock.advance(1);
    expect(await order.sweep("second")).toMatchObject({ status: "FINAL" });
  });

  it("refuses FINAL that was verified before the last revision was issued", async () => {
    const order = await prepare("issued", ["issued-a"]);
    await order.ready();
    await order.sweep("second");
    await order.clock.advance(10);
    await order.confirm("issued-a");
    const { issuedAt } = (await order.store.getReceipt("issued"))!;
    expect(issuedAt).toBe(order.now().toISOString());
    await order.clock.advance(-1);
    await order.app(order.result(await order.begin("second")));
    await expectRefused(order.revise({ ...order.final(), issuedAt, finalizedAt: issuedAt }), "receipt_proof");
    await order.clock.advance(1);
    await order.app(order.result(await order.begin("second")));
    await order.revise(order.final());
  });

  it("refuses FINAL at a verification time that an earlier revision has, when another one was issued since", async () => {
    const order = await prepare("repeats");
    await order.ready();
    await order.app(order.result(await order.begin("second")));
    await order.app(order.deleted);
    const verified = order.now();
    await order.revise({ horizonSatisfied: true, internalPrefixEmptyVerifiedAt: verified.toISOString() });
    await order.clock.advance(5);
    await order.revise({});
    await expectRefused(order.revise(order.final(verified)), "receipt_proof");
    await order.app(order.result(await order.begin("second")));
    await order.revise(order.final());
  });

  it("refuses a corrected FINAL that was verified before the correction was opened", async () => {
    const order = await prepare("opened", ["opened-a"]);
    await order.ready();
    await order.confirm("opened-a");
    await order.sweep("second");
    await order.clock.advance(20);
    await order.store.declareExternalCopies({ orderId: "opened", copies: [{ copyId: "opened-b", kind: "ai_vendor" }] });
    await order.clock.advance(-10);
    await order.confirm("opened-b");
    await order.app(order.result(await order.begin("second")));
    const opened = (await order.store.getReceipt("opened"))!;
    const at = { issuedAt: opened.issuedAt, finalizedAt: opened.issuedAt };
    await expectRefused(order.revise({ ...order.final(), ...at }), "receipt_proof");
    await order.clock.advance(10);
    expect(await order.sweep("second")).toMatchObject({ status: "FINAL", correctsRevision: opened.correctsRevision });
  });

  it("lets a second sweep begin only when every step before it is recorded and the horizon has passed", async () => {
    const order = await prepare("steps");
    const refused = () => expectRefused(order.insertSweep("second"), "sweep_second");
    await order.start();
    await order.clock.advance(HORIZON_MS);
    const steps = [
      () => order.store.recordDurableDeleteOrder("steps", 2),
      () => order.store.markDurableDeleteRecorded("steps"),
      () => order.sweep("first"),
      () => order.store.closeExternalCopies({ orderId: "steps", copies: [] }),
    ];
    for (const step of steps) {
      await refused();
      await step();
    }
    await order.clock.advance(-1);
    await refused();
    await order.clock.advance(1);
    await order.insertSweep("second");
  });

  it("refuses the proof of a deletion whose horizon does not wait for every grant", async () => {
    const orderId = "short";
    const order = await prepare(orderId);
    // The first grant decides, although the second one was given later.
    for (const maxJobRuntimeSeconds of [2, 1]) {
      const limits = { maxTokenLifeSeconds: 5, maxJobRuntimeSeconds, maxUploadTransferSeconds: 3, clockSkewSeconds: 0, transactionDelaySeconds: 1 };
      await order.store.authorizeStagingGrant({ orderId, limits });
    }
    const settledMs = order.clock.nowMs() + 11_000;
    const startUntil = (horizon: Date) => async () => {
      await order.app(sql`update order_fences set deletion_state = 'DELETING', order_generation = 2, deletion_started_at = ${order.now()}, horizon_expires_at = ${horizon} where order_id = ${orderId}`);
      const receipt = firstReceiptRevision((await order.store.getOrder(orderId))!, [], order.clock.nowMs());
      await t.database.db.insert(deletionReceiptRevisions).values(receiptRow(receipt));
    };
    await order.ready(startUntil(new Date(settledMs - 1)));
    await order.clock.advance(11_000);
    await order.app(order.result(await order.begin("second")));
    await expectRefused(order.app(order.deleted), "fence_deleted");
    // A repeated start by the store puts the horizon right.
    expect(await order.start()).toMatchObject({ horizonExpiresAtMs: settledMs });
    expect(await order.sweep("second")).toMatchObject({ status: "FINAL" });
  });
});
