import { ResendMailer, type MailerOptions } from "./mailer.js";
import { ResendWebhookHandler, type MailReplayPort } from "./webhook.js";
import type { MailSuppressionPort } from "./suppression.js";

type Env = Readonly<Record<string, string | undefined>>;

/** Names the variable, never its value. */
function requireEnv(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing environment: ${name}`);
  return value;
}

/** The API key and the domain come from the environment. The rest is a code decision of the caller. */
export function createResendMailerFromEnv(
  env: Env,
  options: Omit<MailerOptions, "apiKey" | "fromDomain">,
): ResendMailer {
  return new ResendMailer({
    ...options,
    apiKey: requireEnv(env, "RESEND_API_KEY"),
    fromDomain: requireEnv(env, "RESEND_FROM_DOMAIN"),
  });
}

export function createResendWebhookHandlerFromEnv(
  env: Env,
  options: { suppression: MailSuppressionPort; replay: MailReplayPort; now?: () => number },
): ResendWebhookHandler {
  return new ResendWebhookHandler({ ...options, secret: requireEnv(env, "RESEND_WEBHOOK_SECRET") });
}
