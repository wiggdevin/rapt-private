import { sessionIdleMinutesFromEnv } from "../auth/config.js";
import type { Env } from "../db/config.js";
import { r2MediaBucket } from "../deletion/s3-bucket.js";
import { loadMediaBucket, mediaBucketNames } from "../edge/config.js";
import type { R2Location } from "../edge/r2.js";
import { assertSendConfig } from "../emails/index.js";
import { databaseConfigFromEnv, emailHmacKeyFromEnv, integer, keyFromEnv, livemodeFromEnv, optional, ServerConfigError, stripeKeyFromEnv } from "../server/config.js";
import { sendConfigOf, type MailWork } from "./mail.js";

/** Null without a key: mail then stays in the outbox. */
function mailFromEnv(env: Env): MailWork | null {
  const apiKey = optional(env, "RESEND_API_KEY");
  if (apiKey === undefined) return null;
  if (!/^re_\w{8,}$/.test(apiKey)) throw new ServerConfigError("RESEND_API_KEY must be a Resend key");
  const mail = { apiKey, replyTo: optional(env, "MAIL_REPLY_TO") ?? "" };
  try {
    assertSendConfig(sendConfigOf(mail));
  } catch {
    throw new ServerConfigError("MAIL_REPLY_TO must be a mailbox that somebody reads, and not on the sending domain");
  }
  return mail;
}

/** Null without any of the four settings. Some of them alone are a mistake, and media would stay without a word. */
function mediaFromEnv(env: Env): R2Location | null {
  const names = mediaBucketNames(env);
  const missing = names.filter((name) => optional(env, name) === undefined);
  if (missing.length === names.length) return null;
  if (missing.length > 0) throw new ServerConfigError(`Missing ${missing.join(", ")}: the media bucket needs all of its settings`);
  const media = loadMediaBucket(env);
  try {
    r2MediaBucket(media);
  } catch (error) {
    throw new ServerConfigError(`The media bucket cannot be used: ${(error as Error).message}`);
  }
  return media;
}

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
  const mail = mailFromEnv(env);
  return {
    ...databaseConfigFromEnv(env),
    livemode,
    apiKey,
    sweepApiKey,
    emailHmacKey,
    cardMasterKey,
    mail,
    media: mediaFromEnv(env),
    sessionIdleMinutes: sessionIdleMinutesFromEnv(env),
    host: optional(env, "WORKER_HOST") ?? "127.0.0.1",
    port: integer(env.WORKER_PORT ?? "3001", "WORKER_PORT", 65535),
  };
}

export type WorkerConfig = ReturnType<typeof workerConfigFromEnv>;
