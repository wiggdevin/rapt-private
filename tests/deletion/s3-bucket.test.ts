import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import {
  BucketError,
  InMemoryDeletionStore,
  RaceFreeDeletionFence,
  S3MediaBucket,
  type MediaBucket,
  type S3MediaBucketOptions,
  type StoredMedia,
} from "../../src/deletion/fence.js";
import { credentials, error, FakeS3, NOW_MS, tag, xml, type FakeS3Options } from "./fake-s3.js";

const R2 = { host: "testaccount.r2.cloudflarestorage.com", region: "auto", bucket: "media", keepsVersions: false };
const VERSIONED = { host: "s3.test-region.example.com", region: "test-region", bucket: "backup", keepsVersions: true };
/** Every character here is one that XML, a URL or a signature writes in another way. */
const ODD = "tmp/ord-1/ a&b<c>+d%20\"é'(1)*\r~ ";

function open(server: FakeS3Options) {
  const s3 = new FakeS3(server);
  const { host, region, bucket: name } = server;
  const connect = (over: Partial<S3MediaBucketOptions> = {}) =>
    new S3MediaBucket({ host, region, bucket: name, credentials, fetch: s3.fetch, now: () => NOW_MS, ...over });
  return { s3, connect, bucket: connect() };
}
async function listed(bucket: MediaBucket, prefix = ""): Promise<StoredMedia[]> {
  const all: StoredMedia[] = [];
  for await (const item of bucket.listMedia(prefix)) all.push(item);
  return all;
}
const failure = (operation: string, status: number | null, code: string) =>
  expect.objectContaining({ name: "BucketError", operation, status, code });

describe("a listing", () => {
  it("has the objects and the unfinished uploads on R2, and never asks for versions there", async () => {
    const { s3, bucket } = open(R2);
    s3.put(ODD);
    s3.put("tmp/ord-2/other");
    s3.startUpload(ODD);
    expect(await listed(bucket, "tmp/ord-1/")).toEqual([
      { kind: "object", key: ODD },
      { kind: "multipart_upload", key: ODD, id: expect.any(String) },
    ]);
    expect(s3.requests).toEqual(["GET ?list-type=2&prefix=tmp%2Ford-1%2F", "GET ?uploads=&prefix=tmp%2Ford-1%2F"]);
  });

  it("has every version, delete marker and unfinished upload on any other host", async () => {
    const { s3, bucket } = open(VERSIONED);
    s3.put(ODD, "old");
    s3.put(ODD, "new");
    s3.put(ODD, null);
    s3.startUpload(ODD);
    const kinds = (await listed(bucket, "tmp/")).map(({ kind, key }) => [kind, key]);
    expect(kinds).toEqual([
      ["version", ODD],
      ["version", ODD],
      ["delete_marker", ODD],
      ["multipart_upload", ODD],
    ]);
  });

  it.each([R2, VERSIONED])("has every page of every kind on $host", async (server) => {
    const { s3, bucket } = open({ ...server, pageSize: 2 });
    const keys = Array.from({ length: 5 }, (_, index) => `tmp/ord-1/${index}`);
    for (const key of keys) s3.put(key);
    for (const key of keys) s3.startUpload(key);
    expect((await listed(bucket)).map(({ key }) => key)).toEqual([...keys, ...keys]);
    expect(s3.requests).toHaveLength(6);
  });

  const page = (content: string) => () => xml("ListBucketResult", content);
  const uploads = (content: string) => () => xml("ListMultipartUploadsResult", content);
  const truncated = tag("IsTruncated", "true");
  it.each([
    ["is refused", () => error(403, "AccessDenied"), 403, "AccessDenied"],
    ["is refused inside a 200", () => error(200, "InternalError"), 200, "InternalError"],
    ["is refused with a code we do not know", () => error(500, "ord1"), 500, "Unknown"],
    ["has another root", () => xml("ListVersionsResult", tag("IsTruncated", "false")), 200, "UnusableReply"],
    ["does not say whether it is the last page", page(""), 200, "UnusableReply"],
    ["says it in another way", page(tag("IsTruncated", "False")), 200, "UnusableReply"],
    ["is truncated and does not say where to go on", page(truncated), 200, "UnusableReply"],
    ["names an empty place to go on", page(`${truncated}<NextContinuationToken/>`), 200, "UnusableReply"],
    ["has an object without a key", page(`${tag("IsTruncated", "false")}<Contents/>`), 200, "UnusableReply"],
    ["leaves keys out", page(`${tag("IsTruncated", "false")}<CommonPrefixes/>`), 200, "UnusableReply"],
    ["breaks off", () => new Response("<ListBucketResult><IsTruncated>false</IsTruncated>"), 200, "UnusableReply"],
    ["is empty", () => new Response(""), 200, "UnusableReply"],
    ["does not come", () => Promise.reject(new Error("https://host/tmp/ord-1")), null, "NetworkError"],
  ])("is an error when a reply %s", async (_, reply, status, code) => {
    for (const skip of [0, 1]) {
      const { s3, bucket } = open({ ...R2, pageSize: 1 });
      s3.put("tmp/ord-1/a");
      s3.put("tmp/ord-1/b");
      s3.answerNext(reply, skip);
      await expect(listed(bucket)).rejects.toEqual(failure("list", status, code));
      expect(s3.requests).toHaveLength(skip + 1);
    }
  });

  it("is an error when the uploads or the versions cannot be listed, although the objects can", async () => {
    const { s3, bucket } = open(R2);
    s3.answerNext(() => error(501, "NotImplemented"), 1);
    await expect(listed(bucket)).rejects.toEqual(failure("list", 501, "NotImplemented"));
    s3.answerNext(uploads(tag("IsTruncated", "false") + "<Upload><Key>a</Key></Upload>"), 1);
    await expect(listed(bucket)).rejects.toEqual(failure("list", 200, "UnusableReply"));
    const versioned = open({ ...R2, host: VERSIONED.host });
    await expect(listed(versioned.bucket)).rejects.toEqual(failure("list", 501, "NotImplemented"));
  });

  it("is an error when the pages go round in a circle", async () => {
    const { s3, bucket } = open(R2);
    for (const [skip, token] of ["a", "b", "a"].entries()) {
      s3.answerNext(page(truncated + tag("NextContinuationToken", token)), skip);
    }
    await expect(listed(bucket)).rejects.toEqual(failure("list", 200, "RepeatedPage"));
  });
});

describe("removing", () => {
  it.each([R2, VERSIONED])("leaves nothing behind on $host, whatever the keys look like", async (server) => {
    const { s3, bucket } = open(server);
    for (const bytes of ["old", "new", null]) if (bytes !== null || server.keepsVersions) s3.put(ODD, bytes);
    s3.put("tmp/ord-1/..");
    s3.startUpload(ODD);
    s3.startUpload(ODD);
    await bucket.removeMedia(await listed(bucket));
    expect([s3.entries, s3.uploads]).toEqual([[], []]);
    expect(await listed(bucket)).toEqual([]);
  });

  it("removes only the version it is given", async () => {
    const { s3, bucket } = open(VERSIONED);
    s3.put("tmp/ord-1/a", "old");
    s3.put("tmp/ord-1/a", "new");
    await bucket.removeMedia((await listed(bucket)).slice(0, 1));
    expect(s3.entries.map(({ bytes }) => bytes)).toEqual(["new"]);
  });

  it("sends at most 1,000 keys in one request, and no request for nothing", async () => {
    const { s3, bucket } = open(R2);
    for (let index = 0; index < 2_001; index++) s3.put(`tmp/ord-1/${index}`);
    const all = await listed(bucket);
    s3.requests.length = 0;
    await bucket.removeMedia([]);
    expect(s3.requests).toEqual([]);
    await bucket.removeMedia(all);
    expect(s3.requests).toEqual(["POST ?delete=", "POST ?delete=", "POST ?delete="]);
    expect(s3.entries).toEqual([]);
  });

  it("reports an error for one key inside a 200, after it has tried everything else", async () => {
    const { s3, bucket } = open(R2);
    for (let index = 0; index < 1_001; index++) s3.put(`tmp/ord-1/${index}`);
    s3.startUpload("tmp/ord-1/late");
    s3.locked.add("tmp/ord-1/7");
    await expect(bucket.removeMedia(await listed(bucket))).rejects.toEqual(failure("remove", 200, "AccessDenied"));
    expect((await listed(bucket)).map(({ key }) => key)).toEqual(["tmp/ord-1/7"]);
  });

  it("goes on after a request that failed, and reports the first failure", async () => {
    const { s3, bucket } = open(R2);
    s3.put("tmp/ord-1/a");
    for (const key of ["b", "c"]) s3.startUpload(`tmp/ord-1/${key}`);
    const all = await listed(bucket);
    s3.answerNext(() => error(503, "SlowDown"));
    s3.answerNext(() => error(403, "AccessDenied"), 1);
    await expect(bucket.removeMedia(all)).rejects.toEqual(failure("remove", 503, "SlowDown"));
    expect((await listed(bucket)).map(({ key }) => key)).toEqual(["tmp/ord-1/a", "tmp/ord-1/b"]);
  });

  it("is no error for what is already gone, but is one for a missing bucket", async () => {
    const { s3, bucket, connect } = open(R2);
    s3.put("tmp/ord-1/a");
    s3.startUpload("tmp/ord-1/b");
    const all = await listed(bucket);
    await bucket.removeMedia(all);
    await bucket.removeMedia(all);
    for (const item of all) {
      const operation = item.kind === "object" ? "remove" : "abort";
      const elsewhere = connect({ bucket: "other" }).removeMedia([item]);
      await expect(elsewhere).rejects.toEqual(failure(operation, 404, "NoSuchBucket"));
    }
  });

  it("is an error when the reply cannot be read", async () => {
    const { s3, bucket } = open(R2);
    s3.answerNext(() => new Response("<html>ok</html>"));
    const removal = bucket.removeMedia([{ kind: "object", key: "tmp/ord-1/a" }]);
    await expect(removal).rejects.toEqual(failure("remove", 200, "UnusableReply"));
  });
});

describe("a copy", () => {
  it("is made only of the object that was checked", async () => {
    const { s3, bucket } = open(R2);
    const sourceEtag = s3.put(ODD, "photo");
    expect(await bucket.copyObject(ODD, "orders/ord-1/a", { sourceEtag })).toEqual({ copied: true });
    expect(s3.entries.map(({ key, bytes }) => [key, bytes])).toEqual([
      [ODD, "photo"],
      ["orders/ord-1/a", "photo"],
    ]);
    s3.put(ODD, "replaced");
    const changed = { copied: false, reason: "source_changed" };
    expect(await bucket.copyObject(ODD, "orders/ord-1/b", { sourceEtag })).toEqual(changed);
    const missing = { copied: false, reason: "source_missing" };
    expect(await bucket.copyObject("tmp/ord-1/no", "orders/ord-1/b", { sourceEtag })).toEqual(missing);
    expect(s3.entries).toHaveLength(2);
  });

  it.each([
    ["an error inside a 200", () => error(200, "InternalError"), 200, "InternalError"],
    ["a 200 without a result", () => new Response(""), 200, "UnusableReply"],
    ["a result without an ETag", () => xml("CopyObjectResult", ""), 200, "UnusableReply"],
    ["a missing bucket", () => error(404, "NoSuchBucket"), 404, "NoSuchBucket"],
    ["a 404 that does not say what is missing", () => new Response("", { status: 404 }), 404, "Unknown"],
    ["no reply", () => Promise.reject(new Error("reset")), null, "NetworkError"],
  ])("is not reported as made, nor as refused, after %s", async (_, reply, status, code) => {
    const { s3, bucket } = open(R2);
    s3.answerNext(reply);
    const copy = bucket.copyObject("staging/ord-1/1/1", "orders/ord-1/a", { sourceEtag: '"e"' });
    await expect(copy).rejects.toEqual(failure("copy", status, code));
    expect(s3.requests).toHaveLength(1);
  });
});

describe("the bucket", () => {
  it("keeps to its key prefix and never shows it", async () => {
    const { s3, connect } = open(VERSIONED);
    const bucket = connect({ keyPrefix: "drills/42/" });
    s3.put("tmp/ord-1/outside");
    const sourceEtag = s3.put("drills/42/tmp/ord-1/a");
    s3.startUpload("drills/42/tmp/ord-1/b");
    await bucket.copyObject("tmp/ord-1/a", "orders/ord-1/a", { sourceEtag });
    const all = await listed(bucket);
    expect(all.map(({ key }) => key)).toEqual(["tmp/ord-1/a", "orders/ord-1/a", "tmp/ord-1/b"]);
    await bucket.removeMedia(all);
    expect(s3.entries.map(({ key }) => key)).toEqual(["tmp/ord-1/outside"]);
    expect(s3.uploads).toEqual([]);

    const outside = `<Version>${tag("Key", "tmp/ord-1/a")}${tag("VersionId", "1")}</Version>`;
    s3.answerNext(() => xml("ListVersionsResult", tag("IsTruncated", "false") + outside));
    await expect(listed(bucket)).rejects.toEqual(failure("list", 200, "KeyOutsidePrefix"));
  });

  it("refuses a key prefix that is not made of whole folders, and a bad bucket name", () => {
    const { connect } = open(R2);
    for (const keyPrefix of ["drills", "/", "a//", "../", "a b/"]) expect(() => connect({ keyPrefix })).toThrow();
    expect(() => connect({ bucket: "a/b" })).toThrow();
  });

  it("shows neither its credentials nor a key when it is printed or fails", async () => {
    const { s3, bucket } = open(R2);
    const text = inspect(bucket, { depth: 9, showHidden: true }) + JSON.stringify(bucket);
    for (const secret of Object.values(credentials)) expect(text).not.toContain(secret);
    s3.answerNext(() => Promise.reject(new Error("https://host/tmp/ord-1")));
    const copy = bucket.copyObject("tmp/ord-1/a", "orders/ord-1/a", { sourceEtag: '"e"' });
    const thrown: unknown = await copy.catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(BucketError);
    expect(inspect(thrown)).not.toContain("ord-1");
  });

  it("follows no redirect, and gives up on a reply that does not come", async () => {
    const { connect } = open(R2);
    const sent: RequestInit[] = [];
    const silent: typeof fetch = (_, init = {}) => {
      sent.push(init);
      return new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("late"))));
    };
    await expect(listed(connect({ fetch: silent, timeoutMs: 5 }))).rejects.toEqual(failure("list", null, "NetworkError"));
    expect(sent).toEqual([expect.objectContaining({ redirect: "error" })]);
  });

  it("carries a whole deletion on R2 and a backup that keeps versions", async () => {
    const media = open({ ...R2, pageSize: 2 });
    const backup = open({ ...VERSIONED, pageSize: 2 });
    let nowMs = NOW_MS;
    const store = new InMemoryDeletionStore(() => new Date(nowMs));
    const fence = new RaceFreeDeletionFence({ media: media.bucket, others: [backup.bucket] }, store);
    await fence.registerActiveOrder("ord-1");
    const { key: stagingKey } = await fence.issueSingleKeyStagingGrant("ord-1", 1);
    const verifiedEtag = media.s3.put(stagingKey, "photo");
    const promotion = { orderId: "ord-1", jobGeneration: 1, stagingKey, verifiedEtag, finalFilename: "photo.jpg" };
    expect(await fence.promoteStagingToFinal(promotion)).toEqual({ promoted: true });
    for (const bytes of ["old", "new", null]) backup.s3.put("orders/ord-1/photo.jpg", bytes);
    for (const { s3 } of [media, backup]) for (let i = 0; i < 3; i++) s3.startUpload(`tmp/ord-1/${i}`);
    for (const { s3 } of [media, backup]) s3.put("orders/ord-2/photo.jpg");

    await fence.initiateDeletion("ord-1");
    for (const { s3 } of [media, backup]) {
      expect(s3.entries.map(({ key }) => key)).toEqual(["orders/ord-2/photo.jpg"]);
      expect(s3.uploads).toEqual([]);
    }
    await store.closeExternalCopies({ orderId: "ord-1", copies: [] });
    nowMs += fence.deletionHorizonMs;
    expect(await fence.finalizeSweepAndIssueReceipt({ orderId: "ord-1" })).toMatchObject({ status: "FINAL" });

    // One bucket that cannot be listed is enough to prove nothing.
    backup.s3.put("orders/ord-1/late");
    media.s3.answerNext(() => error(503, "SlowDown"));
    await expect(fence.scanForOrphans()).rejects.toEqual(failure("list", 503, "SlowDown"));
    expect(await fence.scanForOrphans()).toMatchObject({ cleaned: ["ord-1"], unknownOrders: ["ord-2"] });
  });
});
