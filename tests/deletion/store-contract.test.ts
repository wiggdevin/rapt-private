import { describe, expect, it } from "vitest";
import { InMemoryDurableDeletionStore, type DurableDeletionStore } from "../../src/deletion/fence.js";
import {
  DELETION_STORE_CONTRACT,
  describeDeletionStoreContract,
  runContractCheck,
  type StoreFactory,
} from "./store-contract.js";
import { ManualClock, overriding } from "./support.js";

const inMemory =
  (breakIt: (store: InMemoryDurableDeletionStore) => DurableDeletionStore = (store) => store): StoreFactory =>
  () => {
    const clock = new ManualClock();
    return {
      store: breakIt(new InMemoryDurableDeletionStore(clock.now)),
      nowMs: () => clock.ms,
      advance: (ms) => clock.advance(ms),
    };
  };

describeDeletionStoreContract("InMemoryDurableDeletionStore", inMemory());

/** Mistakes a database store is likely to make. Each must be caught by the named check. */
describe("the contract catches", () => {
  const cases: Array<[string, string, (store: InMemoryDurableDeletionStore) => DurableDeletionStore]> = [
    [
      "a confirmation that reads the receipt and writes it back whole",
      "records every one of several concurrent confirmations",
      (store) => {
        const receipts = new Map<string, NonNullable<Awaited<ReturnType<typeof store.getReceipt>>>>();
        const read = async (orderId: string) => receipts.get(orderId) ?? (await store.getReceipt(orderId));
        return overriding<DurableDeletionStore>(store, {
          getReceipt: read,
          async updateExternalCopy(orderId, copy, status) {
            const receipt = structuredClone((await read(orderId))!);
            await Promise.resolve();
            receipt.externalCopies[copy] = status;
            receipts.set(orderId, receipt);
            return receipt;
          },
        });
      },
    ],
    [
      "a print authorisation that checks first and marks later",
      "separates everything that races with a deletion into before and after",
      (store) =>
        overriding<DurableDeletionStore>(store, {
          async authorizeExternalCopy(request) {
            const order = await store.getOrder(request.orderId);
            if (order?.deletionState !== "ACTIVE") return { ok: false, reason: "order_state_DELETING" };
            await Promise.resolve();
            await store.authorizeExternalCopy(request);
            return { ok: true };
          },
        }),
    ],
    [
      "a sweep that is judged when it ends instead of when it began",
      "lets only a sweep that began at or after the horizon prove anything",
      (store) =>
        overriding<DurableDeletionStore>(store, {
          recordSweep: async (result) =>
            store.recordSweep({ ...result, seq: (await store.beginSweep(result.orderId)).seq }),
        }),
    ],
    [
      "a dirty sweep that is not stored",
      "takes back the proof after a dirty sweep, until a sweep that began later is clean",
      (store) =>
        overriding<DurableDeletionStore>(store, {
          recordSweep: async (result) =>
            result.leftovers > 0 ? (await store.getReceipt(result.orderId))! : store.recordSweep(result),
        }),
    ],
  ];

  it.each(cases)("%s", async (_, checkName, breakIt) => {
    const check = DELETION_STORE_CONTRACT.find(({ name }) => name === checkName)!;
    await runContractCheck(check, inMemory());
    await expect(runContractCheck(check, inMemory(breakIt))).rejects.toThrow();
  });
});
