import { beforeEach, expect, it } from "vitest";
import { mediaBucketIdentityOf } from "../../src/db/media-bucket.js";
import { identifiedFiles, IdentifiedMediaBucket, identityKeyOf } from "../../src/deletion/bucket-identity.js";
import { InMemoryMediaBucket } from "../../src/deletion/fence.js";
import type { EdgeObjectStore } from "../../src/edge/r2.js";
import { bindMediaBucket } from "../../src/operator/bind-media-bucket.js";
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
const bucketAt = (address = "https://one.example.test/media/") => {
  const listing = new InMemoryMediaBucket();
  return { listing, files: writerOf(listing), address };
};

describeWithDatabase("the media bucket of a database", (t) => {
  const q = async (text: string, ...values: unknown[]) => (await t.sql.query(text, values)).rows;
  const identity = () => mediaBucketIdentityOf(t.database);
  beforeEach(async () => {
    await q("set session_replication_role = replica");
    await q("delete from media_bucket_identity").finally(() => q("set session_replication_role = origin"));
  });

  it("is bound once, and a second run changes nothing", async () => {
    const bucket = bucketAt();
    expect(await identity()).toBeNull();
    expect(await bindMediaBucket(t.sql, bucket)).toBe("bound");
    const bound = await identity();
    expect(await bucket.listing.keys()).toEqual([identityKeyOf(bound!)]);
    expect(await bindMediaBucket(t.sql, bucket)).toBe("already");
    expect(await identity()).toBe(bound);
    const guarded = new IdentifiedMediaBucket(bucket.listing, identity);
    await guarded.removeMedia([]);
    await expect(identifiedFiles(bucket.files, identity).put("orders/o/a.png", Buffer.from("x"), { contentType: "image/png", cacheControl: "no-store" } as never))
      .resolves.toMatchObject({ ok: true });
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
    expect(await bucket.listing.keys()).toEqual([identityKeyOf((await identity())!)]);
  });

  it("is no other one: not a second bucket, not one of another database, not one with media", async () => {
    const bucket = bucketAt();
    await bucket.listing.putObject("orders/ord_1/file.jpg", "x");
    await expect(bindMediaBucket(t.sql, bucket)).rejects.toThrow("already has media");
    const foreign = bucketAt();
    await foreign.listing.putObject(identityKeyOf("b".repeat(64)), "x");
    await expect(bindMediaBucket(t.sql, foreign)).rejects.toThrow("belongs to another database");
    expect(await identity()).toBeNull();

    await bindMediaBucket(t.sql, bucketAt());
    const second = bucketAt("https://two.example.test/media/");
    await expect(bindMediaBucket(t.sql, second)).rejects.toThrow("belongs to another bucket");
    expect(await second.listing.keys()).toEqual([]);
    await expect(bindMediaBucket(t.sql, foreign)).rejects.toThrow("another name");
  });

  it("cannot be seen as bound when writing and listing reach different buckets", async () => {
    await expect(bindMediaBucket(t.sql, { ...bucketAt(), files: bucketAt().files })).rejects.toThrow("the listing does not show it");
  });

  it("is written to only after it has shown its name", async () => {
    const { listing, files } = bucketAt();
    const put = () => identifiedFiles(files, identity).put("orders/o/a.png", Buffer.from("x"), {} as never);
    await expect(put()).rejects.toThrow("bucket_not_bound");
    await bindMediaBucket(t.sql, bucketAt());
    await expect(put()).rejects.toThrow("wrong_bucket");
    const guarded = new IdentifiedMediaBucket(listing, identity);
    await expect(guarded.removeMedia([])).rejects.toThrow("wrong_bucket");
    await expect(guarded.copyObject("a", "b", { sourceEtag: "x" })).rejects.toThrow("wrong_bucket");
    await expect(guarded.listMedia("orders/")[Symbol.asyncIterator]().next()).rejects.toThrow("wrong_bucket");
    expect(await listing.keys()).toEqual([]);
  });

  it("cannot be changed by the application", async () => {
    await expect(t.database.db.execute("insert into media_bucket_identity (identity, bucket_sha256) values (repeat('a', 64), repeat('a', 64))")).rejects.toThrow();
  });
});
