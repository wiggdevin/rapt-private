/**
 * Reproduction of a lost vendor confirmation. Not meant to be merged as is: the
 * deletion fence rebuild takes it over.
 *
 * `confirmExternalDeletion` reads the receipt, waits for six bucket listings,
 * then saves the copy it read. When two vendors confirm at the same time, the
 * second save puts the first vendor back to "outstanding", and the receipt
 * stays PROVISIONAL although both have confirmed.
 */
import { describe, expect, it } from "vitest";
import { InMemoryDurableDeletionStore, InMemoryMediaBucket, RaceFreeDeletionFence } from "../../src/deletion/fence.js";

const ORDER = "ord-repro";

const BOTH_CONFIRMED = {
  status: "FINAL",
  externalCopies: { ai_vendor: "confirmed", downloaded_print_composite: "not_applicable", print_vendor: "confirmed" },
};

/** An order swept clean, holding a PROVISIONAL receipt that waits for two vendors. */
async function provisionalReceipt() {
  let clockMs = Date.UTC(2027, 1, 10);
  const now = () => new Date(clockMs);
  const store = new InMemoryDurableDeletionStore();
  const fence = new RaceFreeDeletionFence(new InMemoryMediaBucket(now), store, { now, maxGrantHorizonMs: 60_000 });
  await fence.registerActiveOrder(ORDER);
  await fence.initiateDeletion(ORDER);
  clockMs += 3_600_000; // well past any upload horizon
  const receipt = await fence.finalizeSweepAndIssueReceipt({
    orderId: ORDER,
    externalCopies: { ai_vendor: "outstanding", downloaded_print_composite: "not_applicable", print_vendor: "outstanding" },
  });
  expect(receipt.status).toBe("PROVISIONAL");
  return { fence, store };
}

describe("two vendor confirmations for one deletion receipt", () => {
  // The control: the same setup, one confirmation after the other. If this
  // fails, the expected failure below proves nothing.
  it("reach FINAL when they arrive one after the other", async () => {
    const { fence, store } = await provisionalReceipt();
    await fence.confirmExternalDeletion(ORDER, "ai_vendor");
    await fence.confirmExternalDeletion(ORDER, "print_vendor");
    expect(await store.getReceipt(ORDER)).toMatchObject(BOTH_CONFIRMED);
  });

  // Expected to fail until each confirmation is saved atomically. Once it is,
  // Vitest reports this test as failing: change `it.fails` to `it`.
  it.fails("reach FINAL when they arrive at the same time", async () => {
    const { fence, store } = await provisionalReceipt();
    await Promise.all([
      fence.confirmExternalDeletion(ORDER, "ai_vendor"),
      fence.confirmExternalDeletion(ORDER, "print_vendor"),
    ]);
    expect(await store.getReceipt(ORDER)).toMatchObject(BOTH_CONFIRMED);
  });
});
