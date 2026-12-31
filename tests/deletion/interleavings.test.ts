import { beforeEach, describe, expect, it } from "vitest";
import {
  DeletionNotReadyError,
  InMemoryDurableDeletionStore,
  InMemoryMediaBucket,
  RaceFreeDeletionFence,
  stagingKeyFor,
  type ExternalCopyKind,
  type PromotionResult,
} from "../../src/deletion/fence.js";
import { everyInterleaving, type Gate } from "./scheduler.js";
import { allMedia, DAY, ManualClock } from "./support.js";

const ORDER = "ord-1";
const STAGING_KEY = stagingKeyFor(ORDER, 1, 1);

/** Number of ways to order `a` calls of one operation and `b` calls of another. */
const orderings = (a: number, b: number): number => (b === 0 ? 1 : (orderings(a, b - 1) * (a + b)) / b);

describe("every order of the store calls of two concurrent operations", () => {
  let clock: ManualClock;
  let bucket: InMemoryMediaBucket;
  let store: InMemoryDurableDeletionStore;
  let fence: RaceFreeDeletionFence;
  let etag: string;

  /** Rebuilt for each ordering. */
  async function freshOrder() {
    clock = new ManualClock();
    bucket = new InMemoryMediaBucket(clock.now);
    store = new InMemoryDurableDeletionStore(clock.now);
    fence = new RaceFreeDeletionFence(bucket, store);
    await fence.registerActiveOrder(ORDER);
    ({ etag } = await bucket.putObject(STAGING_KEY, "photo"));
  }
  beforeEach(freshOrder);

  const gated = (gate: Gate) =>
    new RaceFreeDeletionFence(gate(bucket, ["copyObject", "deleteAllUnderPrefix"]), gate(store));
  const promote = (gate: Gate) =>
    gated(gate).promoteStagingToFinal({
      orderId: ORDER,
      jobGeneration: 1,
      stagingKey: STAGING_KEY,
      verifiedEtag: etag,
      finalFilename: "photo.jpg",
    });
  const initiate = (gate: Gate) => gated(gate).initiateDeletion(ORDER);
  const confirm = (copy: ExternalCopyKind) => (gate: Gate) => gated(gate).confirmExternalDeletion(ORDER, copy);
  const valueOf = <T>(result: PromiseSettledResult<unknown> | undefined): T => {
    if (result?.status !== "fulfilled") throw new Error("Operation failed", { cause: result?.reason });
    return result.value as T;
  };
  const happenedBefore = (trace: string[], first: string, second: string) => trace.indexOf(first) < trace.indexOf(second);

  it("initiation against initiation: one generation, one DELETE_ORDER, one receipt", async () => {
    // Only the store calls: the deletes in between are idempotent and would add 180,000 orderings.
    const initiateStoreOnly = (gate: Gate) => new RaceFreeDeletionFence(bucket, gate(store)).initiateDeletion(ORDER);
    const runs = await everyInterleaving(async () => {
      await freshOrder();
      return {
        operations: [initiateStoreOnly, initiateStoreOnly],
        async verify({ results }) {
          for (const result of results) valueOf(result);
          expect(await store.getOrder(ORDER)).toMatchObject({ deletionState: "DELETING", orderGeneration: 2 });
          expect(store.durableDeleteLog).toEqual([{ orderId: ORDER, orderGeneration: 2 }]);
          expect(await store.getReceipt(ORDER)).toMatchObject({ status: "PROVISIONAL", receiptId: "del-ord-1-g2" });
          expect(await allMedia(bucket)).toEqual([]);
        },
      };
    });
    expect(runs).toBeGreaterThan(1000);
  });

  it("initiation against a staging grant: none after the transition, and none outlives it by more than a token", async () => {
    const runs = await everyInterleaving(async () => {
      await freshOrder();
      return {
        operations: [initiate, (gate) => gated(gate).issueSingleKeyStagingGrant(ORDER, 2)],
        async verify({ results: [, grant], trace }) {
          expect(grant!.status === "fulfilled").toBe(happenedBefore(trace, "1:authorizeStagingGrant", "0:beginDeletion"));
          if (grant!.status === "fulfilled") {
            const { deletionStartedAtMs } = (await store.getOrder(ORDER))!;
            const { expiresAtMs } = valueOf<{ expiresAtMs: number }>(grant);
            expect(expiresAtMs).toBeLessThanOrEqual(deletionStartedAtMs! + fence.limits.maxTokenLifeSeconds * 1000);
          }
        },
      };
    });
    expect(runs).toBe(orderings(10, 1));
  });

  it("initiation against a promotion: refused after the transition, and whatever was copied is swept", async () => {
    const runs = await everyInterleaving(async () => {
      await freshOrder();
      return {
        operations: [initiate, promote],
        async verify({ results: [initiated, promotion], trace }) {
          valueOf(initiated);
          const result = valueOf<PromotionResult>(promotion);
          if (happenedBefore(trace, "0:beginDeletion", "1:registerCopy")) {
            expect(result).toEqual({ promoted: false, reason: "order_state_DELETING" });
          } else if (!result.promoted) {
            expect(result.reason).toBe("source_missing"); // The initial sweep was faster than the copy.
          }
          expect(await store.getOrder(ORDER)).toMatchObject({ deletionState: "DELETING", inFlightPromotions: 0 });
          clock.advance(DAY);
          expect(await fence.finalizeSweepAndIssueReceipt({ orderId: ORDER })).toMatchObject({ status: "FINAL" });
          expect(await allMedia(bucket)).toEqual([]);
        },
      };
    });
    expect(runs).toBeGreaterThan(orderings(10, 1));
  });

  it("the second sweep against a copy still in flight: never FINAL while the copy can land", async () => {
    let early = 0;
    let late = 0;
    await everyInterleaving(async () => {
      await freshOrder();
      // Past the horizon the only thing that holds the receipt back is the registered copy.
      const deleteAndFinalize = async (gate: Gate) => {
        await gated(gate).initiateDeletion(ORDER);
        clock.advance(DAY);
        // In flight, the copy has read its source already.
        await bucket.putObject(STAGING_KEY, "photo");
        return gated(gate).finalizeSweepAndIssueReceipt({ orderId: ORDER });
      };
      return {
        operations: [deleteAndFinalize, promote],
        async verify({ results: [finalized], trace }) {
          const { deletionState } = (await store.getOrder(ORDER))!;
          const receipt = await store.getReceipt(ORDER);
          if (finalized!.status === "fulfilled") {
            late += 1;
            expect(receipt?.status).toBe("FINAL");
            expect(await allMedia(bucket)).toEqual([]);
            if (trace.includes("1:copyObject")) {
              expect(trace.lastIndexOf("1:releaseCopy")).toBeLessThan(trace.lastIndexOf("0:beginSweep"));
            }
          } else {
            early += 1;
            expect(finalized!.reason).toBeInstanceOf(DeletionNotReadyError);
            expect(finalized!.reason).toMatchObject({ code: "draining" });
            expect(deletionState).toBe("DELETING");
            expect(receipt?.status).toBe("PROVISIONAL");
          }
        },
      };
    });
    expect(early).toBeGreaterThan(0);
    expect(late).toBeGreaterThan(0);
  });

  it("initiation against a print authorisation: authorised means outstanding on the receipt", async () => {
    const runs = await everyInterleaving(async () => {
      await freshOrder();
      return {
        operations: [initiate, (gate) => gated(gate).authorizePrint({ orderId: ORDER, generation: 1 })],
        async verify({ results: [initiated, print], trace }) {
          valueOf(initiated);
          const { authorized } = valueOf<{ authorized: boolean }>(print);
          expect(authorized).toBe(happenedBefore(trace, "1:authorizeExternalCopy", "0:beginDeletion"));
          expect((await store.getReceipt(ORDER))?.externalCopies.print_vendor).toBe(
            authorized ? "outstanding" : "not_applicable",
          );
          clock.advance(DAY);
          expect((await fence.finalizeSweepAndIssueReceipt({ orderId: ORDER })).status).toBe(
            authorized ? "PROVISIONAL" : "FINAL",
          );
        },
      };
    });
    expect(runs).toBe(orderings(10, 1));
  });

  describe("confirmations", () => {
    async function awaiting(copies: readonly ExternalCopyKind[], { swept }: { swept: boolean }) {
      await freshOrder();
      for (const copy of copies) await fence.authorizeExternalCopy({ orderId: ORDER, generation: 1, copy });
      await fence.initiateDeletion(ORDER);
      clock.advance(DAY);
      if (swept) await fence.finalizeSweepAndIssueReceipt({ orderId: ORDER });
    }
    const everythingConfirmed = async () =>
      expect(await store.getReceipt(ORDER)).toMatchObject({
        status: "FINAL",
        externalCopies: { ai_vendor: "confirmed", print_vendor: "confirmed" },
      });

    it("the last two together: both recorded, receipt FINAL", async () => {
      const runs = await everyInterleaving(async () => {
        await awaiting(["ai_vendor", "print_vendor"], { swept: true });
        return {
          operations: [confirm("ai_vendor"), confirm("print_vendor")],
          async verify({ results }) {
            const statuses = results.map((result) => valueOf<{ status: string }>(result).status);
            expect(statuses).toContain("FINAL");
            await everythingConfirmed();
          },
        };
      });
      expect(runs).toBe(orderings(3, 3));
    });

    it("the last one against the second sweep: FINAL whichever ends last", async () => {
      await everyInterleaving(async () => {
        await awaiting(["print_vendor"], { swept: false });
        const secondSweep = (gate: Gate) => gated(gate).finalizeSweepAndIssueReceipt({ orderId: ORDER });
        return {
          operations: [confirm("print_vendor"), secondSweep],
          async verify({ results }) {
            for (const result of results) valueOf(result);
            expect((await store.getReceipt(ORDER))?.status).toBe("FINAL");
          },
        };
      });
    });
  });

  it("the search finds a lost update, and names the order that causes it", async () => {
    const search = everyInterleaving(async () => {
      let stored: string[] = [];
      const add = (copy: string) => async (gate: Gate) => {
        const record = gate({
          read: async () => stored,
          write: async (all: string[]) => void (stored = all),
        });
        await record.write([...(await record.read()), copy]);
      };
      return {
        operations: [add("ai_vendor"), add("print_vendor")],
        verify: async () => expect([...stored].sort()).toEqual(["ai_vendor", "print_vendor"]),
      };
    });
    await expect(search).rejects.toThrow("Broken in the order 0:read 1:read 0:write 1:write");
  });
});
