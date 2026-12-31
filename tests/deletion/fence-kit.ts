import { expect, it } from "vitest";
import {
  InMemoryMediaBucket,
  OrphanedMediaError,
  RaceFreeDeletionFence,
  type DurableDeletionStore,
  type MediaBucket,
  type StoredMedia,
} from "../../src/deletion/fence.js";

export interface Clock {
  nowMs(): number;
  advance(ms: number): Promise<void>;
}

const LIMITS = {
  maxTokenLifeSeconds: 120,
  maxJobRuntimeSeconds: 300,
  maxUploadTransferSeconds: 200,
  clockSkewSeconds: 5,
  transactionDelaySeconds: 5,
};
const HORIZON_MS = 630_000;

/** What the sweeps of the fence leave on record. Every store has to give the same answers. */
export function checkSweepRecords(open: () => Promise<{ store: DurableDeletionStore; clock: Clock }>): void {
  /** A fence, and the same one with another way to list the media bucket. */
  const openFence = async (orderId: string) => {
    const { store, clock } = await open();
    const now = () => new Date(clock.nowMs());
    const media = new InMemoryMediaBucket(now);
    const backup = new InMemoryMediaBucket(now, { keepsVersions: true });
    const listingWith = (listMedia: MediaBucket["listMedia"]) => {
      const bucket: MediaBucket = {
        listMedia,
        removeMedia: (items) => media.removeMedia(items),
        copyObject: (...args) => media.copyObject(...args),
      };
      return new RaceFreeDeletionFence({ media: bucket, others: [backup] }, store, { limits: LIMITS });
    };
    const fence = listingWith((prefix) => media.listMedia(prefix));
    await fence.registerActiveOrder(orderId);
    const start = async () => {
      await fence.initiateDeletion(orderId);
      await store.closeExternalCopies({ orderId, copies: [] });
      await clock.advance(HORIZON_MS);
    };
    const finish = async () =>
      expect(await fence.finalizeSweepAndIssueReceipt({ orderId })).toMatchObject({ status: "FINAL" });
    const keys = async () => [...(await media.keys()), ...(await backup.keys())];
    return { store, clock, media, backup, fence, listingWith, start, finish, keys };
  };

  const cases = (["first", "second"] as const).flatMap((kind) =>
    (["before", "after"] as const).flatMap((when) => [true, false].map((isLate) => ({ kind, when, isLate }))),
  );
  it.each(cases)(
    "a $kind sweep that waits $when its first listing while another call finishes the deletion (late file: $isLate)",
    async ({ kind, when, isLate }) => {
      const orderId = `paused-${kind}-${when}-${isLate}`;
      const { store, clock, media, listingWith, start, finish, keys } = await openFence(orderId);
      let resume!: () => void;
      let arrive!: () => void;
      const resumed = new Promise<void>((resolve) => (resume = resolve));
      const arrived = new Promise<void>((resolve) => (arrive = resolve));
      let lists = 0;
      const waiting = listingWith(async function* (prefix) {
        const isFirst = lists++ === 0;
        const listed: StoredMedia[] = [];
        if (when === "after") for await (const item of media.listMedia(prefix)) listed.push(item);
        if (isFirst) {
          arrive();
          await resumed;
        }
        if (when === "after") yield* listed;
        else yield* media.listMedia(prefix);
      });

      if (kind === "second") await start();
      await media.putObject(`orders/${orderId}/photo.jpg`, "photo");
      const paused =
        kind === "first" ? waiting.initiateDeletion(orderId) : waiting.finalizeSweepAndIssueReceipt({ orderId });
      const outcome = paused.then(
        () => "done",
        (error: unknown) => error,
      );
      await arrived;
      if (kind === "first") await start();
      await finish();
      const { revision } = (await store.getReceipt(orderId))!;
      await clock.advance(1_000);
      if (isLate) await media.putObject(`orders/${orderId}/late.jpg`, "late");
      resume();

      if (isLate) {
        const error = await outcome;
        expect(error).toBeInstanceOf(OrphanedMediaError);
        expect(error).toMatchObject({ removed: true });
        expect(await store.listIncidents(orderId)).toMatchObject([{ contradictsRevision: revision, leftovers: 1 }]);
        expect(await store.getReceipt(orderId)).toMatchObject({ status: "PROVISIONAL", correctsRevision: revision });
        expect(await keys()).toEqual([]);
        await clock.advance(1_000);
        await finish();
      } else {
        // What it had listed was removed before the receipt was written.
        expect(await outcome).toBe("done");
        expect(await store.listIncidents(orderId)).toEqual([]);
        expect(await store.getReceipt(orderId)).toMatchObject({ status: "FINAL", revision });
      }
    },
  );

  it("counts and removes a file once that is listed twice, and every version and bucket for itself", async () => {
    const orderId = "listed-twice";
    const { store, media, backup, listingWith, start, finish, keys } = await openFence(orderId);
    const removed: StoredMedia[][] = [];
    const removeMedia = media.removeMedia.bind(media);
    media.removeMedia = async (items) => {
      removed.push([...items]);
      await removeMedia(items);
    };
    const twice = listingWith(async function* (prefix) {
      yield* media.listMedia(prefix);
      // The same file, with its fields in another order.
      for await (const { key, ...rest } of media.listMedia(prefix)) yield { key, ...rest } as StoredMedia;
    });
    const key = `orders/${orderId}/late.jpg`;
    await start();
    await finish();

    await media.putObject(key, "late");
    expect(await twice.scanForOrphans()).toMatchObject({ cleaned: [orderId] });
    expect(removed).toEqual([[{ kind: "object", key }]]);

    await media.putObject(key, "late");
    media.startMultipartUpload(key);
    media.startMultipartUpload(key);
    await backup.putObject(key, "late");
    await backup.putObject(key, "later");
    await backup.deleteObject(key);
    expect(await twice.scanForOrphans()).toMatchObject({ cleaned: [orderId] });
    expect((await store.listIncidents(orderId)).map(({ leftovers }) => leftovers)).toEqual([1, 6]);
    expect(await keys()).toEqual([]);
  });
}
