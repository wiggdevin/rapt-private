import { beforeEach, describe, expect, it } from "vitest";
import { InMemoryDurableDeletionStore, InMemoryMediaBucket, RaceFreeDeletionFence } from "../../src/deletion/fence.js";
import { everyInterleaving } from "./scheduler.js";
import { allMedia, DAY, ManualClock } from "./support.js";

/**
 * Four failures that were found in the first version of the fence. This file uses only what that version already had,
 * so it can still be run against it.
 */
const ORDER = "ord-1";
const NO_COPIES = {
  ai_vendor: "not_applicable",
  downloaded_print_composite: "not_applicable",
  print_vendor: "not_applicable",
} as const;

describe("acceptance", () => {
  let clock: ManualClock;
  let bucket: InMemoryMediaBucket;
  let store: InMemoryDurableDeletionStore;

  beforeEach(() => {
    clock = new ManualClock();
    bucket = new InMemoryMediaBucket(clock.now);
    store = new InMemoryDurableDeletionStore(clock.now);
  });

  const statusAfterTrying = async (fence: RaceFreeDeletionFence) => {
    await fence.finalizeSweepAndIssueReceipt({ orderId: ORDER, externalCopies: NO_COPIES }).catch(() => {});
    return (await store.getReceipt(ORDER))?.status;
  };

  it("A. default configuration: no FINAL at 300 s while an accepted upload completes at 301 s", async () => {
    const fence = new RaceFreeDeletionFence(bucket, store, { now: clock.now } as object);
    await fence.registerActiveOrder(ORDER);
    const grant = await fence.issueSingleKeyStagingGrant(ORDER, 1);
    await fence.initiateDeletion(ORDER);

    // The last moment at which storage accepts the upload. From here on, only its end is open.
    clock.ms = grant.expiresAtMs - 1000;
    expect(clock.ms).toBeLessThan(300_000);
    clock.at(300);
    expect(await statusAfterTrying(fence)).not.toBe("FINAL");
    clock.at(301);
    await bucket.putObject(grant.key, "slow photo");

    clock.advance(DAY);
    expect(await statusAfterTrying(fence)).toBe("FINAL");
    expect(await allMedia(bucket)).toEqual([]);
  });

  it("B. 320 s horizon, 10 s transaction delay, grant at 9 s, transfer 128 s to 327 s: no FINAL at 320 s", async () => {
    let grantDuringCommit: Promise<{ key: string; expiresAtMs: number }> | undefined;
    // `patchOrder` committed DELETING in the first version, `beginDeletion` does now.
    const slowCommit = new Proxy(store, {
      get(target, property) {
        const method: unknown = Reflect.get(target, property);
        if (typeof method !== "function") return method;
        if ((property !== "patchOrder" && property !== "beginDeletion") || grantDuringCommit) return method.bind(target);
        return async (...args: unknown[]) => {
          clock.at(9);
          grantDuringCommit = fence.issueSingleKeyStagingGrant(ORDER, 1);
          await grantDuringCommit;
          clock.at(10);
          return method.apply(target, args);
        };
      },
    });
    const fence = new RaceFreeDeletionFence(bucket, slowCommit, {
      now: clock.now,
      maxGrantHorizonMs: 320_000,
      limits: {
        maxTokenLifeSeconds: 120,
        maxJobRuntimeSeconds: 0,
        maxUploadTransferSeconds: 200,
        transactionDelayAllowanceSeconds: 10,
      },
    } as object);
    await fence.registerActiveOrder(ORDER);
    await fence.initiateDeletion(ORDER);
    const grant = (await grantDuringCommit)!;

    clock.at(128);
    expect(clock.ms).toBeLessThan(grant.expiresAtMs);
    clock.at(320);
    expect(await statusAfterTrying(fence)).not.toBe("FINAL");
    clock.at(327);
    await bucket.putObject(grant.key, "slow photo");

    clock.advance(DAY);
    expect(await statusAfterTrying(fence)).toBe("FINAL");
    expect(await allMedia(bucket)).toEqual([]);
  });

  it("C. initiation sweeps the staging object and creates a PROVISIONAL receipt right away", async () => {
    const fence = new RaceFreeDeletionFence(bucket, store, { now: clock.now } as object);
    await fence.registerActiveOrder(ORDER);
    const grant = await fence.issueSingleKeyStagingGrant(ORDER, 1);
    await bucket.putObject(grant.key, "photo", grant.expiresAtMs);

    await fence.initiateDeletion(ORDER);
    expect.soft(await allMedia(bucket)).toEqual([]);
    expect.soft(await store.getReceipt(ORDER)).toMatchObject({ status: "PROVISIONAL", horizonSatisfied: false });
  });

  it("D. two vendor confirmations that arrive together are both recorded, in every order of their store calls", async () => {
    const runs = await everyInterleaving(async () => {
      clock = new ManualClock();
      bucket = new InMemoryMediaBucket(clock.now);
      store = new InMemoryDurableDeletionStore(clock.now);
      const setUp = new RaceFreeDeletionFence(bucket, store, { now: clock.now } as object);
      await setUp.registerActiveOrder(ORDER);
      await setUp.initiateDeletion(ORDER);
      clock.advance(DAY);
      await setUp.finalizeSweepAndIssueReceipt({
        orderId: ORDER,
        externalCopies: { ...NO_COPIES, ai_vendor: "outstanding", print_vendor: "outstanding" },
      });
      const confirm = (which: "ai_vendor" | "print_vendor") => (gate: <T extends object>(target: T) => T) =>
        new RaceFreeDeletionFence(bucket, gate(store), { now: clock.now } as object).confirmExternalDeletion(ORDER, which);
      return {
        operations: [confirm("ai_vendor"), confirm("print_vendor")],
        async verify({ results }) {
          expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
          expect(await store.getReceipt(ORDER)).toMatchObject({
            status: "FINAL",
            externalCopies: { ai_vendor: "confirmed", print_vendor: "confirmed" },
          });
        },
      };
    });
    expect(runs).toBeGreaterThan(1);
  });
});
