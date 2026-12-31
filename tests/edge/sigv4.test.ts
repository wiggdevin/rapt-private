import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildCanonicalRequest,
  encodeS3Path,
  presignUrl,
  sha256Hex,
  signHeaders,
  UNSIGNED_PAYLOAD,
  type SigV4Context,
  type SigV4Request,
} from "../../src/edge/sigv4.js";

const vectors = JSON.parse(readFileSync(new URL("./vectors/sigv4.json", import.meta.url), "utf8"));
const context: SigV4Context = {
  credentials: {
    accessKeyId: vectors.access_id_parts.join(""),
    secretAccessKey: vectors.example_parts.join(""),
  },
  region: vectors.region,
  timestampMs: Date.parse(vectors.timestamp),
};

describe("SigV4 against the vectors AWS publishes", () => {
  it("presigns a GET", () => {
    const v = vectors.presigned_get;
    const url = new URL(presignUrl({ method: "GET", path: v.path, headers: { host: vectors.host } }, context, v.expires));
    expect(url.searchParams.get("X-Amz-Signature")).toBe(v.result);

    const query = [...url.searchParams].filter(([k]) => k !== "X-Amz-Signature");
    const canonical = buildCanonicalRequest({
      method: "GET",
      path: v.path,
      query,
      headers: { host: vectors.host },
      payloadHash: UNSIGNED_PAYLOAD,
    });
    expect(sha256Hex(canonical)).toBe(v.canonical_request_sha256);
  });

  it.each(vectors.header_signed as Array<Record<string, any>>)("signs headers: $name", (v) => {
    const payloadHash = sha256Hex(v["body"]);
    const request = {
      method: v["method"],
      path: v["path"],
      query: v["query"],
      headers: {
        ...v["headers"],
        host: vectors.host,
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": "20130524T000000Z",
      },
      payloadHash,
    };
    expect(sha256Hex(buildCanonicalRequest(request))).toBe(v["canonical_request_sha256"]);
    expect(signHeaders(request, context).endsWith(`Signature=${v["result"]}`)).toBe(true);
  });
});

describe("what gets signed is what gets sent", () => {
  const request = { method: "GET", path: "/bucket/key", headers: { host: "unit.example.com" } };
  const canonical = (over: Partial<SigV4Request>) =>
    buildCanonicalRequest({ ...request, payloadHash: UNSIGNED_PAYLOAD, ...over }).split("\n");

  it("encodes a plus sign, which some servers read as a space, and the four characters JavaScript leaves alone", () => {
    expect(canonical({ path: "/bucket/a+b (1)!*'.png", query: [["k+", "v+w"]] }).slice(1, 3)).toEqual([
      "/bucket/a%2Bb%20%281%29%21%2A%27.png",
      "k%2B=v%2Bw",
    ]);
  });

  it("sorts repeated query names by their value", () => {
    const query = [["b", "1"], ["a", "3"], ["a", "1"], ["a", "2"]] as const;
    expect(canonical({ query })[2]).toBe("a=1&a=2&a=3&b=1");
  });

  it("puts every header into the block that is signed, in order, with its value", () => {
    const headers = { host: "unit.example.com", "If-None-Match": "*", "cache-control": " no-store,  private " };
    expect(canonical({ headers }).slice(3)).toEqual([
      "cache-control:no-store, private",
      "host:unit.example.com",
      "if-none-match:*",
      "",
      "cache-control;host;if-none-match",
      UNSIGNED_PAYLOAD,
    ]);
  });

  /** Both ways to sign, so that no rule holds for one of them only. */
  const signers: Array<[string, (over: Partial<SigV4Request>) => string]> = [
    ["headers", (over) => signHeaders({ ...request, payloadHash: UNSIGNED_PAYLOAD, ...over }, context)],
    ["a URL", (over) => presignUrl({ ...request, ...over }, context, 60)],
  ];

  describe.each(signers)("signing %s", (_, sign) => {
    it.each(["/bucket/a/../b", "/bucket/./a", "/bucket/..", "/bucket/a/.", "/../bucket"])("refuses the path %s", (path) => {
      expect(() => sign({ path })).toThrow("segment");
    });

    it.each(["/bucket/a..b", "/bucket/.hidden", "/bucket/...", "/bucket/a//b", "/bucket/%2e%2e/a"])("keeps %s", (path) => {
      expect(() => sign({ path })).not.toThrow();
      const sent = `https://unit.example.com${encodeS3Path(path)}`;
      expect(new URL(sent).href).toBe(sent);
      expect(decodeURIComponent(new URL(sent).pathname)).toBe(path);
    });

    it.each([
      "Unit.example.com",
      "unit.example.com:443",
      "unit.example.com:8443",
      "unit.example.com/path",
      "https://unit.example.com",
      "http://unit.example.com",
      "user@unit.example.com",
      "127.1",
      "",
    ])("refuses the host %j", (host) => {
      expect(() => sign({ headers: { host } })).toThrow("host to sign");
    });

    it("refuses a request without a host", () => {
      expect(() => sign({ headers: {} })).toThrow("host to sign");
    });

    it("refuses two header names that differ only in case", () => {
      const headers = { ...request.headers, "X-Meta": "a", "x-meta": "b" };
      expect(() => sign({ headers })).toThrow("named twice");
      expect(() => sign({ headers: { ...request.headers, Host: "unit.example.com" } })).toThrow("named twice");
    });
  });

  it("a presigned URL lives for a whole number of seconds, seven days at most", () => {
    const expires = (seconds: number) =>
      new URL(presignUrl(request, context, seconds)).searchParams.get("X-Amz-Expires");
    expect([expires(1), expires(604_800)]).toEqual(["1", "604800"]);
    for (const bad of [0, -1, 1.5, 604_801, NaN, Infinity, "60" as unknown as number]) {
      expect(() => expires(bad)).toThrow("1 to 604800");
    }
  });
});
