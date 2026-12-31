import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { PlaneCDatabase } from "../../src/db/client.js";
import { PostgresDeletionStore } from "../../src/db/deletion-store.js";
import { DEFAULT_DELETION_HORIZON_LIMITS, MAX_DELETION_LIMITS_SUM_SECONDS, MAX_TIMESTAMP_MS } from "../../src/deletion/horizon.js";
import type { DurableDeletionStore, ExternalCopyKind } from "../../src/deletion/ports.js";
import { openHarness, type Harness } from "./deletion-fixture.js";
import { describeWithDatabase } from "./support.js";

describeWithDatabase("the deletion store, beyond the kit", (t) => {
  let harness: Harness;
  beforeAll(async () => void (harness = await openHarness(t, ({ database }) => new PostgresDeletionStore(database) as unknown as DurableDeletionStore)));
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
      const store = new PostgresDeletionStore(database);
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
    const { store } = await harness.open();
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
    };
    expect(Object.keys(calls).sort()).toEqual(
      Object.getOwnPropertyNames(PostgresDeletionStore.prototype).filter((name) => !["constructor", "step", "stepOnKnown"].includes(name)).sort(),
    );
    for (const [name, call] of Object.entries(calls)) await expect(call(), name).rejects.toThrow("Invalid order id");
    expect(await store.getOrder("12345")).toEqual(before);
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
});
