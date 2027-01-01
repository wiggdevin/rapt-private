import { isIP } from "node:net";
import { authConfigFromEnv } from "../auth/config.js";
import { connectionConfigFromEnv, MAX_POOL_MAX, poolMaxFromEnv, type Env } from "../db/config.js";
import { loadMediaBucket } from "../edge/config.js";
import { DEFAULT_DELETION_HORIZON_LIMITS } from "../deletion/horizon.js";
import { MEDIA_LINK_MAX_SECONDS, mediaLinkScope } from "../edge/media-links.js";
import { decodeSvixSecret } from "../mailer/webhook.js";
import { CheckoutConfigSchema, STOREFRONT_RETURN_URLS, StripeWebhookConfigSchema } from "../stripe/config.js";

export class ServerConfigError extends Error {
  override readonly name = "ServerConfigError";
}

function required(env: Env, name: string): string {
  const value = env[name];
  if (!value || value !== value.trim()) throw new ServerConfigError(`Missing or invalid ${name}`);
  return value;
}

export function optional(env: Env, name: string): string | undefined {
  const value = env[name];
  if (value === undefined) return undefined;
  if (!value || value !== value.trim()) throw new ServerConfigError(`Invalid ${name}`);
  return value;
}

const list = (env: Env, name: string) => required(env, name).split(",").map((s) => s.trim());

/** Exactly what a browser sends in `Origin`. Plain HTTP only from this machine, and never with real money. */
function isStorefrontOrigin(value: string, livemode: boolean): boolean {
  if (!URL.canParse(value)) return false;
  const { origin, protocol, hostname } = new URL(value);
  const local = !livemode && protocol === "http:" && ["localhost", "127.0.0.1"].includes(hostname);
  return origin === value && (protocol === "https:" || local);
}

export function integer(value: string, name: string, max: number): number {
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > max) throw new ServerConfigError(`Invalid ${name}`);
  return Number(value);
}

/** Two pools on one server. The second serves only refunds and disputes. */
export function databaseConfigFromEnv(env: Env) {
  const connection = connectionConfigFromEnv("DATABASE_URL", env);
  const callTimeoutMs = 10_000;
  // Both pools serve inbox calls. A per-transaction limit alone won't shorten pg's query_timeout.
  const waitTimeoutMs = integer(env.STRIPE_POOL_WAIT_MS ?? "2000", "STRIPE_POOL_WAIT_MS", callTimeoutMs - 1);
  const statementTimeoutMs = integer(env.STRIPE_STATEMENT_MS ?? "6000", "STRIPE_STATEMENT_MS", 6_000);
  if (waitTimeoutMs + statementTimeoutMs > callTimeoutMs) {
    throw new ServerConfigError("STRIPE_POOL_WAIT_MS + STRIPE_STATEMENT_MS must not exceed 10000");
  }
  const pool = { max: poolMaxFromEnv(env), waitTimeoutMs, statementTimeoutMs };
  const restrictingPool = {
    ...pool, applicationName: "rapt-stripe-restricting",
    max: integer(env.STRIPE_RESTRICTING_POOL_MAX ?? "2", "STRIPE_RESTRICTING_POOL_MAX", MAX_POOL_MAX),
  };
  return { connection, pool, restrictingPool, callTimeoutMs };
}

/** Said outright, so that a key of the wrong mode is refused. */
export function livemodeFromEnv(env: Env): boolean {
  const mode = required(env, "STRIPE_LIVEMODE");
  if (mode !== "true" && mode !== "false") throw new ServerConfigError("Invalid STRIPE_LIVEMODE");
  return mode === "true";
}

export function stripeKeyFromEnv(env: Env, name: string, livemode: boolean): string {
  const value = required(env, name);
  const key = /^(?:sk|rk)_(test|live)_[A-Za-z0-9]+$/.exec(value);
  if (!key || (key[1] === "live") !== livemode) throw new ServerConfigError(`Invalid ${name} for STRIPE_LIVEMODE`);
  return value;
}

/** One key for the server, the worker and the mail: it decides which addresses count as the same. */
export function keyFromEnv(env: Env, name: string): Buffer {
  const encoded = required(env, name);
  const key = Buffer.from(encoded, "base64");
  if (key.length < 32 || key.toString("base64") !== encoded) {
    throw new ServerConfigError(`${name} must encode at least 32 bytes in base64`);
  }
  return key;
}

export const emailHmacKeyFromEnv = (env: Env): Buffer => keyFromEnv(env, "EMAIL_HMAC_KEY");

const PROXY_HEADERS = ["cf-connecting-ip", "x-real-ip", "x-forwarded-for"] as const;

/**
 * Reads the caller's address from the one header that the proxy in front sets itself. Null if it is not exactly one
 * address, and then the caller shares a limit with all others like that.
 */
function clientAddressFromEnv(env: Env): ((request: Request) => string | null) | undefined {
  const name = optional(env, "TRUSTED_PROXY_HEADER")?.toLowerCase();
  if (name === undefined) return undefined;
  const header = PROXY_HEADERS.find((known) => known === name);
  if (!header) throw new ServerConfigError(`TRUSTED_PROXY_HEADER must be one of ${PROXY_HEADERS.join(", ")}`);
  return (request) => {
    const value = request.headers.get(header) ?? "";
    // A proxy adds the address it saw at the end of this list. Whatever comes before it can be the caller's invention.
    const address = (header === "x-forwarded-for" ? value.slice(value.lastIndexOf(",") + 1) : value).trim();
    return isIP(address) ? address : null;
  };
}

export const MEDIA_BUCKET_NAMES = ["CLOUDFLARE_ACCOUNT_ID", "R2_BUCKET_MEDIA", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"] as const;

const { clockSkewSeconds, transactionDelaySeconds } = DEFAULT_DELETION_HORIZON_LIMITS;
/**
 * The first sweep removes artwork immediately. The second must outwait even the longest print GET. The server starts
 * deletions and the worker ends them, so both use this one.
 */
export const MAX_GRANT_HORIZON_MS = (MEDIA_LINK_MAX_SECONDS.print + clockSkewSeconds + transactionDelaySeconds) * 1000;

/** For readers of settings that throw a plain error. Only the names we give are repeated. */
function readable<T>(names: string, read: () => T): T {
  try {
    return read();
  } catch {
    throw new ServerConfigError(`Missing or invalid ${names}`);
  }
}

export function serverConfigFromEnv(env: Env = process.env) {
  const database = databaseConfigFromEnv(env);
  const emailHmacKey = emailHmacKeyFromEnv(env);
  const resendSecret = required(env, "RESEND_WEBHOOK_SECRET");
  readable("RESEND_WEBHOOK_SECRET", () => decodeSvixSecret(resendSecret));
  const livemode = livemodeFromEnv(env);
  const apiKey = stripeKeyFromEnv(env, "STRIPE_API_KEY", livemode);
  const previousSigningSecret = optional(env, "STRIPE_PREVIOUS_WEBHOOK_SECRET");
  const webhook = StripeWebhookConfigSchema.safeParse({
    signingSecret: required(env, "STRIPE_WEBHOOK_SECRET"),
    ...(previousSigningSecret === undefined ? {} : { previousSigningSecret }),
    livemode,
  });
  if (!webhook.success) throw new ServerConfigError("Invalid STRIPE_WEBHOOK_SECRET or STRIPE_PREVIOUS_WEBHOOK_SECRET");
  const checkout = CheckoutConfigSchema.safeParse({
    ...STOREFRONT_RETURN_URLS, shippingCountries: list(env, "STRIPE_SHIPPING_COUNTRIES"), livemode,
  });
  if (!checkout.success) throw new ServerConfigError("Invalid STRIPE_SHIPPING_COUNTRIES");
  const storefrontOrigins = list(env, "STOREFRONT_ORIGINS");
  if (!storefrontOrigins.every((value) => isStorefrontOrigin(value, livemode))) throw new ServerConfigError("Invalid STOREFRONT_ORIGINS");

  for (const name of MEDIA_BUCKET_NAMES) required(env, name);
  const media = loadMediaBucket(env);
  const mediaScope = readable("CLOUDFLARE_ACCOUNT_ID or R2_BUCKET_MEDIA", () => mediaLinkScope(media));
  const allowedHosts = required(env, "PRINT_ASSET_ALLOWED_HOSTS").split(",").map((s) => s.trim());
  if (!allowedHosts.includes(mediaScope)) throw new ServerConfigError("Missing media scope in PRINT_ASSET_ALLOWED_HOSTS");
  const host = optional(env, "HOST");
  return {
    port: integer(env.PORT ?? "3000", "PORT", 65535),
    host,
    clientAddress: clientAddressFromEnv(env),
    ...database, emailHmacKey, resendSecret,
    auth: authConfigFromEnv(env), maxGrantHorizonMs: MAX_GRANT_HORIZON_MS, media: { ...media, allowedHosts },
    stripe: { apiKey, livemode }, webhook: webhook.data, checkout: checkout.data, storefrontOrigins,
  };
}

export type ServerConfig = ReturnType<typeof serverConfigFromEnv>;
