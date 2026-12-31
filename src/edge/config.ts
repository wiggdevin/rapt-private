import { type LedgerReadPort } from "./content.js";
import { MediaUrlMinter, type OrderAccessPort, type UploadDeletionGuard } from "./presign.js";
import { EdgeManifestPublisher, type EdgePublisherOptions } from "./publisher.js";
import { R2ObjectStore, type R2Location } from "./r2.js";
import { createEdgeRefDeriver, type EdgeRefDeriver } from "./refs.js";
import { createEdgeSigner, parseEdgePrivateKey, type EdgeSigner } from "./signer.js";
import type { EdgePinnedKeys } from "./verifier.js";

type Env = Readonly<Record<string, string | undefined>>;

/** Fails with the NAMES of everything missing, never a value. */
function requireEnv<K extends string>(env: Env, names: readonly K[]): Record<K, string> {
  const missing = names.filter((n) => !env[n]?.trim());
  if (missing.length > 0) throw new Error(`Missing environment: ${missing.join(", ")}`);
  return Object.fromEntries(names.map((n) => [n, env[n]?.trim()])) as Record<K, string>;
}

const R2_NAMES = ["CLOUDFLARE_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"] as const;

function r2Location(e: Record<(typeof R2_NAMES)[number], string>, bucket: string): R2Location {
  return {
    accountId: e.CLOUDFLARE_ACCOUNT_ID,
    bucket,
    credentials: { accessKeyId: e.R2_ACCESS_KEY_ID, secretAccessKey: e.R2_SECRET_ACCESS_KEY },
  };
}

export interface EdgePublisherConfig {
  r2: R2Location;
  signer: EdgeSigner;
  refs: EdgeRefDeriver;
}

export function loadEdgePublisherConfig(env: Env): EdgePublisherConfig {
  const e = requireEnv(env, [
    ...R2_NAMES,
    "R2_BUCKET_EDGE",
    "EDGE_MANIFEST_ES256_PRIVATE_KEY",
    "EDGE_MANIFEST_KID",
    "EDGE_MANIFEST_SIGNING_KEY",
  ]);
  return {
    r2: r2Location(e, e.R2_BUCKET_EDGE),
    signer: createEdgeSigner({
      privateKey: parseEdgePrivateKey(e.EDGE_MANIFEST_ES256_PRIVATE_KEY),
      kid: e.EDGE_MANIFEST_KID,
    }),
    refs: createEdgeRefDeriver(e.EDGE_MANIFEST_SIGNING_KEY),
  };
}

export interface EdgePublisherFromEnvOptions extends Pick<EdgePublisherOptions, "alert" | "previousRefs"> {
  ledger: LedgerReadPort;
  /** During a change of the signing key: the public keys whose heads may still be in the bucket. */
  previousKeys?: EdgePinnedKeys;
}

export function createEdgePublisherFromEnv(env: Env, options: EdgePublisherFromEnvOptions): EdgeManifestPublisher {
  const { r2, signer, refs } = loadEdgePublisherConfig(env);
  const { previousKeys, ...rest } = options;
  const { x, y } = signer.publicJwk;
  return new EdgeManifestPublisher({
    ...rest,
    store: new R2ObjectStore(r2),
    signer,
    refs,
    trustedKeys: { ...previousKeys, [signer.kid]: { x, y } },
  });
}

export function createMediaUrlMinterFromEnv(
  env: Env,
  orders: OrderAccessPort,
  maxUploadBytes: Readonly<Record<string, number>>,
  deletion: UploadDeletionGuard,
): MediaUrlMinter {
  const e = requireEnv(env, [...R2_NAMES, "R2_BUCKET_MEDIA"]);
  return new MediaUrlMinter({ ...r2Location(e, e.R2_BUCKET_MEDIA), orders, maxUploadBytes, deletion });
}

/** Where players read the manifest. The publisher never does: a cached head must not decide what is published. */
export function loadEdgePublicBaseUrl(env: Env): string {
  const { EDGE_PUBLIC_BASE_URL } = requireEnv(env, ["EDGE_PUBLIC_BASE_URL"]);
  let url: URL | null = null;
  try {
    url = new URL(EDGE_PUBLIC_BASE_URL);
  } catch {
    // Reported below without the value.
  }
  if (!url || url.protocol !== "https:" || url.username || url.password || /[?#]/.test(EDGE_PUBLIC_BASE_URL)) {
    throw new Error("EDGE_PUBLIC_BASE_URL must be a plain https URL");
  }
  return url.href.replace(/\/+$/, "");
}
