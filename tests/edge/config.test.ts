import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createMediaUrlMinterFromEnv,
  loadEdgePublicBaseUrl,
  loadEdgePublisherConfig,
} from "../../src/edge/config.js";
import { parseEdgePrivateKey } from "../../src/edge/signer.js";
import { ACCOUNT, CREDENTIALS, DELETION } from "./support.js";

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const der = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
const env = {
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
  R2_ACCESS_KEY_ID: CREDENTIALS.accessKeyId,
  R2_SECRET_ACCESS_KEY: CREDENTIALS.secretAccessKey,
  R2_BUCKET_EDGE: "edge-test",
  EDGE_MANIFEST_ES256_PRIVATE_KEY: der,
  EDGE_MANIFEST_KID: "edge-1",
  EDGE_MANIFEST_SIGNING_KEY: "s".repeat(32),
};

describe("edge configuration", () => {
  it("reads the private key as one-line base64 or as PEM with real or escaped newlines", () => {
    const x = loadEdgePublisherConfig(env).signer.publicJwk.x;
    const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    for (const secret of [pem, pem.replace(/\n/g, "\\n")]) {
      const config = loadEdgePublisherConfig({ ...env, EDGE_MANIFEST_ES256_PRIVATE_KEY: secret });
      expect(config.signer.publicJwk.x).toBe(x);
    }
    expect(JSON.stringify(loadEdgePublisherConfig(env).signer.publicJwk)).not.toContain('"d"');
  });

  it("names what is missing and never shows a value", () => {
    expect(() => loadEdgePublisherConfig({ ...env, EDGE_MANIFEST_KID: " ", R2_BUCKET_EDGE: undefined })).toThrow(
      "Missing environment: R2_BUCKET_EDGE, EDGE_MANIFEST_KID",
    );
    expect(() => createMediaUrlMinterFromEnv(env, { getOrder: async () => null }, {}, DELETION)).toThrow(
      "Missing environment: R2_BUCKET_MEDIA",
    );
    const others = [
      generateKeyPairSync("ec", { namedCurve: "P-384" }).privateKey,
      generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey,
    ].map((key) => key.export({ format: "der", type: "pkcs8" }).toString("base64"));
    for (const bad of ["not-a-key-value", ...others]) {
      let message = "";
      try {
        parseEdgePrivateKey(bad);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(/^EDGE_MANIFEST_ES256_PRIVATE_KEY is not/);
      expect(message).not.toContain(bad);
    }
  });

  it("takes only a plain https base URL", () => {
    expect(loadEdgePublicBaseUrl({ EDGE_PUBLIC_BASE_URL: "https://edge.example.com/" })).toBe("https://edge.example.com");
    for (const bad of ["http://edge.example.com", "https://u:p@edge.example.com", "https://edge.example.com/?a=1", "https://edge.example.com/?", "https://edge.example.com/#", "x"]) {
      expect(() => loadEdgePublicBaseUrl({ EDGE_PUBLIC_BASE_URL: bad })).toThrow(/plain https URL/);
    }
  });
});
