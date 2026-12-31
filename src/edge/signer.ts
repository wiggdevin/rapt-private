import { createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { EDGE_HEAD_TYP, type EdgeHeadPayload, type EdgePinnedKeys } from "./verifier.js";

export interface EdgePublicJwk {
  kty: "EC";
  crv: "P-256";
  /** base64url of the 32-byte coordinates. */
  x: string;
  y: string;
  kid: string;
  use: "sig";
  alg: "ES256";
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
    throw new Error("EDGE_MANIFEST_ES256_PRIVATE_KEY is not a readable PKCS#8 key");
  }
  if (!isP256(key)) throw new Error("EDGE_MANIFEST_ES256_PRIVATE_KEY is not a P-256 key");
  return key;
}

export function createEdgeSigner(options: { privateKey: KeyObject; kid: string }): EdgeSigner {
  const { privateKey, kid } = options;
  if (typeof kid !== "string" || !KID.test(kid)) throw new Error("EDGE_MANIFEST_KID must be 1-64 characters of A-Z a-z 0-9 . _ -");
  if (!isP256(privateKey)) throw new Error("Edge signing key must be P-256");
  const { x, y } = createPublicKey(privateKey).export({ format: "jwk" });
  if (typeof x !== "string" || typeof y !== "string") throw new Error("Could not derive the P-256 public key");
  const protectedHeader = base64UrlJson({ alg: "ES256", kid, typ: EDGE_HEAD_TYP });
  return {
    kid,
    publicJwk: { kty: "EC", crv: "P-256", x, y, kid, use: "sig", alg: "ES256" },
    signHead(payload) {
      const body = base64UrlJson(payload);
      // JWS and WebCrypto want raw r and s. Node's default is DER.
      const signature = sign("sha256", Buffer.from(`${protectedHeader}.${body}`, "ascii"), {
        key: privateKey,
        dsaEncoding: "ieee-p1363",
      });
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
    keys: keys.map(({ x, y, kid }) => ({ kty: "EC", crv: "P-256", x, y, kid, use: "sig", alg: "ES256" })),
  };
}

/** The key map the verifier takes. Entries that are not ES256 signing keys are ignored. */
export function pinnedKeysFromJwks(jwks: EdgeJwks): EdgePinnedKeys {
  return Object.fromEntries(
    jwks.keys
      .filter((k) => k.kty === "EC" && k.crv === "P-256" && k.use === "sig" && k.alg === "ES256")
      .map(({ kid, x, y }) => [kid, { x, y }]),
  );
}

function isP256(key: KeyObject): boolean {
  return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1";
}

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}
