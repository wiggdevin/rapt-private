import { expect, it } from "vitest";
import { workerConfigFromEnv } from "../../src/worker/config.js";

const KEY = "a".repeat(24);
const env = {
  DATABASE_URL: "postgres://postgres@127.0.0.1:5432/postgres", STRIPE_LIVEMODE: "false",
  STRIPE_API_KEY: `rk_test_${KEY}`, STRIPE_SWEEP_API_KEY: `rk_test_${KEY}b`,
  EMAIL_HMAC_KEY: Buffer.alloc(32, 1).toString("base64"),
};

it("needs only its own settings and listens on this machine unless told otherwise", () => {
  expect(workerConfigFromEnv(env)).toMatchObject({
    livemode: false, host: "127.0.0.1", port: 3001, sessionIdleMinutes: 30, pool: { max: 5 }, restrictingPool: { max: 2 },
  });
  expect(workerConfigFromEnv({ ...env, WORKER_HOST: "10.0.0.5", WORKER_PORT: "8080", AUTH_SESSION_IDLE_MINUTES: "15" }))
    .toMatchObject({ host: "10.0.0.5", port: 8080, sessionIdleMinutes: 15 });
  expect(workerConfigFromEnv(env).cardMasterKey).toBeNull();
  const cardKey = Buffer.alloc(32, 2);
  expect(workerConfigFromEnv({ ...env, CARD_MASTER_KEY: cardKey.toString("base64") }).cardMasterKey).toEqual(cardKey);
  expect(workerConfigFromEnv(env).mail).toBeNull();
  const mail = { apiKey: `re_${KEY}`, replyTo: "help@example.test" };
  expect(workerConfigFromEnv({ ...env, RESEND_API_KEY: mail.apiKey, MAIL_REPLY_TO: mail.replyTo }).mail).toEqual(mail);
});

it.each([undefined, "", "not a mailbox", "orders@send.raptcards.com"])("does not send mail with the reply address %s", (replyTo) => {
  expect(() => workerConfigFromEnv({ ...env, RESEND_API_KEY: `re_${KEY}`, MAIL_REPLY_TO: replyTo })).toThrow(/^MAIL_REPLY_TO|MAIL_REPLY_TO$/);
});

it.each([
  ["STRIPE_LIVEMODE", "yes"], ["STRIPE_API_KEY", `sk_live_${KEY}`], ["STRIPE_SWEEP_API_KEY", `sk_test_${KEY}`],
  ["STRIPE_SWEEP_API_KEY", `rk_live_${KEY}`], ["STRIPE_SWEEP_API_KEY", undefined], ["STRIPE_SWEEP_API_KEY", env.STRIPE_API_KEY], ["WORKER_PORT", "0"],
  ["WORKER_HOST", ""], ["EMAIL_HMAC_KEY", undefined], ["EMAIL_HMAC_KEY", Buffer.alloc(31).toString("base64")], ["AUTH_SESSION_IDLE_MINUTES", "90"],
  ["CARD_MASTER_KEY", ""], ["CARD_MASTER_KEY", Buffer.alloc(31).toString("base64")], ["CARD_MASTER_KEY", env.EMAIL_HMAC_KEY],
  ["RESEND_API_KEY", ""], ["RESEND_API_KEY", `whsec_${KEY}`],
])("refuses %s = %s and names it without its value", (name, value) => {
  let message = "";
  try {
    workerConfigFromEnv({ ...env, [name]: value });
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toContain(name);
  if (value && value.length > 10) expect(message).not.toContain(value);
});
