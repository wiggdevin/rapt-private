import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { PlaneCDatabase } from "../../src/db/client.js";
import { PostgresDeletionStore, type AppendDeleteOrder } from "../../src/db/deletion-store.js";
import { DEFAULT_DELETION_HORIZON_LIMITS, MAX_DELETION_LIMITS_SUM_SECONDS, MAX_TIMESTAMP_MS } from "../../src/deletion/horizon.js";
import type { DurableDeletionStore, ExternalCopyKind } from "../../src/deletion/ports.js";
import { openHarness, PausePoints, TestLedger, type Harness } from "./deletion-fixture.js";
import { describeWithDatabase } from "./support.js";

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

  it("does not deadlock when two batches name the same ids in opposite orders", async () => {
    await harness.open();
    const databases = [1, 2].map(() => new PlaneCDatabase({ ...t.connection(), options: "-c role=rapt_app" }, { max: 1 }));
    // One try only. Otherwise the retry after a deadlock would hide it.
    const [one, two] = databases.map((database) =>
      new PostgresDeletionStore(
        Object.assign(Object.create(database) as PlaneCDatabase, {
          withTransaction: (work: Parameters<PlaneCDatabase["withTransaction"]>[0]) => database.withTransaction(work, { maxAttempts: 1 }),
        }),
        new TestLedger().append(),
      ),
    ) as [PostgresDeletionStore, PostgresDeletionStore];
    const holder = new pg.Client(t.connection());
    await holder.connect();
    try {
      for (const id of ["opposite-1", "opposite-2", "holder"]) await one.createActiveOrder(id);
      // Holds an id in the middle of each batch, so that both have started before either can end.
      await holder.query("begin");
      await holder.query("insert into external_copies (copy_id, order_id, kind, registered_at) select id, 'holder', 'ai_vendor', now() from unnest(array['mid-1', 'mid-2']) id");
      const outcomes = Promise.allSettled([
        one.declareExternalCopies({ orderId: "opposite-1", copies: ids(["z-both", "mid-1", "a-both"]) }),
        two.declareExternalCopies({ orderId: "opposite-2", copies: ids(["a-both", "mid-2", "z-both"]) }),
      ]);
      await vi.waitFor(async () => {
        const waiting = "select from pg_stat_activity where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0";
        expect((await t.sql.query(waiting)).rows).toHaveLength(2);
      }, { timeout: 4_000, interval: 5 });
      await holder.query("rollback");
      const settled = await outcomes;
      expect(settled.map((outcome) => (outcome.status === "rejected" ? (outcome.reason as Error).message : "added")).sort()).toEqual([
        "An external copy id is already used for another copy",
        "added",
      ]);
    } finally {
      await holder.end();
      await Promise.all(databases.map((database) => database.close(1_000)));
    }
  });

  it("reads and writes the right day on a connection with another date format", async () => {
    const { clock } = await harness.open();
    const startedAtMs = Date.UTC(2027, 1, 1, 12);
    await clock.advance(startedAtMs - clock.nowMs());
    const database = new PlaneCDatabase({ ...t.connection(), options: "-c role=rapt_app -c datestyle=SQL,DMY" }, { max: 1 });
    try {
      const store = new PostgresDeletionStore(database, new TestLedger().append());
      await store.createActiveOrder("february");
      const grant = await store.authorizeStagingGrant({ orderId: "february", limits: DEFAULT_DELETION_HORIZON_LIMITS });
      const started = await store.beginDeletion({ orderId: "february", horizonMs: 1_000 });
      expect(started.deletionStartedAtMs).toBe(startedAtMs);
      // On its own, outside a transaction of the store.
      expect(await store.getOrder("february")).toEqual(started);
      expect(await store.listStagingGrants("february")).toMatchObject([{ expiresAtMs: grant.ok && grant.expiresAtMs }]);
      const stored = "select from order_fences where order_id = 'february' and deletion_started_at = $1 and horizon_expires_at = $2";
      expect((await t.sql.query(stored, [new Date(startedAtMs), new Date(started.horizonExpiresAtMs!)])).rows).toHaveLength(1);
    } finally {
      await database.close(1_000);
    }
  });

  it("refuses a number where an order id belongs, in every method", async () => {
    const { store, lookups } = await harness.open();
    await store.createActiveOrder("12345");
    const orderId = 12345 as unknown as string;
    const before = await store.getOrder("12345");
    const calls = {
      getOrder: () => store.getOrder(orderId),
      createActiveOrder: () => store.createActiveOrder(orderId),
      authorizeStagingGrant: () => store.authorizeStagingGrant({ orderId, limits: DEFAULT_DELETION_HORIZON_LIMITS }),
      listStagingGrants: () => store.listStagingGrants(orderId),
      registerPromotion: () => store.registerPromotion({ orderId, generation: 1, promotionId: "p", finalKey: "orders/12345/a.png" }),
      releasePromotion: () => store.releasePromotion(orderId, "p"),
      listPromotions: () => store.listPromotions(orderId),
      authorizeExternalCopy: () => store.authorizeExternalCopy({ orderId, generation: 1, copyId: "n", kind: "ai_vendor" }),
      declareExternalCopies: () => store.declareExternalCopies({ orderId, copies: ids(["n"]) }),
      closeExternalCopies: () => store.closeExternalCopies({ orderId, copies: [] }),
      confirmExternalCopy: () => store.confirmExternalCopy({ orderId, copyId: "n", confirmedBy: "v", evidenceRef: "e" }),
      listExternalCopies: () => store.listExternalCopies(orderId),
      beginDeletion: () => store.beginDeletion({ orderId, horizonMs: 1 }),
      getReceipt: () => store.getReceipt(orderId),
      listReceiptRevisions: () => store.listReceiptRevisions(orderId),
      recordDurableDeleteOrder: () => store.recordDurableDeleteOrder(orderId, 2),
      markDurableDeleteRecorded: () => store.markDurableDeleteRecorded(orderId),
      beginSweep: () => store.beginSweep({ orderId, kind: "first" }),
      recordSweep: () => store.recordSweep({ orderId, seq: 1, leftovers: 0 }),
      listSweeps: () => store.listSweeps(orderId),
      listIncidents: () => store.listIncidents(orderId),
    };
    expect(Object.keys(calls).sort()).toEqual(
      Object.getOwnPropertyNames(PostgresDeletionStore.prototype).filter((name) => !["constructor", "step", "stepOnKnown"].includes(name)).sort(),
    );
    const lookupsBefore = lookups();
    for (const [name, call] of Object.entries(calls)) await expect(call(), name).rejects.toThrow("Invalid order id");
    // Neither the database nor the ledger was asked.
    expect(lookups()).toBe(lookupsBefore);
    expect(await store.getOrder("12345")).toEqual(before);
  });

  it("is watched at the ledger too, where a call that gets no further still counts as a lookup", async () => {
    const points = new PausePoints();
    await new TestLedger().append(points)("o1", 2);
    expect(points.lookups).toBe(1);
  });

  it("gives no grant that a deletion could not wait for, however late it is", async () => {
    const { store, clock } = await harness.open();
    const year = MAX_DELETION_LIMITS_SUM_SECONDS;
    const limits = { ...DEFAULT_DELETION_HORIZON_LIMITS, maxTokenLifeSeconds: 1, maxJobRuntimeSeconds: 0 };
    limits.maxJobRuntimeSeconds = year - Object.values(limits).reduce((sum, seconds) => sum + seconds, 0);
    // The link ends in the last millisecond of 9998. The other limits then take almost all of the last year there is.
    await clock.advance(MAX_TIMESTAMP_MS - (year + 1) * 1000 - clock.nowMs());
    for (const orderId of ["last", "too-late"]) await store.createActiveOrder(orderId);
    expect(await store.authorizeStagingGrant({ orderId: "last", limits })).toMatchObject({ ok: true });
    expect(await store.beginDeletion({ orderId: "last", horizonMs: 1 })).toMatchObject({ horizonExpiresAtMs: MAX_TIMESTAMP_MS - 1000 });

    await clock.advance(1);
    await expect(store.authorizeStagingGrant({ orderId: "too-late", limits })).rejects.toMatchObject({ constraint: "staging_grants_expires_check" });
    expect(await store.listStagingGrants("too-late")).toEqual([]);
    expect(await store.beginDeletion({ orderId: "too-late", horizonMs: 1 })).toMatchObject({ deletionState: "DELETING" });
  });

  it("starts a deletion near the end of 9999 if the stored start leaves room for every grant, and otherwise changes nothing", async () => {
    const { store, clock, overlap } = await harness.open();
    const year = MAX_DELETION_LIMITS_SUM_SECONDS;
    const limits = { ...DEFAULT_DELETION_HORIZON_LIMITS, maxTokenLifeSeconds: 1, maxJobRuntimeSeconds: 0 };
    limits.maxJobRuntimeSeconds = year - Object.values(limits).reduce((sum, seconds) => sum + seconds, 0);
    const grantedAtMs = MAX_TIMESTAMP_MS - (year + 1) * 1000;
    const seen = { fits: 0, late: 0 };
    for (const [name, back] of [["fits", -1_001], ["late", 0]] as const) {
      for (let point = 1, isReached = true; isReached; point++) {
        const orderId = `${name}-${point}`;
        await clock.advance(grantedAtMs - clock.nowMs());
        await store.createActiveOrder(orderId);
        await store.authorizeStagingGrant({ orderId, limits });
        await clock.advance(back);
        let failure: unknown;
        const start = () => store.beginDeletion({ orderId, horizonMs: 1 }).then(() => {}, (error: unknown) => void (failure = error));
        isReached = await overlap(start, () => clock.advance(1_001), point);
        const order = (await store.getOrder(orderId))!;
        if (failure === undefined) {
          expect(order).toMatchObject({ deletionState: "DELETING", horizonExpiresAtMs: MAX_TIMESTAMP_MS - 1000 });
          if (isReached && order.deletionStartedAtMs! > grantedAtMs + back) seen[name]++;
          continue;
        }
        expect(name).toBe("late");
        expect(String(failure)).toContain("The deadline is not a usable timestamp");
        expect(order).toMatchObject({ deletionState: "ACTIVE", orderGeneration: 1 });
        expect(order.deletionStartedAtMs).toBeUndefined();
        expect(await store.listReceiptRevisions(orderId)).toEqual([]);
        seen.late++;
      }
    }
    expect(Math.min(seen.fits, seen.late)).toBeGreaterThan(1);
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

  it("does not finish a receipt while the clock is behind a confirmation that no revision names", async () => {
    const { store, clock } = await harness.open();
    const orderId = "behind";
    await store.createActiveOrder(orderId);
    await store.declareExternalCopies({ orderId, copies: ids(["behind-1", "behind-2"]) });
    await store.beginDeletion({ orderId, horizonMs: 1_000 });
    await store.recordDurableDeleteOrder(orderId, 2);
    await store.markDurableDeleteRecorded(orderId);
    await store.closeExternalCopies({ orderId, copies: [] });
    const sweep = async (kind: "first" | "second") => {
      const begun = await store.beginSweep({ orderId, kind });
      return store.recordSweep({ orderId, seq: begun.ok ? begun.ticket.seq : 0, leftovers: 0 });
    };
    await sweep("first");
    await clock.advance(5_000);
    // One of two copies of a kind: the receipt still says "outstanding", so there is no new revision.
    await store.confirmExternalCopy({ orderId, copyId: "behind-1", confirmedBy: "v", evidenceRef: "e" });
    expect(await store.listReceiptRevisions(orderId)).toHaveLength(1);
    await clock.advance(-1_000);
    await store.confirmExternalCopy({ orderId, copyId: "behind-2", confirmedBy: "v", evidenceRef: "e" });
    expect(await sweep("second")).toEqual({ ok: false, reason: "clock_behind_receipt" });
    await clock.advance(1_000);
    expect(await sweep("second")).toMatchObject({ ok: true, receipt: { status: "FINAL" } });
  });

  it("takes the result of a sweep for an order with more copies than a call takes arguments", { timeout: 60_000 }, async () => {
    const { store, clock } = await harness.open();
    const orderId = "many";
    await store.createActiveOrder(orderId);
    const batches = Array.from({ length: 9 }, (_, batch) => ids(Array.from({ length: 16_000 }, (_, i) => `many-${batch}-${i}`)));
    for (const copies of batches) await store.declareExternalCopies({ orderId, copies });
    await store.beginDeletion({ orderId, horizonMs: 1_000 });
    await store.recordDurableDeleteOrder(orderId, 2);
    await store.markDurableDeleteRecorded(orderId);
    // Every copy again, and one of them many times: nothing of this is new.
    const known = [...batches.flat(), ...ids(Array.from({ length: 70_000 }, () => "many-0-0"))];
    expect((await store.closeExternalCopies({ orderId, copies: known })).copies).toHaveLength(9 * 16_000);
    const sweep = async (kind: "first" | "second") => {
      const begun = await store.beginSweep({ orderId, kind });
      return store.recordSweep({ orderId, seq: begun.ok ? begun.ticket.seq : 0, leftovers: 0 });
    };
    expect(await sweep("first")).toMatchObject({ ok: true });
    await clock.advance(5_000);
    await store.confirmExternalCopy({ orderId, copyId: "many-4-8000", confirmedBy: "v", evidenceRef: "e" });
    await clock.advance(-1_000);
    expect(await sweep("second")).toEqual({ ok: false, reason: "clock_behind_receipt" });
    await clock.advance(1_000);
    expect(await sweep("second")).toMatchObject({ ok: true, receipt: { status: "PROVISIONAL" } });
    expect(await store.getOrder(orderId)).toMatchObject({ deletionState: "DELETED" });
  });

  it("writes a first revision that is missing when the start of a deletion is repeated, and finishes the deletion", async () => {
    const { store, clock } = await harness.open();
    const orderId = "no-receipt";
    await store.createActiveOrder(orderId);
    await store.declareExternalCopies({ orderId, copies: ids(["no-receipt-1"]) });
    const startedAt = new Date(clock.nowMs());
    const start = "update order_fences set deletion_state = 'DELETING', order_generation = 2, deletion_started_at = $2, horizon_expires_at = $2 where order_id = $1";
    await t.sql.query(start, [orderId, startedAt]);
    expect(await store.getReceipt(orderId)).toBeNull();
    await clock.advance(500);
    for (let repeat = 0; repeat < 2; repeat++) {
      expect(await store.beginDeletion({ orderId, horizonMs: 1_000 })).toMatchObject({ orderGeneration: 2, horizonExpiresAtMs: startedAt.getTime() + 1_000 });
      expect(await store.listReceiptRevisions(orderId)).toMatchObject([
        { revision: 1, status: "PROVISIONAL", issuedAt: startedAt.toISOString(), externalCopies: { ai_vendor: "outstanding" } },
      ]);
    }
    await store.recordDurableDeleteOrder(orderId, 2);
    await store.markDurableDeleteRecorded(orderId);
    await store.closeExternalCopies({ orderId, copies: [] });
    await store.confirmExternalCopy({ orderId, copyId: "no-receipt-1", confirmedBy: "v", evidenceRef: "e" });
    await clock.advance(1_000);
    for (const kind of ["first", "second"] as const) {
      const begun = await store.beginSweep({ orderId, kind });
      expect(await store.recordSweep({ orderId, seq: begun.ok ? begun.ticket.seq : 0, leftovers: 0 })).toMatchObject({ ok: true });
    }
    expect(await store.getReceipt(orderId)).toMatchObject({ status: "FINAL" });
  });

  it("takes a confirmation that comes after the clean sweep, and finishes the receipt with the next one", async () => {
    const { store, clock } = await harness.open();
    const orderId = "late";
    await store.createActiveOrder(orderId);
    await store.declareExternalCopies({ orderId, copies: ids(["late-1"]) });
    await store.beginDeletion({ orderId, horizonMs: 1_000 });
    await store.recordDurableDeleteOrder(orderId, 2);
    await store.markDurableDeleteRecorded(orderId);
    await store.closeExternalCopies({ orderId, copies: [] });
    const sweep = async (kind: "first" | "second") => {
      const begun = await store.beginSweep({ orderId, kind });
      return store.recordSweep({ orderId, seq: begun.ok ? begun.ticket.seq : 0, leftovers: 0 });
    };
    await sweep("first");
    // The second time inside the correction that a copy found after FINAL has opened.
    for (const copyId of ["late-1", "late-2"]) {
      await store.declareExternalCopies({ orderId, copies: ids([copyId]) });
      await clock.advance(5_000);
      expect(await sweep("second")).toMatchObject({ ok: true, receipt: { status: "PROVISIONAL" } });
      await clock.advance(1_000);
      await store.confirmExternalCopy({ orderId, copyId, confirmedBy: "v", evidenceRef: "e" });
      expect(await store.getReceipt(orderId)).toMatchObject({ status: "PROVISIONAL", externalCopies: { ai_vendor: "confirmed" } });
      expect(await sweep("second")).toMatchObject({ ok: true, receipt: { status: "FINAL" } });
    }
    expect(await store.listIncidents(orderId)).toHaveLength(1);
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
    for (const generation of [0, 1.5, 2 ** 31, "2" as unknown as number]) {
      await expect(store.recordDurableDeleteOrder("led", generation)).rejects.toThrow("Invalid order generation");
    }
    expect(asked).toBe(0);

    const unusable = [{ ledgerSeq: 0, headHash: hash }, { ledgerSeq: -1, headHash: hash }, { ledgerSeq: "7", headHash: hash }, { ledgerSeq: 7 }, { ledgerSeq: 7, headHash: hash.slice(1) }, { ledgerSeq: 7, headHash: [hash] }];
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

    // One entry of the ledger is about one order.
    answer = { ledgerSeq: 7, headHash: hash };
    await expect(store.recordDurableDeleteOrder("led-2", 2)).rejects.toMatchObject({ constraint: "delete_orders_head_hash_key" });
  });

  it("refuses a sweep number that the column has no room for, before it looks for the sweep", async () => {
    const { store, lookups } = await harness.open();
    const before = lookups();
    for (const seq of [0, -1, 1.5, 2 ** 31, NaN]) {
      await expect(store.recordSweep({ orderId: "led", seq, leftovers: 0 })).rejects.toThrow("Invalid sweep number");
    }
    expect(lookups()).toBe(before);
    await expect(store.recordSweep({ orderId: "led", seq: 2 ** 31 - 1, leftovers: 0 })).rejects.toThrow("Unknown sweep");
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
