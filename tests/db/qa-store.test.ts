import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { safeDbError } from "../../src/db/errors.js";
import { PostgresExceptionQueue, PostgresQaDecisionStore, PostgresQaOrderState } from "../../src/db/qa-store.js";
import { QA_REASON_CODES, QA_REASONS } from "../../src/qa/reasons.js";
import type { QaDecisionRecord } from "../../src/qa/types.js";
import { composite, good, setup } from "../qa/gate.js";
import { sha256 } from "../qa/images.js";
import { QUEUE_START, queueTests, waiting } from "../qa/queue-cases.js";
import { decisionFor } from "../qa/records.js";
import { startDeletion } from "./fixtures.js";
import { describeWithDatabase, expectRefused, twoConnections } from "./support.js";

describeWithDatabase("quality check on Postgres", (t) => {
  const q = (text: string, values: unknown[] = []) => t.sql.query(text, values);
  const count = async (table: string) => (await q(`select count(*)::int as n from ${table}`)).rows[0].n as number;
  const setClock = (ms: number) => q("update test_clock set at = to_timestamp($1::double precision / 1000)", [ms]);
  const advance = (ms: number) => q("update test_clock set at = at + $1::double precision * interval '1 millisecond'", [ms]);
  const decisions = () => new PostgresQaDecisionStore(t.database);
  const queue = () => new PostgresExceptionQueue(t.database, { claimLeaseMs: 60_000 });
  const enqueue = async (decision: QaDecisionRecord) => queue().enqueue(await decisions().insertIfAbsent(decision));
  /** Queued and claimed by rev-1 until a minute from now. */
  const claimed = async (n = 1, over: Partial<QaDecisionRecord> = {}) => queue().claim((await enqueue(waiting(n, over))).exceptionId, "rev-1");

  const oneWaits = () => expect.poll(async () =>
    (await q("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rows[0].n).toBe(1);

  const clockIs = (expression: string) => q(`create or replace function rapt_qa_clock() returns timestamptz language sql volatile
    set search_path = pg_catalog, pg_temp as $$ select ${expression} from public.test_clock $$`);

  beforeAll(async () => {
    await q("create table test_clock (at timestamptz not null)");
    await q("insert into test_clock values (now())");
    await q("grant select on test_clock to rapt_app");
    await clockIs("at");
  });
  beforeEach(async () => {
    await setClock(QUEUE_START);
    await q("delete from qa_decisions");
    // Fences are never removed, except by the owner of the server.
    await q("set session_replication_role = replica; delete from order_fences; set session_replication_role = origin");
    await q("insert into order_fences (order_id) select 'ord-' || n from generate_series(0, 9) n");
  });

  describe("PostgresExceptionQueue", () => {
    queueTests(() => ({ queue: queue(), enqueue, advance }));

    it("queues only a decision that is stored, and looks at the stored outcome", async () => {
      await expect(queue().enqueue(waiting(1))).rejects.toMatchObject({ code: "not_found" });
      const stored = await decisions().insertIfAbsent(waiting(1, { outcome: "auto_approve", reasonCodes: [] }));
      await expect(queue().enqueue({ ...stored, outcome: "exception" })).rejects.toMatchObject({ code: "not_an_exception" });
      expect(await count("qa_exceptions")).toBe(0);
    });

    it("queues once when two processes try at the same time", async () => {
      const decision = await decisions().insertIfAbsent(waiting(1));
      const rows = await Promise.all([1, 2, 3, 4].map(() => queue().enqueue(decision)));
      expect(new Set(rows.map((r) => r.exceptionId))).toEqual(new Set(["qax_qad_1"]));
      expect(await queue().history("qax_qad_1")).toHaveLength(1);
    });

    it("starts from the beginning after a row that is gone", async () => {
      await enqueue(waiting(1));
      expect(await queue().list({ after: "qax_gone", limit: 1.5 })).toHaveLength(1);
    });

    it("refuses a lease that is no time at all, or longer than a day", () => {
      for (const claimLeaseMs of [0, -1, 1.5, NaN, 86_400_001]) expect(() => new PostgresExceptionQueue(t.database, { claimLeaseMs })).toThrow("Invalid claim lease");
    });

    it("gives the longest lease in full, also while the clock moves", async () => {
      const { exceptionId } = await enqueue(waiting(1));
      await q("create sequence test_ticks; grant usage on sequence test_ticks to rapt_app");
      await clockIs("at + nextval('public.test_ticks') * interval '1 millisecond'");
      try {
        const { claimedAt, claimExpiresAt } = await new PostgresExceptionQueue(t.database, { claimLeaseMs: 86_400_000 }).claim(exceptionId, "rev-1");
        expect(Date.parse(claimExpiresAt!) - Date.parse(claimedAt!)).toBe(86_400_000);
      } finally {
        await clockIs("at");
      }
    });

    it("gives a day of 24 hours when the clocks change", async () => {
      await enqueue(waiting(1));
      await setClock(Date.parse("2027-03-14T04:00:00Z"));
      await q("set timezone = 'America/Los_Angeles'");
      try {
        await q("update qa_exceptions set status = 'claimed', claimed_by = 'rev-0', claimed_at = '2001-01-01', claim_expires_at = '2001-01-02'");
      } finally {
        await q("reset timezone");
      }
      const [row] = await queue().list();
      expect(Date.parse(row!.claimExpiresAt!) - Date.parse(row!.claimedAt!)).toBe(86_400_000);
    });

    it("does not report a claim or a decision that changed nothing", async () => {
      // Holds the UPDATE right after it has found no row, while the row is queued and committed.
      await q(`create function test_hold() returns trigger language plpgsql as $$ begin perform pg_advisory_xact_lock_shared(7618); return null; end $$`);
      await q("create trigger test_hold after update on qa_exceptions for each statement execute function test_hold()");
      try {
        for (const [n, change] of [[1, () => queue().claim("qax_qad_1", "rev-1")], [2, () => queue().resolve("qax_qad_2", "rev-1", "approve")]] as const) {
          await q("select pg_advisory_lock(7618)");
          const answer = change().then((row) => row.status, (error) => error.code);
          await oneWaits();
          await enqueue(waiting(n));
          await q("select pg_advisory_unlock(7618)");
          expect(await answer).toBe("not_found");
        }
      } finally {
        await q("drop function test_hold() cascade");
      }
    });

    it("finds nothing to queue when the order is deleted at that moment", async () => {
      const decision = await decisions().insertIfAbsent(waiting(1));
      await twoConnections(t, async (deleter) => {
        await startDeletion(deleter, "ord-1");
        const answer = queue().enqueue(decision).then((row) => row.status, (error) => error.code);
        await oneWaits();
        await deleter.query("commit");
        expect(await answer).toBe("not_found");
      });
    });

    it("keeps one decision when two reviewers resolve after a claim ran out", async () => {
      const { exceptionId } = await claimed();
      await advance(60_000);
      await queue().claim(exceptionId, "rev-2");
      await expect(queue().resolve(exceptionId, "rev-1", "approve")).rejects.toMatchObject({ code: "not_claimed_by_reviewer" });
      expect(await queue().resolve(exceptionId, "rev-2", "reject")).toMatchObject({ resolution: "reject", resolvedBy: "rev-2" });
    });
  });

  describe("PostgresQaDecisionStore", () => {
    it("gives back exactly what was stored", async () => {
      const record = decisionFor(1, (m) => {
        m.pixels!.dominantColorFraction = 0.1 + 0.2;
        m.pixels!.transparentFraction = 1e-7;
      });
      const before = structuredClone(record);
      expect(await decisions().find(record)).toBeNull();
      expect(await decisions().insertIfAbsent(record)).toEqual(before);
      expect(await decisions().find(record)).toEqual(before);
      expect(record).toEqual(before);
      expect(await decisions().find({ ...record, orderGeneration: 2 })).toBeNull();
      expect(await decisions().find({ ...record, assetSha256: "b".repeat(64) })).toBeNull();
    });

    it("returns the first row to every later and simultaneous insert", async () => {
      const tries = Array.from({ length: 5 }, (_, i) => ({ ...decisionFor(1), inputFingerprint: `${i}` }));
      const stored = await Promise.all(tries.map((record) => decisions().insertIfAbsent(record)));
      expect(new Set(stored.map((r) => r.inputFingerprint)).size).toBe(1);
      expect(await decisions().insertIfAbsent({ ...decisionFor(1), inputFingerprint: "abc" })).toEqual(stored[0]);
      expect(await count("qa_decisions")).toBe(1);
    });

    it("refuses an id that belongs to another file", async () => {
      await decisions().insertIfAbsent(waiting(1));
      await expect(decisions().insertIfAbsent(waiting(2, { decisionId: "qad_1" }))).rejects.toThrow("belongs to another file");
    });

    it("writes nothing for an order that is unknown or being deleted", async () => {
      await expectRefused(decisions().insertIfAbsent(waiting(77)), "order_not_active");
      await startDeletion(t.sql, "ord-1");
      await expectRefused(decisions().insertIfAbsent(waiting(1)), "order_not_active");
      expect(await count("qa_decisions")).toBe(0);
    });

    it("does not start once the signal is aborted", async () => {
      const signal = AbortSignal.abort(new Error("too late"));
      const record = waiting(1);
      await expect(decisions().insertIfAbsent(record, { signal })).rejects.toThrow("too late");
      await expect(decisions().find(record, { signal })).rejects.toThrow("too late");
      await expect(new PostgresQaOrderState(t.database).read("ord-1", { signal })).rejects.toThrow("too late");
      await decisions().insertIfAbsent(record);
      await expect(queue().enqueue(record, { signal })).rejects.toThrow("too late");
      await expect(queue().findByDecision(record.decisionId, { signal })).rejects.toThrow("too late");
      expect(await count("qa_exceptions")).toBe(0);
    });
  });

  it("writes nothing when the signal is aborted at any statement or before the commit", async () => {
    const abortedAt = (nth: number) => ({ throwIfAborted: () => { if (--nth === 0) throw new Error("too late"); } }) as AbortSignal;
    for (const [table, checks, write] of [
      ["qa_decisions", 5, (signal: AbortSignal) => decisions().insertIfAbsent(waiting(1), { signal })],
      ["qa_exceptions", 6, (signal: AbortSignal) => queue().enqueue(waiting(1), { signal })],
    ] as const) {
      for (let nth = 1; nth <= checks; nth++) {
        await expect(write(abortedAt(nth))).rejects.toThrow("too late");
        expect(await count(table)).toBe(0);
      }
      await write(abortedAt(checks + 1));
      expect(await count(table)).toBe(1);
    }
  });

  it("reads the state and generation of an order from its fence", async () => {
    const state = new PostgresQaOrderState(t.database);
    expect(await state.read("ord-1")).toEqual({ state: "ACTIVE", generation: 1 });
    await startDeletion(t.sql, "ord-1");
    expect(await state.read("ord-1")).toEqual({ state: "DELETING", generation: 2 });
    expect(await state.read("ord-77")).toBeNull();
  });

  describe("deletion of an order", () => {
    it("takes its decisions, its queue and its history along, and nothing of other orders", async () => {
      const { exceptionId } = await claimed(1);
      await queue().resolve(exceptionId, "rev-1", "approve");
      await claimed(2);
      await twoConnections(t, async (app) => {
        await startDeletion(app, "ord-1");
        await app.query("commit");
      });
      expect((await q("select order_id from qa_decisions")).rows).toEqual([{ order_id: "ord-2" }]);
      expect((await q("select distinct exception_id from qa_review_events")).rows).toEqual([{ exception_id: "qax_qad_2" }]);
      expect(await count("qa_exceptions")).toBe(1);
      await expect(queue().claim(exceptionId, "rev-1")).rejects.toMatchObject({ code: "not_found" });
    });

    it("waits for a decision that is being stored, and then deletes it", async () => {
      await twoConnections(t, async (writer, deleter, waits) => {
        await writer.query(`insert into qa_decisions select (jsonb_populate_record(null::qa_decisions, $1)).*`, [JSON.stringify(await rowOf(waiting(1)))]);
        const deletion = startDeletion(deleter, "ord-1");
        await waits(deleter);
        await writer.query("commit");
        await deletion;
        await deleter.query("commit");
      });
      expect(await count("qa_decisions")).toBe(0);
    });

    it("waits for a claim that is under way, and then deletes it", async () => {
      await enqueue(waiting(1));
      await twoConnections(t, async (reviewer, deleter, waits) => {
        await reviewer.query("update qa_exceptions set status = 'claimed', claimed_by = 'rev-1', claimed_at = now(), claim_expires_at = now() + interval '1 minute'");
        const deletion = startDeletion(deleter, "ord-1");
        await waits(deleter);
        await reviewer.query("commit");
        await deletion;
        await deleter.query("commit");
      });
      expect(await count("qa_review_events")).toBe(0);
    });
  });

  /** The row as Postgres stores it, for raw inserts. */
  const rowOf = async (record: QaDecisionRecord) => {
    await decisions().insertIfAbsent(record);
    const { rows: [row] } = await q("delete from qa_decisions where decision_id = $1 returning to_jsonb(qa_decisions) as r", [record.decisionId]);
    return row.r as unknown;
  };

  describe("what the application cannot write, even without the store", () => {
    const app = async (text: string, values: unknown[] = []) => {
      await q("set role rapt_app");
      try {
        return await q(text, values);
      } finally {
        await q("reset role");
      }
    };
    const denied = (text: string) => expect(app(text).catch((error) => safeDbError(error).sqlState), text).resolves.toBe("42501");

    it("has no right to change a decision or to write history", async () => {
      await claimed();
      await denied("update qa_decisions set outcome = 'auto_approve'");
      await denied("delete from qa_decisions");
      await denied("delete from qa_exceptions");
      await denied("update qa_exceptions set created_at = now()");
      await denied("insert into qa_review_events (exception_id, sequence, kind, at) values ('qax_qad_1', 9, 'resolved', now())");
      await denied("update qa_review_events set reviewer_id = 'rev-9'");
      await denied("delete from qa_review_events");
      await denied("select rapt_qa_forget_order()");
    });

    it("cannot start an exception as decided, or reopen one", async () => {
      await decisions().insertIfAbsent(waiting(1));
      await expectRefused(app(`insert into qa_exceptions (exception_id, decision_id, status, claimed_by, claimed_at, claim_expires_at, resolution, resolved_by, resolved_at)
        values ('qax_qad_1', 'qad_1', 'resolved', 'rev-1', now(), now() + interval '1 minute', 'approve', 'rev-1', now())`), "qa_exceptions_start_open");
      await claimed();
      await expectRefused(app("update qa_exceptions set status = 'open', claimed_by = null, claimed_at = null, claim_expires_at = null"), "qa_exceptions_no_reopen");
    });

    it("cannot decide without a live claim of its own", async () => {
      const decide = (who: string, more = "") =>
        app(`update qa_exceptions set status = 'resolved', resolution = 'approve', resolved_by = '${who}', resolved_at = now()${more}`);
      await enqueue(waiting(1));
      await expectRefused(decide("rev-1", ", claimed_by = 'rev-1', claimed_at = now(), claim_expires_at = now() + interval '1 minute'"), "qa_exceptions_not_claimed");
      await claimed();
      await expectRefused(decide("rev-2"), "qa_exceptions_not_claimed");
      await expectRefused(decide("rev-2", ", claimed_by = 'rev-2'"), "qa_exceptions_not_claimed");
      await expectRefused(decide("rev-1", ", claim_expires_at = claim_expires_at + interval '1 minute'"), "qa_exceptions_not_claimed");
      await advance(60_000);
      await expectRefused(decide("rev-1"), "qa_exceptions_not_claimed");
    });

    it("cannot change what was decided", async () => {
      const { exceptionId } = await claimed();
      await queue().resolve(exceptionId, "rev-1", "reject");
      await expectRefused(app("update qa_exceptions set resolution = 'approve'"), "qa_exceptions_resolved");
      await expectRefused(app("update qa_exceptions set status = 'claimed', resolution = null, resolved_by = null, resolved_at = null"), "qa_exceptions_resolved");
    });

    it("cannot claim for longer than a day, and the times are the database's", async () => {
      await enqueue(waiting(1));
      const claim = (lease: string) => app(`update qa_exceptions set status = 'claimed', claimed_by = 'rev-1', claimed_at = '2001-01-01', claim_expires_at = '2001-01-01'::timestamptz + interval '${lease}'`);
      await expectRefused(claim("1 day 1 second"), "qa_exceptions_order_check");
      await expectRefused(claim("0 seconds"), "qa_exceptions_order_check");
      await claim("1 day");
      const [row] = await queue().list();
      expect(row).toMatchObject({ claimedAt: new Date(QUEUE_START).toISOString(), claimExpiresAt: new Date(QUEUE_START + 86_400_000).toISOString() });
    });
  });

  it("lets a person approve exactly the reasons that src/qa/reasons.ts allows", async () => {
    for (const code of QA_REASON_CODES) {
      const sha = sha256(Buffer.from(code));
      const { exceptionId } = await claimed(1, { decisionId: `qad_${code}`, assetSha256: sha, reasonCodes: ["image_blurry", code] });
      const answer = await queue().resolve(exceptionId, "rev-1", "approve").then((r) => r.status, (error) => error.code);
      expect([code, answer]).toEqual([code, QA_REASONS[code].humanMayApprove ? "resolved" : "approval_not_allowed"]);
    }
  });

  it("runs the whole gate: a person releases a card, and its deletion takes the release back", async () => {
    const exceptions = queue();
    const { service } = setup(good, { decisions: decisions(), exceptions, orderState: new PostgresQaOrderState(t.database), approvalPolicy: undefined });
    const key = { orderId: "ord-1", orderGeneration: 1, assetSha256: sha256(good), assetKind: "print_composite" as const };
    expect(await service.disposition(key)).toBe("not_evaluated");
    const first = await service.evaluate(composite(good));
    expect(first).toMatchObject({ outcome: "exception", reasonCodes: ["approval_not_qualified"], replayed: false });
    expect(await service.evaluate(composite(good))).toEqual({ ...first, replayed: true });
    expect(await service.disposition(key)).toBe("awaiting_review");

    const [waitingRow] = await exceptions.list();
    await exceptions.claim(waitingRow!.exceptionId, "rev-1");
    await exceptions.resolve(waitingRow!.exceptionId, "rev-1", "approve");
    expect(await service.disposition(key)).toBe("printable");

    await startDeletion(t.sql, "ord-1");
    expect(await service.disposition(key)).toBe("not_evaluated");
    await expect(service.evaluate(composite(good))).rejects.toMatchObject({ code: "order_not_current" });
    expect(await count("qa_decisions")).toBe(0);
  });
});
