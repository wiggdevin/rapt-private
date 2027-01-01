import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryDeletionStore,
  InMemoryMediaBucket,
  isSendableDeletionReceipt,
  minimumDeletionHorizonMs,
  PromotionReleaseError,
  RaceFreeDeletionFence,
  type DeletionFenceOptions,
  type DurableDeletionStore,
  type ExternalCopyId,
  type MediaBucket,
  type StoredMedia,
  type SweepableBucket,
} from "../../src/deletion/fence.js";
import { toDeletionReceiptInput } from "../../src/emails/index.js";
import { checkSweepRecords } from "./fence-kit.js";

const ORDER = "ord-1";
const START_MS = Date.parse("2027-01-20T16:00:00.000Z");
const LIMITS = {
  maxTokenLifeSeconds: 120,
  maxJobRuntimeSeconds: 300,
  maxUploadTransferSeconds: 200,
  clockSkewSeconds: 5,
  transactionDelaySeconds: 5,
};
const HORIZON_MS = 630_000;
const PRINT: ExternalCopyId = { copyId: "print-1", kind: "print_vendor" };
const COMPOSITE: ExternalCopyId = { copyId: "file-1", kind: "downloaded_print_composite" };

let nowMs: number;
let media: InMemoryMediaBucket;
let backup: InMemoryMediaBucket;
let store: InMemoryDeletionStore;
let fence: RaceFreeDeletionFence;

/** Replaces some methods and passes the rest through. */
function overriding<T extends object>(target: T, overrides: Partial<T>): T {
  return new Proxy(target, {
    get(_, property) {
      const value: unknown = Reflect.get(property in overrides ? overrides : target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
const fenceWith = (
  options: DeletionFenceOptions = {},
  ports: { media?: Partial<MediaBucket>; backup?: Partial<MediaBucket>; store?: Partial<DurableDeletionStore> } = {},
) =>
  new RaceFreeDeletionFence(
    {
      media: overriding<MediaBucket>(media, ports.media ?? {}),
      others: [overriding<MediaBucket>(backup, ports.backup ?? {})],
    },
    overriding<DurableDeletionStore>(store, ports.store ?? {}),
    { limits: LIMITS, ...options },
  );

beforeEach(async () => {
  nowMs = START_MS;
  const now = () => new Date(nowMs);
  media = new InMemoryMediaBucket(now);
  backup = new InMemoryMediaBucket(now, { keepsVersions: true });
  store = new InMemoryDeletionStore(now);
  fence = fenceWith();
  await fence.registerActiveOrder(ORDER);
});

const everything = async () => [...(await media.keys()), ...(await backup.keys())];
const order = async (orderId = ORDER) => (await store.getOrder(orderId))!;
const receipt = async (orderId = ORDER) => (await store.getReceipt(orderId))!;
const finalize = (f = fence, orderId = ORDER) => f.finalizeSweepAndIssueReceipt({ orderId });
const close = (orderId = ORDER, ...copies: ExternalCopyId[]) => store.closeExternalCopies({ orderId, copies });
const authorize = (copy: ExternalCopyId) => store.authorizeExternalCopy({ orderId: ORDER, generation: 1, ...copy });
const confirm = ({ copyId }: ExternalCopyId, f = fence) =>
  f.confirmExternalDeletion({ orderId: ORDER, copyId, confirmedBy: "vendor", evidenceRef: "statement-1" });
const fail = async (): Promise<never> => {
  throw new Error("connection lost");
};

async function stagedPhoto(attempt = 1) {
  const grant = await fence.issueSingleKeyStagingGrant(ORDER, attempt);
  const { etag } = await media.putObject(grant.key, "photo", grant.expiresAtMs);
  return { stagingKey: grant.key, verifiedEtag: etag };
}
const promote = (staged: { stagingKey: string; verifiedEtag: string }, over: object = {}, f = fence) =>
  f.promoteStagingToFinal({ orderId: ORDER, jobGeneration: 1, finalFilename: "photo.jpg", ...staged, ...over });

/** Everything up to the moment at which the second sweep may begin. */
async function waitedOut(...copies: ExternalCopyId[]): Promise<void> {
  await fence.initiateDeletion(ORDER);
  await close(ORDER, ...copies);
  nowMs += HORIZON_MS;
}

describe("the horizon of the fence", () => {
  it("is the sum of its limits, and a configured one can only make it longer", () => {
    expect(fence.deletionHorizonMs).toBe(HORIZON_MS);
    expect(fenceWith({ maxGrantHorizonMs: 1 }).deletionHorizonMs).toBe(HORIZON_MS);
    expect(fenceWith({ maxGrantHorizonMs: HORIZON_MS + 1 }).deletionHorizonMs).toBe(HORIZON_MS + 1);
    const { limits, deletionHorizonMs } = new RaceFreeDeletionFence({ media, others: [] }, store);
    expect(deletionHorizonMs).toBe(minimumDeletionHorizonMs(limits));
  });

  it("is extended for a deletion that waits by a fence with longer limits, and never shortened", async () => {
    await fence.initiateDeletion(ORDER);
    await close();
    nowMs += HORIZON_MS;
    const retryAtMs = START_MS + 2 * HORIZON_MS;
    const longer = fenceWith({ maxGrantHorizonMs: 2 * HORIZON_MS });
    await expect(finalize(longer)).rejects.toMatchObject({ code: "horizon_not_passed", retryAtMs });
    await expect(finalize()).rejects.toMatchObject({ code: "horizon_not_passed", retryAtMs });
  });
});

describe("the configuration of the fence", () => {
  it("is the one it was made with, whatever happens to the objects it came in", async () => {
    const [elsewhere, second] = [new InMemoryMediaBucket(() => new Date(nowMs)), new InMemoryMediaBucket(() => new Date(nowMs))];
    const buckets: { media: MediaBucket; others: SweepableBucket[] } = { media, others: [backup, second] };
    const cancelJobs = vi.fn(async () => {});
    const options: DeletionFenceOptions = { limits: { ...LIMITS }, jobs: { cancelJobs } };
    const configured = new RaceFreeDeletionFence(buckets, store, options);
    const staged = await stagedPhoto();
    await elsewhere.putObject(staged.stagingKey, "photo");
    buckets.media = elsewhere;
    buckets.others.length = 0;
    options.limits!.maxTokenLifeSeconds = 1;
    delete options.jobs;

    expect(await promote(staged, {}, configured)).toEqual({ promoted: true });
    expect(await media.keys("orders/")).toEqual(["orders/ord-1/photo.jpg"]);
    expect(await elsewhere.keys("orders/")).toEqual([]);
    expect((await configured.issueSingleKeyStagingGrant(ORDER, 2)).expiresAtMs).toBe(START_MS + 120_000);
    for (const bucket of [backup, second]) await bucket.putObject("orders/ord-1/photo.jpg", "x");
    await configured.initiateDeletion(ORDER);
    expect(cancelJobs).toHaveBeenCalledOnce();
    await close();
    nowMs += HORIZON_MS;
    for (const bucket of [backup, second]) await bucket.putObject("orders/ord-1/late.jpg", "x");
    expect((await finalize(configured)).status).toBe("FINAL");
    for (const bucket of [media, backup, second]) expect(await bucket.keys()).toEqual([]);
  });
});

describe("upload grants", () => {
  it("are for one key, live as long as a token, and are kept with the limits of the fence", async () => {
    const grant = await fence.issueSingleKeyStagingGrant(ORDER, 3);
    expect(grant).toEqual({ key: "staging/ord-1/1/3", generation: 1, expiresAtMs: START_MS + 120_000 });
    expect(await store.listStagingGrants(ORDER)).toEqual([
      { generation: 1, expiresAtMs: grant.expiresAtMs, limits: LIMITS },
    ]);
  });

  it("are refused for a bad attempt before one is recorded, and for an unknown or deleted order", async () => {
    for (const attempt of [0, -1, 1.5, Number.NaN]) {
      await expect(fence.issueSingleKeyStagingGrant(ORDER, attempt)).rejects.toThrow("attempt");
    }
    expect(await store.listStagingGrants(ORDER)).toEqual([]);
    await expect(fence.issueSingleKeyStagingGrant("ord-2", 1)).rejects.toThrow("order_not_found");
    await fence.initiateDeletion(ORDER);
    await expect(fence.issueSingleKeyStagingGrant(ORDER, 1)).rejects.toThrow("order_state_DELETING");
  });
});

describe("promotion", () => {
  it("copies the verified object and releases its registration", async () => {
    const staged = await stagedPhoto();
    expect(await promote(staged)).toEqual({ promoted: true });
    expect(await media.headObject("orders/ord-1/photo.jpg")).toEqual({ etag: staged.verifiedEtag });
    expect(await store.listPromotions(ORDER)).toEqual([]);
  });

  it("never copies an object that was replaced, also not after the registration", async () => {
    const staged = await stagedPhoto();
    const swapping = fenceWith(
      {},
      {
        store: {
          async registerPromotion(request) {
            const decision = await store.registerPromotion(request);
            await media.putObject(staged.stagingKey, "something else");
            return decision;
          },
        },
      },
    );
    expect(await promote(staged, {}, swapping)).toEqual({ promoted: false, reason: "source_changed" });
    await media.deleteObject(staged.stagingKey);
    expect(await promote(staged)).toEqual({ promoted: false, reason: "source_missing" });
    expect(await media.keys("orders/")).toEqual([]);
  });

  it("takes only a staging key of this order and generation, one exact ETag and a plain filename", async () => {
    const staged = await stagedPhoto();
    for (const stagingKey of ["staging/ord-10/1/1", "staging/ord-1/2/1", "orders/ord-1/a", "staging/ord-1/1/1/x"]) {
      expect(await promote({ ...staged, stagingKey })).toEqual({ promoted: false, reason: "wrong_staging_key" });
    }
    for (const verifiedEtag of ["", "*", '"a", "b"']) {
      expect(await promote({ ...staged, verifiedEtag })).toEqual({ promoted: false, reason: "unverified_source" });
    }
    for (const finalFilename of ["", "../x", "a/b", ".hidden"]) {
      expect(await promote(staged, { finalFilename })).toEqual({ promoted: false, reason: "invalid_filename" });
    }
  });

  it("is refused for another generation and after the deletion started", async () => {
    const other = { stagingKey: "staging/ord-1/2/1", verifiedEtag: '"any"' };
    expect(await promote(other, { jobGeneration: 2 })).toEqual({ promoted: false, reason: "stale_generation" });
    const staged = await stagedPhoto();
    await fence.initiateDeletion(ORDER);
    await media.putObject(staged.stagingKey, "photo");
    expect(await promote(staged)).toEqual({ promoted: false, reason: "order_state_DELETING" });
    expect(await media.keys("orders/")).toEqual([]);
  });

  it("releases its registration when the copy fails or the answer to the registration is lost", async () => {
    const staged = await stagedPhoto();
    const lost: DurableDeletionStore["registerPromotion"] = async (request) => {
      await store.registerPromotion(request);
      return fail();
    };
    for (const ports of [{ media: { copyObject: fail } }, { store: { registerPromotion: lost } }]) {
      await expect(promote(staged, {}, fenceWith({}, ports))).rejects.toThrow("connection lost");
      expect(await store.listPromotions(ORDER)).toEqual([]);
    }
  });

  describe("whose release fails", () => {
    const pauseAfter = vi.fn(async (_failures: number) => {});
    beforeEach(() => void pauseAfter.mockClear());
    /** Fails this many times, before or after the release was stored. */
    const releaseFailing = (times: number, when: "before" | "after") =>
      vi.fn<DurableDeletionStore["releasePromotion"]>(async (orderId, promotionId) => {
        const fails = times-- > 0;
        if (!fails || when === "after") await store.releasePromotion(orderId, promotionId);
        if (fails) await fail();
      });

    it.each(["before", "after"] as const)("is released by another try with the same id, %s the first one was stored", async (when) => {
      const releasePromotion = releaseFailing(2, when);
      const result = await promote(await stagedPhoto(), {}, fenceWith({ pauseAfter }, { store: { releasePromotion } }));
      expect(result).toEqual({ promoted: true });
      expect(releasePromotion).toHaveBeenCalledTimes(3);
      expect(new Set(releasePromotion.mock.calls.map(([, id]) => id)).size).toBe(1);
      expect(pauseAfter.mock.calls).toEqual([[1], [2]]);
      expect(await store.listPromotions(ORDER)).toEqual([]);
      await waitedOut();
      expect((await finalize()).status).toBe("FINAL");
    });

    it("three times gives an error with what it takes to release it, and says what became of the file", async () => {
      const staged = await stagedPhoto();
      const missing: MediaBucket["copyObject"] = async () => ({ copied: false, reason: "source_missing" });
      const copyFailed = new Error("copy failed");
      const lost = new Error("answer lost");
      const answerLost: DurableDeletionStore["registerPromotion"] = async (request) => {
        await store.registerPromotion(request);
        throw lost;
      };
      const cases: {
        ports: Parameters<typeof fenceWith>[1];
        over?: { jobGeneration: number; orderId: string; stagingKey: string };
        copied: boolean | null;
        text: string;
        operationError?: Error;
      }[] = [
        { ports: {}, copied: true, text: "was copied" },
        { ports: { media: { copyObject: missing } }, copied: false, text: "was not copied" },
        {
          ports: { media: { copyObject: () => Promise.reject(copyFailed) } },
          copied: null,
          text: "may have been copied",
          operationError: copyFailed,
        },
        {
          ports: {},
          over: { jobGeneration: 1, orderId: "unknown", stagingKey: "staging/unknown/1/1" },
          copied: false,
          text: "was not copied",
        },
        {
          ports: { store: { registerPromotion: answerLost } },
          copied: false,
          text: "was not copied",
          operationError: lost,
        },
      ];
      for (const { ports, over, copied, text, operationError } of cases) {
        const releasePromotion = releaseFailing(Infinity, "before");
        const failing = fenceWith({ pauseAfter }, { ...ports, store: { ...ports?.store, releasePromotion } });
        const error = await promote(staged, over, failing).catch((caught: unknown) => caught);
        if (!(error instanceof PromotionReleaseError)) throw error;
        expect(error).toMatchObject({ orderId: over?.orderId ?? ORDER, copied, cause: new Error("connection lost") });
        expect(error.message).toContain(text);
        expect(error.operationError).toBe(operationError);
        expect(releasePromotion).toHaveBeenCalledTimes(3);
        expect(releasePromotion).toHaveBeenLastCalledWith(error.orderId, error.promotionId);
        if (over) continue;

        // Another promotion does not release this one. The ids in the error do.
        expect(await promote(staged)).toEqual({ promoted: true });
        expect(await store.listPromotions(ORDER)).toMatchObject([{ promotionId: error.promotionId }]);
        await store.releasePromotion(error.orderId, error.promotionId);
        expect(await store.listPromotions(ORDER)).toEqual([]);
      }
    });

    it("waits a moment between the tries on its own", async () => {
      const failing = fenceWith({}, { store: { releasePromotion: releaseFailing(1, "before") } });
      const startedAt = performance.now();
      expect(await promote(await stagedPhoto(), {}, failing)).toEqual({ promoted: true });
      expect(performance.now() - startedAt).toBeGreaterThan(100);
    });
  });

  it("holds the second sweep back until a registered copy has landed, which it then removes", async () => {
    const staged = await stagedPhoto();
    let land!: () => void;
    const landing = new Promise<void>((resolve) => (land = resolve));
    const slow = fenceWith(
      {},
      {
        media: {
          // Storage has read the source. The write is still open.
          async copyObject(_, target) {
            await landing;
            await media.putObject(target, "photo");
            return { copied: true };
          },
        },
      },
    );
    const promotion = promote(staged, {}, slow);
    await waitedOut();
    await expect(finalize()).rejects.toMatchObject({ code: "promotions_in_flight" });
    land();
    expect(await promotion).toEqual({ promoted: true });
    expect(await everything()).toEqual(["orders/ord-1/photo.jpg"]);
    expect((await finalize()).status).toBe("FINAL");
    expect(await everything()).toEqual([]);
  });
});

describe("the start of a deletion", () => {
  it("empties every bucket of every kind of media at once, for this order only", async () => {
    for (const bucket of [media, backup]) {
      for (const root of ["orders", "staging", "tmp"]) {
        await bucket.putObject(`${root}/ord-1/file`, "x");
        await bucket.putObject(`${root}/ord-10/keep`, "x");
        bucket.startMultipartUpload(`${root}/ord-1/part`);
      }
      await bucket.deleteObject("orders/ord-1/file"); // In the backup, the version stays behind a marker.
    }
    await media.putObject("checkpoints/ord-1/head", "x"); // Not media: outside the three prefixes.
    expect(await fence.initiateDeletion(ORDER)).toMatchObject({
      deletionState: "DELETING",
      orderGeneration: 2,
      durableDeleteRecorded: true,
      firstSweepDoneAtMs: START_MS,
    });
    const kept = ["orders/ord-10/keep", "staging/ord-10/keep", "tmp/ord-10/keep"];
    expect(await everything()).toEqual(["checkpoints/ord-1/head", ...kept, ...kept]);
    expect(await receipt()).toMatchObject({ revision: 1, status: "PROVISIONAL", internalPrefixEmptyVerifiedAt: null });
  });

  it("is final: the order id never opens again, and a repeat changes nothing", async () => {
    const first = await fence.initiateDeletion(ORDER);
    expect(await fence.initiateDeletion(ORDER)).toEqual(first);
    await expect(fence.registerActiveOrder(ORDER)).rejects.toThrow("terminal (DELETING)");
    await close();
    nowMs += HORIZON_MS;
    await finalize();
    await expect(fence.registerActiveOrder(ORDER)).rejects.toThrow("terminal (DELETED)");
    expect(await fence.initiateDeletion(ORDER)).toEqual(await order());
    expect(await store.listSweeps(ORDER)).toHaveLength(2);
  });

  it("refuses an order id that would put one order's files inside another's prefix", async () => {
    for (const orderId of ["", "a/b", "..", "a b"]) {
      await expect(fence.registerActiveOrder(orderId)).rejects.toThrow("Invalid order id");
    }
  });

  it("removes nothing before DELETE_ORDER is durable, and refuses new uploads all the same", async () => {
    await stagedPhoto();
    const down = fenceWith({}, { store: { recordDurableDeleteOrder: fail } });
    await expect(down.initiateDeletion(ORDER)).rejects.toThrow("connection lost");
    expect(await order()).toMatchObject({ deletionState: "DELETING", durableDeleteRecorded: false });
    expect(await everything()).toHaveLength(1);
    await expect(fence.issueSingleKeyStagingGrant(ORDER, 2)).rejects.toThrow("order_state_DELETING");
    await fence.initiateDeletion(ORDER);
    expect(store.durableDeleteLog).toEqual([{ orderId: ORDER, orderGeneration: 2 }]);
    expect(await everything()).toEqual([]);
  });

  it("goes on with the other buckets when one fails, says why, and finishes on a repeat", async () => {
    await promote(await stagedPhoto());
    await backup.putObject("orders/ord-1/photo.jpg", "x");
    const removeMedia = async (items: readonly StoredMedia[]) => {
      await media.removeMedia(items.filter(({ key }) => !key.startsWith("orders/")));
      return fail();
    };
    const sticky = fenceWith({}, { media: { removeMedia } });
    const error = await sticky.initiateDeletion(ORDER).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "media_remains", cause: new Error("connection lost") });
    expect(await everything()).toEqual(["orders/ord-1/photo.jpg"]);
    expect((await order()).firstSweepDoneAtMs).toBeUndefined();
    await fence.initiateDeletion(ORDER);
    expect((await order()).firstSweepDoneAtMs).toBe(START_MS);
  });

  it("believes the listing, not a lost answer to a delete", async () => {
    await stagedPhoto();
    const lost = fenceWith({}, { media: { removeMedia: async (items) => (await media.removeMedia(items), fail()) } });
    expect((await lost.initiateDeletion(ORDER)).firstSweepDoneAtMs).toBe(START_MS);
  });

  it("is no error when another call finishes the first sweep in the meantime", async () => {
    const late = fenceWith(
      {},
      { store: { beginSweep: async (request) => (await fence.initiateDeletion(ORDER), store.beginSweep(request)) } },
    );
    expect((await late.initiateDeletion(ORDER)).firstSweepDoneAtMs).toBe(START_MS);
    expect(await store.listSweeps(ORDER)).toHaveLength(1);
  });

  it("asks for the jobs to be cancelled and depends on nothing that comes of it", async () => {
    const rejections: unknown[] = [];
    const note = (error: unknown) => rejections.push(error);
    process.on("unhandledRejection", note);
    try {
      const cancelJobs = vi.fn<(orderId: string) => Promise<void>>();
      cancelJobs.mockReturnValueOnce(new Promise(() => {})); // Never answers.
      cancelJobs.mockRejectedValueOnce(new Error("queue down"));
      cancelJobs.mockImplementationOnce(() => {
        throw new Error("no queue");
      });
      const onCancelFailure = vi.fn(() => {
        throw new Error("no log either");
      });
      const cancelling = fenceWith({ jobs: { cancelJobs }, onCancelFailure });
      for (let i = 0; i < 3; i++) await cancelling.initiateDeletion(ORDER);
      expect(cancelJobs.mock.calls).toEqual([[ORDER], [ORDER], [ORDER]]);
      await new Promise((resolve) => setImmediate(resolve));
      expect(onCancelFailure.mock.calls).toEqual([[new Error("queue down")], [new Error("no queue")]]);
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", note);
    }
  });
});

describe("a deletion that is over", () => {
  it("does not ask for the jobs to be cancelled again", async () => {
    const cancelJobs = vi.fn(async () => {});
    const cancelling = fenceWith({ jobs: { cancelJobs } });
    await waitedOut();
    await finalize();
    expect(await cancelling.initiateDeletion(ORDER)).toMatchObject({ deletionState: "DELETED" });
    expect(cancelJobs).not.toHaveBeenCalled();
  });
});

describe("the sweeps on the in-memory store", () =>
  checkSweepRecords(async () => ({ store, clock: { nowMs: () => nowMs, advance: async (ms) => void (nowMs += ms) } })));

describe("the second sweep", () => {
  it("never starts a deletion", async () => {
    await expect(finalize()).rejects.toThrow("not being deleted");
    await expect(finalize(fence, "ord-2")).rejects.toThrow("not being deleted");
    expect((await order()).deletionState).toBe("ACTIVE");
  });

  it("waits until the list of external copies is closed and the horizon has passed", async () => {
    await fence.initiateDeletion(ORDER);
    nowMs += HORIZON_MS - 1;
    await expect(finalize()).rejects.toMatchObject({ code: "external_copies_not_closed", retryAtMs: undefined });
    await close();
    const retryAtMs = START_MS + HORIZON_MS;
    await expect(finalize()).rejects.toMatchObject({ code: "horizon_not_passed", retryAtMs });
    nowMs = retryAtMs;
    expect(await finalize()).toMatchObject({ status: "FINAL", finalizedAt: new Date(retryAtMs).toISOString() });
    expect((await order()).deletionState).toBe("DELETED");
  });

  it("removes what arrived after the first one", async () => {
    await waitedOut();
    await media.putObject("staging/ord-1/1/1", "slow upload");
    expect((await finalize()).status).toBe("FINAL");
    expect(await everything()).toEqual([]);
    expect(await store.listIncidents(ORDER)).toEqual([]);
  });

  const kinds: StoredMedia[] = [
    { kind: "object", key: "staging/ord-1/1/1" },
    { kind: "version", key: "staging/ord-1/1/1", id: "v" },
    { kind: "delete_marker", key: "staging/ord-1/1/1", id: "v" },
    { kind: "multipart_upload", key: "staging/ord-1/1/1", id: "u" },
  ];
  it.each(kinds.flatMap((item) => [["media", item] as const, ["backup", item] as const]))(
    "proves nothing while the %s bucket still shows one $kind",
    async (name, item) => {
      await waitedOut();
      const listMedia = async function* (prefix: string) {
        if (item.key.startsWith(prefix)) yield item;
      };
      await expect(finalize(fenceWith({}, { [name]: { listMedia } }))).rejects.toMatchObject({ code: "media_remains" });
      expect(await receipt()).toMatchObject({ status: "PROVISIONAL", internalPrefixEmptyVerifiedAt: null });
      expect((await order()).deletionState).toBe("DELETING");
      expect((await store.listSweeps(ORDER)).at(-1)).toMatchObject({ kind: "second", result: { leftovers: 1 } });
      expect((await finalize()).status).toBe("FINAL");
    },
  );

  it.each(["media", "backup"] as const)("records no result when a listing of the %s bucket breaks off", async (name) => {
    await waitedOut();
    const bucket = name === "media" ? media : backup;
    let listings = 0;
    const listMedia = async function* (prefix: string) {
      yield* bucket.listMedia(prefix);
      // The three prefixes were listed once for the removal. This is the listing that would be the proof.
      if (++listings > 3) throw new Error("page 2 failed");
    };
    await expect(finalize(fenceWith({}, { [name]: { listMedia } }))).rejects.toThrow("page 2 failed");
    expect((await store.listSweeps(ORDER)).at(-1)).not.toHaveProperty("result");
    expect((await finalize()).status).toBe("FINAL");
  });

  // The id of the second one begins with the id of the order.
  it.each(["ord-2", "ord-10", "ord-1x"].flatMap((id) => [["media", id] as const, ["backup", id] as const]))(
    "removes and proves nothing when the %s bucket answers with a file of %s",
    async (name, otherId) => {
      const bucket = name === "media" ? media : backup;
      const key = `staging/${otherId}/1/1`;
      await bucket.putObject(key, "x");
      const listMedia = async function* (prefix: string) {
        if (prefix.startsWith("staging/")) yield* bucket.listMedia(`staging/${otherId}`);
      };
      const confused = fenceWith({}, { [name]: { listMedia } });
      await expect(confused.initiateDeletion(ORDER)).rejects.toThrow("outside the prefix");
      expect((await order()).firstSweepDoneAtMs).toBeUndefined();
      await waitedOut();
      await expect(finalize(confused)).rejects.toThrow("outside the prefix");
      expect((await order()).deletionState).toBe("DELETING");
      expect(await bucket.keys()).toEqual([key]);
    },
  );

  it("removes the files that were listed, also when the listing goes on with the same object", async () => {
    const [own, sibling] = ["orders/ord-1/photo.jpg", "orders/ord-10/photo.jpg"];
    const reusing: Partial<MediaBucket> = {
      async *listMedia(prefix) {
        const entry: StoredMedia = { kind: "object", key: "" };
        for await (const { key } of media.listMedia(prefix)) yield Object.assign(entry, { key });
        entry.key = sibling!;
      },
    };
    for (const key of [own!, sibling!]) await media.putObject(key, "photo");
    await fenceWith({}, { media: reusing }).initiateDeletion(ORDER);
    expect(await media.keys()).toEqual([sibling]);
  });

  it("covers each of several other buckets, and so does every other step", async () => {
    const others = [false, true, false].map((keepsVersions) => new InMemoryMediaBucket(() => new Date(nowMs), { keepsVersions }));
    const wide = new RaceFreeDeletionFence({ media, others }, store, { limits: LIMITS });
    for (const [index, bucket] of others.entries()) {
      const orderId = `wide-${index}`;
      const [first, late, stray] = ["orders", "staging", "tmp"].map((root) => `${root}/${orderId}/file`) as [string, string, string];
      const print = { copyId: `print-${index}`, kind: "print_vendor" } as const;
      const failing = overriding<SweepableBucket>(bucket, {
        async *listMedia() {
          yield await fail();
        },
      });
      const allButOne = others.map((other) => (other === bucket ? failing : other));
      const blind = new RaceFreeDeletionFence({ media, others: allButOne }, store, { limits: LIMITS });
      await wide.registerActiveOrder(orderId);
      await bucket.putObject(first, "x");
      await expect(blind.initiateDeletion(orderId)).rejects.toThrow("connection lost");
      await wide.initiateDeletion(orderId);
      expect(await bucket.keys()).toEqual([]);

      await close(orderId, print);
      nowMs += HORIZON_MS;
      await bucket.putObject(late, "x");
      await expect(finalize(blind, orderId)).rejects.toThrow("connection lost");
      expect((await finalize(wide, orderId)).status).toBe("PROVISIONAL");
      expect(await bucket.keys()).toEqual([]);

      await bucket.putObject(stray, "x");
      const confirmation = { orderId, copyId: print.copyId, confirmedBy: "vendor", evidenceRef: "statement-1" };
      await expect(wide.confirmExternalDeletion(confirmation)).rejects.toMatchObject({ name: "OrphanedMediaError", removed: true });
      expect((await finalize(wide, orderId)).status).toBe("FINAL");
      await bucket.putObject(stray, "x");
      expect(await wide.scanForOrphans()).toMatchObject({ cleaned: [orderId] });
      expect(await bucket.keys()).toEqual([]);
    }
  });

  it("gives the reason of the store when a clean result is refused", async () => {
    await waitedOut();
    const moved = fenceWith(
      {},
      {
        store: {
          async recordSweep(request) {
            await store.beginDeletion({ orderId: ORDER, horizonMs: 2 * HORIZON_MS });
            return store.recordSweep(request);
          },
        },
      },
    );
    await expect(finalize(moved)).rejects.toMatchObject({ code: "horizon_moved" });
    expect((await order()).deletionState).toBe("DELETING");
  });
});

describe("receipts", () => {
  it("become FINAL with the last of several confirmations, also when they come at once", async () => {
    await authorize(PRINT);
    await waitedOut(COMPOSITE);
    expect(await finalize()).toMatchObject({
      status: "PROVISIONAL",
      externalCopies: { print_vendor: "outstanding", downloaded_print_composite: "outstanding" },
    });
    nowMs += 1000;
    await Promise.all([confirm(PRINT), confirm(COMPOSITE)]);
    expect(await receipt()).toMatchObject({ status: "FINAL", finalizedAt: new Date(nowMs).toISOString() });
    const sweeps = await store.listSweeps(ORDER);
    expect(await confirm(PRINT)).toEqual(await receipt());
    expect(await finalize()).toEqual(await receipt());
    expect(await store.listSweeps(ORDER)).toEqual(sweeps);
  });

  it("belong to the order whose copy was confirmed, whatever the request says when it is read again", async () => {
    await waitedOut(PRINT);
    await finalize();
    const fields = { orderId: ORDER, copyId: PRINT.copyId, confirmedBy: "vendor", evidenceRef: "statement-1" };
    const reads: string[] = [];
    const request = new Proxy(fields, {
      get(target, property: keyof typeof fields) {
        const isFirst = !reads.includes(property);
        reads.push(property);
        return isFirst ? target[property] : "another";
      },
    });
    expect(await fence.confirmExternalDeletion(request)).toMatchObject({ orderId: ORDER, status: "FINAL" });
    expect(await store.listExternalCopies(ORDER)).toMatchObject({
      copies: [{ copyId: PRINT.copyId, confirmation: { confirmedBy: "vendor", evidenceRef: "statement-1" } }],
    });
    expect(reads.sort()).toEqual(Object.keys(fields).sort());
  });

  it("never become FINAL through a confirmation before the second sweep", async () => {
    await authorize(PRINT);
    expect(await confirm(PRINT)).toBeNull();
    await fence.initiateDeletion(ORDER);
    await close(ORDER, COMPOSITE);
    nowMs += HORIZON_MS;
    expect(await confirm(COMPOSITE)).toMatchObject({ status: "PROVISIONAL", horizonSatisfied: false });
    expect((await finalize()).status).toBe("FINAL");
  });

  it("keep the confirmation but do not become FINAL when media turned up again", async () => {
    await waitedOut(PRINT);
    await finalize();
    media.startMultipartUpload("staging/ord-1/1/stray");
    await expect(confirm(PRINT)).rejects.toMatchObject({ name: "OrphanedMediaError", removed: true });
    expect(await everything()).toEqual([]);
    expect(await receipt()).toMatchObject({
      status: "PROVISIONAL",
      internalPrefixEmptyVerifiedAt: null,
      externalCopies: { print_vendor: "confirmed" },
    });
    // Another confirmation is not the decision to go on after a finding.
    expect((await confirm(PRINT))?.status).toBe("PROVISIONAL");
    expect((await finalize()).status).toBe("FINAL");
  });

  it("record media that a repeated second sweep finds, instead of removing it silently", async () => {
    await waitedOut(PRINT);
    await finalize();
    await backup.putObject("orders/ord-1/late", "x");
    await expect(finalize()).rejects.toMatchObject({ name: "OrphanedMediaError", removed: true });
    expect((await store.listSweeps(ORDER)).at(-1)).toMatchObject({ result: { leftovers: 1 } });
    expect(await receipt()).toMatchObject({ status: "PROVISIONAL", internalPrefixEmptyVerifiedAt: null });
  });

  it("that are FINAL are only repeated: what arrives later is found by the orphan scan alone", async () => {
    await waitedOut(PRINT);
    await finalize();
    await confirm(PRINT);
    const final = await receipt();
    expect(final.status).toBe("FINAL");
    await media.putObject("orders/ord-1/late", "x");
    const listMedia = vi.fn(media.listMedia.bind(media));
    const watched = fenceWith({}, { media: { listMedia } });
    expect(await finalize(watched)).toEqual(final);
    expect(await confirm(PRINT, watched)).toEqual(final);
    await watched.initiateDeletion(ORDER);
    expect(listMedia).not.toHaveBeenCalled();
    expect(await everything()).toEqual(["orders/ord-1/late"]);
    expect(await watched.scanForOrphans()).toMatchObject({ cleaned: [ORDER] });
    expect(await receipt()).toMatchObject({ status: "PROVISIONAL", correctsRevision: final.revision });
  });

  it("carry what the deletion email accepts once they are sendable, and not before", async () => {
    const email = async () => {
      const current = await receipt();
      if (isSendableDeletionReceipt(current)) return toDeletionReceiptInput(current);
      expect(() => toDeletionReceiptInput(current as never)).toThrow();
      return null;
    };
    await waitedOut(PRINT);
    expect(await email()).toBeNull();
    await finalize();
    expect(await email()).toMatchObject({ status: "PROVISIONAL", receiptId: "del-ord-1-g2" });
    await confirm(PRINT);
    expect(await email()).toMatchObject({ status: "FINAL" });
  });
});

describe("the orphan scan", () => {
  async function deletedOrder(orderId = ORDER, ...copies: ExternalCopyId[]): Promise<void> {
    await fence.registerActiveOrder(orderId);
    await fence.initiateDeletion(orderId);
    await close(orderId, ...copies);
    nowMs += HORIZON_MS;
    await finalize(fence, orderId);
  }

  it("records and removes media of DELETED orders in every bucket, and touches nothing else", async () => {
    await deletedOrder();
    const final = await receipt();
    for (const orderId of ["ord-2", "ord-3"]) await fence.registerActiveOrder(orderId);
    await fence.initiateDeletion("ord-3");
    const kept = ["orders/ord-9/a", "staging/ord-2/1/1", "staging/ord-3/1/1"];
    for (const key of [...kept, "tmp/ord-1/late"]) await media.putObject(key, "x");
    await backup.putObject("orders/ord-1/late", "x");
    const nothing = { cleaned: [], failed: [], unclear: [], unknownOrders: ["ord-9"] };
    expect(await fence.scanForOrphans()).toEqual({ ...nothing, cleaned: [ORDER] });
    expect(await everything()).toEqual(kept);

    // The FINAL receipt was wrong: it is contradicted, and no scan corrects it on its own.
    expect(await store.listIncidents(ORDER)).toEqual([
      { contradictsRevision: final.revision, detectedAtMs: nowMs, externalCopyIds: [], leftovers: 2 },
    ]);
    expect(await fence.scanForOrphans()).toEqual(nothing);
    expect(await receipt()).toMatchObject({ status: "PROVISIONAL", correctsRevision: final.revision });
    expect(await finalize()).toMatchObject({ status: "FINAL", correctsRevision: final.revision });
  });

  it("goes on when one order cannot be cleaned, and keeps what it found on record", async () => {
    for (const orderId of [ORDER, "ord-2"]) {
      await deletedOrder(orderId);
      await media.putObject(`staging/${orderId}/1/1`, "x");
    }
    const removeMedia = (items: readonly StoredMedia[]) =>
      items.some(({ key }) => key.includes(ORDER)) ? fail() : media.removeMedia(items);
    expect(await fenceWith({}, { media: { removeMedia } }).scanForOrphans()).toMatchObject({
      cleaned: ["ord-2"],
      failed: [ORDER],
    });
    expect(await store.listIncidents(ORDER)).toHaveLength(1);
    const recordSweep = fail;
    expect(await fenceWith({}, { store: { recordSweep } }).scanForOrphans()).toMatchObject({ failed: [ORDER] });
    // Not on record, so not removed either.
    expect(await everything()).toEqual(["staging/ord-1/1/1"]);
  });

  it("reports a folder that cannot belong to an order, without asking the store about it", async () => {
    await media.putObject("tmp/not an id/x", "x");
    await media.putObject("staging//x", "x");
    const getOrder = fail;
    expect(await fenceWith({}, { store: { getOrder } }).scanForOrphans()).toEqual({
      cleaned: [],
      failed: [],
      unclear: [],
      unknownOrders: ["", "not an id"],
    });
    expect(await everything()).toEqual(["staging//x", "tmp/not an id/x"]);
  });

  it("reports a file beside the folders, also with the name of a finished order", async () => {
    await deletedOrder();
    await media.putObject("orders/ord-1", "x");
    expect(await fence.scanForOrphans()).toEqual({ cleaned: [], failed: [], unclear: [], unknownOrders: ["orders/ord-1"] });
    expect(await everything()).toEqual(["orders/ord-1"]);
  });

  it("does not take an empty second listing for an answer", async () => {
    await deletedOrder();
    const receipts = await store.listReceiptRevisions(ORDER);
    const flickering = async function* (prefix: string) {
      if (prefix === "staging/") yield { kind: "object", key: "staging/ord-1/1/1" } as const;
    };
    expect(await fenceWith({}, { media: { listMedia: flickering } }).scanForOrphans()).toEqual({
      cleaned: [],
      failed: [],
      unclear: [ORDER],
      unknownOrders: [],
    });
    expect(await store.listReceiptRevisions(ORDER)).toEqual(receipts);
  });

  it("fails as a whole when a bucket cannot be listed", async () => {
    const listMedia = async function* (): AsyncIterable<StoredMedia> {
      throw new Error("access denied");
    };
    await expect(fenceWith({}, { backup: { listMedia } }).scanForOrphans()).rejects.toThrow("access denied");
  });
});

describe("the in-memory bucket", () => {
  async function listed(bucket: MediaBucket, prefix: string): Promise<StoredMedia[]> {
    const all: StoredMedia[] = [];
    for await (const item of bucket.listMedia(prefix)) all.push(item);
    return all;
  }

  it("lists open uploads before objects or versions", async () => {
    for (const bucket of [media, backup]) {
      await bucket.putObject("tmp/ord-1/a", "data");
      bucket.startMultipartUpload("tmp/ord-1/b");
      expect((await listed(bucket, "tmp/")).map(item => item.kind)).toEqual([
        "multipart_upload", bucket === media ? "object" : "version",
      ]);
    }
  });

  it("removes exactly the versions it is given", async () => {
    await backup.putObject("tmp/ord-1/a", "old");
    const [old] = await listed(backup, "tmp/");
    await backup.putObject("tmp/ord-1/a", "new");
    await backup.deleteObject("tmp/ord-1/a");
    await backup.removeMedia([old!]);
    const left = await listed(backup, "tmp/");
    expect(left.map(({ kind }) => kind)).toEqual(["version", "delete_marker"]);
  });
});

describe("a crash", () => {
  /** The n-th call to the store or a bucket fails, before or after it took effect. */
  function breakingAt(n: number, when: "before" | "after") {
    let calls = 0;
    const breaking = <T extends object>(target: T): T =>
      new Proxy(target, {
        get(_, property) {
          const method: unknown = Reflect.get(target, property);
          if (typeof method !== "function") return method;
          if (property === "listMedia") {
            return async function* (prefix: string) {
              const breaks = ++calls === n;
              if (breaks && when === "before") throw new Error("crash");
              yield* (target as unknown as MediaBucket).listMedia(prefix);
              if (breaks) throw new Error("crash");
            };
          }
          return async (...args: unknown[]) => {
            const breaks = ++calls === n;
            if (breaks && when === "before") throw new Error("crash");
            const answer: unknown = await method.apply(target, args);
            if (breaks) throw new Error("crash");
            return answer;
          };
        },
      });
    const broken = new RaceFreeDeletionFence({ media: breaking(media), others: [breaking(backup)] }, breaking(store), {
      limits: LIMITS,
    });
    return { broken, reached: () => calls >= n };
  }

  it.each(["before", "after"] as const)("at any call, %s it took effect, is repaired by a repeat", async (when) => {
    const steps: Array<{ prepare: (id: string) => Promise<unknown>; step: (f: RaceFreeDeletionFence, id: string) => Promise<unknown> }> = [
      { prepare: async () => {}, step: (f, id) => f.initiateDeletion(id) },
      {
        prepare: async (id) => {
          await fence.initiateDeletion(id);
          await store.closeExternalCopies({ orderId: id, copies: [{ copyId: `print-${id}`, kind: "print_vendor" }] });
          await media.putObject(`staging/${id}/1/2`, "late");
          nowMs += HORIZON_MS;
        },
        step: (f, id) => f.finalizeSweepAndIssueReceipt({ orderId: id }),
      },
      {
        prepare: (id) => fence.finalizeSweepAndIssueReceipt({ orderId: id }),
        step: (f, id) =>
          f.confirmExternalDeletion({ orderId: id, copyId: `print-${id}`, confirmedBy: "vendor", evidenceRef: "s-1" }),
      },
    ];
    let broken = 0;
    for (let crashedStep = 0; crashedStep < steps.length; crashedStep++) {
      for (let n = 1; ; n++) {
        const id = `crash-${when}-${crashedStep}-${n}`;
        await fence.registerActiveOrder(id);
        await media.putObject(`orders/${id}/photo.jpg`, "x");
        await backup.putObject(`orders/${id}/photo.jpg`, "x");
        let reached = true;
        for (const [index, { prepare, step }] of steps.entries()) {
          await prepare(id);
          if (index === crashedStep) {
            const crash = breakingAt(n, when);
            const failed = await step(crash.broken, id).then(
              () => false,
              () => true,
            );
            reached = crash.reached();
            if (failed) broken++;
            if ((await receipt(id))?.status === "FINAL") expect(await everything()).toEqual([]);
          }
          await step(fence, id);
        }
        expect(await receipt(id)).toMatchObject({ status: "FINAL", orderGeneration: 2 });
        expect(await store.listIncidents(id)).toEqual([]);
        expect(await everything()).toEqual([]);
        if (!reached) break;
      }
    }
    expect(broken).toBeGreaterThan(30);
  });
});
