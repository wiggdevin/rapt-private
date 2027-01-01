import type { R2Location } from "./r2.js";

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

export function loadEdgeBucket(env: Env): R2Location {
  const e = requireEnv(env, [...R2_NAMES, "R2_BUCKET_EDGE"]);
  return r2Location(e, e.R2_BUCKET_EDGE);
}

const SHARED_KEY = ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"] as const;
const OWN_MEDIA_KEY = ["MEDIA_R2_ACCESS_KEY_ID", "MEDIA_R2_SECRET_ACCESS_KEY"] as const;

/**
 * The settings that the media bucket takes from `env`. Either half of a key of its own rules out the shared key, also a
 * blank one: a secret that did not arrive must stop the start, not quietly bring in the key of the ledger.
 */
export function mediaBucketNames(env: Env) {
  const [keyId, secret] = OWN_MEDIA_KEY.some((name) => env[name] !== undefined) ? OWN_MEDIA_KEY : SHARED_KEY;
  return ["CLOUDFLARE_ACCOUNT_ID", keyId, secret, "R2_BUCKET_MEDIA"] as const;
}

/** Private: finished files, uploads and temporary files of orders. Never give it a public hostname. */
export function loadMediaBucket(env: Env): R2Location {
  const names = mediaBucketNames(env);
  const [account, keyId, secret, bucket] = names;
  const e = requireEnv(env, names);
  return { accountId: e[account], bucket: e[bucket], credentials: { accessKeyId: e[keyId], secretAccessKey: e[secret] } };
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
