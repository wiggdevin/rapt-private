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

function optional(env: Env, name: string): string | undefined {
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

export type TrustedProxyHeader = "cf-connecting-ip" | "x-forwarded-for";
const TRUSTED_PROXY_HEADERS = new Set<string>(["cf-connecting-ip", "x-forwarded-for"]);

export function clientAddressFromHeader(
  header: TrustedProxyHeader | undefined,
): ((request: Request) => string | null) | undefined {
  if (!header) return undefined;
  return (request: Request) => {
    const raw = request.headers.get(header)?.trim();
    if (!raw) return null;
    if (header === "cf-connecting-ip") return raw.includes(",") ? null : raw;
    // Rightmost entry is appended by the trusted proxy; leftmost entries are client-supplied.
    const parts = raw.split(",").map((part) => part.trim()).filter(Boolean);
    return parts.at(-1) ?? null;
  };
}

function integer(value: string, name: string, max: number, min = 1): number {
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) throw new ServerConfigError(`Invalid ${name}`);
  return Number(value);
}

export function serverConfigFromEnv(env: Env = process.env) {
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

  const encoded = required(env, "EMAIL_HMAC_KEY");
  const emailHmacKey = Buffer.from(encoded, "base64");
  if (emailHmacKey.length < 32 || emailHmacKey.toString("base64") !== encoded) {
    throw new ServerConfigError("EMAIL_HMAC_KEY must encode at least 32 bytes in base64");
  }
  const resendSecret = required(env, "RESEND_WEBHOOK_SECRET");
  try {
    decodeSvixSecret(resendSecret);
  } catch {
    throw new ServerConfigError("Invalid RESEND_WEBHOOK_SECRET");
  }
  const mode = required(env, "STRIPE_LIVEMODE");
  if (mode !== "true" && mode !== "false") throw new ServerConfigError("Invalid STRIPE_LIVEMODE");
  const livemode = mode === "true";
  const apiKey = required(env, "STRIPE_API_KEY");
  const key = /^(?:sk|rk)_(test|live)_[A-Za-z0-9]+$/.exec(apiKey);
  if (!key || (key[1] === "live") !== livemode) throw new ServerConfigError("Invalid STRIPE_API_KEY for STRIPE_LIVEMODE");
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

  // The first sweep removes artwork immediately. The second must outwait even the longest print GET.
  const { clockSkewSeconds, transactionDelaySeconds } = DEFAULT_DELETION_HORIZON_LIMITS;
  const maxGrantHorizonMs = (MEDIA_LINK_MAX_SECONDS.print + clockSkewSeconds + transactionDelaySeconds) * 1000;
  let media: ReturnType<typeof loadMediaBucket>;
  try {
    media = loadMediaBucket(env);
  } catch {
    throw new ServerConfigError("Invalid R2 media bucket configuration");
  }
  const allowedHosts = required(env, "PRINT_ASSET_ALLOWED_HOSTS").split(",").map((s) => s.trim());
  if (!allowedHosts.includes(mediaLinkScope(media))) throw new ServerConfigError("Missing media scope in PRINT_ASSET_ALLOWED_HOSTS");
  const host = optional(env, "HOST");
  const rawProxy = optional(env, "TRUSTED_PROXY_HEADER")?.toLowerCase();
  if (rawProxy !== undefined && !TRUSTED_PROXY_HEADERS.has(rawProxy)) {
    throw new ServerConfigError("TRUSTED_PROXY_HEADER must be cf-connecting-ip or x-forwarded-for");
  }
  const trustedProxyHeader = rawProxy as TrustedProxyHeader | undefined;
  const drainIntervalMs = integer(env.STRIPE_DRAIN_INTERVAL_MS ?? "2000", "STRIPE_DRAIN_INTERVAL_MS", 60_000, 100);
  return {
    port: integer(env.PORT ?? "3000", "PORT", 65535),
    host,
    trustedProxyHeader,
    drainIntervalMs,
    connection, pool, restrictingPool, callTimeoutMs, emailHmacKey, resendSecret,
    auth: authConfigFromEnv(env), maxGrantHorizonMs, media: { ...media, allowedHosts },
    stripe: { apiKey, livemode }, webhook: webhook.data, checkout: checkout.data, storefrontOrigins,
  };
}

export type ServerConfig = ReturnType<typeof serverConfigFromEnv>;
