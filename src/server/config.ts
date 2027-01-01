import { authConfigFromEnv } from "../auth/config.js";
import { connectionConfigFromEnv, MAX_POOL_MAX, poolMaxFromEnv, type Env } from "../db/config.js";
import { loadMediaBucket } from "../edge/config.js";
import { DEFAULT_DELETION_HORIZON_LIMITS } from "../deletion/horizon.js";
import { MEDIA_LINK_MAX_SECONDS, mediaLinkScope } from "../edge/media-links.js";
import { decodeSvixSecret } from "../mailer/webhook.js";
import { CheckoutConfigSchema, StripeWebhookConfigSchema } from "../stripe/config.js";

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

function integer(value: string, name: string, max: number): number {
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > max) throw new ServerConfigError(`Invalid ${name}`);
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
  decodeSvixSecret(resendSecret);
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
    successUrl: required(env, "STRIPE_SUCCESS_URL"), cancelUrl: required(env, "STRIPE_CANCEL_URL"), livemode,
  });
  if (!checkout.success) throw new ServerConfigError("Invalid Stripe return URLs");

  // The first sweep removes artwork immediately. The second must outwait even the longest print GET.
  const { clockSkewSeconds, transactionDelaySeconds } = DEFAULT_DELETION_HORIZON_LIMITS;
  const maxGrantHorizonMs = (MEDIA_LINK_MAX_SECONDS.print + clockSkewSeconds + transactionDelaySeconds) * 1000;
  const media = loadMediaBucket(env);
  const allowedHosts = required(env, "PRINT_ASSET_ALLOWED_HOSTS").split(",").map((s) => s.trim());
  if (!allowedHosts.includes(mediaLinkScope(media))) throw new ServerConfigError("Missing media scope in PRINT_ASSET_ALLOWED_HOSTS");
  const host = optional(env, "HOST");
  return {
    port: integer(env.PORT ?? "3000", "PORT", 65535),
    host,
    connection, pool, restrictingPool, callTimeoutMs, emailHmacKey, resendSecret,
    auth: authConfigFromEnv(env), maxGrantHorizonMs, media: { ...media, allowedHosts },
    stripe: { apiKey, livemode }, webhook: webhook.data, checkout: checkout.data,
  };
}

export type ServerConfig = ReturnType<typeof serverConfigFromEnv>;
