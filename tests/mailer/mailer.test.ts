import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { createResendMailerFromEnv } from "../../src/mailer/config.js";
import { ResendMailer, type MailerOptions } from "../../src/mailer/mailer.js";
import { InMemoryMailOutbox } from "../../src/mailer/outbox.js";
import { InMemoryMailSuppression } from "../../src/mailer/suppression.js";
import type { MailMessage } from "../../src/mailer/types.js";

const T0 = Date.UTC(2027, 0, 10, 12, 0, 0);
const ADDRESS = "Pat.Example@Example.com";
const message: MailMessage = {
  to: ADDRESS,
  subject: "Pat, your cards are on the way",
  html: "<p>Hello Pat</p>",
  text: "Hello Pat",
  template: "order_confirmation",
  idempotencyKey: "order_confirmation/ord-1",
  tags: [{ name: "order", value: "ord-1" }],
};

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | "network";
const ok: Reply = { status: 200, body: { id: "11111111-2222-3333-4444-555555555555" } };
const error = (status: number, name: string, headers = {}): Reply => ({
  status,
  // Real error text can quote the recipient.
  body: { statusCode: status, name, message: `Problem with ${ADDRESS}` },
  headers,
});

function setup(replies: Reply[] = [], over: Partial<MailerOptions> = {}) {
  const clock = { ms: T0 };
  const requests: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
  const waits: number[] = [];
  const logs: unknown[] = [];
  const outbox = new InMemoryMailOutbox();
  const suppression = new InMemoryMailSuppression();
  const options: MailerOptions = {
    apiKey: "test-api-key",
    fromDomain: "send.example.com",
    fromLocalPart: "hello",
    fromName: "Rapt Cards",
    replyTo: "help@example.com",
    outbox,
    suppression,
    log: (event) => logs.push(event),
    now: () => clock.ms,
    random: () => 1,
    sleep: async (ms) => {
      waits.push(ms);
      clock.ms += ms;
    },
    fetch: (async (url: string, init: RequestInit) => {
      requests.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
      const reply = replies.shift() ?? ok;
      if (reply === "network") throw new TypeError(`fetch failed for ${ADDRESS}`);
      return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status, headers: reply.headers ?? {} });
    }) as typeof fetch,
    ...over,
  };
  return { mailer: new ResendMailer(options), clock, requests, waits, logs, outbox, suppression };
}

describe("Resend mailer", () => {
  it("sends the documented request with the configured sender", async () => {
    const t = setup();
    const stray = { ...message, from: "Evil <evil@attacker.example>" };
    expect(await t.mailer.send(stray)).toEqual({ status: "sent", providerId: "11111111-2222-3333-4444-555555555555" });
    expect(t.requests).toHaveLength(1);
    expect(t.requests[0]).toMatchObject({
      url: "https://api.resend.com/emails",
      headers: {
        authorization: "Bearer test-api-key",
        "idempotency-key": "order_confirmation/ord-1",
        "user-agent": "rapt-mailer/1",
      },
      body: {
        from: "Rapt Cards <hello@send.example.com>",
        to: ["pat.example@example.com"],
        reply_to: "help@example.com",
        subject: message.subject,
        tags: [
          { name: "order", value: "ord-1" },
          { name: "template", value: "order_confirmation" },
        ],
      },
    });
  });

  it("sends once per idempotency key, also when called in parallel", async () => {
    const t = setup();
    const results = await Promise.all([t.mailer.send(message), t.mailer.send(message)]);
    expect(results.map((r) => r.status).sort()).toEqual(["in_progress", "sent"]);
    expect((await t.mailer.send(message)).status).toBe("already_sent");
    expect(await t.mailer.send({ ...message, subject: "Other" })).toEqual({
      status: "failed",
      code: "idempotency_key_reused",
    });
    expect(t.requests).toHaveLength(1);
  });

  it("retries 429 and 5xx with growing waits and the same key", async () => {
    const t = setup([error(429, "rate_limit_exceeded"), error(500, "internal_server_error"), { status: 503 }, ok]);
    expect((await t.mailer.send(message)).status).toBe("sent");
    expect(t.waits).toEqual([1000, 2000, 4000]);
    expect(new Set(t.requests.map((r) => r.headers["idempotency-key"])).size).toBe(1);
  });

  it("jitters the wait and honours Retry-After", async () => {
    const low = setup([{ status: 500 }], { random: () => 0 });
    await low.mailer.send(message);
    expect(low.waits).toEqual([500]);
    const told = setup([error(429, "rate_limit_exceeded", { "retry-after": "5" })]);
    await told.mailer.send(message);
    expect(told.waits).toEqual([6000]); // Never earlier than asked, and spread out above it.
    const long = setup([error(429, "rate_limit_exceeded", { "retry-after": "600" })]);
    expect(await long.mailer.send(message)).toEqual({
      status: "deferred",
      code: "rate_limit_exceeded",
      retryAtMs: T0 + 660_000,
    });
    expect(long.waits).toEqual([]);
  });

  it("is bounded: four tries, then the outbox delivers it later", async () => {
    const t = setup([500, 500, 500, 500].map((status) => ({ status })));
    const result = await t.mailer.send(message);
    expect(result).toMatchObject({ status: "deferred", code: "http_500" });
    expect(t.requests).toHaveLength(4);
    expect(await t.mailer.dispatchDue()).toEqual([]);
    expect((await t.mailer.send(message)).status).toBe("deferred");
    t.clock.ms = (result as { retryAtMs: number }).retryAtMs;
    expect((await t.mailer.dispatchDue()).map((r) => r.status)).toEqual(["sent"]);
    expect((await t.mailer.send(message)).status).toBe("already_sent");
  });

  it.each([
    [error(400, "validation_error"), { status: "failed", code: "validation_error" }],
    [error(422, "invalid_parameter"), { status: "failed", code: "invalid_parameter" }],
    [error(409, "invalid_idempotent_request"), { status: "failed", code: "invalid_idempotent_request" }],
    [error(400, `Bad ${ADDRESS}`), { status: "failed", code: "http_400" }],
    [error(409, "concurrent_idempotent_requests"), { status: "deferred", code: "concurrent_idempotent_requests" }],
    [error(403, "invalid_api_key"), { status: "deferred", code: "invalid_api_key" }],
    [error(429, "daily_quota_exceeded"), { status: "deferred", code: "daily_quota_exceeded" }],
    [{ status: 200, body: {} } as Reply, { status: "deferred", code: "unreadable_response" }],
    ["network" as Reply, { status: "deferred", code: "network_error" }],
  ])("classifies %o after a single request", async (reply, expected) => {
    const t = setup([reply]);
    expect(await t.mailer.send(message)).toMatchObject(expected);
    expect(t.requests).toHaveLength(1);
    if (expected.status === "failed") expect(await t.mailer.send(message)).toEqual(expected);
  });

  it("stops repeating an uncertain send before the provider forgets the key", async () => {
    const t = setup(["network"]);
    await t.mailer.send(message);
    t.clock.ms = T0 + 23 * 3_600_000 + 1;
    expect(await t.mailer.dispatchDue()).toEqual([{ status: "failed", code: "outcome_unknown" }]);
    expect(t.requests).toHaveLength(1);
  });

  it("may repeat a send the provider certainly refused, days later", async () => {
    const t = setup([error(403, "invalid_api_key")]);
    await t.mailer.send(message);
    t.clock.ms += 3 * 24 * 3_600_000;
    expect((await t.mailer.dispatchDue()).map((r) => r.status)).toEqual(["sent"]);
  });

  it.each([
    ["a wrong API key", error(401, "missing_api_key")],
    ["a used-up quota", error(429, "monthly_quota_exceeded")],
  ])("mail survives five days of %s with the job running, and goes out after the fix", async (_, refusal) => {
    let broken = true;
    const u = setup({ shift: () => (broken ? refusal : ok) } as unknown as Reply[]);
    let result = await u.mailer.send(message);
    while (u.clock.ms < T0 + 5 * 24 * 3_600_000) {
      expect(result.status).toBe("deferred");
      u.clock.ms = (result as { retryAtMs: number }).retryAtMs;
      [result] = (await u.mailer.dispatchDue()) as [typeof result];
    }
    broken = false;
    u.clock.ms += 6 * 3_600_000;
    expect((await u.mailer.dispatchDue()).map((r) => r.status)).toEqual(["sent"]);
  });

  it("gives up on mail that has waited a week", async () => {
    const t = setup(Array.from({ length: 5 }, () => error(403, "invalid_api_key")));
    await t.mailer.send(message);
    t.clock.ms += 7 * 24 * 3_600_000 + 1;
    expect(await t.mailer.dispatchDue()).toEqual([{ status: "failed", code: "expired_in_outbox" }]);
    expect(t.requests).toHaveLength(1);
  });

  it("sends the same event to a new address after a suppression, and still only once", async () => {
    const t = setup();
    await t.suppression.suppress(ADDRESS, "hard_bounce");
    expect((await t.mailer.send(message)).status).toBe("suppressed");
    const corrected = { ...message, to: "new@example.com" };
    expect((await t.mailer.send(corrected)).status).toBe("sent");
    expect((await t.mailer.send(corrected)).status).toBe("already_sent");
    expect(await t.mailer.send(message)).toEqual({ status: "failed", code: "idempotency_key_reused" });
    expect(t.requests).toHaveLength(1);
  });

  it("does not show the API key in a dump of the object", () => {
    const { mailer } = setup();
    expect(inspect(mailer, { depth: 9, showHidden: true }) + JSON.stringify(mailer)).not.toContain("test-api-key");
  });

  it("takes over from a worker that died, and ignores the dead worker's late result", async () => {
    const t = setup();
    const mail = { ...message, idempotencyKey: "k", tags: [], to: "a@example.com" };
    await t.outbox.enqueue(mail, "digest", T0);
    const dead = await t.outbox.claim("k", T0, 120_000);
    expect(await t.mailer.dispatchDue()).toEqual([]);
    t.clock.ms += 120_000;
    expect((await t.mailer.dispatchDue()).map((r) => r.status)).toEqual(["sent"]);
    expect(await t.outbox.settle("k", dead!.leaseToken, { state: "failed", code: "late" })).toBe(false);
    expect(await t.outbox.state("k", t.clock.ms)).toMatchObject({ state: "sent" });
  });

  it("does not write to a suppressed address, also when suppressed while queued", async () => {
    const t = setup([{ status: 500 }, { status: 500 }, { status: 500 }, { status: 500 }]);
    await t.mailer.send(message);
    await t.suppression.suppress("pat.example@example.com", "complaint");
    t.clock.ms += 3_600_000;
    expect(await t.mailer.dispatchDue()).toEqual([{ status: "suppressed" }]);
    expect(await t.mailer.send({ ...message, idempotencyKey: "other" })).toEqual({ status: "suppressed" });
    expect(t.requests).toHaveLength(4);
  });

  it("waits when the suppression list cannot be read", async () => {
    const suppression = {
      isSuppressed: async () => {
        throw new Error("db down");
      },
      suppress: async () => {},
    };
    const t = setup([], { suppression });
    expect(await t.mailer.send(message)).toMatchObject({ status: "deferred", code: "suppression_unavailable" });
    expect(t.requests).toHaveLength(0);
  });

  it.each([
    ["to", { to: "a@example.com, b@example.com" }],
    ["to", { to: "Pat <pat@example.com>" }],
    ["to", { to: "pat@example.com\r\nBcc: x@example.com" }],
    ["to", { to: "pat" }],
    ["subject", { subject: "Hi\r\nBcc: x@example.com" }],
    ["body", { text: "" }],
    ["template", { template: "to pat@example.com" }],
    ["idempotencyKey", { idempotencyKey: null }],
    ["idempotencyKey", { idempotencyKey: "a\nb" }],
    ["tags", { tags: [{ name: "to", value: "pat@example.com" }] }],
  ])("refuses a message with a bad %s", async (field, over) => {
    const t = setup();
    const refused = await t.mailer.send({ ...message, ...over }).catch((e: unknown) => e);
    expect(refused).toMatchObject({ name: "MailInvalidError", field, message: `Email message refused: invalid ${field}` });
    expect(t.requests).toHaveLength(0);
  });

  it("only ever sends from the configured domain", () => {
    expect(() => setup([], { fromLocalPart: "x@attacker.example" })).toThrow(/sender/);
    expect(() => setup([], { fromDomain: "send.example.com>, <x@attacker.example" })).toThrow(/sender/);
    expect(() => setup([], { fromName: "Rapt <x@attacker.example>" })).toThrow(/fromName/);
    expect(() => setup([], { replyTo: "a@example.com, b@example.com" })).toThrow(/replyTo/);
    const { outbox, suppression } = setup();
    expect(() =>
      createResendMailerFromEnv({ RESEND_API_KEY: "k" }, { fromLocalPart: "a", fromName: "A", outbox, suppression }),
    ).toThrow("Missing environment: RESEND_FROM_DOMAIN");
  });

  it("logs no address, name, subject, body, raw key or credential on any path", async () => {
    const lines: unknown[] = [];
    const scenarios: Reply[][] = [
      [ok],
      [error(429, "rate_limit_exceeded"), { status: 500 }, ok],
      [error(400, `Bad ${ADDRESS}`)],
      [error(400, "validation_error")],
      [error(403, "invalid_api_key")],
      ["network"],
    ];
    for (const replies of scenarios) {
      const t = setup(replies);
      const results = [await t.mailer.send(message), await t.mailer.send(message)];
      results.push(await t.mailer.send({ ...message, subject: "Other" }));
      await t.suppression.suppress(ADDRESS, "hard_bounce");
      results.push(await t.mailer.send({ ...message, idempotencyKey: "second" }));
      t.clock.ms += 24 * 3_600_000;
      results.push(...(await t.mailer.dispatchDue()));
      const thrown = await t.mailer.send({ ...message, to: `${ADDRESS},` }).catch((e: Error) => e.message);
      lines.push(...t.logs, ...results, thrown);
    }
    expect(lines.length).toBeGreaterThan(30);
    const text = JSON.stringify(lines);
    expect(text).not.toMatch(/[^\s"@]+@[^\s"@]+/);
    for (const secret of ["pat", "hello", "cards are", "ord-1", "test-api-key"]) {
      expect(text.toLowerCase()).not.toContain(secret);
    }
  });
});
