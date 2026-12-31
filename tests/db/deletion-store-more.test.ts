import { afterAll, beforeAll, expect, it } from "vitest";
import { PostgresDeletionStore } from "../../src/db/deletion-store.js";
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
