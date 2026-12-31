import { createHash } from "node:crypto";
import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { assertBucketName, EdgeStoreError, R2ObjectStore, r2Host, type EdgePutOptions } from "../../src/edge/r2.js";
import { signHeaders } from "../../src/edge/sigv4.js";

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

function bucket(...answers: Answer[]) {
  const requests: Array<{ url: string; init: Omit<RequestInit, "headers"> & { headers: Record<string, string> } }> = [];
  const store = new R2ObjectStore({
    accountId: "TestAccount",
    bucket: "edge-test",
    credentials,
    now: () => T0,
    fetch: (async (url: string, init: RequestInit) => {
      requests.push({ url, init: init as (typeof requests)[number]["init"] });
      const answer = answers.shift()!;
      return typeof answer === "function" ? answer() : answer;
    }) as typeof fetch,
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
    const { authorization, ...sent } = init.headers;
    expect(sent).toEqual({ "x-amz-content-sha256": sha(""), "x-amz-date": "20270110T120000Z" });
    expect(authorization).toBe(
      signHeaders(
        { method: "GET", path: "/edge-test/v2/some key.json", headers: { ...sent, host: HOST }, payloadHash: sha("") },
        { credentials, region: "auto", timestampMs: T0 },
      ),
    );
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

  it("does not hand out an object without an ETag, because it could not be replaced safely", async () => {
    expect(await failure(bucket(new Response(body)).store.get("k"))).toMatchObject({ code: "MissingETag", transient: false });
  });

  it.each([
    ["creates only", { ifNoneMatch: "*" }, { "if-none-match": "*" }, "if-none-match"],
    ["replaces only the version it read", { ifMatch: '"e1"' }, { "if-match": '"e1"' }, "if-match"],
  ] as const)("a write %s, and the condition is signed", async (_, condition, header, name) => {
    const { store, requests } = bucket(new Response(null, { headers: { etag: '"e2"' } }));
    expect(await store.put("k", body, { ...create, condition })).toEqual({ ok: true, etag: '"e2"' });
    const { method, headers, body: sent } = requests[0]!.init;
    expect({ method, sent }).toEqual({ method: "PUT", sent: body });
    const { authorization, ...rest } = headers;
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
    for (const missing of ["content-length", "etag", "last-modified"]) {
      const { [missing as "etag"]: _, ...rest } = headers;
      const answer = failure(bucket(new Response(null, { headers: rest })).store.head("k"));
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
    const { store } = bucket(xml(status, "SomeCode"), xml(status, "SomeCode"), new Response(null, { status }));
    expect(await failure(store.get("k"))).toMatchObject({ operation: "get", status, code: "SomeCode", transient });
    expect(await failure(store.put("k", body, create))).toMatchObject({ operation: "put", status, code: "SomeCode", transient });
    expect(await failure(store.head("k"))).toMatchObject({ operation: "head", status, code: "Unknown", transient });
  });

  it("no answer, or half of one, is worth another try", async () => {
    const lost = () => Promise.reject(new TypeError("fetch failed"));
    const { store } = bucket(lost, lost, lost);
    expect(await failure(store.get("k"))).toMatchObject({ operation: "get", status: null, code: "NetworkError", transient: true });
    expect(await failure(store.put("k", body, create))).toMatchObject({ operation: "put", code: "NetworkError", transient: true });
    expect(await failure(store.head("k"))).toMatchObject({ operation: "head", code: "NetworkError", transient: true });
    const cut = new ReadableStream({ start: (stream) => stream.error(new Error("reset")) });
    const half = bucket(new Response(cut, { headers: { etag: '"e1"' } })).store;
    expect(await failure(half.get("k"))).toMatchObject({ code: "BodyReadFailed", transient: true });
  });

  it("gives up on a silent server after the time it was given", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const options = { accountId: "a", bucket: "edge-test", credentials, fetch: (async () => xml(404, "NoSuchKey")) as typeof fetch };
      await new R2ObjectStore(options).get("k");
      await new R2ObjectStore({ ...options, timeoutMs: 250 }).get("k");
      expect(timeout.mock.calls).toEqual([[10_000], [250]]);
    } finally {
      timeout.mockRestore();
    }
  });

  it("quotes only the code of an error, and only when it looks like one", async () => {
    const error = await failure(bucket(xml(403, "See key abc")).store.get("k"));
    expect(error).toBeInstanceOf(EdgeStoreError);
    expect((error as Error).message).toBe("R2 get failed: 403 Unknown");
  });

  it("does not show its credentials in a dump", () => {
    const { store } = bucket();
    const dump = inspect(store, { depth: 9, showHidden: true }) + JSON.stringify(store);
    expect(dump).toContain("edge-test");
    for (const secret of Object.values(credentials)) expect(dump).not.toContain(secret);
  });

  it("refuses an account id or a bucket name that could change the host or the path", () => {
    expect(r2Host("AbC1")).toBe("abc1.r2.cloudflarestorage.com");
    for (const bad of ["", "a.b", "a/b", "a@b"]) expect(() => r2Host(bad)).toThrow("CLOUDFLARE_ACCOUNT_ID");
    expect(assertBucketName("edge-test")).toBe("edge-test");
    for (const bad of ["", "ab", "Edge", "-edge", "edge-", "a/b", "a".repeat(64)]) {
      expect(() => assertBucketName(bad)).toThrow("bucket name");
    }
  });
});
