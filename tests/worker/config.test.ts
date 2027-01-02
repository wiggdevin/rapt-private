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

it("takes the media bucket with all of its settings, none of them, and nothing between", () => {
  const all = { CLOUDFLARE_ACCOUNT_ID: "local", R2_BUCKET_MEDIA: "test-media", R2_ACCESS_KEY_ID: "id-of-key", R2_SECRET_ACCESS_KEY: "value-of-key" };
  expect(workerConfigFromEnv(env).media).toBeNull();
  expect(workerConfigFromEnv({ ...env, ...all }).media).toEqual({
    accountId: "local", bucket: "test-media", credentials: { accessKeyId: "id-of-key", secretAccessKey: "value-of-key" },
  });
  for (const name of Object.keys(all)) {
    expect(() => workerConfigFromEnv({ ...env, ...all, [name]: undefined })).toThrow(new RegExp(`^Missing ${name}:`));
  }
  const own = { MEDIA_R2_ACCESS_KEY_ID: "own-id", MEDIA_R2_SECRET_ACCESS_KEY: "own-value" };
  for (const shared of [{}, { R2_ACCESS_KEY_ID: undefined, R2_SECRET_ACCESS_KEY: undefined }]) {
    expect(workerConfigFromEnv({ ...env, ...all, ...shared, ...own }).media?.credentials).toEqual({ accessKeyId: "own-id", secretAccessKey: "own-value" });
  }
  expect(() => workerConfigFromEnv({ ...env, ...all, MEDIA_R2_ACCESS_KEY_ID: "", MEDIA_R2_SECRET_ACCESS_KEY: "" })).toThrow(/^Invalid MEDIA_R2_ACCESS_KEY_ID$/);
  for (const name of Object.keys(own)) {
    expect(() => workerConfigFromEnv({ ...env, ...all, ...own, [name]: undefined })).toThrow(new RegExp(`^Missing ${name}:`));
  }
  for (const name of ["CLOUDFLARE_ACCOUNT_ID", "R2_BUCKET_MEDIA"]) {
    expect(() => workerConfigFromEnv({ ...env, ...all, [name]: "not/valid" })).toThrow(/^The media bucket cannot be used: (?!.*not\/valid)/);
  }
});

it("validates CARD_LINK_BASE, CARD_ARTWORK_DIR, and WORKER_REQUIRE_FULFILLMENT", () => {
  expect(workerConfigFromEnv(env)).toMatchObject({ linkBase: null, artworkDir: null, requireFulfillment: false });
  expect(
    workerConfigFromEnv({
      ...env,
      CARD_LINK_BASE: "https://raptcards.com/c",
      CARD_ARTWORK_DIR: "/srv/rapt-artwork",
      WORKER_REQUIRE_FULFILLMENT: "true",
    }),
  ).toMatchObject({
    linkBase: "https://raptcards.com/c",
    artworkDir: "/srv/rapt-artwork",
    requireFulfillment: true,
  });

  expect(() => workerConfigFromEnv({ ...env, CARD_ARTWORK_DIR: "/srv/art" })).toThrow("CARD_LINK_BASE is required with CARD_ARTWORK_DIR");
  expect(() => workerConfigFromEnv({ ...env, CARD_LINK_BASE: "http://raptcards.com/c" })).toThrow("CARD_LINK_BASE");
  expect(() => workerConfigFromEnv({ ...env, CARD_LINK_BASE: "https://raptcards.com/c/" })).toThrow("CARD_LINK_BASE");
  expect(() => workerConfigFromEnv({ ...env, CARD_LINK_BASE: "https://raptcards.com/c", CARD_ARTWORK_DIR: "relative/art" })).toThrow("CARD_ARTWORK_DIR");
  expect(() => workerConfigFromEnv({ ...env, WORKER_REQUIRE_FULFILLMENT: "yes" })).toThrow("WORKER_REQUIRE_FULFILLMENT");

  const mediaEnv = {
    ...env,
    CLOUDFLARE_ACCOUNT_ID: "local",
    R2_BUCKET_MEDIA: "test-media",
    R2_ACCESS_KEY_ID: "id-of-key",
    R2_SECRET_ACCESS_KEY: "value-of-key",
  };
  expect(
    workerConfigFromEnv({ ...mediaEnv, PRINT_ASSET_ALLOWED_HOSTS: "local.r2.cloudflarestorage.com/test-media/orders/" }).printAssetAllowedHosts,
  ).toEqual(["local.r2.cloudflarestorage.com/test-media/orders/"]);
  expect(() => workerConfigFromEnv({ ...mediaEnv, PRINT_ASSET_ALLOWED_HOSTS: " , " })).toThrow("PRINT_ASSET_ALLOWED_HOSTS");
  expect(() => workerConfigFromEnv({ ...mediaEnv, PRINT_ASSET_ALLOWED_HOSTS: "other.r2.cloudflarestorage.com/other/orders/" })).toThrow("Missing media scope");
});
