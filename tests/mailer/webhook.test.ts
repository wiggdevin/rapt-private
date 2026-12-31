import { createHmac, randomBytes } from "node:crypto";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryMailSuppression } from "../../src/mailer/suppression.js";
import {
  InMemoryMailWebhookStore,
  MailWebhookError,
  MailWebhookStoreError,
  ResendWebhookHandler,
  verifySvixSignature,
  type MailWebhookEvent,
  type MailWebhookRecord,
  type SvixHeaders,
} from "../../src/mailer/webhook.js";

const T0 = Date.UTC(2027, 0, 10, 12, 0, 0);
const key = randomBytes(24);
const secret = `whsec_${key.toString("base64")}`;

function sign(body: string, id = "msg_1", atMs = T0, signingKey: Buffer = key): SvixHeaders {
  const timestamp = String(Math.floor(atMs / 1000));
  const mac = createHmac("sha256", signingKey).update(`${id}.${timestamp}.${body}`).digest("base64");
  return { id, timestamp, signature: `v1,${mac}` };
}

const databaseError = () =>
  Object.assign(new Error("duplicate key"), { detail: "Key (address)=(pat@example.com) already exists." });

const event = (type: string, data: Record<string, unknown> = {}) =>
  JSON.stringify({ type, created_at: "x", data: { email_id: "abc-1", to: ["Pat@Example.com"], ...data } });
const hardBounce = event("email.bounced", { bounce: { type: "Permanent", subType: "General", message: "no Pat" } });

describe("Resend webhook", () => {
  let clock: { ms: number };
  let suppression: InMemoryMailSuppression;
  let handler: ResendWebhookHandler;
  let records: MailWebhookRecord[];
  beforeEach(() => {
    clock = { ms: T0 };
    suppression = new InMemoryMailSuppression();
    records = [];
    const memory = new InMemoryMailWebhookStore(suppression);
    const store = { record: async (entry: MailWebhookRecord) => (records.push(entry), memory.record(entry)) };
    handler = new ResendWebhookHandler({ secret, store, now: () => clock.ms });
  });

  it("accepts the example Svix publishes", () => {
    // docs.svix.com/receiving/verifying-payloads/how-manual
    const example = ["whsec_", "plJ3nmyCDGBK", "InavdOK15jsl"].join("");
    const headers = {
      id: "msg_loFOjxBNrRLzqYUf",
      timestamp: "1731705121",
      signature: "v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=",
    };
    const body = '{"event_type":"ping","data":{"success":true}}';
    expect(() => verifySvixSignature(body, headers, example, 1731705121_000)).not.toThrow();
    expect(() => verifySvixSignature(`${body} `, headers, example, 1731705121_000)).toThrow(/bad_signature/);
  });

  it("suppresses after a hard bounce and after a complaint", async () => {
    expect(await handler.handle(hardBounce, sign(hardBounce))).toEqual({
      status: "handled",
      event: { type: "bounced", providerId: "abc-1", permanent: true },
    });
    expect(suppression.reasonFor("pat@example.com")).toBe("hard_bounce");

    const complaint = event("email.complained", { to: ["Sam <sam@example.com>"] });
    expect(await handler.handle(complaint, sign(complaint, "msg_2"))).toEqual({
      status: "handled",
      event: { type: "complained", providerId: "abc-1" },
    });
    expect(suppression.reasonFor("sam@example.com")).toBe("complaint");
  });

  it("reads capitals in a report, but never turns a foreign letter into somebody else's address", async () => {
    // Lower-casing the Kelvin sign gives a plain k.
    for (const [i, to] of ["\u212Aim@example.com", "K <\u212Aim@example.com>", "kim@example.com.", "kim@localhost"].entries()) {
      const body = event("email.complained", { to: ["pat@example.com", to] });
      await expect(handler.handle(body, sign(body, `msg_${i}`))).rejects.toMatchObject({ code: "malformed_event" });
    }
    expect(records).toEqual([]);
    const body = event("email.complained", { to: ["KIM <KIM@EXAMPLE.COM>"] });
    await handler.handle(body, sign(body));
    expect(suppression.reasonFor("kim@example.com")).toBe("complaint");
    expect(suppression.reasonFor("pat@example.com")).toBeUndefined();
  });

  it("stores a complaint only after every email to its recipients that is about to start", async () => {
    let releaseSam = (): void => {};
    const samHeld = suppression.transaction(["sam@example.com"], () => new Promise<void>((r) => (releaseSam = r)));
    const complaint = event("email.complained", { to: ["sam@example.com", "pat@example.com"] });
    let done = false;
    const handling = handler.handle(complaint, sign(complaint)).then(() => (done = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).toBe(false);
    releaseSam();
    await Promise.all([samHeld, handling]);
    expect(suppression.reasonFor("sam@example.com")).toBe("complaint");
  });

  it("suppresses every recipient of one event", async () => {
    const complaint = event("email.complained", { to: ["pat@example.com", "Sam <sam@example.com>"] });
    await handler.handle(complaint, sign(complaint));
    for (const address of ["pat@example.com", "sam@example.com"]) {
      expect(await suppression.isSuppressed(address)).toBe(true);
    }
  });

  it("does not suppress for a delivery, a soft bounce or an unknown bounce type", async () => {
    const bodies = [
      event("email.delivered"),
      event("email.bounced", { bounce: { type: "Transient" } }),
      event("email.bounced", { bounce: { type: "Undetermined" } }),
      event("email.bounced"),
    ];
    for (const [i, body] of bodies.entries()) {
      expect((await handler.handle(body, sign(body, `msg_${i}`))).status).toBe("handled");
    }
    for (const type of ["email.suppressed", "contact.created"]) {
      const body = event(type);
      expect(await handler.handle(body, sign(body, "msg_9"))).toEqual({ status: "ignored" });
    }
    expect(await suppression.isSuppressed("pat@example.com")).toBe(false);
  });

  it("refuses a forged event", async () => {
    const good = sign(hardBounce);
    const forged: Array<[string, SvixHeaders, string]> = [
      [hardBounce, sign(hardBounce, "msg_1", T0, randomBytes(24)), "bad_signature"],
      [hardBounce.replace("Pat@", "Sam@"), good, "bad_signature"],
      [hardBounce, { ...good, id: "msg_2" }, "bad_signature"],
      [hardBounce, { ...good, signature: good.signature!.replace("v1,", "v1a,") }, "bad_signature"],
      [hardBounce, { ...good, signature: "v1," }, "bad_signature"],
      [hardBounce, { ...good, signature: null }, "missing_header"],
      [hardBounce, { ...good, id: "" }, "missing_header"],
      [hardBounce, { ...good, timestamp: "NaN" }, "stale_timestamp"],
    ];
    for (const [body, headers, code] of forged) {
      await expect(handler.handle(body, headers)).rejects.toMatchObject({ code, message: `Email webhook refused: ${code}` });
    }
    expect(await suppression.isSuppressed("pat@example.com")).toBe(false);
  });

  it("accepts a timestamp that is exactly 300 seconds away, and none that is further", async () => {
    for (const [offsetMs, accepted] of [[300_000, true], [-300_000, true], [300_001, false], [-300_001, false]] as const) {
      const check = () => verifySvixSignature(hardBounce, sign(hardBounce), secret, T0 + offsetMs);
      if (accepted) expect(check).not.toThrow();
      else expect(check).toThrow(/stale_timestamp/);
    }
  });

  it.each([Number.NaN, Infinity, -Infinity, undefined, "x"])("refuses every event when the clock says %s", async (reading) => {
    clock.ms = reading as number;
    await expect(handler.handle(hardBounce, sign(hardBounce))).rejects.toMatchObject({ code: "stale_timestamp" });
    expect(records).toEqual([]);
  });

  it("refuses headers that are not strings", async () => {
    const good = sign(hardBounce);
    for (const name of ["id", "timestamp", "signature"] as const) {
      const headers = { ...good, [name]: [good[name]] } as unknown as SvixHeaders;
      await expect(handler.handle(hardBounce, headers)).rejects.toMatchObject({ code: "missing_header" });
    }
  });

  it("knows an event for seven days", async () => {
    const at = (ms: number) => {
      clock.ms = T0 + ms;
      return handler.handle(hardBounce, sign(hardBounce, "msg_1", clock.ms));
    };
    const week = 7 * 24 * 3_600_000;
    expect((await at(0)).status).toBe("handled");
    expect((await at(week - 1_000)).status).toBe("duplicate");
    expect((await at(week)).status).toBe("handled");
  });

  it("refuses an old recording and ignores a repeated event id", async () => {
    const headers = sign(hardBounce);
    expect((await handler.handle(hardBounce, headers)).status).toBe("handled");
    clock.ms += 299_000;
    expect((await handler.handle(hardBounce, headers)).status).toBe("duplicate");
    clock.ms += 2_000;
    await expect(handler.handle(hardBounce, headers)).rejects.toMatchObject({ code: "stale_timestamp" });
    // The provider's own retry carries a new timestamp and the same id.
    expect((await handler.handle(hardBounce, sign(hardBounce, "msg_1", clock.ms))).status).toBe("duplicate");
    await expect(
      handler.handle(hardBounce, sign(hardBounce, "msg_3", clock.ms + 301_000)),
    ).rejects.toMatchObject({ code: "stale_timestamp" });
  });

  it("accepts any one valid signature during a secret rotation", async () => {
    const old = sign(hardBounce, "msg_1", T0, randomBytes(24)).signature;
    const headers = sign(hardBounce);
    const result = await handler.handle(hardBounce, { ...headers, signature: `${old} v2,xyz ${headers.signature}` });
    expect(result.status).toBe("handled");
  });

  it("hands the store one complete record: the event, its suppressions and when it may go", async () => {
    await handler.handle(hardBounce, sign(hardBounce));
    expect(records).toEqual([
      {
        eventId: "msg_1",
        nowMs: T0,
        expiresAtMs: T0 + 7 * 24 * 3_600_000,
        event: { type: "bounced", providerId: "abc-1", permanent: true },
        suppress: { addresses: ["pat@example.com"], reason: "hard_bounce" },
      },
    ]);
    const delivered = event("email.delivered");
    await handler.handle(delivered, sign(delivered, "msg_2"));
    expect(records[1]).toMatchObject({ event: { type: "delivered", providerId: "abc-1" }, suppress: null });
    await handler.handle('{"type":"contact.created"}', sign('{"type":"contact.created"}', "msg_3"));
    expect(records).toHaveLength(2);
  });

  it("returns the stored event for a repeat, because the first caller may have died before using it", async () => {
    const first = await handler.handle(hardBounce, sign(hardBounce));
    expect(await handler.handle(hardBounce, sign(hardBounce))).toEqual({ ...first, status: "duplicate" });
    // The stored one counts, whatever the repeat says.
    const other = event("email.delivered", { email_id: "other" });
    expect(await handler.handle(other, sign(other))).toEqual({ ...first, status: "duplicate" });
  });

  it("still knows the first event when another one for the same address came in between", async () => {
    const delivered = event("email.delivered", { email_id: "abc-2" });
    const deliver = async (body: string, id: string) => (await handler.handle(body, sign(body, id))).status;
    const statuses = [
      await deliver(hardBounce, "msg_a"),
      await deliver(delivered, "msg_b"),
      await deliver(hardBounce, "msg_a"),
    ];
    expect(statuses).toEqual(["handled", "handled", "duplicate"]);
    // No event lifts a suppression, so a delivery after the bounce does not either.
    expect(await suppression.isSuppressed("pat@example.com")).toBe(true);
  });

  it("gives and keeps copies, so a caller cannot change what the next repeat gets", async () => {
    const memory = new InMemoryMailWebhookStore(suppression);
    const event: MailWebhookEvent = { type: "bounced", providerId: "abc-1", permanent: true };
    const original = { ...event };
    const entry = { eventId: "msg_1", nowMs: T0, expiresAtMs: T0 + 1, event, suppress: null };
    const first = await memory.record(entry);
    event.providerId = "changed by the caller";
    first.event.providerId = "changed in the first answer";
    const second = await memory.record(entry);
    expect(second).toEqual({ recorded: false, event: original });
    second.event.providerId = "changed in a repeat";
    expect((await memory.record(entry)).event).toEqual(original);
  });

  it.each(["before", "after"])("a crash %s the commit leaves exactly one stored event", async (when) => {
    const memory = new InMemoryMailWebhookStore(suppression);
    const commits: boolean[] = [];
    let crash = true;
    const store = {
      record: async (entry: MailWebhookRecord) => {
        const dies = crash;
        crash = false;
        if (dies && when === "before") throw new Error("db down");
        const result = await memory.record(entry);
        commits.push(result.recorded);
        if (dies) throw new Error("connection lost");
        return result;
      },
    };
    const h = new ResendWebhookHandler({ secret, store, now: () => T0 });
    await expect(h.handle(hardBounce, sign(hardBounce))).rejects.toBeInstanceOf(MailWebhookStoreError);
    // Both or neither: never an event without its suppression.
    expect(await suppression.isSuppressed("pat@example.com")).toBe(when === "after");
    for (let i = 0; i < 2; i++) {
      expect(await h.handle(hardBounce, sign(hardBounce))).toMatchObject({
        event: { type: "bounced", providerId: "abc-1", permanent: true },
      });
    }
    expect(commits.filter(Boolean)).toHaveLength(1);
    expect(await suppression.isSuppressed("pat@example.com")).toBe(true);
  });

  describe("a store that fails", () => {
    afterEach(() => vi.restoreAllMocks());

    it("keeps the event and all its suppressions together, whichever write fails, and the repeat does the work", async () => {
      const body = event("email.complained", { to: ["pat@example.com", "sam@example.com"] });
      let attempts = 0;
      let failed = true;
      for (let nth = 1; failed; nth++) {
        suppression = new InMemoryMailSuppression();
        const h = new ResendWebhookHandler({ secret, store: new InMemoryMailWebhookStore(suppression), now: () => T0 });
        const reasons = () => [suppression.reasonFor("pat@example.com"), suppression.reasonFor("sam@example.com")];
        // The nth write of an event or a suppression fails. The queue of the lock holds promises and is left alone.
        const real = Map.prototype.set;
        let writes = 0;
        const spy = vi.spyOn(Map.prototype, "set").mockImplementation(function (this: Map<unknown, unknown>, name, value) {
          const ours = value === "complaint" || (typeof value === "object" && value !== null && "expiresAtMs" in value);
          if (ours && ++writes === nth) throw new Error("disk full");
          return real.call(this, name, value);
        });
        const first = await h.handle(body, sign(body)).catch((error: unknown) => error);
        spy.mockRestore();
        failed = first instanceof Error;
        if (failed) {
          attempts++;
          expect(reasons()).toEqual([undefined, undefined]);
          expect((await h.handle(body, sign(body))).status).toBe("handled");
        }
        expect(reasons()).toEqual(["complaint", "complaint"]);
        expect((await h.handle(body, sign(body))).status).toBe("duplicate");
      }
      expect(attempts).toBeGreaterThanOrEqual(3);
    });

    it.each<[string, () => unknown]>([
      ["rejects", () => Promise.reject(databaseError())],
      ["throws", () => { throw databaseError(); }],
      ["throws a refusal of its own", () => { throw new MailWebhookError("bad_signature"); }],
      ["answers nothing", () => Promise.resolve(undefined)],
    ])("that %s gives one fixed error without the address", async (_how, record) => {
      const store = { record } as unknown as InMemoryMailWebhookStore;
      const h = new ResendWebhookHandler({ secret, store, now: () => T0 });
      const error: unknown = await h.handle(hardBounce, sign(hardBounce)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MailWebhookStoreError);
      expect(error).not.toBeInstanceOf(MailWebhookError);
      expect((error as Error).message).toBe("Email webhook not stored");
      expect((error as Error).cause).toBeUndefined();
      expect(inspect(error, { showHidden: true, depth: null })).not.toMatch(/pat@example|duplicate key/i);
    });
  });

  it("refuses a signed event it cannot read, and a secret too weak to trust", async () => {
    for (const body of ["not json", '{"data":{}}', event("email.bounced", { to: [] }), event("email.complained", { to: ["?"] })]) {
      await expect(handler.handle(body, sign(body))).rejects.toMatchObject({ code: "malformed_event" });
    }
    for (const weak of ["", "whsec_", "whsec_AAAA", "plain", key.toString("base64")]) {
      expect(
        () => new ResendWebhookHandler({ secret: weak, store: new InMemoryMailWebhookStore(suppression) }),
      ).toThrow(/RESEND_WEBHOOK_SECRET/);
    }
  });
});
