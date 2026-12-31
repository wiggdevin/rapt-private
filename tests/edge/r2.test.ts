import { createHash, createHmac } from "node:crypto";
import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import {
  assertBucketName,
  EdgeStoreError,
  R2ObjectStore,
  r2Host,
  type EdgePutCondition,
  type EdgePutOptions,
  type R2ObjectStoreOptions,
} from "../../src/edge/r2.js";

const T0 = Date.UTC(2027, 0, 10, 12, 0, 0);
const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
/** Made up at run time, so there is nothing for a secret scanner or an attacker to find. */
const credentials = { accessKeyId: sha("test id").slice(0, 20), secretAccessKey: sha("test secret") };
const HOST = "testaccount.r2.cloudflarestorage.com";
const body = new TextEncoder().encode('{"v":2}');
const create: EdgePutOptions = {
  contentType: "application/json",
  cacheControl: "public, max-age=0",
  condition: { ifNoneMatch: "*" },
};

type Answer = Response | (() => Promise<Response>);
const xml = (status: number, code: string) => new Response(`<Error><Code>${code}</Code></Error>`, { status });

/** A body that hands out `chunks` and then does what `end` says. It counts what was read and notes a cancellation. */
function stream(chunks: Uint8Array[], end: "close" | "fail" = "close") {
  const seen = { chunks: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const chunk = chunks[seen.chunks];
        if (chunk) {
          seen.chunks++;
          controller.enqueue(chunk);
        } else if (end === "close") controller.close();
        else controller.error(new Error("reset"));
      },
      cancel() {
        seen.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { body, seen };
}

/** A body whose cancellation fails with text from the request. */
const angry = () =>
  new ReadableStream({ cancel: () => Promise.reject(new Error("https://host/?X-Amz-Signature=abc")) });

/** The signature that S3 expects, made from the request as it was sent. Written apart from src/edge/sigv4.ts. */
function expectedAuthorization(url: string, method: string, sent: Record<string, string>, payload: Uint8Array): string {
  const { host, pathname, search } = new URL(url);
  const headers: Record<string, string> = { ...sent, host };
  const names = Object.keys(headers).sort();
  const lines = names.map((name) => `${name}:${headers[name]}\n`).join("");
  const canonical = `${method}\n${pathname}\n${search.slice(1)}\n${lines}\n${names.join(";")}\n${sha(payload)}`;
  const toSign = `AWS4-HMAC-SHA256\n20270110T120000Z\n20270110/auto/s3/aws4_request\n${sha(canonical)}`;
  let key: string | Buffer = `AWS4${credentials.secretAccessKey}`;
  for (const part of ["20270110", "auto", "s3", "aws4_request", toSign]) {
    key = createHmac("sha256", key).update(part).digest();
  }
  return (
    `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/20270110/auto/s3/aws4_request,` +
    `SignedHeaders=${names.join(";")},Signature=${(key as Buffer).toString("hex")}`
  );
}

function bucket(...answers: Answer[]) {
  return bucketWith({}, ...answers);
}

function bucketWith(over: Partial<R2ObjectStoreOptions>, ...answers: Answer[]) {
  const requests: Array<{ url: string; init: Omit<RequestInit, "headers"> & { headers: Record<string, string> } }> = [];
  const store = new R2ObjectStore({
    accountId: "testaccount",
    bucket: "edge-test",
    credentials,
    now: () => T0,
    fetch: (async (url: string, init: RequestInit) => {
      requests.push({ url, init: init as (typeof requests)[number]["init"] });
      const answer = answers.shift()!;
      return typeof answer === "function" ? answer() : answer;
    }) as typeof fetch,
    ...over,
  });
  return { store, requests };
}

/** What a promise rejects with. */
const failure = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => "no error",
    (error: unknown) => error,
  );

describe("R2 object store", () => {
  it("reads an object with one signed request", async () => {
    const { store, requests } = bucket(new Response(body, { headers: { etag: '"e1"' } }));
    expect(await store.get("v2/some key.json")).toEqual({ body, etag: '"e1"' });
    expect(requests).toHaveLength(1);
    const { url, init } = requests[0]!;
    expect(url).toBe(`https://${HOST}/edge-test/v2/some%20key.json`);
    expect(init).toMatchObject({ method: "GET", redirect: "error" });
    expect(init.body).toBeUndefined();
    const { authorization, "accept-encoding": encoding, ...sent } = init.headers;
    expect(encoding).toBe("identity");
    expect(sent).toEqual({ "x-amz-content-sha256": sha(""), "x-amz-date": "20270110T120000Z" });
    expect(authorization).toBe(expectedAuthorization(url, "GET", sent, new Uint8Array()));
  });

  it("tells a missing object from a missing bucket", async () => {
    expect(await bucket(xml(404, "NoSuchKey")).store.get("k")).toBeNull();
    expect(await failure(bucket(xml(404, "NoSuchBucket")).store.get("k"))).toMatchObject({
      name: "EdgeStoreError",
      operation: "get",
      status: 404,
      code: "NoSuchBucket",
      transient: false,
    });
  });

  const unusable = [null, "", "*", 'W/"e1"', '"e1", "e2"', "e1", '""', '"e 1"'];
  const tagged = (etag: string | null): Record<string, string> => (etag === null ? {} : { etag });

  it.each(unusable)("does not hand out an object with the ETag %j, because it could not be replaced safely", async (etag) => {
    const { body: unread, seen } = stream([body]);
    const { store } = bucket(new Response(unread, { headers: tagged(etag) }));
    expect(await failure(store.get("k"))).toMatchObject({ status: 200, code: "NoUsableETag", transient: false });
    expect(seen).toEqual({ chunks: 0, cancelled: true });
  });

  it.each(unusable)("a write that was answered with the ETag %j did happen, and has no ETag", async (etag) => {
    const { store } = bucket(new Response(null, { headers: tagged(etag) }));
    expect(await store.put("k", body, create)).toEqual({ ok: true, etag: null });
  });

  it.each([
    ["creates only", { ifNoneMatch: "*" }, { "if-none-match": "*" }, "if-none-match"],
    ["replaces only the version it read", { ifMatch: '"e1"' }, { "if-match": '"e1"' }, "if-match"],
  ] as const)("a write %s, and the condition is signed", async (_, condition, header, name) => {
    const { store, requests } = bucket(new Response(null, { headers: { etag: '"e2"' } }));
    expect(await store.put("v2/some key.json", body, { ...create, condition })).toEqual({
      ok: true,
      etag: '"e2"',
    });
    const { url, init } = requests[0]!;
    expect(url).toBe(`https://${HOST}/edge-test/v2/some%20key.json`);
    const { method, headers, body: sent } = init;
    expect({ method, sent }).toEqual({ method: "PUT", sent: body });
    const { authorization, "accept-encoding": encoding, ...rest } = headers;
    expect(encoding).toBe("identity");
    expect(rest).toEqual({
      "content-type": "application/json",
      "cache-control": "public, max-age=0",
      "x-amz-content-sha256": sha(body),
      "x-amz-date": "20270110T120000Z",
      ...header,
    });
    expect(/SignedHeaders=([^,]+)/.exec(authorization!)?.[1]).toBe(
      `cache-control;content-type;host;${name};x-amz-content-sha256;x-amz-date`,
    );
    expect(authorization).toBe(expectedAuthorization(url, "PUT", rest, body));
  });

  it.each<[string, unknown]>([
    ["both", { ifNoneMatch: "*", ifMatch: '"e1"' }],
    ["neither", {}],
    ["any version", { ifMatch: "*" }],
    ["a weak ETag", { ifMatch: 'W/"e1"' }],
    ["two ETags", { ifMatch: '"e1", "e2"' }],
    ["an ETag without quotes", { ifMatch: "e1" }],
    ["an empty ETag", { ifMatch: "" }],
    ["no ETag, from a write that had none", { ifMatch: null }],
    ["a named version that must not exist", { ifNoneMatch: '"e1"' }],
  ])("sends no write with %s as its condition", async (_, condition) => {
    const { store, requests } = bucket();
    const put = store.put("k", body, { ...create, condition: condition as EdgePutCondition });
    expect(String(await failure(put))).toContain("ifNoneMatch");
    expect(requests).toEqual([]);
  });

  it("the types allow only one condition", () => {
    // @ts-expect-error Both at once.
    const both: EdgePutCondition = { ifNoneMatch: "*", ifMatch: '"e1"' };
    // @ts-expect-error A write may have no ETag, so its result does not fit without a check.
    const maybe: EdgePutCondition = { ifMatch: null as string | null };
    expect([both, maybe]).toHaveLength(2);
  });

  it("sends nothing for a key that a client would turn into another one", async () => {
    const { store, requests } = bucket();
    for (const key of ["a/../b", "..", "./a", "a/."]) {
      for (const call of [store.get(key), store.head(key), store.put(key, body, create)]) {
        expect(String(await failure(call))).toContain("segment");
      }
    }
    expect(requests).toEqual([]);
  });

  it("a body that cannot be dropped does not change the answer", async () => {
    const written = bucket(new Response(angry(), { headers: { etag: '"e2"' } }), new Response(angry(), { status: 412 })).store;
    expect(await written.put("k", body, create)).toEqual({ ok: true, etag: '"e2"' });
    expect(await written.put("k", body, create)).toEqual({ ok: false, reason: "precondition_failed" });
    const read = bucket(new Response(angry())).store;
    expect(await failure(read.get("k"))).toMatchObject({ message: "R2 get failed: 200 NoUsableETag" });
    const stuck = new ReadableStream({ cancel: () => new Promise(() => {}) });
    expect(await bucket(new Response(stuck, { status: 412 })).store.put("k", body, create)).toMatchObject({ ok: false });
  });

  it("reads an object up to its limit, and stops at the first byte above it", async () => {
    const four = new Uint8Array([1, 2, 3, 4]);
    const get = async (chunks: Uint8Array[]) => {
      const { body: sent, seen } = stream(chunks);
      const { store } = bucketWith({ maxObjectBytes: 8 }, new Response(sent, { headers: { etag: '"e1"' } }));
      return { answer: await store.get("k").catch((error: unknown) => error), seen };
    };
    const fits = await get([four, four]);
    expect(fits.answer).toEqual({ body: new Uint8Array([...four, ...four]), etag: '"e1"' });
    const large = await get([four, four, new Uint8Array(1), four, four]);
    expect(large.answer).toMatchObject({ status: 200, code: "BodyTooLarge", transient: false });
    expect(large.seen).toEqual({ chunks: 3, cancelled: true });
  });

  it.each([Number.NaN, Infinity, -1, 1.5, 2 ** 53, "8"])("takes no object limit of %s", (limit) => {
    const build = () => bucketWith({ maxObjectBytes: limit as number });
    expect(build).toThrow("maxObjectBytes must be a whole number of bytes, zero or more");
  });

  it("takes a limit of zero, which only an empty object fits", async () => {
    const get = (bytes: number) => {
      const answer = new Response(new Uint8Array(bytes), { headers: { etag: '"e1"' } });
      return bucketWith({ maxObjectBytes: 0 }, answer).store.get("k");
    };
    expect(await get(0)).toMatchObject({ etag: '"e1"' });
    expect(await failure(get(1))).toMatchObject({ code: "BodyTooLarge" });
  });

  it("does not read a long error reply to its end, and still says which status it was", async () => {
    const page = new Uint8Array(16 * 1024);
    const { body: sent, seen } = stream([page, new Uint8Array(1), page, page]);
    const error = await failure(bucket(new Response(sent, { status: 503 })).store.put("k", body, create));
    expect(error).toMatchObject({ status: 503, code: "Unknown", transient: true });
    expect(seen).toEqual({ chunks: 2, cancelled: true });
  });

  it("a condition that does not hold is an answer, not an error", async () => {
    expect(await bucket(xml(412, "PreconditionFailed")).store.put("k", body, create)).toEqual({
      ok: false,
      reason: "precondition_failed",
    });
  });

  it("says what the store holds without reading it", async () => {
    const headers = {
      "content-length": "7",
      "content-type": "image/png",
      etag: '"e1"',
      "last-modified": new Date(T0).toUTCString(),
    };
    const { store, requests } = bucket(new Response(null, { headers }), new Response(null, { status: 404 }));
    expect(await store.head("k")).toEqual({ size: 7, contentType: "image/png", etag: '"e1"', lastModifiedMs: T0 });
    expect(requests[0]!.init.method).toBe("HEAD");
    expect(await store.head("k")).toBeNull();
    const without = (name: string) => Object.fromEntries(Object.entries(headers).filter(([k]) => k !== name));
    const replies = ["content-length", "etag", "last-modified"].map(without);
    for (const etag of unusable) replies.push({ ...without("etag"), ...tagged(etag) });
    for (const reply of replies) {
      const answer = failure(bucket(new Response(null, { headers: reply })).store.head("k"));
      expect(await answer).toMatchObject({ operation: "head", code: "IncompleteReply", transient: false });
    }
  });

  it.each([
    [409, true],
    [429, true],
    [500, true],
    [503, true],
    [400, false],
    [403, false],
  ])("status %i: worth another try is %s", async (status, transient) => {
    const { store } = bucket(xml(status, "InternalError"), xml(status, "InternalError"), new Response(null, { status }));
    expect(await failure(store.get("k"))).toMatchObject({ operation: "get", status, code: "InternalError", transient });
    expect(await failure(store.put("k", body, create))).toMatchObject({ operation: "put", status, code: "InternalError", transient });
    expect(await failure(store.head("k"))).toMatchObject({ operation: "head", status, code: "Unknown", transient });
  });

  it("no answer, or half of one, is worth another try", async () => {
    const lost = () => Promise.reject(new TypeError("fetch failed"));
    const { store } = bucket(lost, lost, lost);
    expect(await failure(store.get("k"))).toMatchObject({ operation: "get", status: null, code: "NetworkError", transient: true });
    expect(await failure(store.put("k", body, create))).toMatchObject({ operation: "put", code: "NetworkError", transient: true });
    expect(await failure(store.head("k"))).toMatchObject({ operation: "head", code: "NetworkError", transient: true });
    const half = bucket(
      new Response(stream([body], "fail").body, { headers: { etag: '"e1"' } }),
      new Response(stream([body], "fail").body, { status: 403 }),
    ).store;
    expect(await failure(half.get("k"))).toMatchObject({ code: "BodyReadFailed", transient: true });
    expect(await failure(half.get("k"))).toMatchObject({ status: 403, code: "Unknown", transient: false });
  });

  it.each(["get", "put", "head"] as const)("gives up on a silent server after the time it was given: %s", async (operation) => {
    let aborted: unknown;
    const silent = ((_: string, { signal }: RequestInit) =>
      new Promise((_resolve, reject) => {
        signal!.addEventListener("abort", () => reject((aborted = signal!.reason)));
      })) as unknown as typeof fetch;
    const { store } = bucketWith({ fetch: silent, timeoutMs: 20 });
    const call = operation === "put" ? store.put("k", body, create) : store[operation]("k");
    expect(await failure(call)).toMatchObject({ operation, status: null, code: "NetworkError", transient: true });
    expect(aborted).toMatchObject({ name: "TimeoutError" });
  });

  it("waits ten seconds when it was given no time", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      await bucket(xml(404, "NoSuchKey")).store.get("k");
      expect(timeout.mock.calls).toEqual([[10_000]]);
    } finally {
      timeout.mockRestore();
    }
  });

  it("the time limit also covers a body that stops half way", async () => {
    const stalls = (async (_: string, { signal }: RequestInit) => {
      const half = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body);
          signal!.addEventListener("abort", () => controller.error(signal!.reason));
        },
      });
      return new Response(half, { headers: { etag: '"e1"' } });
    }) as unknown as typeof fetch;
    const { store } = bucketWith({ fetch: stalls, timeoutMs: 20 });
    expect(await failure(store.get("k"))).toMatchObject({ code: "BodyReadFailed", transient: true });
  });

  it("quotes an error code only when it is a known one", async () => {
    const quote = async (code: string) => {
      const error = await failure(bucket(xml(403, code)).store.get("k"));
      expect(error).toBeInstanceOf(EdgeStoreError);
      return error as EdgeStoreError;
    };
    expect((await quote("SignatureDoesNotMatch")).message).toBe("R2 get failed: 403 SignatureDoesNotMatch");
    // The second has the form of a signature: 64 letters and digits.
    for (const text of ["See key abc", sha("signature"), "NewCode", "constructor"]) {
      expect(await quote(text)).toMatchObject({ code: "Unknown", message: "R2 get failed: 403 Unknown" });
    }
  });

  it("does not show its credentials in a dump", () => {
    const { store } = bucket();
    const dump = inspect(store, { depth: 9, showHidden: true }) + JSON.stringify(store);
    expect(dump).toContain("edge-test");
    for (const secret of Object.values(credentials)) expect(dump).not.toContain(secret);
  });

  it("refuses an account id or a bucket name that could change the host or the path", () => {
    expect(r2Host("abc1")).toBe("abc1.r2.cloudflarestorage.com");
    for (const bad of ["", "AbC1", "a.b", "a/b", "a@b", "a:443", "https://a", "a\n", "a".repeat(64)]) {
      expect(() => r2Host(bad)).toThrow("CLOUDFLARE_ACCOUNT_ID");
      expect(() => bucketWith({ accountId: bad })).toThrow("CLOUDFLARE_ACCOUNT_ID");
    }
    expect(assertBucketName("edge-test")).toBe("edge-test");
    for (const bad of ["", "ab", "Edge", "-edge", "edge-", "a/b", "a".repeat(64)]) {
      expect(() => assertBucketName(bad)).toThrow("bucket name");
    }
  });
});
