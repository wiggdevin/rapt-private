import { createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { EDGE_HEAD_TYP, type EdgeHeadPayload, type EdgePinnedKeys } from "./verifier.js";

export interface EdgePublicJwk {
  kty: "OKP";
  crv: "Ed25519";
  /** base64url of the raw 32-byte public key. */
  x: string;
  kid: string;
  use: "sig";
  alg: "Ed25519";
}

export interface EdgeJwks {
  keys: EdgePublicJwk[];
}

export interface EdgeSigner {
  readonly kid: string;
  readonly publicJwk: EdgePublicJwk;
  /** Returns the exact bytes to store as the head object: a flattened JWS (RFC 7515, section 7.2.2). */
  signHead(payload: EdgeHeadPayload): Uint8Array;
}

const KID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Accepts the private key as base64 of PKCS#8 DER on one line (preferred for a CI secret) or as PKCS#8 PEM,
 * with real or escaped newlines. Errors never include any part of the key.
 */
export function parseEdgePrivateKey(secret: string): KeyObject {
  let key: KeyObject;
  try {
    const text = secret.trim().replace(/\\n/g, "\n");
    key = text.startsWith("-----")
      ? createPrivateKey({ key: text, format: "pem" })
      : createPrivateKey({ key: Buffer.from(text, "base64"), format: "der", type: "pkcs8" });
  } catch {
    throw new Error("EDGE_MANIFEST_ED25519_PRIVATE_KEY is not a readable PKCS#8 key");
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("EDGE_MANIFEST_ED25519_PRIVATE_KEY is not an Ed25519 key");
  }
  return key;
}

export function createEdgeSigner(options: { privateKey: KeyObject; kid: string }): EdgeSigner {
  const { privateKey, kid } = options;
  if (!KID.test(kid)) throw new Error("EDGE_MANIFEST_KID must be 1-64 characters of A-Z a-z 0-9 . _ -");
  if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("Edge signing key must be Ed25519");
  const { x } = createPublicKey(privateKey).export({ format: "jwk" });
  if (typeof x !== "string") throw new Error("Could not derive the Ed25519 public key");
  const protectedHeader = base64UrlJson({ alg: "Ed25519", kid, typ: EDGE_HEAD_TYP });
  return {
    kid,
    publicJwk: { kty: "OKP", crv: "Ed25519", x, kid, use: "sig", alg: "Ed25519" },
    signHead(payload) {
      const body = base64UrlJson(payload);
      const signature = sign(null, Buffer.from(`${protectedHeader}.${body}`, "ascii"), privateKey);
      return Buffer.from(
        JSON.stringify({ payload: body, protected: protectedHeader, signature: signature.toString("base64url") }),
        "utf8",
      );
    },
  };
}

/** Public document. Rebuilt field by field so a private `d` member can never be carried along. */
export function buildEdgeJwks(keys: readonly EdgePublicJwk[]): EdgeJwks {
  if (new Set(keys.map((k) => k.kid)).size !== keys.length) throw new Error("Duplicate kid in the edge key set");
  return {
    keys: keys.map(({ x, kid }) => ({ kty: "OKP", crv: "Ed25519", x, kid, use: "sig", alg: "Ed25519" })),
  };
}

/** The `kid` to `x` map the verifier takes. Entries that are not Ed25519 signing keys are ignored. */
export function pinnedKeysFromJwks(jwks: EdgeJwks): EdgePinnedKeys {
  return Object.fromEntries(
    jwks.keys.filter((k) => k.kty === "OKP" && k.crv === "Ed25519" && k.use === "sig").map((k) => [k.kid, k.x]),
  );
}

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}
