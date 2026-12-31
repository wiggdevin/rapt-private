import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DELETION_HORIZON_LIMITS,
  InMemoryDurableDeletionStore,
  InMemoryMediaBucket,
  isSendableDeletionReceipt,
  minimumDeletionHorizonSeconds,
  RaceFreeDeletionFence,
  type DeletionFenceOptions,
  type DurableDeletionStore,
  type ExternalCopyKind,
  type MediaBucketAdapter,
} from "../../src/deletion/fence.js";
import { toDeletionReceiptInput } from "../../src/emails/index.js";
import { allMedia, DAY, ManualClock, overriding } from "./support.js";

const ORDER = "ord-1";
const LIMITS = {
  maxTokenLifeSeconds: 120,
  maxJobRuntimeSeconds: 300,
  maxUploadTransferSeconds: 200,
  transactionDelayAllowanceSeconds: 10,
};
const HORIZON_MS = 630_000;

let clock: ManualClock;
let bucket: InMemoryMediaBucket;
let store: InMemoryDurableDeletionStore;
let fence: RaceFreeDeletionFence;

const fenceWith = (
  options: DeletionFenceOptions = {},
  ports: { bucket?: Partial<MediaBucketAdapter>; store?: Partial<DurableDeletionStore> } = {},
) =>
  new RaceFreeDeletionFence(
    overriding<MediaBucketAdapter>(bucket, ports.bucket ?? {}),
    overriding<DurableDeletionStore>(store, ports.store ?? {}),
    { limits: LIMITS, ...options },
  );

beforeEach(async () => {
  clock = new ManualClock();
  bucket = new InMemoryMediaBucket(clock.now);
  store = new InMemoryDurableDeletionStore(clock.now);
  fence = fenceWith();
  await fence.registerActiveOrder(ORDER);
});

const finalize = (f = fence) => f.finalizeSweepAndIssueReceipt({ orderId: ORDER });
const receiptOf = async () => (await store.getReceipt(ORDER))!;

async function stagedPhoto(bytes = "photo") {
  const grant = await fence.issueSingleKeyStagingGrant(ORDER, 1);
  const { etag } = await bucket.putObject(grant.key, bytes, grant.expiresAtMs);
  return { stagingKey: grant.key, verifiedEtag: etag };
}
const promote = (
  staged: { stagingKey: string; verifiedEtag: string },
  over: Partial<Parameters<RaceFreeDeletionFence["promoteStagingToFinal"]>[0]> = {},
  f = fence,
) => f.promoteStagingToFinal({ orderId: ORDER, jobGeneration: 1, finalFilename: "photo.jpg", ...staged, ...over });

describe("horizon", () => {
  it("is the token, the job, the transfer and the delay allowance together", () => {
    expect(minimumDeletionHorizonSeconds(LIMITS)).toBe(120 + 300 + 200 + 10);
    expect(fence.deletionHorizonSeconds).toBe(630);
    expect(fence.deletionHorizonMs).toBe(HORIZON_MS);
    for (const name of Object.keys(LIMITS) as Array<keyof typeof LIMITS>) {
      expect(fenceWith({ limits: { ...LIMITS, [name]: LIMITS[name] + 7 } }).deletionHorizonSeconds).toBe(637);
    }
    expect(new RaceFreeDeletionFence(bucket, store).deletionHorizonSeconds).toBe(
      minimumDeletionHorizonSeconds(DEFAULT_DELETION_HORIZON_LIMITS),
    );
  });

  it("can be configured longer, never shorter", () => {
    expect(fenceWith({ maxGrantHorizonMs: 1 }).deletionHorizonMs).toBe(HORIZON_MS);
    expect(fenceWith({ maxGrantHorizonMs: HORIZON_MS - 1 }).deletionHorizonMs).toBe(HORIZON_MS);
    const longer = fenceWith({ maxGrantHorizonMs: HORIZON_MS + 1500 });
    expect(longer.deletionHorizonMs).toBe(HORIZON_MS + 1500);
    expect(longer.deletionHorizonSeconds).toBe(631);
  });

  it("refuses limits that are not whole seconds, and a token, transfer or delay of zero", () => {
    for (const name of Object.keys(LIMITS)) {
      for (const value of [undefined, Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, "60"]) {
        expect(() => fenceWith({ limits: { ...LIMITS, [name]: value } })).toThrow(name);
      }
      const zero = () => fenceWith({ limits: { ...LIMITS, [name]: 0 } });
      if (name === "maxJobRuntimeSeconds") expect(zero).not.toThrow();
      else expect(zero).toThrow(name);
    }
    for (const value of [Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => fenceWith({ maxGrantHorizonMs: value })).toThrow("maxGrantHorizonMs");
    }
  });

  it("is measured from the committed DELETING transition, not from the call", async () => {
    const slow = fenceWith(
      {},
      {
        store: {
          async beginDeletion(request) {
            clock.at(50);
            return store.beginDeletion(request);
          },
        },
      },
    );
    await slow.initiateDeletion(ORDER);
    expect(await store.getOrder(ORDER)).toMatchObject({
      deletionStartedAtMs: 50_000,
      horizonExpiresAtMs: 50_000 + HORIZON_MS,
    });
    clock.ms = 50_000 + HORIZON_MS - 1;
    await expect(finalize()).rejects.toMatchObject({ code: "horizon", retryAtMs: 50_000 + HORIZON_MS });
    clock.advance(1);
    expect((await finalize()).status).toBe("FINAL");
  });

  it("is extended for a pending deletion by a fence with longer limits, and never shortened", async () => {
    await fence.initiateDeletion(ORDER);
    const longer = fenceWith({ maxGrantHorizonMs: HORIZON_MS * 2 });
    clock.ms = HORIZON_MS;
    await expect(finalize(longer)).rejects.toMatchObject({ code: "horizon", retryAtMs: HORIZON_MS * 2 });
    await expect(finalize()).rejects.toMatchObject({ code: "horizon", retryAtMs: HORIZON_MS * 2 });
  });
});

describe("staging grants", () => {
  it("are for one key and live as long as a token, not as long as the horizon", async () => {
    clock.at(5);
    const grant = await fence.issueSingleKeyStagingGrant(ORDER, 3);
    expect(grant).toEqual({ key: "staging/ord-1/1/3", generation: 1, expiresAtMs: 125_000 });
    clock.ms = grant.expiresAtMs - 1;
    await bucket.putObject(grant.key, "in time", grant.expiresAtMs);
    clock.ms = grant.expiresAtMs;
    await expect(bucket.putObject(grant.key, "late", grant.expiresAtMs)).rejects.toThrow(/expired/);
  });

  it("are refused for a deleted or unknown order and for an attempt that is not a positive integer", async () => {
    for (const attempt of [0, -1, 1.5, Number.NaN]) {
      await expect(fence.issueSingleKeyStagingGrant(ORDER, attempt)).rejects.toThrow("attempt");
    }
    await expect(fence.issueSingleKeyStagingGrant("ord-2", 1)).rejects.toThrow("order_not_found");
    await fence.initiateDeletion(ORDER);
    await expect(fence.issueSingleKeyStagingGrant(ORDER, 1)).rejects.toThrow("order_state_DELETING");
  });
});

describe("promotion", () => {
  it("copies the verified object", async () => {
    const staged = await stagedPhoto();
    expect(await promote(staged)).toEqual({ promoted: true });
    expect(await bucket.headObject("orders/ord-1/photo.jpg")).toEqual({ etag: staged.verifiedEtag });
    expect((await store.getOrder(ORDER))?.inFlightPromotions).toBe(0);
  });

  it("never promotes an object that was swapped after it was verified", async () => {
    const staged = await stagedPhoto();
    await bucket.putObject(staged.stagingKey, "something else");
    expect(await promote(staged)).toEqual({ promoted: false, reason: "source_changed" });
    expect(await bucket.listPrefix("orders/")).toEqual([]);
  });

  it("never promotes an object that is swapped after the copy was registered", async () => {
    const staged = await stagedPhoto();
    const swapping = fenceWith(
      {},
      {
        store: {
          async registerCopy(request) {
            const decision = await store.registerCopy(request);
            await bucket.putObject(staged.stagingKey, "something else");
            return decision;
          },
        },
      },
    );
    expect(await promote(staged, {}, swapping)).toEqual({ promoted: false, reason: "source_changed" });
    expect(await bucket.listPrefix("orders/")).toEqual([]);
  });

  it.each(["", "*", '"a", "b"', '"*"', undefined])("needs one exact ETag, not %s", async (verifiedEtag) => {
    const staged = await stagedPhoto();
    const result = await promote({ ...staged, verifiedEtag: verifiedEtag as string });
    expect(result).toEqual({ promoted: false, reason: "unverified_source" });
  });

  it("takes only a staging key of this order and generation, and a plain filename", async () => {
    const staged = await stagedPhoto();
    for (const key of ["staging/ord-10/1/1", "staging/ord-1/2/1", "orders/ord-1/a", "staging/ord-1/1/", "staging/ord-1/1/1/x"]) {
      expect(await promote({ ...staged, stagingKey: key })).toEqual({ promoted: false, reason: "wrong_staging_key" });
    }
    for (const finalFilename of ["", "../x", "a/b", ".hidden"]) {
      expect(await promote(staged, { finalFilename })).toEqual({ promoted: false, reason: "invalid_filename" });
    }
  });

  it("refuses a generation that is not current", async () => {
    await bucket.putObject("staging/ord-1/2/1", "photo");
    const stale = { stagingKey: "staging/ord-1/2/1", verifiedEtag: '"any"', jobGeneration: 2 };
    expect(await promote(stale, stale)).toEqual({ promoted: false, reason: "stale_generation" });
  });

  it.each(["the copy fails", "the reply to the registration is lost"])("releases its registration when %s", async (what) => {
    const staged = await stagedPhoto();
    const fail = async () => {
      throw new Error("connection lost");
    };
    const failing = fenceWith(
      {},
      what === "the copy fails"
        ? { bucket: { copyObject: fail } }
        : { store: { registerCopy: async (request) => (await store.registerCopy(request), fail()) } },
    );
    await expect(promote(staged, {}, failing)).rejects.toThrow("connection lost");
    expect(await store.listRegisteredCopies(ORDER)).toEqual([]);
  });

  it("holds the deletion back until a registered copy has landed, and then removes it", async () => {
    const staged = await stagedPhoto();
    let land!: () => void;
    const landing = new Promise<void>((resolve) => (land = resolve));
    const slowCopy = fenceWith(
      {},
      {
        bucket: {
          // Storage has read the source. The write is still open.
          copyObject: async (_, destination) => {
            await landing;
            await bucket.putObject(destination, "photo");
            return { copied: true };
          },
        },
      },
    );
    const promotion = promote(staged, {}, slowCopy);
    await fence.initiateDeletion(ORDER);
    expect(await receiptOf()).toMatchObject({ internalPrefixEmptyVerifiedAt: null });
    clock.advance(DAY);
    await expect(finalize()).rejects.toMatchObject({ code: "draining" });
    land();
    expect(await promotion).toEqual({ promoted: true });
    expect(await allMedia(bucket)).toEqual(["orders/ord-1/photo.jpg"]);
    expect((await finalize()).status).toBe("FINAL");
    expect(await allMedia(bucket)).toEqual([]);
  });

  it("waits for a copy whose process died until someone releases it", async () => {
    await store.registerCopy({ orderId: ORDER, generation: 1, copyId: "dead", finalKey: "orders/ord-1/a" });
    await fence.initiateDeletion(ORDER);
    clock.advance(30 * DAY);
    await expect(finalize()).rejects.toMatchObject({ code: "draining" });
    expect(await store.listRegisteredCopies(ORDER)).toEqual([
      { copyId: "dead", finalKey: "orders/ord-1/a", registeredAtMs: 0 },
    ]);
    await fence.releaseAbandonedCopy(ORDER, "dead");
    expect((await finalize()).status).toBe("FINAL");
  });
});

describe("initiation", () => {
  it("sweeps objects, versions, multipart uploads and temporary files at once, of this order only", async () => {
    await promote(await stagedPhoto());
    await bucket.putObject("tmp/ord-1/frame.png", "x");
    for (const root of ["orders", "staging", "tmp"]) {
      bucket.addMultipartUpload(`${root}/ord-1/part`);
      await bucket.putObject(`${root}/ord-10/keep`, "x");
    }
    await fence.initiateDeletion(ORDER);
    expect(await allMedia(bucket)).toEqual(["orders/ord-10/keep", "staging/ord-10/keep", "tmp/ord-10/keep"]);
    expect(await receiptOf()).toMatchObject({
      status: "PROVISIONAL",
      horizonSatisfied: false,
      internalPrefixEmptyVerifiedAt: new Date(0).toISOString(),
    });
  });

  it("is terminal: the order id never opens again", async () => {
    await fence.initiateDeletion(ORDER);
    await expect(fence.registerActiveOrder(ORDER)).rejects.toThrow(/terminal \(DELETING\)/);
    clock.advance(DAY);
    await finalize();
    await expect(fence.registerActiveOrder(ORDER)).rejects.toThrow(/terminal \(DELETED\)/);
    expect((await fence.initiateDeletion(ORDER)).orderGeneration).toBe(2);
    expect((await fence.registerActiveOrder("ord-2")).deletionState).toBe("ACTIVE");
  });

  it("refuses order ids that would nest one order's prefix in another's", async () => {
    for (const orderId of ["", "a/b", "..", "a b", "x".repeat(65)]) {
      await expect(fence.registerActiveOrder(orderId)).rejects.toThrow("Invalid order id");
    }
  });

  it("keeps the fence closed and retries DELETE_ORDER when the durable log is down", async () => {
    await stagedPhoto();
    let down = true;
    const flaky = fenceWith(
      {},
      {
        store: {
          async recordDurableDeleteOrder(orderId, generation) {
            if (down) throw new Error("log unavailable");
            return store.recordDurableDeleteOrder(orderId, generation);
          },
        },
      },
    );
    await expect(flaky.initiateDeletion(ORDER)).rejects.toThrow("log unavailable");
    expect(await store.getOrder(ORDER)).toMatchObject({ deletionState: "DELETING", durableDeleteRecorded: false });
    expect(await receiptOf()).toMatchObject({ status: "PROVISIONAL" });
    clock.advance(DAY);
    await expect(finalize(flaky)).rejects.toThrow("log unavailable");
    down = false;
    expect(await flaky.initiateDeletion(ORDER)).toMatchObject({ orderGeneration: 2, durableDeleteRecorded: true });
    expect(store.durableDeleteLog).toEqual([{ orderId: ORDER, orderGeneration: 2 }]);
    expect(await allMedia(bucket)).toEqual([]);
  });

  it("repeats the initial sweep until it is clean, and not after that", async () => {
    await stagedPhoto();
    const deleteAllUnderPrefix = vi.fn(async (prefix: string) => bucket.deleteAllUnderPrefix(prefix));
    deleteAllUnderPrefix.mockRejectedValueOnce(new Error("storage down"));
    const flaky = fenceWith({}, { bucket: { deleteAllUnderPrefix } });
    await expect(flaky.initiateDeletion(ORDER)).rejects.toThrow("storage down");
    expect((await receiptOf()).status).toBe("PROVISIONAL");
    await flaky.initiateDeletion(ORDER);
    expect(await allMedia(bucket)).toEqual([]);
    const calls = deleteAllUnderPrefix.mock.calls.length;
    await flaky.initiateDeletion(ORDER);
    expect(deleteAllUnderPrefix).toHaveBeenCalledTimes(calls);
  });

  it("repeats an initial sweep that left something behind", async () => {
    let stuck = true;
    const sticky = fenceWith({}, { bucket: { listPrefix: async (prefix) => (stuck ? [`${prefix}1/1`] : []) } });
    expect((await sticky.initiateDeletion(ORDER)).lastSweep).toEqual({ seq: 1, leftovers: 3 });
    expect(await receiptOf()).toMatchObject({ status: "PROVISIONAL", internalPrefixEmptyVerifiedAt: null });
    stuck = false;
    expect((await sticky.initiateDeletion(ORDER)).lastSweep).toEqual({ seq: 2, leftovers: 0 });
    expect((await receiptOf()).internalPrefixEmptyVerifiedAt).not.toBeNull();
  });

  it("asks for the jobs to be cancelled, and does not depend on the answer", async () => {
    const onCancelFailure = vi.fn();
    const cancelJobs = vi.fn<(orderId: string) => Promise<void>>();
    cancelJobs.mockReturnValueOnce(new Promise(() => {})); // Never answers.
    cancelJobs.mockRejectedValueOnce(new Error("queue down"));
    cancelJobs.mockImplementationOnce(() => {
      throw new Error("no queue");
    });
    const cancelling = fenceWith({ jobs: { cancelJobs }, onCancelFailure });
    for (let i = 0; i < 3; i++) {
      expect((await cancelling.initiateDeletion(ORDER)).deletionState).toBe("DELETING");
    }
    expect(cancelJobs.mock.calls).toEqual([[ORDER], [ORDER], [ORDER]]);
    expect(onCancelFailure).toHaveBeenCalledTimes(2);

    // A job that was never cancelled still cannot get anything past the fence.
    const { etag } = await bucket.putObject("staging/ord-1/1/1", "late result");
    expect(await promote({ stagingKey: "staging/ord-1/1/1", verifiedEtag: etag })).toMatchObject({ promoted: false });
    clock.advance(DAY);
    expect((await finalize()).status).toBe("FINAL");
    expect(await allMedia(bucket)).toEqual([]);
  });
});

describe("second sweep", () => {
  it("never starts a deletion: it refuses an ACTIVE or unknown order", async () => {
    const staged = await stagedPhoto();
    await expect(finalize()).rejects.toThrow("not being deleted");
    await expect(fence.finalizeSweepAndIssueReceipt({ orderId: "ord-2" })).rejects.toThrow("not being deleted");
    expect((await store.getOrder(ORDER))?.deletionState).toBe("ACTIVE");
    expect(await promote(staged)).toEqual({ promoted: true });
  });

  it("removes what arrived after the first one", async () => {
    await fence.initiateDeletion(ORDER);
    clock.at(300);
    await bucket.putObject("staging/ord-1/1/1", "slow upload");
    await expect(finalize()).rejects.toMatchObject({ code: "horizon" });
    clock.ms = HORIZON_MS;
    expect((await finalize()).status).toBe("FINAL");
    expect(await allMedia(bucket)).toEqual([]);
  });

  const listings = ["listPrefix", "listVersions", "listMultipartUploads"] as const;

  it.each(listings)("keeps the receipt PROVISIONAL while %s still shows media, until a later one is clean", async (listing) => {
    await fence.initiateDeletion(ORDER);
    clock.ms = HORIZON_MS;
    let stuck = true;
    const sticky = fenceWith(
      {},
      {
        bucket: {
          [listing]: async (prefix: string) => (stuck && prefix.startsWith("staging/") ? [`${prefix}1/1`] : []),
        },
      },
    );
    await expect(finalize(sticky)).rejects.toMatchObject({ code: "dirty" });
    expect(await receiptOf()).toMatchObject({ status: "PROVISIONAL", internalPrefixEmptyVerifiedAt: null });
    expect((await store.getOrder(ORDER))?.deletionState).toBe("DELETING");
    stuck = false;
    expect((await finalize(sticky)).status).toBe("FINAL");
    expect(await finalize()).toEqual(await receiptOf());
  });
});

describe("receipts", () => {
  const kinds: ExternalCopyKind[] = ["ai_vendor", "downloaded_print_composite", "print_vendor"];

  it.each(kinds)("waits for %s alone", async (copy) => {
    expect(await fence.authorizeExternalCopy({ orderId: ORDER, generation: 1, copy })).toEqual({ authorized: true });
    await fence.initiateDeletion(ORDER);
    clock.ms = HORIZON_MS;
    const provisional = await finalize();
    expect(provisional).toMatchObject({ status: "PROVISIONAL", externalCopies: { [copy]: "outstanding" } });
    expect(provisional.finalizedAt).toBeUndefined();
    clock.advance(DAY);
    expect(await fence.confirmExternalDeletion(ORDER, copy)).toMatchObject({
      status: "FINAL",
      externalCopies: { [copy]: "confirmed" },
      finalizedAt: clock.now().toISOString(),
    });
  });

  it("never becomes FINAL through confirmations before the horizon", async () => {
    await fence.authorizePrint({ orderId: ORDER, generation: 1 });
    await expect(fence.confirmExternalDeletion(ORDER, "print_vendor")).rejects.toThrow("No deletion receipt");
    await fence.initiateDeletion(ORDER);
    clock.ms = HORIZON_MS - 1;
    expect(await fence.confirmExternalDeletion(ORDER, "print_vendor")).toMatchObject({
      status: "PROVISIONAL",
      externalCopies: { print_vendor: "confirmed" },
    });
    clock.advance(1);
    expect((await finalize()).status).toBe("FINAL");
  });

  it("authorises no print after the transition or for another generation", async () => {
    expect(await fence.authorizePrint({ orderId: ORDER, generation: 2 })).toEqual({
      authorized: false,
      reason: "stale_generation",
    });
    await fence.initiateDeletion(ORDER);
    for (const generation of [1, 2]) {
      expect(await fence.authorizePrint({ orderId: ORDER, generation })).toEqual({
        authorized: false,
        reason: "order_state_DELETING",
      });
    }
    expect((await receiptOf()).externalCopies.print_vendor).toBe("not_applicable");
  });

  it("does not let the caller of the second sweep talk an outstanding copy away", async () => {
    await fence.authorizePrint({ orderId: ORDER, generation: 1 });
    await fence.initiateDeletion(ORDER);
    clock.ms = HORIZON_MS;
    const receipt = await fence.finalizeSweepAndIssueReceipt({
      orderId: ORDER,
      externalCopies: { print_vendor: "not_applicable", ai_vendor: "outstanding" },
    });
    expect(receipt).toMatchObject({
      status: "PROVISIONAL",
      externalCopies: { ai_vendor: "outstanding", print_vendor: "outstanding" },
    });
  });

  it("counts a declared outstanding copy before the sweep that could make it FINAL", async () => {
    const down = fenceWith(
      {},
      {
        bucket: {
          async deleteAllUnderPrefix() {
            throw new Error("storage down");
          },
        },
      },
    );
    await expect(down.initiateDeletion(ORDER)).rejects.toThrow("storage down");
    clock.ms = HORIZON_MS;
    const externalCopies = { print_vendor: "outstanding" } as const;
    expect(await fence.finalizeSweepAndIssueReceipt({ orderId: ORDER, externalCopies })).toMatchObject({
      status: "PROVISIONAL",
      externalCopies,
    });
  });

  it("records the confirmation but refuses FINAL when media turned up again", async () => {
    await fence.authorizePrint({ orderId: ORDER, generation: 1 });
    await fence.initiateDeletion(ORDER);
    clock.ms = HORIZON_MS;
    await finalize();
    bucket.addMultipartUpload("staging/ord-1/1/stray");
    await expect(fence.confirmExternalDeletion(ORDER, "print_vendor")).rejects.toThrow(/Orphaned/);
    expect(await receiptOf()).toMatchObject({
      status: "PROVISIONAL",
      internalPrefixEmptyVerifiedAt: null,
      externalCopies: { print_vendor: "confirmed" },
    });
    expect((await finalize()).status).toBe("FINAL");
  });

  it("carry exactly what the deletion email accepts, once they are sendable and not before", async () => {
    const email = async () => {
      const receipt = await receiptOf();
      const sendable = isSendableDeletionReceipt(receipt);
      if (sendable) return toDeletionReceiptInput(receipt);
      expect(() => toDeletionReceiptInput(receipt as never)).toThrow();
      return null;
    };
    await fence.authorizePrint({ orderId: ORDER, generation: 1 });
    await store.beginDeletion({ orderId: ORDER, horizonMs: HORIZON_MS });
    expect(await email()).toBeNull();
    await fence.initiateDeletion(ORDER);
    expect(await email()).toBeNull();
    clock.ms = HORIZON_MS;
    await finalize();
    expect(await email()).toMatchObject({ status: "PROVISIONAL", receiptId: "del-ord-1-g2" });
    await store.updateExternalCopy(ORDER, "print_vendor", "confirmed");
    expect(await email()).toBeNull(); // Everything is confirmed, but the last check is not done.
    clock.advance(DAY);
    await fence.confirmExternalDeletion(ORDER, "print_vendor");
    expect(await email()).toMatchObject({ status: "FINAL", finalizedAt: clock.now().toISOString() });
  });
});

describe("orphan scan", () => {
  it("removes media of DELETED orders in every place, and only that", async () => {
    for (const orderId of ["ord-2", "ord-3"]) await fence.registerActiveOrder(orderId);
    await fence.initiateDeletion(ORDER);
    clock.ms = HORIZON_MS;
    const final = await finalize();
    await fence.initiateDeletion("ord-3");
    const kept = ["orders/ord-9/a", "staging/ord-2/1/1", "staging/ord-3/1/1"];
    for (const key of [...kept, "orders/ord-1/late", "tmp/ord-1/late"]) await bucket.putObject(key, "x");
    bucket.addMultipartUpload("staging/ord-1/1/9");
    expect(await fence.scanForOrphans()).toEqual({ cleaned: [ORDER], failed: [], unknownOrders: ["ord-9"] });
    expect(await allMedia(bucket)).toEqual(kept);
    expect(await receiptOf()).toEqual(final);
    expect(await fence.scanForOrphans()).toEqual({ cleaned: [], failed: [], unknownOrders: ["ord-9"] });
  });

  it("goes on when one order cannot be cleaned", async () => {
    for (const orderId of [ORDER, "ord-2"]) {
      await fence.registerActiveOrder(orderId);
      await fence.initiateDeletion(orderId);
    }
    clock.ms = HORIZON_MS;
    for (const orderId of [ORDER, "ord-2"]) {
      await fence.finalizeSweepAndIssueReceipt({ orderId });
      await bucket.putObject(`staging/${orderId}/1/1`, "x");
    }
    const deleteAllUnderPrefix = async (prefix: string) => {
      if (prefix.includes(ORDER)) throw new Error("storage down");
      return bucket.deleteAllUnderPrefix(prefix);
    };
    expect(await fenceWith({}, { bucket: { deleteAllUnderPrefix } }).scanForOrphans()).toEqual({
      cleaned: ["ord-2"],
      failed: [ORDER],
      unknownOrders: [],
    });
  });
});
