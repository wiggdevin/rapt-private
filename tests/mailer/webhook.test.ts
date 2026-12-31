import { createHmac, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { InMemoryMailSuppression } from "../../src/mailer/suppression.js";
import {
  InMemoryMailWebhookStore,
  ResendWebhookHandler,
  verifySvixSignature,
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
    expect(await handler.handle('{"type":"contact.created"}', sign('{"type":"contact.created"}', "msg_9"))).toEqual({
      status: "ignored",
    });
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
    await expect(h.handle(hardBounce, sign(hardBounce))).rejects.not.toHaveProperty("code");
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

  it("refuses a signed event it cannot read, and a secret too weak to trust", async () => {
    for (const body of ["not json", '{"data":{}}', event("email.bounced", { to: [] }), event("email.complained", { to: ["?"] })]) {
      await expect(handler.handle(body, sign(body))).rejects.toMatchObject({ code: "malformed_event" });
    }
    for (const weak of ["", "whsec_", "whsec_AAAA", "plain"]) {
      expect(
        () => new ResendWebhookHandler({ secret: weak, store: new InMemoryMailWebhookStore(suppression) }),
      ).toThrow(/RESEND_WEBHOOK_SECRET/);
    }
  });
});
