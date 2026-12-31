import { createHmac, randomBytes } from "node:crypto";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createResendMailerFromEnv } from "../../src/mailer/config.js";
import { ResendMailer, type MailerOptions } from "../../src/mailer/mailer.js";
import { InMemoryMailOutbox, type MailOutboxPort } from "../../src/mailer/outbox.js";
import { DEFAULT_SENDS_PER_SECOND, InProcessMailRateLimiter } from "../../src/mailer/rate-limit.js";
import { InMemoryMailSuppression } from "../../src/mailer/suppression.js";
import type { MailMessage } from "../../src/mailer/types.js";
import { InMemoryMailWebhookStore, ResendWebhookHandler } from "../../src/mailer/webhook.js";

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

const apiKeyInvalid = (status: number): Reply => ({
  status,
  body: { statusCode: status, name: "validation_error", message: "API key is invalid" },
});

function setup(replies: Reply[] = [], over: Partial<MailerOptions> = {}) {
  const clock = { ms: T0 };
  const requests: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
  const waits: number[] = [];
  const logs: unknown[] = [];
  const outbox = new InMemoryMailOutbox();
  const suppression = new InMemoryMailSuppression();
  /** Something that happens while the mailer waits. */
  const during = { wait: async () => {}, request: async () => {} };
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
      await during.wait();
    },
    fetch: (async (url: string, init: RequestInit) => {
      requests.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
      const reply = replies.shift() ?? ok;
      await during.request();
      if (reply === "network") throw new TypeError(`fetch failed for ${ADDRESS}`);
      return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status, headers: reply.headers ?? {} });
    }) as typeof fetch,
    ...over,
  };
  return { mailer: new ResendMailer(options), during, clock, requests, waits, logs, outbox, suppression };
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
        html: "<p>Hello Pat</p>",
        text: "Hello Pat",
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

  it("honours a Retry-After that is a date, and one on a server error", async () => {
    const date = new Date(T0 + 5000).toUTCString();
    const dated = setup([error(429, "rate_limit_exceeded", { "retry-after": date })]);
    await dated.mailer.send(message);
    expect(dated.waits).toEqual([6000]);
    const down = setup([error(503, "service_unavailable", { "retry-after": "5" })]);
    await down.mailer.send(message);
    expect(down.waits).toEqual([6000]);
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
    [error(422, "validation_error"), { status: "failed", code: "validation_error" }],
    [error(400, "invalid_idempotency_key"), { status: "failed", code: "invalid_idempotency_key" }],
    [error(404, "not_found"), { status: "failed", code: "not_found" }],
    [apiKeyInvalid(400), { status: "deferred", code: "api_key_rejected" }],
    [apiKeyInvalid(401), { status: "deferred", code: "validation_error" }],
    [error(409, "resource_locked"), { status: "deferred", code: "resource_locked" }],
    [error(409, "resource_in_use"), { status: "failed", code: "resource_in_use" }],
    [error(401, "restricted_api_key"), { status: "deferred", code: "restricted_api_key" }],
    [error(403, "suspended_api_key"), { status: "deferred", code: "suspended_api_key" }],
    [error(429, "monthly_quota_exceeded"), { status: "deferred", code: "monthly_quota_exceeded" }],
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
    t.suppression.suppress(ADDRESS, "hard_bounce");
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
    t.suppression.suppress("pat.example@example.com", "complaint");
    t.clock.ms += 3_600_000;
    expect(await t.mailer.dispatchDue()).toEqual([{ status: "suppressed" }]);
    expect(await t.mailer.send({ ...message, idempotencyKey: "other" })).toEqual({ status: "suppressed" });
    expect(t.requests).toHaveLength(4);
  });

  it("waits when the suppression list cannot be read", async () => {
    class Down extends InMemoryMailSuppression {
      override async isSuppressed(): Promise<boolean> {
        throw new Error("db down");
      }
    }
    const t = setup([], { suppression: new Down() });
    expect(await t.mailer.send(message)).toMatchObject({ status: "deferred", code: "suppression_unavailable" });
    expect(t.requests).toHaveLength(0);
  });

  it("asks the suppression list again before every attempt", async () => {
    const t = setup([error(429, "rate_limit_exceeded")]);
    t.during.wait = async () => t.suppression.suppress(ADDRESS, "complaint");
    expect(await t.mailer.send(message)).toEqual({ status: "suppressed" });
    expect(t.requests).toHaveLength(1);
  });

  describe("a complaint while a request is about to start", () => {
    /** Reads what is stored, then answers only when `release` is called. */
    class SlowList extends InMemoryMailSuppression {
      reads = 0;
      holdFrom = 1;
      release = (): void => {};
      private readonly held = new Promise<void>((resolve) => (this.release = resolve));
      override async isSuppressed(address: string): Promise<boolean> {
        const stored = await super.isSuppressed(address);
        if (++this.reads >= this.holdFrom) await this.held;
        return stored;
      }
    }
    const settle = () => new Promise((r) => setTimeout(r, 5));

    /** A signed complaint about an earlier email to these addresses. */
    function complain(suppression: InMemoryMailSuppression, to: string[]) {
      const key = randomBytes(24);
      const secret = `whsec_${key.toString("base64")}`;
      const body = JSON.stringify({ type: "email.complained", data: { email_id: "earlier-1", to } });
      const [id, timestamp] = ["msg_1", String(T0 / 1000)];
      const mac = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
      const handler = new ResendWebhookHandler({ secret, store: new InMemoryMailWebhookStore(suppression), now: () => T0 });
      return handler.handle(body, { id, timestamp, signature: `v1,${mac}` });
    }

    it("is stored only after the request that an earlier read allowed has started", async () => {
      const suppression = new SlowList();
      suppression.holdFrom = 2;
      const t = setup([error(429, "rate_limit_exceeded")], { suppression });
      const order: string[] = [];
      t.during.request = async () => void order.push("request");
      const sending = t.mailer.send(message);
      await settle();
      expect({ reads: suppression.reads, order }).toEqual({ reads: 2, order: ["request"] });

      const complaint = complain(suppression, [ADDRESS]).then((r) => (order.push("complaint stored"), r));
      await settle();
      suppression.release();
      expect(await sending).toMatchObject({ status: "sent" });
      expect(await complaint).toMatchObject({ status: "handled" });
      expect(order).toEqual(["request", "request", "complaint stored"]);
      expect(await t.mailer.send({ ...message, idempotencyKey: "next" })).toEqual({ status: "suppressed" });
      expect(t.requests).toHaveLength(2);
    });

    it("waits for the slot under the rate limit too, but not for the provider's answer", async () => {
      const t = setup([], { rateLimiter: { reserve: async () => 500 } });
      const order: string[] = [];
      let answer = () => {};
      let complaint: Promise<unknown> | undefined;
      t.during.wait = async () => {
        complaint = complain(t.suppression, ["other@example.com", ADDRESS]).then(() => order.push("complaint stored"));
        await settle();
      };
      t.during.request = () => (order.push("request"), new Promise((r) => (answer = r)));
      const sending = t.mailer.send(message);
      await settle();
      await settle();
      await complaint;
      expect(order).toEqual(["request", "complaint stored"]);
      expect(await t.suppression.isSuppressed("other@example.com")).toBe(true);
      answer();
      expect(await sending).toMatchObject({ status: "sent" });
    });

    it("that comes first stops the request", async () => {
      const t = setup();
      const complaint = complain(t.suppression, [ADDRESS]);
      expect(await t.mailer.send(message)).toEqual({ status: "suppressed" });
      await complaint;
      expect(t.requests).toHaveLength(0);
    });

    it("holds up nobody at another address", async () => {
      const suppression = new SlowList();
      const t = setup([], { suppression });
      const sending = t.mailer.send(message);
      await complain(suppression, ["other@example.com"]);
      expect(t.requests).toHaveLength(0);
      suppression.release();
      expect(await sending).toMatchObject({ status: "sent" });
    });

    it("two complaints with the same addresses in another order both end", async () => {
      const suppression = new InMemoryMailSuppression();
      const [a, b] = ["a@example.com", "b@example.com"];
      await Promise.all([complain(suppression, [a, b]), complain(suppression, [b, a]), suppression.suppress(a, "hard_bounce")]);
      expect([await suppression.isSuppressed(a), await suppression.isSuppressed(b)]).toEqual([true, true]);
    });
  });

  describe("a suppression store that loses its lock", () => {
    it("before the request: nothing is sent, also not later", async () => {
      let waited = () => {};
      const suppression = {
        whileNotSuppressed: async (_: string, start: () => Promise<void>): Promise<boolean> => {
          void start();
          throw new Error("connection lost");
        },
      };
      const sleep = () => new Promise<void>((r) => (waited = r));
      const t = setup([], { suppression, sleep, rateLimiter: { reserve: async () => 500 } });
      expect(await t.mailer.send(message)).toMatchObject({ status: "deferred", code: "suppression_unavailable" });
      waited();
      await new Promise((r) => setTimeout(r, 5));
      expect(t.requests).toHaveLength(0);
    });

    it("after the request: its answer counts, and it is not repeated", async () => {
      const suppression = {
        whileNotSuppressed: async (_: string, start: () => Promise<void>): Promise<boolean> => {
          await start();
          await start();
          throw new Error("commit failed");
        },
      };
      const t = setup([], { suppression });
      expect(await t.mailer.send(message)).toMatchObject({ status: "sent" });
      expect(t.requests).toHaveLength(1);
    });

    it("that never says whether to start counts as a failure", async () => {
      const t = setup([], { suppression: { whileNotSuppressed: async () => true } });
      expect(await t.mailer.send(message)).toMatchObject({ status: "deferred", code: "suppression_unavailable" });
    });
  });

  it.each([
    ["while it is queued", (t: ReturnType<typeof setup>) => t.suppression.suppress(ADDRESS, "complaint"), async () => {}],
    ["during a wait", () => {}, async (t: ReturnType<typeof setup>) => t.suppression.suppress(ADDRESS, "complaint")],
  ])("a complaint %s does not hide that an earlier attempt may have arrived, so the key stays taken", async (_, queued, waiting) => {
    const t = setup(["network", { status: 500 }]);
    await t.mailer.send(message);
    queued(t);
    t.during.wait = () => waiting(t);
    t.clock.ms += 3_600_000;
    expect(await t.mailer.dispatchDue()).toEqual([{ status: "suppressed" }]);
    expect(await t.outbox.state(message.idempotencyKey, t.clock.ms)).toEqual({ state: "suppressed", uncertainSinceMs: T0 });
    // The provider answers 409 to another email under this key for 24 h, so it is not asked.
    const corrected = { ...message, to: "new@example.com" };
    expect(await t.mailer.send(corrected)).toEqual({ status: "failed", code: "idempotency_key_reused" });
    expect(await t.mailer.send({ ...corrected, idempotencyKey: `${message.idempotencyKey}/2` })).toMatchObject({ status: "sent" });
  });

  it("a complaint during the backoff keeps the start of the attempt that may have arrived", async () => {
    const t = setup([{ status: 503 }]);
    t.during.wait = async () => t.suppression.suppress(ADDRESS, "complaint");
    expect(await t.mailer.send(message)).toEqual({ status: "suppressed" });
    expect(await t.outbox.state(message.idempotencyKey, t.clock.ms)).toEqual({ state: "suppressed", uncertainSinceMs: T0 });
  });

  it("a later try without a slot does not hide that an earlier one may have arrived", async () => {
    let free = true;
    const t = setup(["network"], { rateLimiter: { reserve: async () => (free ? 0 : null) } });
    await t.mailer.send(message);
    free = false;
    t.clock.ms = T0 + 3_600_000;
    expect(await t.mailer.dispatchDue()).toMatchObject([{ status: "deferred", code: "rate_limited" }]);
    free = true;
    t.clock.ms = T0 + 23 * 3_600_000 + 1;
    expect(await t.mailer.dispatchDue()).toEqual([{ status: "failed", code: "outcome_unknown" }]);
    expect(t.requests).toHaveLength(1);
  });

  describe("the lease", () => {
    it("a lost lease reports what the new owner stored, never its own answer", async () => {
      const t = setup();
      t.during.request = async () => {
        t.clock.ms += 121_000;
        const thief = await t.outbox.claimNext(t.clock.ms, 120_000);
        await t.outbox.settle(message.idempotencyKey, thief!.leaseToken, { state: "failed", code: "theirs" });
      };
      expect(await t.mailer.send(message)).toEqual({ status: "failed", code: "theirs" });
      expect(t.logs).toEqual([expect.objectContaining({ status: "failed", code: "lease_lost", httpStatus: 200 })]);

      const won = setup();
      won.during.request = async () => {
        won.clock.ms += 121_000;
        const thief = await won.outbox.claimNext(won.clock.ms, 120_000);
        await won.outbox.settle(message.idempotencyKey, thief!.leaseToken, { state: "sent", providerId: "theirs" });
      };
      expect(await won.mailer.send(message)).toEqual({ status: "already_sent", providerId: "theirs" });

      const busy = setup();
      busy.during.request = async () => {
        busy.clock.ms += 121_000;
        await busy.outbox.claimNext(busy.clock.ms, 120_000);
      };
      expect(await busy.mailer.send(message)).toEqual({ status: "in_progress" });
    });

    it("lasts for the slowest delivery", async () => {
      const t = setup(Array.from({ length: 4 }, () => ({ status: 500 })));
      const others: unknown[] = [];
      t.during.request = async () => {
        t.clock.ms += 10_000;
        others.push(await t.outbox.claimNext(t.clock.ms, 120_000));
      };
      expect((await t.mailer.send(message)).status).toBe("deferred");
      expect(others).toEqual([null, null, null, null]);
    });

    it("starts no request that could outlive it", async () => {
      const t = setup([{ status: 500 }]);
      t.during.wait = async () => void (t.clock.ms += 100_000);
      expect(await t.mailer.send(message)).toMatchObject({ status: "deferred", code: "lease_running_out" });
      expect(t.requests).toHaveLength(1);
    });

    it("a claim that nobody finished counts as a possible delivery from its start", async () => {
      const t = setup();
      const mail = { ...message, tags: [], to: "a@example.com" };
      await t.outbox.enqueue(mail, "digest", T0);
      await t.outbox.claim(mail.idempotencyKey, T0 + 1000, 120_000);
      const next = await t.outbox.claim(mail.idempotencyKey, T0 + 200_000, 120_000);
      expect(next).toMatchObject({ uncertainSinceMs: T0 + 1000, attempt: 2 });
      t.clock.ms = T0 + 1000 + 23 * 3_600_000 + 1;
      expect(await t.mailer.dispatchDue()).toEqual([{ status: "failed", code: "outcome_unknown" }]);
      expect(t.requests).toHaveLength(0);
    });

    it.each(["enqueue", "claim", "claimNext", "settle"] as const)(
      "a crash before or after %s ends in exactly one email",
      async (step) => {
        for (const when of ["before", "after"]) {
          const outbox = new InMemoryMailOutbox();
          let armed = step !== "claimNext";
          const crashing = new Proxy(outbox, {
            get(target, name) {
              const method = (target as any)[name].bind(target);
              return async (...args: unknown[]) => {
                if (name !== step || !armed) return method(...args);
                armed = false;
                if (when === "after") await method(...args);
                throw new Error("the process died");
              };
            },
          }) as MailOutboxPort;
          const t = setup([], { outbox: crashing });
          await t.mailer.send(message).catch(() => {});
          if (step === "claimNext") {
            armed = true;
            await t.mailer.dispatchDue().catch(() => {});
          }
          // The caller retries its own event, and the job runs once the dead worker's lease is over.
          await t.mailer.send(message);
          t.clock.ms += 120_000;
          await t.mailer.dispatchDue();
          expect((await t.mailer.send(message)).status).toBe("already_sent");
          // Resend delivers one email per key, so a repeated request with the same key is not a second email.
          expect(new Set(t.requests.map((r) => r.headers["idempotency-key"]))).toEqual(new Set([message.idempotencyKey]));
          expect(new Set(t.requests.map((r) => JSON.stringify(r.body))).size).toBe(1);
        }
      },
    );
  });

  it("delivers a whole queue in one run, up to the limit", async () => {
    const t = setup();
    for (let i = 0; i < 60; i++) {
      await t.outbox.enqueue({ ...message, to: "a@example.com", tags: [], idempotencyKey: `k${i}` }, "d", T0);
    }
    expect(await t.mailer.dispatchDue()).toHaveLength(50);
    expect(await t.mailer.dispatchDue(3)).toHaveLength(3);
    expect(await t.mailer.dispatchDue()).toHaveLength(7);
  });

  describe("the rate limit", () => {
    it("stays under Resend's 10 requests a second for the whole team", async () => {
      expect(DEFAULT_SENDS_PER_SECOND).toBe(2);
      const t = setup();
      const at: number[] = [];
      t.during.request = async () => void at.push(t.clock.ms - T0);
      for (let i = 0; i < 4; i++) await t.mailer.send({ ...message, idempotencyKey: `k${i}` });
      expect(at).toEqual([0, 500, 1000, 1500]);
    });

    describe("with a slow suppression list", () => {
      afterEach(() => void vi.useRealTimers());

      it("eleven sends whose reads end together still start one at a time", async () => {
        vi.useFakeTimers({ now: T0 });
        let release = () => {};
        const held = new Promise<void>((r) => (release = r));
        class SlowList extends InMemoryMailSuppression {
          override async isSuppressed(address: string): Promise<boolean> {
            const stored = await super.isSuppressed(address);
            await held;
            return stored;
          }
        }
        const t = setup([], { suppression: new SlowList(), now: undefined, sleep: undefined });
        const at: number[] = [];
        t.during.request = async () => void at.push(Date.now() - T0);
        const sends = Array.from({ length: 11 }, (_, i) =>
          t.mailer.send({ ...message, to: `p${i}@example.com`, idempotencyKey: `k${i}` }),
        );
        await vi.advanceTimersByTimeAsync(6_000);
        expect(at).toEqual([]);
        release();
        await vi.advanceTimersByTimeAsync(6_000);
        expect(at).toEqual(Array.from({ length: 11 }, (_, i) => 6_000 + 500 * i));
        expect((await Promise.all(sends)).every((r) => r.status === "sent")).toBe(true);
      });
    });

    it("leaves mail in the outbox instead of holding the caller for long, or when the limiter fails", async () => {
      for (const reserve of [async () => null, () => Promise.reject(new Error("down"))]) {
        const t = setup([], { rateLimiter: { reserve } });
        expect(await t.mailer.send(message)).toMatchObject({ status: "deferred", code: "rate_limited" });
        expect(t.requests).toHaveLength(0);
      }
    });

    it("takes no slot it will not use", async () => {
      const limiter = new InProcessMailRateLimiter(1);
      expect(await limiter.reserve(T0, 1500)).toBe(0);
      expect(await limiter.reserve(T0, 1500)).toBe(1000);
      expect(await limiter.reserve(T0, 1500)).toBeNull();
      expect(await limiter.reserve(T0 + 500, 1500)).toBe(1500);
      expect(await limiter.reserve(T0 + 60_000, 0)).toBe(0);
      for (const bad of [0, -1, Number.NaN]) expect(() => new InProcessMailRateLimiter(bad)).toThrow(/sendsPerSecond/);
    });
  });

  it("takes the longest key and tag that Resend allows, and nothing longer", async () => {
    const t = setup();
    const long = "k".repeat(256);
    const tags = [{ name: long, value: long }];
    expect((await t.mailer.send({ ...message, idempotencyKey: long, tags })).status).toBe("sent");
    expect(t.requests[0]).toMatchObject({ headers: { "idempotency-key": long }, body: { tags: expect.arrayContaining(tags) } });
    for (const over of [{ idempotencyKey: `${long}k` }, { tags: [{ name: "a", value: `${long}k` }] }, { tags: [{ name: `${long}k`, value: "a" }] }]) {
      await expect(t.mailer.send({ ...message, ...over })).rejects.toMatchObject({ name: "MailInvalidError" });
    }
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
      t.suppression.suppress(ADDRESS, "hard_bounce");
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
