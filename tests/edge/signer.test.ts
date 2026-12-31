import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildEdgeJwks, createEdgeSigner, parseEdgePrivateKey, pinnedKeysFromJwks } from "../../src/edge/signer.js";
import { openEdgeHead, type EdgeHeadPayload } from "../../src/edge/verifier.js";
import { newSigner, T0 } from "./ledger.js";

const newKey = (namedCurve: string) => generateKeyPairSync("ec", { namedCurve }).privateKey;
const der = (key: ReturnType<typeof newKey>) => key.export({ format: "der", type: "pkcs8" }).toString("base64");
const payload: EdgeHeadPayload = {
  v: 2,
  generation: 7,
  ledger_epoch: 1,
  ledger_seq: 10,
  issued_at: new Date(T0).toISOString(),
  expires_at: new Date(T0 + 600_000).toISOString(),
  max_stale_s: 60,
  shard_bits: 0,
  shards: ["a".repeat(64)],
};

describe("edge signer", () => {
  it("signs a head that the verifier opens with the published keys, and only with those", async () => {
    const [signer, other] = [newSigner(), newSigner()];
    const pinned = (by: typeof signer) => pinnedKeysFromJwks(buildEdgeJwks([by.publicJwk]));
    const bytes = signer.signHead(payload);
    expect(await openEdgeHead(bytes, pinned(signer))).toMatchObject({
      ok: true,
      value: { head: payload, kid: "edge-test-1" },
    });
    expect(await openEdgeHead(bytes, pinned(other))).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("reads the private key as one-line base64 or as PEM with real or escaped newlines", () => {
    const key = newKey("P-256");
    const pem = key.export({ format: "pem", type: "pkcs8" }).toString();
    const x = (secret: string) => createEdgeSigner({ privateKey: parseEdgePrivateKey(secret), kid: "k" }).publicJwk.x;
    expect(x(pem)).toBe(x(der(key)));
    expect(x(pem.replace(/\n/g, "\\n"))).toBe(x(der(key)));
  });

  it("refuses another kind of key without showing any of it", () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    for (const bad of ["not-a-key-value", der(newKey("P-384")), der(rsa)]) {
      let message = "";
      try {
        parseEdgePrivateKey(bad);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(/^EDGE_MANIFEST_ES256_PRIVATE_KEY is not/);
      expect(message).not.toContain(bad);
    }
    expect(() => createEdgeSigner({ privateKey: newKey("P-384"), kid: "k" })).toThrow("must be P-256");
    expect(() => createEdgeSigner({ privateKey: newKey("P-256"), kid: "no spaces" })).toThrow("EDGE_MANIFEST_KID");
    // Each of these matches the pattern once it is turned into text.
    for (const kid of [undefined, null, 7, true, ["k"]] as unknown as string[]) {
      expect(() => createEdgeSigner({ privateKey: newKey("P-256"), kid })).toThrow("EDGE_MANIFEST_KID");
    }
  });

  it("publishes public members only, each key id once, and pins only ES256 signing keys", () => {
    const { publicJwk } = newSigner();
    const leaky = { ...publicJwk, d: "private" };
    expect(buildEdgeJwks([leaky])).toEqual({ keys: [publicJwk] });
    expect(() => buildEdgeJwks([publicJwk, publicJwk])).toThrow("Duplicate kid");
    const encryption = { ...publicJwk, kid: "other", use: "enc" as "sig" };
    expect(Object.keys(pinnedKeysFromJwks({ keys: [encryption, publicJwk] }))).toEqual([publicJwk.kid]);
  });
});
