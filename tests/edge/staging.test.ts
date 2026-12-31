import { beforeEach, describe, expect, it } from "vitest";
import { InMemoryDurableDeletionStore, InMemoryMediaBucket, RaceFreeDeletionFence } from "../../src/deletion/fence.js";
import { MediaUrlMinter, UPLOAD_GRANT_MAX_SECONDS, type UploadGrant } from "../../src/edge/presign.js";
import { R2ObjectStore } from "../../src/edge/r2.js";
import {
  deletionHorizonSeconds,
  promoteStagedUpload,
  sweepMediaOrphans,
  verifyStagedObject,
} from "../../src/edge/staging.js";
import { ACCOUNT, Clock, CREDENTIALS, FakeR2 } from "./support.js";

const BUCKET = "media-test";
const LIMITS = { maxJobRuntimeSeconds: 900, maxUploadTransferSeconds: 600, clockSkewSeconds: 30 };
const NO_COPIES = {
  ai_vendor: "confirmed",
  downloaded_print_composite: "confirmed",
  print_vendor: "confirmed",
} as const;

describe("deletionHorizonSeconds", () => {
  it("adds the grant, the job, the upload and the clocks", () => {
    expect(UPLOAD_GRANT_MAX_SECONDS).toBe(120);
    expect(deletionHorizonSeconds(LIMITS)).toBe(1650);
    expect(deletionHorizonSeconds({ ...LIMITS, maxJobRuntimeSeconds: 0, clockSkewSeconds: 0 })).toBe(720);
  });

  it.each(["maxJobRuntimeSeconds", "maxUploadTransferSeconds", "clockSkewSeconds"])("needs a usable %s", (name) => {
    for (const value of [undefined, Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      expect(() => deletionHorizonSeconds({ ...LIMITS, [name]: value })).toThrow(name);
    }
  });

  it("refuses the claim that an upload takes no time", () => {
    expect(() => deletionHorizonSeconds({ ...LIMITS, maxUploadTransferSeconds: 0 })).toThrow("maxUploadTransferSeconds");
  });
});

describe("staged uploads", () => {
  let clock: Clock;
  let r2: FakeR2;
  let objects: R2ObjectStore;
  let bucket: InMemoryMediaBucket;
  let orders: InMemoryDurableDeletionStore;
  let fence: RaceFreeDeletionFence;
  let grant: UploadGrant;

  beforeEach(async () => {
    clock = new Clock();
    r2 = new FakeR2(clock);
    objects = new R2ObjectStore({
      accountId: ACCOUNT,
      bucket: BUCKET,
      credentials: CREDENTIALS,
      fetch: r2.fetch,
      now: clock.now,
      random: () => 0,
      sleep: async () => {},
    });
    const now = () => new Date(clock.ms);
    bucket = new InMemoryMediaBucket(now);
    orders = new InMemoryDurableDeletionStore();
    fence = new RaceFreeDeletionFence(bucket, orders, { now, maxGrantHorizonMs: deletionHorizonSeconds(LIMITS) * 1000 });
    await fence.registerActiveOrder("ord-1");
    grant = await new MediaUrlMinter({
      accountId: ACCOUNT,
      bucket: BUCKET,
      credentials: CREDENTIALS,
      orders,
      maxUploadBytes: { "image/jpeg": 5000 },
      now: clock.now,
    }).mintUpload({ orderId: "ord-1", generation: 1, attempt: 1, contentType: "image/jpeg", contentLength: 10 });
  });

  /** The bytes land now, whenever the request started. Both fakes stand for the one real bucket. */
  async function finishUpload({ size = 10, type = "image/jpeg" } = {}) {
    r2.objects.set(`/${BUCKET}/${grant.key}`, {
      body: new Uint8Array(size),
      etag: '"e1"',
      headers: { "content-type": type },
      modifiedMs: clock.ms,
    });
    await bucket.putObject(grant.key, "photo");
  }
  const promote = (over: Partial<Parameters<typeof promoteStagedUpload>[0]> = {}) =>
    promoteStagedUpload({ objects, fence, orderId: "ord-1", generation: 1, grant, finalFilename: "photo.jpg", ...over });
  const finalize = () => fence.finalizeSweepAndIssueReceipt({ orderId: "ord-1", externalCopies: NO_COPIES });
  const files = async () => [...(await bucket.listPrefix("staging/")), ...(await bucket.listPrefix("orders/"))];

  it("promotes exactly what was granted", async () => {
    clock.ms += 60_000;
    await finishUpload();
    expect(await verifyStagedObject(objects, grant)).toEqual({ ok: true, etag: '"e1"' });
    expect(await promote()).toMatchObject({ promoted: true });
    expect(await bucket.listPrefix("orders/")).toEqual(["orders/ord-1/photo.jpg"]);
  });

  it.each([
    ["missing", async () => {}],
    ["size_mismatch", () => finishUpload({ size: 11 })],
    ["size_mismatch", () => finishUpload({ size: 9 })],
    ["content_type_mismatch", () => finishUpload({ type: "text/html" })],
    [
      "late_upload",
      () => {
        clock.ms = grant.expiresAtMs;
        return finishUpload();
      },
    ],
  ])("never promotes an upload that is %s", async (reason, upload) => {
    await upload();
    expect(await promote()).toEqual({ promoted: false, reason });
    expect(await bucket.listPrefix("orders/")).toEqual([]);
  });

  it("does not take a storage error for a good upload", async () => {
    await finishUpload();
    r2.before = () => new Response(null, { status: 503 });
    await expect(promote()).rejects.toThrow();
    expect(await bucket.listPrefix("orders/")).toEqual([]);
  });

  it.each(["", "my photo.jpg", "../ord-2/photo.jpg", ".hidden"])("never promotes to a name it could not serve: '%s'", async (finalFilename) => {
    await finishUpload();
    expect(await promote({ finalFilename })).toEqual({ promoted: false, reason: "invalid_filename" });
    expect(await bucket.listPrefix("orders/")).toEqual([]);
  });

  it("takes a grant only for its own order and generation", async () => {
    await finishUpload();
    const keyed = (key: string) => promote({ grant: { ...grant, key } });
    expect(await promote({ generation: 2 })).toEqual({ promoted: false, reason: "wrong_order" });
    expect(await promote({ orderId: "ord" })).toEqual({ promoted: false, reason: "wrong_order" });
    for (const key of ["orders/ord-1/1/1", "staging/ord-1/1/", "staging/ord-1/1/1/x", "staging/ord-1/1/../2"]) {
      expect(await keyed(key)).toEqual({ promoted: false, reason: "wrong_order" });
    }
  });

  it("an upload that finishes after its grant expired is swept, and no receipt is FINAL before that", async () => {
    // Started at 119 s, so the store accepted it. The order is deleted at 119 s too.
    clock.ms += 119_000;
    await fence.initiateDeletion("ord-1");
    const deletedAt = clock.ms;
    await bucket.deleteAllUnderPrefix("staging/ord-1/"); // The first sweep finds nothing.

    clock.ms = deletedAt + 300_000; // The old limit.
    await expect(finalize()).rejects.toThrow();

    clock.ms = deletedAt + 599_000;
    await finishUpload();
    expect(await promote()).toEqual({ promoted: false, reason: "late_upload" });
    // Even a store that reports the start of the upload cannot get it past the fence.
    r2.objects.get(`/${BUCKET}/${grant.key}`)!.modifiedMs = grant.expiresAtMs - 1000;
    expect(await promote()).toMatchObject({ promoted: false });
    expect(await files()).toEqual([grant.key]);

    clock.ms = deletedAt + deletionHorizonSeconds(LIMITS) * 1000 - 1;
    await expect(finalize()).rejects.toThrow();
    expect(await files()).toEqual([grant.key]);
    clock.ms += 1;
    expect(await finalize()).toMatchObject({ status: "FINAL" });
    expect(await files()).toEqual([]);
  });

  it("the orphan scan removes what arrived after a deletion, and only that", async () => {
    await fence.registerActiveOrder("ord-2");
    await fence.registerActiveOrder("ord-3");
    await fence.initiateDeletion("ord-1");
    clock.ms += deletionHorizonSeconds(LIMITS) * 1000;
    await finalize();
    await fence.initiateDeletion("ord-3");
    await bucket.putObject(grant.key, "longer than anyone promised");
    await bucket.putObject("orders/ord-1/late.jpg", "x");
    for (const key of ["staging/ord-2/1/1", "staging/ord-3/1/1", "orders/ord-9/a.jpg"]) await bucket.putObject(key, "x");
    expect(await sweepMediaOrphans({ bucket, orders })).toEqual({ cleaned: ["ord-1"], unknownOrders: ["ord-9"] });
    expect((await files()).sort()).toEqual(["orders/ord-9/a.jpg", "staging/ord-2/1/1", "staging/ord-3/1/1"]);
    expect(await sweepMediaOrphans({ bucket, orders })).toEqual({ cleaned: [], unknownOrders: ["ord-9"] });
  });

  it.each(["listPrefix", "listVersions", "listMultipartUploads"] as const)("the orphan scan finds what only %s shows", async (list) => {
    await fence.initiateDeletion("ord-1");
    clock.ms += deletionHorizonSeconds(LIMITS) * 1000;
    await finalize();
    const deleted: string[] = [];
    const none = async (): Promise<string[]> => [];
    const only = {
      listPrefix: none,
      listVersions: none,
      listMultipartUploads: none,
      [list]: async (root: string) => (root === "staging/" ? [grant.key] : []),
      deleteAllUnderPrefix: async (prefix: string) => {
        deleted.push(prefix);
        return { deletedObjects: 0, deletedVersions: 0, abortedMultiparts: 0 };
      },
    };
    expect(await sweepMediaOrphans({ bucket: only, orders })).toEqual({ cleaned: ["ord-1"], unknownOrders: [] });
    expect(deleted).toEqual(["staging/ord-1/"]);
  });
});
