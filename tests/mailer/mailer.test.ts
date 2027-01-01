import { createHmac, randomBytes } from "node:crypto";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createResendMailerFromEnv } from "../../src/mailer/config.js";
import { ResendMailer, type MailerOptions } from "../../src/mailer/mailer.js";
import { InMemoryMailOutbox, type MailOutboxPort } from "../../src/mailer/outbox.js";
import { DEFAULT_SENDS_PER_SECOND, InProcessMailRateLimiter } from "../../src/mailer/rate-limit.js";
import { InMemoryMailSuppression, type MailSuppressionPort } from "../../src/mailer/suppression.js";
import { mailDigest, validateMail, type MailMessage } from "../../src/mailer/types.js";
import { InMemoryMailWebhookStore, ResendWebhookHandler } from "../../src/mailer/webhook.js";

const T0 = Date.UTC(2027, 0, 10, 12, 0, 0);
const ADDRESS = "pat.example@example.com";
const message: MailMessage & { idempotencyKey: string } = {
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

/** Lets everything run that does not wait for the test. No clock is involved. */
const idle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** No free slot for `ms`, once. After that there is always one. */
const busyOnce = (ms: number) => {
  let asked = 0;
  return { take: () => (asked++ === 0 ? ms : 0) };
};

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
    // By the provider's clock, when that one is an hour behind ours.
    const at = (ms: number) => new Date(T0 - 3_600_000 + ms).toUTCString();
    const behind = setup([error(429, "rate_limit_exceeded", { date: at(0), "retry-after": at(7_000) })]);
    await behind.mailer.send(message);
    expect(behind.waits).toEqual([8000]);
    const down = setup([error(503, "service_unavailable", { "retry-after": "5" })]);
    await down.mailer.send(message);
    expect(down.waits).toEqual([6000]);
  });

  it.each([
    ["with leading zeros", "00000005", 5_000],
    ["of eight digits", "10000000", 24 * 3_600_000],
    ["just above a day", "86401", 24 * 3_600_000],
    ["too long for a number", "9".repeat(400), 24 * 3_600_000],
    ["that is a date in a month", new Date(T0 + 30 * 24 * 3_600_000).toUTCString(), 24 * 3_600_000],
  ])("reads a Retry-After %s, and believes a day at most", async (_, value, waitMs) => {
    const t = setup([error(429, "rate_limit_exceeded", { "retry-after": value })]);
    const result = await t.mailer.send(message);
    if (waitMs === 5_000) {
      expect(result).toMatchObject({ status: "sent" });
      expect(t.waits).toEqual([6_000]);
    } else {
      expect(result).toEqual({ status: "deferred", code: "rate_limit_exceeded", retryAtMs: T0 + waitMs + 60_000 });
      expect(t.requests).toHaveLength(1);
    }
  });

  it("gives up on a request after ten seconds, and does not know if it arrived", async () => {
    // The real timer cannot be faked, so the test ends the time limit itself.
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    try {
      let given: AbortSignal | null | undefined;
      const hanging = ((_: string, init: RequestInit) => {
        given = init.signal;
        return new Promise((_, reject) => given?.addEventListener("abort", () => reject(given?.reason)));
      }) as unknown as typeof fetch;
      const t = setup([], { fetch: hanging });
      const sending = t.mailer.send(message);
      await idle();
      expect(given).toBe(limit.signal);
      expect(timeout.mock.calls).toEqual([[10_000]]);
      limit.abort();
      expect(await sending).toMatchObject({ status: "deferred", code: "network_error" });
      t.clock.ms = T0 + 23 * 3_600_000 + 1;
      expect(await t.mailer.dispatchDue()).toEqual([{ status: "failed", code: "outcome_unknown" }]);
    } finally {
      timeout.mockRestore();
    }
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
    expect(await t.outbox.settle("k", dead!.leaseToken, { state: "failed", code: "late", uncertainSinceMs: null })).toBe(false);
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
    /** Reads what is stored, says so, then answers only when `release` is called. */
    class SlowList extends InMemoryMailSuppression {
      release = (): void => {};
      private reads = 0;
      private entered = (): void => {};
      readonly readEntered = new Promise<void>((resolve) => (this.entered = resolve));
      private readonly held = new Promise<void>((resolve) => (this.release = resolve));
      constructor(private readonly holdFrom = 1) {
        super();
      }
      override async isSuppressed(address: string): Promise<boolean> {
        const stored = await super.isSuppressed(address);
        if (++this.reads >= this.holdFrom) {
          this.entered();
          await this.held;
        }
        return stored;
      }
    }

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
      const suppression = new SlowList(2);
      const t = setup([error(429, "rate_limit_exceeded")], { suppression });
      const order: string[] = [];
      t.during.request = async () => void order.push("request");
      const sending = t.mailer.send(message);
      await suppression.readEntered;
      expect(order).toEqual(["request"]);

      const complaint = complain(suppression, [ADDRESS]).then((r) => (order.push("complaint stored"), r));
      await idle();
      expect(order).toEqual(["request"]);
      suppression.release();
      expect(await sending).toMatchObject({ status: "sent" });
      expect(await complaint).toMatchObject({ status: "handled" });
      expect(order).toEqual(["request", "request", "complaint stored"]);
      expect(await t.mailer.send({ ...message, idempotencyKey: "next" })).toEqual({ status: "suppressed" });
      expect(t.requests).toHaveLength(2);
    });

    it("the request has begun when the store's callback returns, and no timer stays behind", async () => {
      vi.useFakeTimers({ now: T0 });
      try {
        let begun = -1;
        const suppression: MailSuppressionPort = {
          whileNotSuppressed: async (_, start) => (start(), (begun = t.requests.length), true),
        };
        const t: ReturnType<typeof setup> = setup([], { suppression });
        expect(await t.mailer.send(message)).toMatchObject({ status: "sent" });
        expect(begun).toBe(1);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not wait for the provider's answer", async () => {
      const t = setup();
      let answer = () => {};
      t.during.request = () => new Promise((r) => (answer = r));
      const sending = t.mailer.send(message);
      await idle();
      expect(t.requests).toHaveLength(1);
      expect(await complain(t.suppression, ["other@example.com", ADDRESS])).toMatchObject({ status: "handled" });
      expect(t.suppression.reasonFor("other@example.com")).toBe("complaint");
      answer();
      expect(await sending).toMatchObject({ status: "sent" });
    });

    it("does not wait for a slot either, and stops the email that waits for one", async () => {
      const t = setup([], { rateLimiter: busyOnce(500) });
      t.during.wait = async () => void (await complain(t.suppression, [ADDRESS]));
      expect(await t.mailer.send(message)).toEqual({ status: "suppressed" });
      expect(t.waits).toEqual([500]);
      expect(t.requests).toHaveLength(0);
    });

    it("is handled at once with 45 emails queued for the same address, and stops all that have not started", async () => {
      vi.useFakeTimers({ now: T0 });
      try {
        const t = setup([], { now: undefined, sleep: undefined });
        const sends = Array.from({ length: 45 }, (_, i) => t.mailer.send({ ...message, idempotencyKey: `k${i}` }));
        await vi.advanceTimersByTimeAsync(100);
        expect(t.requests).toHaveLength(1);
        let handledAt = 0;
        void complain(t.suppression, [ADDRESS]).then(() => (handledAt = Date.now()));
        await vi.advanceTimersByTimeAsync(10_000);
        expect(handledAt).toBe(T0 + 100);
        const results = (await Promise.all(sends)).map((r) => r.status).sort();
        expect(results).toEqual(["sent", ...Array.from({ length: 44 }, () => "suppressed")]);
        expect(t.requests).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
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
      await suppression.readEntered;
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
    /** A database whose lock ends with the connection. A complaint can be stored as soon as it is gone. */
    function losing(end: "rejects" | "hangs") {
      const kept: Array<() => void> = [];
      let lost = false;
      const port: MailSuppressionPort = {
        whileNotSuppressed: async (_, start) => {
          if (lost && end === "rejects") throw new Error("connection lost");
          if (lost) return new Promise<never>(() => {});
          kept.push(start);
          start();
          return true;
        },
      };
      return { port, kept, lose: () => void (lost = true) };
    }

    it.each([["the slot first", true], ["the lock first", false]])(
      "in the turn in which the slot comes up, %s: no request starts",
      async (_, slotFirst) => {
        const db = losing("rejects");
        let wake = () => {};
        const sleep = () => new Promise<void>((r) => (wake = r));
        const t = setup([], { suppression: db.port, sleep, rateLimiter: busyOnce(500) });
        const sending = t.mailer.send(message);
        await idle();
        expect(db.kept).toHaveLength(1);
        // The store also calls the callback it kept, which it must not do.
        const lose = () => (db.lose(), db.kept[0]!());
        if (slotFirst) wake();
        lose();
        if (!slotFirst) wake();
        expect(await sending).toMatchObject({ status: "deferred", code: "suppression_unavailable" });
        db.kept[0]!();
        await idle();
        expect(t.requests).toHaveLength(0);
      },
    );

    it("before the read is answered: nothing is sent, also not later", async () => {
      let kept = () => {};
      const suppression: MailSuppressionPort = {
        whileNotSuppressed: async (_, start) => {
          kept = start;
          throw new Error("connection lost");
        },
      };
      const t = setup([], { suppression });
      expect(await t.mailer.send(message)).toMatchObject({ status: "deferred", code: "suppression_unavailable" });
      kept();
      expect(t.requests).toHaveLength(0);
    });

    it("after the request: its answer counts, and it is not repeated", async () => {
      const suppression: MailSuppressionPort = {
        whileNotSuppressed: async (_, start) => {
          start();
          start();
          throw new Error("commit failed");
        },
      };
      const t = setup([], { suppression });
      expect(await t.mailer.send(message)).toMatchObject({ status: "sent" });
      expect(t.requests).toHaveLength(1);
    });

    it("and never answers: the email is deferred after 8 seconds, and a late answer starts nothing", async () => {
      vi.useFakeTimers({ now: T0 });
      try {
        let kept = () => {};
        const suppression: MailSuppressionPort = {
          whileNotSuppressed: (_, start) => ((kept = start), new Promise<never>(() => {})),
        };
        const t = setup([], { suppression, now: undefined, sleep: undefined });
        let result: unknown;
        void t.mailer.send(message).then((r) => (result = r));
        await vi.advanceTimersByTimeAsync(7_999);
        expect(result).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(result).toMatchObject({ status: "deferred", code: "suppression_unavailable" });
        kept();
        expect(t.requests).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("or answers after the 8 seconds by the clock: no request", async () => {
      const t = setup([], {
        suppression: { whileNotSuppressed: async (_, start) => ((t.clock.ms += 8_001), start(), true) },
      });
      expect(await t.mailer.send(message)).toMatchObject({ status: "deferred", code: "suppression_unavailable" });
      expect(t.requests).toHaveLength(0);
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
    const t = setup(["network"], { rateLimiter: { take: () => (free ? 0 : 9_000) } });
    await t.mailer.send(message);
    free = false;
    t.clock.ms = T0 + 3_600_000;
    expect(await t.mailer.dispatchDue()).toMatchObject([{ status: "deferred", code: "rate_limited" }]);
    free = true;
    t.clock.ms = T0 + 23 * 3_600_000 + 1;
    expect(await t.mailer.dispatchDue()).toEqual([{ status: "failed", code: "outcome_unknown" }]);
    expect(t.requests).toHaveLength(1);
  });

  it("a list that cannot be read later does not hide it either", async () => {
    const list = new InMemoryMailSuppression();
    let up = true;
    const suppression: MailSuppressionPort = {
      whileNotSuppressed: (address, start) =>
        up ? list.whileNotSuppressed(address, start) : Promise.reject(new Error("db down")),
    };
    const t = setup(["network"], { suppression });
    await t.mailer.send(message);
    up = false;
    t.clock.ms = T0 + 3_600_000;
    expect(await t.mailer.dispatchDue()).toMatchObject([{ status: "deferred", code: "suppression_unavailable" }]);
    up = true;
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
        await t.outbox.settle(message.idempotencyKey, thief!.leaseToken, { state: "failed", code: "theirs", uncertainSinceMs: null });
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

    describe.each(["send", "dispatchDue"] as const)("counts from before the claim was asked for, in %s", (call) => {
      /** Worker A, whose claim is stored at once but answered only after `meanwhile`. */
      async function slowClaim(meanwhile: (t: ReturnType<typeof setup>) => Promise<void>) {
        const outbox = new InMemoryMailOutbox();
        const t = setup([], { outbox });
        let held = false;
        const slow = new Proxy(outbox, {
          get(target, name) {
            const method = (target as any)[name].bind(target);
            if (name !== "claim" && name !== "claimNext") return method;
            return async (...args: unknown[]) => {
              const claim = await method(...args);
              if (!held) {
                held = true;
                await meanwhile(t);
              }
              return claim;
            };
          },
        }) as MailOutboxPort;
        const a = setup([], { outbox: slow, now: () => t.clock.ms });
        const mail = validateMail(message);
        if (call === "dispatchDue") await outbox.enqueue(mail, mailDigest(mail), T0);
        const result = call === "send" ? await a.mailer.send(message) : (await a.mailer.dispatchDue(1))[0];
        return { result, a, b: t, outbox };
      }

      it("another worker took over and sent, and the provider has forgotten the key: one email", async () => {
        const { result, a, b } = await slowClaim(async (t) => {
          t.clock.ms = T0 + 120_000;
          expect((await t.mailer.dispatchDue()).map((r) => r.status)).toEqual(["sent"]);
          t.clock.ms = T0 + 25 * 3_600_000;
        });
        expect(result).toMatchObject({ status: "already_sent" });
        expect([a.requests.length, b.requests.length]).toEqual([0, 1]);
      });

      it("nobody took over: no request 100 seconds later, and the next run sends it", async () => {
        const { result, a, b, outbox } = await slowClaim(async (t) => void (t.clock.ms = T0 + 100_001));
        expect(result).toMatchObject({ status: "deferred", code: "lease_running_out" });
        expect(a.requests).toHaveLength(0);
        expect(await outbox.state(message.idempotencyKey, b.clock.ms)).toMatchObject({ state: "pending", leased: false });
        b.clock.ms = (result as { retryAtMs: number }).retryAtMs;
        expect((await b.mailer.dispatchDue()).map((r) => r.status)).toEqual(["sent"]);
      });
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

    it("starts no request that could outlive it, and the last one at 100 seconds", async () => {
      for (const [atMs, expected, requests] of [
        [100_000, { status: "sent" }, 2],
        [100_001, { status: "deferred", code: "lease_running_out" }, 1],
      ] as const) {
        const t = setup([{ status: 500 }]);
        t.during.wait = async () => void (t.clock.ms = T0 + atMs);
        expect(await t.mailer.send(message)).toMatchObject(expected);
        expect(t.requests).toHaveLength(requests);
      }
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
          let armed = true;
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
          if (step === "claimNext") {
            const mail = validateMail(message);
            await outbox.enqueue(mail, mailDigest(mail), T0);
            await expect(t.mailer.dispatchDue()).rejects.toThrow("the process died");
            expect(t.requests).toHaveLength(0);
          } else {
            await expect(t.mailer.send(message)).rejects.toThrow("the process died");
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

  it("the in-memory queue keeps its own copy of a mail, and gives out copies", async () => {
    const outbox = new InMemoryMailOutbox();
    const mail = { ...validateMail(message), tags: [{ name: "order", value: "ord-1" }] };
    const change = (m: typeof mail) => ((m.to = "other@example.com"), (m.tags[0]!.value = "changed"), m.tags.push({ name: "x", value: "y" }));
    const original = structuredClone(mail);
    await outbox.enqueue(mail, "digest", T0);
    change(mail);
    const first = await outbox.claim(mail.idempotencyKey, T0, 1000);
    expect(first!.mail).toEqual(original);
    change(first!.mail as typeof mail);
    expect((await outbox.claimNext(T0 + 1000, 1000))!.mail).toEqual(original);
  });

  it.each([
    ["throws", () => { throw new Error("disk full"); }],
    ["returns a promise that is rejected", () => Promise.reject(new Error("disk full"))],
  ])("a logger that %s changes no result and leaves no row leased", async (_, log) => {
    const sent = setup([], { log });
    expect(await sent.mailer.send(message)).toMatchObject({ status: "sent" });
    const retried = setup([{ status: 503 }], { log });
    expect(await retried.mailer.send(message)).toMatchObject({ status: "sent" });
    expect(retried.requests).toHaveLength(2);
    const deferred = setup([{ status: 503 }, "network"], { log });
    expect(await deferred.mailer.send(message)).toMatchObject({ status: "deferred", code: "network_error" });
    expect(await deferred.outbox.state(message.idempotencyKey, T0)).toMatchObject({ state: "pending", leased: false });
    await idle(); // An unhandled rejection would show up here and fail the run.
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
        await vi.advanceTimersByTimeAsync(2_000);
        expect(at).toEqual([]);
        release();
        await vi.advanceTimersByTimeAsync(6_000);
        expect(at).toEqual(Array.from({ length: 11 }, (_, i) => 2_000 + 500 * i));
        expect((await Promise.all(sends)).every((r) => r.status === "sent")).toBe(true);
      });
    });

    it("holds the caller for 8 seconds at most, for all waits before one request together", async () => {
      const just = setup([], { rateLimiter: busyOnce(8_000) });
      expect(await just.mailer.send(message)).toMatchObject({ status: "sent" });
      expect(just.waits).toEqual([8_000]);

      const over = setup([], { rateLimiter: busyOnce(8_001) });
      expect(await over.mailer.send(message)).toMatchObject({ status: "deferred", code: "rate_limited" });
      expect(over.waits).toEqual([]);

      const never = setup([], { rateLimiter: { take: () => 3_000 } });
      expect(await never.mailer.send(message)).toMatchObject({ status: "deferred", code: "rate_limited" });
      expect(never.waits).toEqual([3_000, 3_000]);
      expect(over.requests.length + never.requests.length).toBe(0);
    });

    describe("the 8 seconds end by the timer, whatever the clock and the sleep do", () => {
      afterEach(() => void vi.useRealTimers());

      it.each([
        ["the clock goes back during the wait", { back: 10_000, sleep: undefined }],
        ["the sleep never ends", { back: 0, sleep: () => new Promise<void>(() => {}) }],
      ])("%s", async (_, { back, sleep }) => {
        vi.useFakeTimers({ now: T0 });
        let offset = 0;
        const t = setup([], { now: () => Date.now() - offset, sleep });
        await t.mailer.send({ ...message, idempotencyKey: "takes-the-slot" });
        let result: unknown;
        void t.mailer.send(message).then((r) => (result = r));
        await vi.advanceTimersByTimeAsync(100);
        offset = back;
        await vi.advanceTimersByTimeAsync(7_899);
        expect(result).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(result).toMatchObject({ status: "deferred", code: "rate_limited" });
        await vi.advanceTimersByTimeAsync(30_000);
        expect(t.requests).toHaveLength(1);
      });
    });

    it("sends nothing when the limiter fails or gives no usable answer", async () => {
      const broken = [() => { throw new Error("down"); }, () => Number.NaN, () => -1, () => Promise.resolve(0)];
      for (const take of broken) {
        const t = setup([], { rateLimiter: { take: take as () => number } });
        expect(await t.mailer.send(message)).toMatchObject({ status: "deferred", code: "rate_limited" });
        expect(t.requests).toHaveLength(0);
      }
    });

    it("takes a slot only when it says zero", () => {
      const limiter = new InProcessMailRateLimiter(1);
      expect(limiter.take(T0)).toBe(0);
      expect(limiter.take(T0)).toBe(1000);
      expect(limiter.take(T0 + 400)).toBe(600);
      expect(limiter.take(T0 + 1000)).toBe(0);
      expect(limiter.take(T0 + 60_000)).toBe(0);
      expect(limiter.take(T0 + 60_000)).toBe(1000);
      for (const bad of [0, -1, Number.NaN]) expect(() => new InProcessMailRateLimiter(bad)).toThrow(/sendsPerSecond/);
    });

    it("takes no slot for an address that is suppressed", async () => {
      let taken = 0;
      const t = setup([], { rateLimiter: { take: () => (taken++, 0) } });
      await t.suppression.suppress(ADDRESS, "complaint");
      expect(await t.mailer.send(message)).toEqual({ status: "suppressed" });
      expect(taken).toBe(0);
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

  it("takes capitals in its own configured addresses", async () => {
    const t = setup([], { fromLocalPart: "Hello", fromDomain: "Send.Example.com", replyTo: "Help@Example.com" });
    await t.mailer.send(message);
    expect(t.requests[0]!.body).toMatchObject({ from: "Rapt Cards <hello@send.example.com>", reply_to: "help@example.com" });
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
