import { once } from "node:events";
import { createServer } from "node:net";
import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import {
  InMemoryDeletionStore,
  RaceFreeDeletionFence,
  type MediaBucket,
  type StoredMedia,
} from "../../src/deletion/fence.js";
import { BucketError, S3MediaBucket, type S3MediaBucketOptions } from "../../src/deletion/s3-bucket.js";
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
  it.each([R2, VERSIONED])("includes a transfer completed between listing requests on $host", async server => {
    const { s3, connect } = open(server);
    s3.startUpload(ODD);
    const bucket = connect({ fetch: async (input, init) => {
      const response = await s3.fetch(input, init);
      if (s3.requests.length === 1) {
        s3.uploads.length = 0;
        s3.put(ODD);
      }
      return response;
    } });
    expect(await listed(bucket, "tmp/ord-1/")).toContainEqual(
      expect.objectContaining({ key: ODD, kind: server.keepsVersions ? "version" : "object" }),
    );
  });

  it.each([R2, VERSIONED])("includes a transfer completed between upload pages on $host", async server => {
    const { s3, connect } = open({ ...server, pageSize: 1 });
    for (const key of ["a", "b", "c"]) s3.startUpload(key);
    const bucket = connect({ fetch: async (input, init) => {
      const response = await s3.fetch(input, init);
      if (s3.requests.length === 1) {
        s3.uploads = s3.uploads.filter(upload => upload.key !== "b");
        s3.put("b");
      }
      return response;
    } });
    expect((await listed(bucket)).map(({ kind, key }) => [kind, key])).toEqual([
      ["multipart_upload", "a"], ["multipart_upload", "c"], [server.keepsVersions ? "version" : "object", "b"],
    ]);
    expect(s3.requests[1]).toContain("upload-id-marker=");
  });

  it("propagates an R2 object listing error after yielding an upload", async () => {
    const { s3, bucket } = open(R2);
    s3.startUpload("a");
    s3.answerNext(() => error(503, "SlowDown"), 1);
    const entries = bucket.listMedia("")[Symbol.asyncIterator]();
    expect((await entries.next()).value).toMatchObject({ kind: "multipart_upload", key: "a" });
    await expect(entries.next()).rejects.toEqual(failure("list", 503, "SlowDown"));
    expect(s3.requests[1]).toContain("list-type=2");
  });

  it("has the objects and the unfinished uploads on R2, and never asks for versions there", async () => {
    const { s3, bucket } = open(R2);
    s3.put(ODD);
    s3.put("tmp/ord-2/other");
    s3.startUpload(ODD);
    expect(await listed(bucket, "tmp/ord-1/")).toEqual([
      { kind: "multipart_upload", key: ODD, id: expect.any(String) },
      { kind: "object", key: ODD },
    ]);
    expect(s3.requests).toEqual(["GET ?uploads=&prefix=tmp%2Ford-1%2F", "GET ?list-type=2&prefix=tmp%2Ford-1%2F"]);
  });

  it("has every version, delete marker and unfinished upload on any other host", async () => {
    const { s3, bucket } = open(VERSIONED);
    s3.put(ODD, "old");
    s3.put(ODD, "new");
    s3.put(ODD, null);
    s3.startUpload(ODD);
    const kinds = (await listed(bucket, "tmp/")).map(({ kind, key }) => [kind, key]);
    expect(kinds).toEqual([
      ["multipart_upload", ODD],
      ["delete_marker", ODD],
      ["version", ODD],
      ["version", ODD],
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

  it.each([1, 2, 3])("has every version and upload of one key, %i to a page", async (pageSize) => {
    const { s3, bucket } = open({ ...VERSIONED, pageSize });
    // The newest first, so with one to a page the first two pages have delete markers only.
    for (const bytes of ["1", "2", null, null]) s3.put("tmp/ord-1/a", bytes);
    s3.put("tmp/ord-1/b");
    for (const key of ["a", "a", "a", "b"]) s3.startUpload(`tmp/ord-1/${key}`);
    const all = await listed(bucket, "tmp/ord-1/");
    const ids = [...s3.entries, ...s3.uploads].map(({ id }) => id);
    expect(all.map((item) => ("id" in item ? item.id : "")).sort()).toEqual(ids.sort());
    expect(all.slice(-5).map(({ kind }) => kind)).toEqual([
      "delete_marker",
      "delete_marker",
      "version",
      "version",
      "version",
    ]);
  });

  it("goes on after a page that has nothing on it", async () => {
    const none = tag("IsTruncated", "true") + tag("NextKeyMarker", "tmp/ord-1/");
    const versions = () => xml("ListVersionsResult", none + tag("NextVersionIdMarker", "null"));
    const emptyUploads = () => xml("ListMultipartUploadsResult", none + tag("NextUploadIdMarker", "none"));
    const objects = tag("IsTruncated", "true") + tag("KeyCount", "0") + tag("NextContinuationToken", "after tmp/ord-1/");
    for (const [server, first] of [
      [VERSIONED, versions],
      [R2, () => xml("ListBucketResult", objects)],
    ] as const) {
      const { s3, bucket } = open(server);
      s3.put("tmp/ord-1/a");
      s3.startUpload("tmp/ord-1/b");
      s3.answerNext(emptyUploads);
      s3.answerNext(first, 2);
      expect((await listed(bucket, "tmp/ord-1/")).map(({ key }) => key)).toEqual(["tmp/ord-1/b", "tmp/ord-1/a"]);
      expect(s3.requests).toHaveLength(4);
      const markers = (index: number) => Object.fromEntries(new URLSearchParams(s3.requests[index]!.split("?")[1]));
      expect(markers(3)).toMatchObject(server.keepsVersions
        ? { "key-marker": "tmp/ord-1/", "version-id-marker": "null" }
        : { "continuation-token": "after tmp/ord-1/" });
      expect(markers(1)).toMatchObject({ "key-marker": "tmp/ord-1/", "upload-id-marker": "none" });
    }
  });

  const page = (content: string) => () => xml("ListBucketResult", content);
  const truncated = tag("IsTruncated", "true");
  const complete = tag("IsTruncated", "false");
  const object = (key: string, more = "") => `<Contents>${tag("Key", key)}${more}</Contents>`;
  it.each([
    ["is refused", () => error(403, "AccessDenied"), 403, "AccessDenied"],
    ["is refused inside a 200", () => error(200, "InternalError"), 200, "InternalError"],
    ["is refused with a code we do not know", () => error(500, "ord1"), 500, "Unknown"],
    ["has another root", () => xml("ListVersionsResult", complete), 200, "UnusableReply"],
    ["does not say whether it is the last page", page(""), 200, "UnusableReply"],
    ["says it in another way", page(tag("IsTruncated", "False")), 200, "UnusableReply"],
    ["says it twice", page(complete + complete), 200, "UnusableReply"],
    ["repeats another element", page(`${complete}<Prefix/><Prefix/>`), 200, "UnusableReply"],
    ["is truncated and does not say where to go on", page(truncated), 200, "UnusableReply"],
    ["names an empty place to go on", page(`${truncated}<NextContinuationToken/>`), 200, "UnusableReply"],
    ["is the last and says where to go on", page(complete + tag("NextContinuationToken", "a")), 200, "UnusableReply"],
    ["counts a key that it does not have", page(complete + tag("KeyCount", "1")), 200, "UnusableReply"],
    ["has a key that it does not count", page(complete + tag("KeyCount", "0") + object("a")), 200, "UnusableReply"],
    ["has an error beside the entries", page(`${complete}<Error><Code>SlowDown</Code></Error>`), 200, "UnusableReply"],
    ["has its entries inside something else", page(`${complete}<Page>${object("a")}</Page>`), 200, "UnusableReply"],
    ["has its entries inside a known element", page(`${complete}<Prefix>${object("a")}</Prefix>`), 200, "UnusableReply"],
    ["has an entry inside an entry", page(complete + object("a", object("b"))), 200, "UnusableReply"],
    ["has an entry further inside an entry", page(complete + object("a", `<X>${object("b")}</X>`)), 200, "UnusableReply"],
    ["has a second key inside an entry", page(complete + object("a", `<X>${tag("Key", "b")}</X>`)), 200, "UnusableReply"],
    ["hides an error under owner", page(complete + object("a", "<Owner><Error/></Owner>")), 200, "UnusableReply"],
    ["reports more entries than the limit", page(complete + tag("MaxKeys", "0") + object("a")), 200, "UnusableReply"],
    ["has an error inside an entry", page(complete + object("a", "<Error/>")), 200, "UnusableReply"],
    ["has text beside the entries", page(`${complete}a`), 200, "UnusableReply"],
    ["has text beside the fields of an entry", page(complete + object("a", "b")), 200, "UnusableReply"],
    ["has an entry of another kind", page(`${complete}<Upload>${tag("Key", "a")}</Upload>`), 200, "UnusableReply"],
    ["answers for another prefix", page(complete + tag("Prefix", "tmp/ord-2/")), 200, "UnusableReply"],
    ["answers for another bucket", page(complete + tag("Name", "backup")), 200, "UnusableReply"],
    ["answers for another page", page(complete + tag("ContinuationToken", "b")), 200, "UnusableReply"],
    ["starts after a key", page(complete + tag("StartAfter", "b")), 200, "UnusableReply"],
    ["groups its keys", page(complete + tag("Delimiter", "/")), 200, "UnusableReply"],
    ["has a zero limit on an empty page", page(complete + tag("MaxKeys", "0")), 200, "UnusableReply"],
    ["has a limit that is no number", page(complete + tag("MaxKeys", "all")), 200, "UnusableReply"],
    ["writes its keys in an encoding", page(complete + tag("EncodingType", "url")), 200, "UnusableReply"],
    ["has an object without a key", page(`${complete}<Contents/>`), 200, "UnusableReply"],
    ["leaves keys out", page(`${complete}<CommonPrefixes/>`), 200, "UnusableReply"],
    ["breaks off", () => new Response("<ListBucketResult><IsTruncated>false</IsTruncated>"), 200, "UnusableReply"],
    ["is empty", () => new Response(""), 200, "UnusableReply"],
    ["does not come", () => Promise.reject(new Error("https://host/tmp/ord-1")), null, "NetworkError"],
  ])("is an error when a reply %s", async (_, reply, status, code) => {
    for (const skip of [1, 2]) { // Object pages follow the upload listing.
      const { s3, bucket } = open({ ...R2, pageSize: 1 });
      s3.put("tmp/ord-1/a");
      s3.put("tmp/ord-1/b");
      s3.answerNext(reply, skip);
      await expect(listed(bucket)).rejects.toEqual(failure("list", status, code));
      expect(s3.requests).toHaveLength(skip + 1);
    }
  });

  it("takes a reply that repeats nothing of the request, and one with empty or unknown fields", async () => {
    const { s3, bucket } = open(R2);
    s3.answerNext(page(complete + object("a", "<Mine><ID>1</ID></Mine>")), 1);
    const empty = "<Prefix/><Delimiter/><StartAfter/><ContinuationToken/><NextContinuationToken/>";
    s3.answerNext(page(`\n ${complete}\n ${empty}`), 3);
    expect(await listed(bucket)).toEqual([{ kind: "object", key: "a" }]);
    expect(await listed(bucket)).toEqual([]);
  });

  it("may name the last upload on the last page, and nothing else", async () => {
    const upload = (id: string) => `<Upload>${tag("Key", "a")}${tag("UploadId", id)}</Upload>`;
    const next = (key: string, id: string) => tag("NextKeyMarker", key) + tag("NextUploadIdMarker", id);
    const answer = (content: string) => {
      const { s3, bucket } = open(R2);
      s3.answerNext(() => xml("ListMultipartUploadsResult", complete + content));
      return listed(bucket);
    };
    const both = [1, 2].map((id) => ({ kind: "multipart_upload", key: "a", id: String(id) }));
    expect(await answer(upload("1") + upload("2") + next("a", "2"))).toEqual(both);
    expect(await answer(upload("1") + upload("2") + next("", ""))).toEqual(both);
    expect(await answer(next("", ""))).toEqual([]);
    for (const [key, id] of [["a", "1"], ["b", "2"], ["a", ""], ["", "2"]] as const) {
      const wrong = answer(upload("1") + upload("2") + next(key, id));
      await expect(wrong).rejects.toEqual(failure("list", 200, "UnusableReply"));
    }
    await expect(answer(next("a", "1"))).rejects.toEqual(failure("list", 200, "UnusableReply"));

    const { s3, bucket } = open(VERSIONED);
    const version = `<Version>${tag("Key", "a")}${tag("VersionId", "1")}</Version>`;
    const marks = tag("NextKeyMarker", "a") + tag("NextVersionIdMarker", "1");
    s3.answerNext(() => xml("ListVersionsResult", complete + version + marks), 1);
    await expect(listed(bucket)).rejects.toEqual(failure("list", 200, "UnusableReply"));
  });

  it("is an error when it has a key that was not asked for, before anything on that page is passed on", async () => {
    const versioned = (key: string) => `<Version>${tag("Key", key)}${tag("VersionId", "1")}</Version>`;
    const upload = (key: string) => `<Upload>${tag("Key", key)}${tag("UploadId", "1")}</Upload>`;
    for (const [server, root, entry, skip] of [
      [R2, "ListBucketResult", object, 1],
      [VERSIONED, "ListVersionsResult", versioned, 1],
      [R2, "ListMultipartUploadsResult", upload, 0],
      [VERSIONED, "ListVersionsResult", (key: string) => versioned(key).replaceAll("Version>", "DeleteMarker>"), 1],
    ] as const) {
      const { s3, bucket } = open(server);
      s3.answerNext(() => xml(root, complete + entry("orders/ord-1/file") + entry("orders/ord-10/file")), skip);
      const seen: StoredMedia[] = [];
      const listing = (async () => {
        for await (const item of bucket.listMedia("orders/ord-1/")) seen.push(item);
      })();
      await expect(listing).rejects.toEqual(failure("list", 200, "KeyOutsidePrefix"));
      expect(seen).toEqual([]);
    }
  });

  it.each([
    [VERSIONED, "ListVersionsResult", "NextVersionIdMarker", 1],
    [R2, "ListMultipartUploadsResult", "NextUploadIdMarker", 0],
  ] as const)("rejects a continuation key outside the requested prefix on %s", async (server, root, marker, skip) => {
    const { s3, bucket } = open(server);
    s3.answerNext(() => xml(root, truncated + tag("NextKeyMarker", "orders/ord-10/file") + tag(marker, "id")), skip);
    await expect(listed(bucket, "orders/ord-1/")).rejects.toEqual(failure("list", 200, "UnusableReply"));
    expect(s3.requests).toHaveLength(skip + 1);
  });

  it("is an error when a reply is not UTF-8", async () => {
    const bytes = (status: number) => () => {
      const [before = "", after] = `<ListBucketResult>${complete}${object("a|")}</ListBucketResult>`.split("|");
      return new Response(Buffer.concat([Buffer.from(before), Buffer.from([0xff]), Buffer.from(after!)]), { status });
    };
    const { s3, bucket } = open(R2);
    s3.answerNext(bytes(200), 1);
    await expect(listed(bucket)).rejects.toEqual(failure("list", 200, "UnusableReply"));
    s3.answerNext(bytes(503), 1);
    await expect(listed(bucket)).rejects.toEqual(failure("list", 503, "Unknown"));
  });

  it("is an error when the uploads or the versions cannot be listed, although the objects can", async () => {
    const { s3, bucket } = open(R2);
    s3.answerNext(() => error(501, "NotImplemented"));
    await expect(listed(bucket)).rejects.toEqual(failure("list", 501, "NotImplemented"));
    const withoutId = `${complete}<Upload>${tag("Key", "a")}</Upload>`;
    s3.answerNext(() => xml("ListMultipartUploadsResult", withoutId));
    await expect(listed(bucket)).rejects.toEqual(failure("list", 200, "UnusableReply"));
    const versioned = open({ ...R2, host: VERSIONED.host });
    await expect(listed(versioned.bucket)).rejects.toEqual(failure("list", 501, "NotImplemented"));
  });

  it("stops before requesting page 10,001", { timeout: 20_000 }, async () => {
    const { connect } = open(R2);
    let count = 0;
    const bucket = connect({ fetch: async input => {
      if (new URL(String(input)).searchParams.has("uploads")) return xml("ListMultipartUploadsResult", complete);
      count++;
      return xml("ListBucketResult", count > 10_000 ? complete : truncated + tag("NextContinuationToken", String(count)));
    } });
    await expect(listed(bucket)).rejects.toEqual(failure("list", 200, "TooManyPages"));
    expect(count).toBe(10_000);
  });

  it.each([
    [R2, "ListBucketResult", "<Contents><Key>a\rb</Key></Contents>", 1],
    [R2, "ListBucketResult", "<Contents><Key>a\r\nb</Key></Contents>", 1],
    [VERSIONED, "ListVersionsResult", "<Version><Key>a</Key><VersionId>v\r1</VersionId></Version>", 1],
    [R2, "ListMultipartUploadsResult", "<Upload><Key>a</Key><UploadId>\r</UploadId></Upload>", 0],
  ] as const)("refuses a literal carriage return in a key or id (%#)", async (server, root, entry, skip) => {
    const { bucket, s3 } = open(server);
    s3.answerNext(() => xml(root, complete + entry), skip);
    await expect(listed(bucket)).rejects.toEqual(failure("list", 200, "UnusableReply"));
  });

  it("distinguishes escaped carriage returns from line endings between elements", async () => {
    const { bucket, s3 } = open(VERSIONED);
    s3.answerNext(() => xml("ListVersionsResult", complete +
      "\r\n<Version>\r\n<Key>a&#13;b</Key>\r\n<VersionId>v&#xD;1</VersionId>\r\n</Version>\r\n" +
      "<DeleteMarker>\r\n<Key>b</Key>\r\n<VersionId>v2</VersionId>\r\n</DeleteMarker>\r\n"), 1);
    expect(await listed(bucket)).toEqual([
      { kind: "version", key: "a\rb", id: "v\r1" },
      { kind: "delete_marker", key: "b", id: "v2" },
    ]);
  });

  it("keeps canonically equivalent keys distinct when listing and deleting", async () => {
    const { s3, bucket } = open(R2);
    const composed = "caf\u00e9";
    const decomposed = "cafe\u0301";
    for (const key of [composed, decomposed]) s3.put(key);
    const files = await listed(bucket);
    expect(files.map(file => file.key)).toEqual([decomposed, composed]);
    await bucket.removeMedia(files.slice(0, 1));
    expect(s3.entries.map(file => file.key)).toEqual([composed]);
  });

  it("is an error when the pages go round in a circle", async () => {
    const { s3, bucket } = open(R2);
    for (const [skip, token] of ["a", "b", "a"].entries()) {
      s3.answerNext(page(truncated + tag("NextContinuationToken", token)), skip + 1);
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
    expect(s3.entries.map(({ bytes }) => bytes)).toEqual(["old"]);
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
    expect((await listed(bucket)).map(({ key }) => key)).toEqual(["tmp/ord-1/b", "tmp/ord-1/a"]);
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

  it.each([
    ["is another document", () => new Response("<html>ok</html>")],
    ["has its error inside something else", () => xml("DeleteResult", "<Page><Error><Code>SlowDown</Code></Error></Page>")],
    ["has text beside its elements", () => xml("DeleteResult", "failed")],
  ])("is an error when the reply %s", async (_, reply) => {
    const { s3, bucket } = open(R2);
    s3.answerNext(reply);
    const removal = bucket.removeMedia([{ kind: "object", key: "tmp/ord-1/a" }]);
    await expect(removal).rejects.toEqual(failure("remove", 200, "UnusableReply"));
  });

  it.each([
    "", "<Key>other</Key>", "<Key>a</Key>", "<Key>p/a</Key><Code>AccessDenied</Code>",
    "<Key>p/a</Key>failed", "<Key>p/a</Key><Error/>", "<Key>p/a</Key><VersionId>v<Error/></VersionId>",
    "<Key>p/a</Key><Key>p/a</Key>", "<Key>p/a</Key><VersionId>v</VersionId><VersionId>v</VersionId>",
    "<Key>p/a</Key><DeleteMarker>failed</DeleteMarker>", "<Key>p/a</Key><DeleteMarkerVersionId/>",
  ])("rejects an invalid Deleted acknowledgement (%#)", async fields => {
    const { s3, connect } = open(VERSIONED);
    s3.answerNext(() => xml("DeleteResult", "<Deleted>" + fields + "</Deleted>"));
    const item: StoredMedia = fields.includes("<VersionId>")
      ? { kind: "version", key: "a", id: "v" } : { kind: "object", key: "a" };
    const request = connect({ keyPrefix: "p/" }).removeMedia([item]);
    await expect(request).rejects.toEqual(failure("remove", 200, "UnusableReply"));
  });

  it("rejects a first-batch acknowledgement for the last of 1,001 versions of the same key", async () => {
    const { bucket, s3 } = open(VERSIONED);
    for (let i = 0; i < 1_001; i++) s3.put("a");
    const versions = await listed(bucket);
    expect(versions).toHaveLength(1_001);
    const firstId = s3.entries.at(-1)!.id;
    const lastId = s3.entries[0]!.id;
    s3.answerNext(() => xml("DeleteResult", "<Deleted><Key>a</Key>" + tag("VersionId", firstId) + "</Deleted>"), 1);
    await expect(bucket.removeMedia(versions)).rejects.toEqual(failure("remove", 200, "UnusableReply"));
    expect(s3.entries.map(item => item.id)).toEqual([lastId]);
  });

  it.each([
    ["object", "<VersionId>null</VersionId>"],
    ["object", "<DeleteMarker>true</DeleteMarker>"],
    ["object", "<DeleteMarkerVersionId>v</DeleteMarkerVersionId>"],
    ["version", ""],
    ["delete_marker", "<DeleteMarker>true</DeleteMarker><DeleteMarkerVersionId>v</DeleteMarkerVersionId>"],
    ["version", "<VersionId>other</VersionId>"],
    ["delete_marker", "<VersionId>other</VersionId>"],
    ["version", "<VersionId>v</VersionId><DeleteMarkerVersionId>other</DeleteMarkerVersionId>"],
    ["delete_marker", "<VersionId>v</VersionId><DeleteMarkerVersionId>other</DeleteMarkerVersionId>"],
    ["version", "<VersionId>v</VersionId><DeleteMarker>true</DeleteMarker>"],
    ["delete_marker", "<VersionId>v</VersionId><DeleteMarker>false</DeleteMarker>"],
  ] as const)("rejects mismatched %s acknowledgements (%#)", async (kind, fields) => {
    const { bucket, s3 } = open(kind === "object" ? R2 : VERSIONED);
    s3.answerNext(() => xml("DeleteResult", "<Deleted><Key>a</Key>" + fields + "</Deleted>"));
    const item: StoredMedia = kind === "object" ? { kind, key: "a" } : { kind, key: "a", id: "v" };
    await expect(bucket.removeMedia([item])).rejects.toEqual(failure("remove", 200, "UnusableReply"));
  });

  it("matches each key and version as a pair regardless of reply order", async () => {
    const { bucket, s3 } = open(VERSIONED);
    const items = ["a", "b"].map(key => ({ kind: "version" as const, key, id: key + "-id" }));
    const ack = (key: string, id: string) => "<Deleted>" + tag("Key", key) + tag("VersionId", id) + "</Deleted>";
    const a = ack("a", "a-id");
    const b = ack("b", "b-id");
    s3.answerNext(() => xml("DeleteResult", b + a));
    await bucket.removeMedia(items);
    for (const fields of [ack("a", "b-id"), a + a]) {
      s3.answerNext(() => xml("DeleteResult", fields));
      await expect(bucket.removeMedia(items)).rejects.toEqual(failure("remove", 200, "UnusableReply"));
    }
  });

  it("accepts each plain key only once, with no version or new marker", async () => {
    const { bucket, s3 } = open(R2);
    const ack = "<Deleted><Key>a</Key><DeleteMarker>false</DeleteMarker></Deleted>";
    const plain = [{ kind: "object", key: "a" }] as const;
    s3.answerNext(() => xml("DeleteResult", ack));
    await bucket.removeMedia(plain);
    s3.answerNext(() => xml("DeleteResult", ack + ack));
    await expect(bucket.removeMedia(plain)).rejects.toEqual(failure("remove", 200, "UnusableReply"));
  });

  it("allows the documented fields for a key in this batch", async () => {
    const { s3, connect } = open(VERSIONED);
    s3.answerNext(() => xml("DeleteResult", "<Deleted><Key>p/a</Key><VersionId>v</VersionId>" +
      "<DeleteMarker>true</DeleteMarker><DeleteMarkerVersionId>v</DeleteMarkerVersionId></Deleted>"));
    await connect({ keyPrefix: "p/" }).removeMedia([{ kind: "delete_marker", key: "a", id: "v" }]);
  });

  it("does not credit a consumed abort error as an empty success", async () => {
    const { bucket, s3 } = open(R2);
    s3.startUpload("a");
    const items = await listed(bucket);
    const reply = error(200, "AccessDenied");
    await reply.body!.cancel();
    s3.answerNext(() => reply);
    await expect(bucket.removeMedia(items)).rejects.toBeInstanceOf(BucketError);
    expect(s3.uploads).toHaveLength(1);
  });

  it("ignores error codes next to stray text in abort and batch replies", async () => {
    const { bucket, s3 } = open(R2);
    s3.answerNext(() => xml("Error", "<Code>NoSuchUpload</Code>failed", 404));
    const abort = bucket.removeMedia([{ kind: "multipart_upload", key: "a", id: "1" }]);
    await expect(abort).rejects.toEqual(failure("abort", 404, "Unknown"));
    s3.answerNext(() => xml("DeleteResult", "<Error>failed<Code>AccessDenied</Code></Error>"));
    await expect(bucket.removeMedia([{ kind: "object", key: "a" }])).rejects.toEqual(failure("remove", 200, "Unknown"));
  });

  it("does not accept nested errors as proof of a missing upload", async () => {
    const { bucket, s3 } = open(R2);
    s3.answerNext(() => xml("Error", "<Code>NoSuchUpload</Code><Error/>", 404));
    const request = bucket.removeMedia([{ kind: "multipart_upload", key: "a", id: "1" }]);
    await expect(request).rejects.toEqual(failure("abort", 404, "Unknown"));
  });

  it("reports an unsignable abort after trying the remaining uploads", async () => {
    const { bucket, s3 } = open(R2);
    for (const key of ["opaque-key/../a", "opaque-key/./b", "z-valid"]) s3.startUpload(key);
    const items = await listed(bucket);
    s3.requests.length = 0;
    const result = await bucket.removeMedia(items).catch(e => e);
    expect(result).toEqual(failure("abort", null, "InvalidRequest"));
    expect(inspect(result)).not.toContain("opaque-key/");
    expect(s3.requests).toHaveLength(1);
    expect(s3.uploads.map(item => item.key)).toEqual(["opaque-key/../a", "opaque-key/./b"]);
  });

  it("takes a reply that names what was removed, although it asked for errors only", async () => {
    const { s3, bucket } = open(R2);
    s3.answerNext(() => xml("DeleteResult", `<Deleted>${tag("Key", "a")}</Deleted>`));
    await bucket.removeMedia([{ kind: "object", key: "a" }]);
    s3.answerNext(() => xml("DeleteResult", `<Deleted>${tag("Key", "a")}</Deleted><Error><Code>SlowDown</Code></Error>`));
    const removal = bucket.removeMedia([{ kind: "object", key: "a" }]);
    await expect(removal).rejects.toEqual(failure("remove", 200, "SlowDown"));
  });

  it("takes a 200 for an aborted upload only when it says nothing", async () => {
    const { s3, bucket } = open(R2);
    const abort = () => bucket.removeMedia([{ kind: "multipart_upload", key: "tmp/ord-1/a", id: "1" }]);
    s3.answerNext(() => new Response(""));
    await abort();
    for (const [reply, code] of [
      [() => error(200, "InternalError"), "InternalError"],
      [() => error(200, "NoSuchUpload"), "NoSuchUpload"],
      [() => new Response("<Error><Code>InternalError</Code>"), "UnusableReply"],
      [() => new Response("<html>ok</html>"), "UnusableReply"],
      [() => new Response(Buffer.from([0xff])), "UnusableReply"],
      [() => new Response(Buffer.from([0xef, 0xbb, 0xbf])), "UnusableReply"],
    ] as const) {
      s3.answerNext(reply);
      await expect(abort()).rejects.toEqual(failure("abort", 200, code));
    }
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
    ["a result with an embedded error", () => xml("CopyObjectResult", '<ETag>"a"</ETag><Error/>'), 200, "UnusableReply"],
    ["a weak result ETag", () => xml("CopyObjectResult", '<ETag>W/"a"</ETag>'), 200, "UnusableReply"],
    ["stray copy text", () => xml("CopyObjectResult", '<ETag>"a"</ETag>failed'), 200, "UnusableReply"],
    ["a nested missing key error", () => xml("Error", "<Code>NoSuchKey</Code><Details><Error/></Details>", 404), 404, "Unknown"],
    ["a contradictory 412", () => xml("CopyObjectResult", '<ETag>"a"</ETag>', 412), 412, "Unknown"],
    ["an unrelated 412", () => error(412, "AccessDenied"), 412, "AccessDenied"],
    ["an empty 412", () => new Response(null, { status: 412 }), 412, "Unknown"],
    ["stray text in a 412", () => xml("Error", "failed<Code>PreconditionFailed</Code>", 412), 412, "Unknown"],
    ["non-XML whitespace", () => xml("Error", "&#160;<Code>NoSuchKey</Code>", 404), 404, "Unknown"],
    ["stray text in a 404", () => xml("Error", "<Code>NoSuchKey</Code>failed", 404), 404, "Unknown"],
    ["a malformed 404", () => new Response("<Error><Code>NoSuchKey</Code>", { status: 404 }), 404, "Unknown"],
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
  it("requires a complete R2 host suffix to omit versions", async () => {
    const { s3, bucket } = open({ ...VERSIONED, host: "other-r2.cloudflarestorage.com" });
    s3.put("a", null);
    expect(await listed(bucket)).toEqual([{ kind: "delete_marker", key: "a", id: expect.any(String) }]);
  });

  it("validates endpoint settings and timer bounds at construction without echoing input", () => {
    const { s3, connect } = open(R2);
    for (const host of ["", " ", "127.1", "BAD", "a..b", "a.", "-a", "a-", "a:443", "a/b", "a@b",
      "https://example.test", "a?private", "a".repeat(64), Array(5).fill("a".repeat(55)).join(".")]) {
      expect(() => connect({ host })).toThrow(/^Invalid bucket settings$/);
    }
    for (const region of ["", "  ", "private\nregion"]) {
      expect(() => connect({ region })).toThrow(/^Invalid bucket settings$/);
    }
    for (const timeoutMs of [-1, 0, NaN, Infinity, 0.5, 2 ** 31, Number.MAX_SAFE_INTEGER]) {
      expect(() => connect({ timeoutMs })).toThrow(/^Invalid bucket settings$/);
    }
    for (const timeoutMs of [1, 2 ** 31 - 1]) expect(() => connect({ timeoutMs })).not.toThrow();
    expect(s3.requests).toEqual([]);
  });

  it("reports construction and signing errors without sending a request or exposing the key", async () => {
    const { s3, bucket, connect } = open(R2);
    const condition = { sourceEtag: '"a"' };
    for (const request of [
      () => bucket.copyObject("hidden/./a", "to", condition),
      () => bucket.copyObject("from", "hidden/../b", condition),
      () => connect({ now: () => { throw new Error("hidden/value"); } }).copyObject("from", "to", condition),
    ]) {
      const result = await request().catch(e => e);
      expect(result).toEqual(failure("copy", null, "InvalidRequest"));
      expect(inspect(result)).not.toContain("hidden/");
    }
    await expect(listed(bucket, "\ud800")).rejects.toEqual(failure("list", null, "InvalidRequest"));
    await expect(bucket.removeMedia([{ kind: "object", key: "\ud800" }])).rejects.toEqual(failure("remove", null, "InvalidRequest"));
    expect(s3.requests).toEqual([]);
  });

  it("keeps to its key prefix and never shows it", async () => {
    const { s3, connect } = open(VERSIONED);
    const bucket = connect({ keyPrefix: "drills/42/" });
    s3.put("tmp/ord-1/outside");
    const sourceEtag = s3.put("drills/42/tmp/ord-1/a");
    s3.startUpload("drills/42/tmp/ord-1/b");
    await bucket.copyObject("tmp/ord-1/a", "orders/ord-1/a", { sourceEtag });
    const all = await listed(bucket);
    expect(all.map(({ key }) => key)).toEqual(["tmp/ord-1/b", "orders/ord-1/a", "tmp/ord-1/a"]);
    await bucket.removeMedia(all);
    expect(s3.entries.map(({ key }) => key)).toEqual(["tmp/ord-1/outside"]);
    expect(s3.uploads).toEqual([]);

    const outside = `<Version>${tag("Key", "tmp/ord-1/a")}${tag("VersionId", "1")}</Version>`;
    s3.answerNext(() => xml("ListVersionsResult", tag("IsTruncated", "false") + outside), 1);
    await expect(listed(bucket)).rejects.toEqual(failure("list", 200, "KeyOutsidePrefix"));
  });

  it("keeps its own copy of its options", async () => {
    const media = open(R2);
    const backup = open(VERSIONED);
    media.s3.put("drills/1/a");
    backup.s3.put("drills/2/b");
    const { host, region, bucket } = R2;
    const own = { ...credentials };
    const now = () => NOW_MS;
    const options = { host, region, bucket, credentials: own, keyPrefix: "drills/1/", fetch: media.s3.fetch, now };
    const first = new S3MediaBucket(options);
    const { host: otherHost, region: otherRegion, bucket: otherBucket } = VERSIONED;
    Object.assign(options, { host: otherHost, region: otherRegion, bucket: otherBucket });
    Object.assign(options, { keyPrefix: "drills/2/", fetch: backup.s3.fetch });
    const second = new S3MediaBucket(options);
    expect((await listed(second)).map(({ key }) => key)).toEqual(["b"]);
    Object.assign(own, { accessKeyId: "other", secretAccessKey: "other" });
    expect((await listed(first)).map(({ key }) => key)).toEqual(["a"]);
    expect((await listed(second)).map(({ key }) => key)).toEqual(["b"]);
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

  it("rejects a 204 batch but lets the fence prove removal by listing again in the same sweep", async () => {
    const { s3, connect } = open(VERSIONED);
    let deletes = 0;
    const bucket = connect({ fetch: async (input, init) => {
      const reply = await s3.fetch(input, init);
      if (init?.method !== "POST" || reply.status !== 200) return reply;
      deletes++;
      return new Response(null, { status: 204 });
    } });
    s3.put("a");
    await expect(bucket.removeMedia(await listed(bucket))).rejects.toEqual(failure("remove", 204, "Unknown"));
    expect(s3.entries).toEqual([]);

    let now = NOW_MS;
    const store = new InMemoryDeletionStore(() => new Date(now));
    const fence = new RaceFreeDeletionFence({ media: open(R2).bucket, others: [bucket] }, store);
    const orderId = "ord-1";
    await fence.registerActiveOrder(orderId);
    await fence.initiateDeletion(orderId);
    await store.closeExternalCopies({ orderId, copies: [] });
    s3.put("orders/ord-1/late.jpg");
    now += fence.deletionHorizonMs;
    expect(await fence.finalizeSweepAndIssueReceipt({ orderId })).toMatchObject({ status: "FINAL" });
    expect(deletes).toBe(2);
    expect(s3.entries).toEqual([]);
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
    // A transfer started before the first sweep completes during the horizon.
    media.s3.put(stagingKey);
    backup.s3.put("orders/ord-1/late.jpg", "late");
    backup.s3.put("orders/ord-1/late.jpg", null);
    backup.s3.startUpload("staging/ord-1/1/2");
    await store.closeExternalCopies({ orderId: "ord-1", copies: [] });
    nowMs += fence.deletionHorizonMs;
    expect(await fence.finalizeSweepAndIssueReceipt({ orderId: "ord-1" })).toMatchObject({ status: "FINAL" });

    for (const { s3, bucket } of [media, backup]) {
      expect(await listed(bucket, "staging/ord-1/")).toEqual([]);
      expect(s3.entries.map(({ key }) => key)).toEqual(["orders/ord-2/photo.jpg"]);
      expect(s3.uploads).toEqual([]);
    }

    // One bucket that cannot be listed is enough to prove nothing.
    backup.s3.put("orders/ord-1/late");
    media.s3.answerNext(() => error(503, "SlowDown"));
    await expect(fence.scanForOrphans()).rejects.toEqual(failure("list", 503, "SlowDown"));
    expect(await fence.scanForOrphans()).toMatchObject({ cleaned: ["ord-1"], unknownOrders: ["ord-2"] });
  });
});

describe("complete replies", () => {
  const body = "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>";
  it.each(["22.22.9", "24.16.0", "24.22.3-rc.1", "26.0.0", "22.24", "22.024.0"])(
    "refuses unsupported Node %s", (node) => {
      vi.stubGlobal("process", { versions: { node } });
      try { expect(() => open(R2)).toThrow("Unsupported Node.js version"); }
      finally { vi.unstubAllGlobals(); }
    },
  );

  it.each(["*", '"first", "second"', 'W/"weak"'])("requires an exact source ETag (%s)", async sourceEtag => {
    const { bucket, s3 } = open(R2);
    await expect(bucket.copyObject("from", "to", { sourceEtag })).rejects.toThrow();
    expect(s3.requests).toEqual([]);
  });

  it.each([
    ["content-range", "bytes 0-68/200"], ["content-range", ""],
    ["content-length", String(body.length + 1)], ["content-length", "0"], ["content-length", "1e2"],
    ["content-length", body.length + ", " + body.length], ["content-encoding", "gzip"], ["content-encoding", ""],
  ])("rejects %s=%s even for otherwise complete XML", async (name, value) => {
    const { bucket, s3 } = open(R2);
    s3.answerNext(() => new Response(body, { headers: { [name]: value } }), 1);
    await expect(listed(bucket)).rejects.toBeInstanceOf(BucketError);
    expect(s3.requests).toHaveLength(2);
  });

  it("checks the byte count on writes and absence replies before interpreting them", async () => {
    const { bucket, s3 } = open(R2);
    const cases = [
      [xml("DeleteResult", ""), () => bucket.removeMedia([{ kind: "object", key: "a" }])],
      [error(404, "NoSuchUpload"), () => bucket.removeMedia([{ kind: "multipart_upload", key: "a", id: "1" }])],
      [error(404, "NoSuchKey"), () => bucket.copyObject("a", "b", { sourceEtag: '"a"' })],
    ] as const;
    for (const [reply, request] of cases) {
      reply.headers.set("content-length", "1");
      s3.answerNext(() => reply);
      await expect(request()).rejects.toBeInstanceOf(BucketError);
    }
  });

  it.each([true, false])("cancels an oversized body, advertised=%s", async advertised => {
    const { bucket, s3 } = open(R2);
    const cancel = vi.fn();
    const block = new Uint8Array(1024 * 1024);
    let reads = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (++reads > 20) controller.close();
        else controller.enqueue(block);
      },
      cancel,
    });
    s3.answerNext(() => new Response(stream, { headers: advertised ? { "content-length": "999999999" } : {} }));
    await expect(listed(bucket)).rejects.toBeInstanceOf(BucketError);
    expect(cancel).toHaveBeenCalledOnce();
    expect(reads).toBeLessThanOrEqual(advertised ? 1 : 18);
  });

  it("cancels a stalled body after receiving even a complete XML element", async () => {
    const { connect, s3 } = open(R2);
    const cancel = vi.fn();
    s3.answerNext(() => new Response(new ReadableStream({
      start(controller) { controller.enqueue(Buffer.from(body)); }, cancel,
    })), 1);
    await expect(listed(connect({ timeoutMs: 25 }))).rejects.toBeInstanceOf(BucketError);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("detects unfinished HTTP replies even when the XML is complete", async () => {
    const chunk = "Transfer-Encoding: chunked\r\n\r\n" + body.length.toString(16) + "\r\n" + body + "\r\n";
    let reply = chunk + "0\r\n\r\n";
    const server = createServer(socket => socket.once("data", () => {
      socket.end("HTTP/1.1 200 OK\r\nConnection: close\r\n" + reply);
    }));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address");
      const { s3, connect } = open(R2);
      const bucket = connect({ fetch: async (input, init) => {
        if (new URL(String(input)).searchParams.has("uploads")) return s3.fetch(input, init);
        expect(new Headers(init?.headers).get("accept-encoding")).toBe("identity");
        return fetch("http://127.0.0.1:" + address.port, { signal: init?.signal });
      } });
      expect(await listed(bucket)).toEqual([]);
      for (reply of [chunk, "Content-Length: " + (body.length + 1) + "\r\n\r\n" + body]) {
        await expect(listed(bucket)).rejects.toBeInstanceOf(BucketError);
      }
    } finally {
      server.close();
      await once(server, "close");
    }
  });
});
