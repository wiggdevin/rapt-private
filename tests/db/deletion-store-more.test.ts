import { afterAll, beforeAll, expect, it } from "vitest";
import { PlaneCDatabase } from "../../src/db/client.js";
import { PostgresDeletionStore, type AppendDeleteOrder } from "../../src/db/deletion-store.js";
import type { DurableDeletionStore, ExternalCopyKind } from "../../src/deletion/ports.js";
import { openHarness, TestLedger, type Harness } from "./deletion-fixture.js";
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
