import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildCanonicalRequest,
  presignUrl,
  sha256Hex,
  signHeaders,
  UNSIGNED_PAYLOAD,
  type SigV4Context,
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
