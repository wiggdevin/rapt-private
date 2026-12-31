import { inspect } from "node:util";
import { beforeEach, describe, expect, it } from "vitest";
import { InMemoryDurableDeletionStore, RaceFreeDeletionFence, InMemoryMediaBucket } from "../../src/deletion/fence.js";
import { MediaUrlMinter, type UploadDeletionGuard } from "../../src/edge/presign.js";
import { R2ObjectStore } from "../../src/edge/r2.js";
import { deletionHorizonSeconds } from "../../src/edge/staging.js";
import { ACCOUNT, Clock, CREDENTIALS, DELETION, FakeR2 } from "./support.js";

const BUCKET = "media-test";
const BODY = new Uint8Array(1000).fill(7);

describe("signed media URLs", () => {
  let clock: Clock;
  let r2: FakeR2;
  let orders: InMemoryDurableDeletionStore;
  let fence: RaceFreeDeletionFence;
  let minter: MediaUrlMinter;

  beforeEach(async () => {
    clock = new Clock();
    r2 = new FakeR2(clock);
    orders = new InMemoryDurableDeletionStore();
    const now = () => new Date(clock.ms);
    fence = new RaceFreeDeletionFence(new InMemoryMediaBucket(now), orders, {
      now,
      maxGrantHorizonMs: DELETION.fenceHorizonMs,
    });
    await fence.registerActiveOrder("ord-1");
    minter = new MediaUrlMinter({
      accountId: ACCOUNT,
      bucket: BUCKET,
      credentials: CREDENTIALS,
      orders,
      maxUploadBytes: { "image/jpeg": 5000 },
      deletion: DELETION,
      now: clock.now,
    });
  });

  const request = { orderId: "ord-1", generation: 1, attempt: 1, contentType: "image/jpeg", contentLength: 1000 };
  const put = (url: string, headers: Record<string, string>, body = BODY, method = "PUT") =>
    r2.fetch(url, { method, headers, body });

  it("uploads to exactly the staging key the deletion fence sweeps, once", async () => {
    const grant = await minter.mintUpload(request);
    expect(grant.key).toBe((await fence.issueSingleKeyStagingGrant("ord-1", 1)).key);
    expect(grant.expiresAtMs).toBe(clock.ms + 120_000);
    expect((await put(grant.url, grant.headers)).status).toBe(200);
    expect([...r2.objects.keys()]).toEqual([`/${BUCKET}/staging/ord-1/1/1`]);
    expect((await put(grant.url, grant.headers)).status).toBe(412);
  });

  it("is useless for any other key, method, query, type, length or time", async () => {
    const { url, headers } = await minter.mintUpload(request);
    const status = async (...args: Parameters<typeof put>) => (await put(...args)).status;
    expect(await status(url.replace("/ord-1/1/1?", "/ord-1/1/2?"), headers)).toBe(403);
    expect(await status(url.replace("/ord-1/", "/ord-2/"), headers)).toBe(403);
    expect(await status(url.replace("staging/", "orders/"), headers)).toBe(403);
    expect(await status(url.replace(`/${BUCKET}/`, "/other-bucket/"), headers)).toBe(403);
    expect(await status(url, headers, BODY, "DELETE")).toBe(403);
    expect((await r2.fetch(url, { headers })).status).toBe(403);
    expect(await status(`${url}&uploadId=x&partNumber=1`, headers)).toBe(403);
    expect(await status(url.replace("Expires=120", "Expires=9999"), headers)).toBe(403);
    expect(await status(url, { ...headers, "content-type": "text/html" })).toBe(403);
    expect(await status(url, { "content-type": "image/jpeg" })).toBe(403);
    expect(await status(url, headers, new Uint8Array(1001))).toBe(403);
    expect(r2.objects.size).toBe(0);
    clock.ms += 120_000;
    expect(await status(url, headers)).toBe(403);
    clock.ms -= 1;
    expect(await status(url, headers)).toBe(200);
  });

  it("keeps a shorter lifetime, the exact maximum size, and whole seconds of the clock", async () => {
    clock.ms += 999;
    const grant = await minter.mintUpload({ ...request, contentLength: 5000, expiresInSeconds: 30 });
    // The store counts from the signed time, which has no fraction.
    expect(grant.expiresAtMs).toBe(clock.ms - 999 + 30_000);
    expect(new URL(grant.url).searchParams.get("X-Amz-Expires")).toBe("30");
    const read = await minter.mintRead({ orderId: "ord-1", filename: "final.mp4" });
    expect(read.expiresAtMs).toBe(clock.ms - 999 + 300_000);
    expect(new URL(read.url).searchParams.get("X-Amz-Expires")).toBe("300");
  });

  it("refuses a grant for a wrong generation, a missing order and an order being deleted", async () => {
    await expect(minter.mintUpload({ ...request, generation: 2 })).rejects.toMatchObject({ code: "stale_generation" });
    await expect(minter.mintUpload({ ...request, orderId: "ord-9" })).rejects.toMatchObject({ code: "order_not_found" });
    await fence.initiateDeletion("ord-1");
    for (const generation of [1, 2]) {
      await expect(minter.mintUpload({ ...request, generation })).rejects.toMatchObject({ code: "order_not_active" });
    }
    await expect(minter.mintRead({ orderId: "ord-1", filename: "final.mp4" })).rejects.toMatchObject({
      code: "order_not_active",
    });
  });

  it("counts the lifetime from before the order was read", async () => {
    const start = clock.ms;
    const slow = new MediaUrlMinter({
      accountId: ACCOUNT,
      bucket: BUCKET,
      credentials: CREDENTIALS,
      maxUploadBytes: { "image/jpeg": 5000 },
      deletion: DELETION,
      now: clock.now,
      orders: {
        getOrder: async (id) => {
          const order = await orders.getOrder(id);
          clock.ms += 30_000;
          return order;
        },
      },
    });
    expect((await slow.mintUpload(request)).expiresAtMs).toBe(start + 120_000);
  });

  it.each([
    [{ orderId: "../ord-1" }, "invalid_order_id"],
    [{ orderId: "" }, "invalid_order_id"],
    [{ generation: 1.5 }, "invalid_generation"],
    [{ attempt: 0 }, "invalid_attempt"],
    [{ contentType: "text/html" }, "content_type_not_allowed"],
    [{ contentType: "constructor" }, "content_type_not_allowed"],
    [{ contentLength: 5001 }, "invalid_content_length"],
    [{ contentLength: 0 }, "invalid_content_length"],
    [{ expiresInSeconds: 121 }, "invalid_expiry"],
    [{ expiresInSeconds: 0 }, "invalid_expiry"],
  ])("refuses an upload with %o", async (over, code) => {
    await expect(minter.mintUpload({ ...request, ...over })).rejects.toMatchObject({ code });
  });

  it("reads one finished file for a short time, never staging or a path trick", async () => {
    r2.objects.set(`/${BUCKET}/orders/ord-1/final.mp4`, { body: BODY, etag: '"x"', headers: {} });
    r2.objects.set(`/${BUCKET}/orders/ord-1/other.mp4`, { body: BODY, etag: '"y"', headers: {} });
    const { url, expiresAtMs } = await minter.mintRead({ orderId: "ord-1", filename: "final.mp4" });
    expect((await r2.fetch(url)).status).toBe(200);
    expect((await r2.fetch(url.replace("final.mp4", "other.mp4"))).status).toBe(403);
    expect((await put(url, {})).status).toBe(403);
    clock.ms = expiresAtMs;
    expect((await r2.fetch(url)).status).toBe(403);
    for (const filename of ["../x", "a/b", "", ".hidden"]) {
      await expect(minter.mintRead({ orderId: "ord-1", filename })).rejects.toMatchObject({ code: "invalid_filename" });
    }
    await expect(
      minter.mintRead({ orderId: "ord-1", filename: "final.mp4", expiresInSeconds: 301 }),
    ).rejects.toMatchObject({ code: "invalid_expiry" });
  });

  it("refuses a size limit that is not a number", () => {
    for (const limit of [Number.NaN, Number.POSITIVE_INFINITY, 0]) {
      expect(
        () =>
          new MediaUrlMinter({
            accountId: ACCOUNT,
            bucket: BUCKET,
            credentials: CREDENTIALS,
            orders,
            maxUploadBytes: { "image/jpeg": limit },
            deletion: DELETION,
          }),
      ).toThrow(/maxUploadBytes/);
    }
  });

  describe("the deletion fence must outlast every upload", () => {
    const guarded = (deletion: Partial<UploadDeletionGuard>) =>
      new MediaUrlMinter({
        accountId: ACCOUNT,
        bucket: BUCKET,
        credentials: CREDENTIALS,
        orders,
        maxUploadBytes: { "image/jpeg": 5000 },
        deletion: { ...DELETION, ...deletion },
        now: clock.now,
      });

    it("mints at exactly the limit and refuses one millisecond below it", async () => {
      // 120 s for the URL, 900 + 600 + 30 for the limits, 10 for the commit.
      expect(DELETION.fenceHorizonMs).toBe(1_660_000);
      expect((await guarded({}).mintUpload(request)).key).toBe("staging/ord-1/1/1");
      const short = guarded({ fenceHorizonMs: 1_659_999 });
      await expect(short.mintUpload(request)).rejects.toMatchObject({ code: "deletion_horizon_too_short" });
      expect((await short.mintRead({ orderId: "ord-1", filename: "final.mp4" })).method).toBe("GET");
    });

    it("refuses the fence's own default, and a horizon that forgets the commit", async () => {
      for (const fenceHorizonMs of [300_000, 1000 * deletionHorizonSeconds(DELETION.limits)]) {
        await expect(guarded({ fenceHorizonMs }).mintUpload(request)).rejects.toMatchObject({
          code: "deletion_horizon_too_short",
        });
      }
    });

    it("needs every number", () => {
      for (const value of [undefined, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        const bad = value as number;
        expect(() => guarded({ fenceHorizonMs: bad })).toThrow(/fenceHorizonMs/);
        expect(() => guarded({ transactionDelaySeconds: bad })).toThrow(/transactionDelaySeconds/);
        expect(() => guarded({ limits: { ...DELETION.limits, maxUploadTransferSeconds: bad } })).toThrow(
          /maxUploadTransferSeconds/,
        );
      }
    });
  });

  it("signs the host in the case that clients send", async () => {
    const upper = new MediaUrlMinter({
      accountId: ACCOUNT.toUpperCase(),
      bucket: BUCKET,
      credentials: CREDENTIALS,
      orders,
      maxUploadBytes: { "image/jpeg": 5000 },
      deletion: DELETION,
      now: clock.now,
    });
    const { url, headers } = await upper.mintUpload(request);
    expect((await put(url, headers)).status).toBe(200);
  });

  it("never puts the secret in a URL, an error or a dump of the object", async () => {
    const store = new R2ObjectStore({ accountId: ACCOUNT, bucket: BUCKET, credentials: CREDENTIALS });
    for (const object of [minter, store]) {
      expect(inspect(object, { depth: 9, showHidden: true }) + JSON.stringify(object)).not.toContain(
        CREDENTIALS.secretAccessKey,
      );
    }
    const { url } = await minter.mintUpload(request);
    expect(url).not.toContain(CREDENTIALS.secretAccessKey);
    const error = await minter.mintUpload({ ...request, orderId: "ord-secret" }).catch((e: Error) => e.message);
    expect(error).toBe("Media grant refused: order_not_found");
  });
});
