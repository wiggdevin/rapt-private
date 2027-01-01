import { beforeEach, expect, it } from "vitest";
import { PostgresDeletionStore } from "../../src/db/deletion-store.js";
import { mediaBucketIdentityOf } from "../../src/db/media-bucket.js";
import { identifiedFiles, IdentifiedMediaBucket, identityKeyOf } from "../../src/deletion/bucket-identity.js";
import { resolveHorizonLimits } from "../../src/deletion/horizon.js";
import { InMemoryMediaBucket } from "../../src/deletion/fence.js";
import type { EdgeObjectStore } from "../../src/edge/r2.js";
import { bindMediaBucket } from "../../src/operator/bind-media-bucket.js";
import { insert, pay, seedOrder } from "./fixtures.js";
import { describeWithDatabase } from "./support.js";

/** What writes, for the same bucket that is listed. */
const writerOf = (bucket: InMemoryMediaBucket): EdgeObjectStore => ({
  get: async (key) => (await bucket.headObject(key) ? { body: Buffer.from("x"), etag: null } as never : null),
  async put(key, body, { condition }) {
    if (condition?.ifNoneMatch && await bucket.headObject(key)) return { ok: false, reason: "precondition_failed" };
    await bucket.putObject(key, Buffer.from(body).toString());
    return { ok: true, etag: null };
  },
});
const bucketAt = (sha256 = "1".repeat(64)) => {
  const media = new InMemoryMediaBucket();
  return { media, files: writerOf(media), sha256 };
};

describeWithDatabase("the media bucket of a database", (t) => {
  const q = async (text: string, ...values: unknown[]) => (await t.sql.query(text, values)).rows;
  const read = () => mediaBucketIdentityOf(t.database);
  const identity = async () => (await read())?.identity ?? null;
  const put = (bucket: ReturnType<typeof bucketAt>) => identifiedFiles(bucket, read).put("orders/o/a.png", Buffer.from("x"), { contentType: "image/png", cacheControl: "no-store" } as never);
  beforeEach(async () => {
    await q("set session_replication_role = replica");
    await q("delete from media_bucket_identity").finally(() => q("set session_replication_role = origin"));
  });

  it("is bound once, and a second run changes nothing", async () => {
    const bucket = bucketAt();
    expect(await identity()).toBeNull();
    expect(await bindMediaBucket(t.sql, bucket)).toBe("bound");
    const bound = await identity();
    expect(await bucket.media.keys()).toEqual([identityKeyOf(bound!)]);
    expect(await bindMediaBucket(t.sql, bucket)).toBe("already");
    expect(await identity()).toBe(bound);
    const guarded = new IdentifiedMediaBucket(bucket, read);
    await guarded.removeMedia([]);
    await expect(put(bucket)).resolves.toMatchObject({ ok: true });
  });

  it("finishes what was cut off between the database and the bucket", async () => {
    const bucket = bucketAt();
    const cut = { ...bucket, files: { ...bucket.files, put: async () => { throw new Error("cut off"); } } };
    await expect(bindMediaBucket(t.sql, cut)).rejects.toThrow("cut off");
    const bound = await identity();
    expect(bound).not.toBeNull();
    expect(await bindMediaBucket(t.sql, bucket)).toBe("bound");
    expect(await identity()).toBe(bound);
  });

  it("is the same one for two runs at once", async () => {
    const bucket = bucketAt();
    const results = await Promise.all([bindMediaBucket(t.sql, bucket), bindMediaBucket(t.sql, bucket)]);
    expect(results).toContain("bound");
    expect(await bucket.media.keys()).toEqual([identityKeyOf((await identity())!)]);
  });

  it("is no other one: not a second bucket, not one of another database, not one with media", async () => {
    const bucket = bucketAt();
    await bucket.media.putObject("orders/ord_1/file.jpg", "x");
    await expect(bindMediaBucket(t.sql, bucket)).rejects.toThrow("already has media");
    const foreign = bucketAt();
    await foreign.media.putObject(identityKeyOf("b".repeat(64)), "x");
    await expect(bindMediaBucket(t.sql, foreign)).rejects.toThrow("belongs to another database");
    expect(await identity()).toBeNull();

    await bindMediaBucket(t.sql, bucketAt());
    const second = bucketAt("2".repeat(64));
    await expect(bindMediaBucket(t.sql, second)).rejects.toThrow("belongs to another bucket");
    expect(await second.media.keys()).toEqual([]);
    await expect(bindMediaBucket(t.sql, foreign)).rejects.toThrow("another name");
  });

  it("cannot be seen as bound when writing and listing reach different buckets", async () => {
    await expect(bindMediaBucket(t.sql, { ...bucketAt(), files: bucketAt().files })).rejects.toThrow("the listing does not show it");
  });

  it("is written to only after it has shown its name", async () => {
    const other = bucketAt();
    const { media } = other;
    await expect(put(other)).rejects.toThrow("bucket_not_bound");
    const bucket = bucketAt();
    await bindMediaBucket(t.sql, bucket);
    await expect(put(other)).rejects.toThrow("wrong_bucket");
    await expect(put({ ...bucket, files: other.files })).rejects.toThrow("wrong_bucket");
    const guarded = new IdentifiedMediaBucket(other, read);
    await expect(guarded.removeMedia([])).rejects.toThrow("wrong_bucket");
    await expect(guarded.copyObject("a", "b", { sourceEtag: "x" })).rejects.toThrow("wrong_bucket");
    await expect(guarded.listMedia("orders/")[Symbol.asyncIterator]().next()).rejects.toThrow("wrong_bucket");
    expect(await media.keys()).toEqual([]);
  });

  it("is not a copy of it with the same name, and not one with a second name", async () => {
    const bucket = bucketAt();
    await bindMediaBucket(t.sql, bucket);
    const copy = { ...bucket, sha256: "2".repeat(64) };
    await expect(put(copy)).rejects.toThrow("wrong_bucket");
    await expect(new IdentifiedMediaBucket(copy, read).removeMedia([])).rejects.toThrow("wrong_bucket");
    await bucket.media.putObject(identityKeyOf("b".repeat(64)), "x");
    await expect(put(bucket)).rejects.toThrow("wrong_bucket");
    expect((await bucket.media.keys()).filter((key) => key.startsWith("orders/"))).toEqual([]);
  });

  it("is not finished in a bucket that got media since, nor begun for a database that has some", async () => {
    const bucket = bucketAt();
    const cut = { ...bucket, files: { ...bucket.files, put: async () => { throw new Error("cut off"); } } };
    await expect(bindMediaBucket(t.sql, cut)).rejects.toThrow("cut off");
    await bucket.media.putObject("tmp/ord_1/file.jpg", "x");
    await expect(bindMediaBucket(t.sql, bucket)).rejects.toThrow("already has media");

    await q("set session_replication_role = replica");
    await q("delete from media_bucket_identity").finally(() => q("set session_replication_role = origin"));
    const orderId = await seedOrder(t.sql, { lines: 1 });
    await pay(t.sql, orderId);
    await insert(t.sql, "media_promotions", { order_id: orderId, promotion_id: "promotion-1", order_generation: 1, final_key: `orders/${orderId}/a.jpg`, registered_at: new Date() });
    await expect(bindMediaBucket(t.sql, bucketAt())).rejects.toThrow("This database already has media");
    expect(await identity()).toBeNull();
    // An empty bucket in the place of the one that had the name.
    await insert(t.sql, "media_bucket_identity", { identity: "a".repeat(64), bucket_sha256: "1".repeat(64) });
    await expect(bindMediaBucket(t.sql, bucketAt())).rejects.toThrow("This database already has media");
    await q("set session_replication_role = replica");
    await q("delete from media_promotions; delete from media_bucket_identity").finally(() => q("set session_replication_role = origin"));
    const limits = resolveHorizonLimits();
    expect(await new PostgresDeletionStore(t.database, async () => { throw new Error("unused"); }).authorizeStagingGrant({ orderId, limits })).toMatchObject({ ok: true });
    await expect(bindMediaBucket(t.sql, bucketAt())).rejects.toThrow("This database already has media");
  });

  it("cannot be changed by the application", async () => {
    await expect(t.database.db.execute("insert into media_bucket_identity (identity, bucket_sha256) values (repeat('a', 64), repeat('a', 64))")).rejects.toThrow();
  });
});
