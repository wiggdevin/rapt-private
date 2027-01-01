import { sessionIdleMinutesFromEnv } from "../auth/config.js";
import type { Env } from "../db/config.js";
import { databaseConfigFromEnv, emailHmacKeyFromEnv, integer, keyFromEnv, livemodeFromEnv, optional, ServerConfigError, stripeKeyFromEnv } from "../server/config.js";

/** Only what the worker uses, so its host needs none of the web server's other secrets. */
export function workerConfigFromEnv(env: Env = process.env) {
  const livemode = livemodeFromEnv(env);
  const sweepApiKey = stripeKeyFromEnv(env, "STRIPE_SWEEP_API_KEY", livemode);
  if (!sweepApiKey.startsWith("rk_")) throw new ServerConfigError("STRIPE_SWEEP_API_KEY must be a restricted key");
  const apiKey = stripeKeyFromEnv(env, "STRIPE_API_KEY", livemode);
  if (sweepApiKey === apiKey) throw new ServerConfigError("STRIPE_SWEEP_API_KEY must be a key of its own");
  const emailHmacKey = emailHmacKeyFromEnv(env);
  const cardMasterKey = optional(env, "CARD_MASTER_KEY") === undefined ? null : keyFromEnv(env, "CARD_MASTER_KEY");
  // The web server has the other one, and must not be able to make card links.
  if (cardMasterKey?.equals(emailHmacKey)) throw new ServerConfigError("CARD_MASTER_KEY must be a key of its own");
  return {
    ...databaseConfigFromEnv(env),
    livemode,
    apiKey,
    sweepApiKey,
    emailHmacKey,
    cardMasterKey,
    sessionIdleMinutes: sessionIdleMinutesFromEnv(env),
    host: optional(env, "WORKER_HOST") ?? "127.0.0.1",
    port: integer(env.WORKER_PORT ?? "3001", "WORKER_PORT", 65535),
  };
}

export type WorkerConfig = ReturnType<typeof workerConfigFromEnv>;
