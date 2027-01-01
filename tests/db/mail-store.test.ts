import { createHmac, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { beforeEach, expect, it } from "vitest";
import {
  emailAddressHmac, PostgresMailOutbox, PostgresMailSuppression, PostgresMailWebhookStore, type MailEnqueue,
} from "../../src/db/index.js";
import { safeDbError } from "../../src/db/errors.js";
import type { MailWebhookRecord } from "../../src/mailer/webhook.js";
import { insert, pay, seedOrder, sha256, uid } from "./fixtures.js";
import { describeWithDatabase, expectRefused } from "./support.js";

const key = randomBytes(32);
const address = () => `${uid("recipient")}@example.test`;

it("keys the exact stored address and rejects other spellings and short keys", () => {
  const to = address();
  expect(emailAddressHmac(to, key)).toBe(createHmac("sha256", key).update(to).digest("hex"));
  expect(() => emailAddressHmac(to.toUpperCase(), key)).toThrow("invalid to");
  expect(() => emailAddressHmac(" " + to, key)).toThrow("invalid to");
  expect(() => emailAddressHmac(to, randomBytes(31))).toThrow("32 bytes");
});

function bounce(...addresses: string[]): MailWebhookRecord {
  const nowMs = Date.now();
  return {
    eventId: uid("evt"), nowMs, expiresAtMs: nowMs + 60_000,
    event: { type: "bounced", providerId: uid("message"), permanent: true },
    suppress: { reason: "hard_bounce", addresses },
  };
}

describeWithDatabase("Postgres mail stores", (t) => {
  let list: PostgresMailSuppression;
  let events: PostgresMailWebhookStore;
  let queue: PostgresMailOutbox;
  beforeEach(() => {
    list = new PostgresMailSuppression(t.database, key);
    events = new PostgresMailWebhookStore(t.database, key);
    queue = new PostgresMailOutbox(t.database, key);
  });

  it("starts synchronously only for a validated, unsuppressed address and refuses thenables", async () => {
    const to = address();
    let calls = 0;
    const start = (): undefined => { calls++; };
    await expect(list.whileNotSuppressed(to.toUpperCase(), start)).rejects.toThrow("invalid to");
    expect(await list.whileNotSuppressed(to, start)).toBe(true);
    const asyncStart = async () => { calls++; };
    await expect(list.whileNotSuppressed(to, asyncStart as unknown as typeof start)).rejects.toThrow("synchronous");
    const thenable = () => Promise.resolve();
    await expect(list.whileNotSuppressed(to, thenable as unknown as typeof start)).rejects.toThrow("synchronous");
    await events.record(bounce(to));
    expect(await list.whileNotSuppressed(to, start)).toBe(false);
    expect(calls).toBe(1);
  });

  it("times out cleanly when an exclusive suppression lock is held without calling start", async () => {
    const to = address();
    const digest = emailAddressHmac(to, key);
    const short = t.open({ lockTimeoutMs: 50 });
    const bounded = new PostgresMailSuppression(short, key);
    let started = false;
    await t.sql.query("begin");
    try {
      await t.sql.query("select pg_advisory_xact_lock(5, hashtext($1))", [digest]);
      await expect(bounded.whileNotSuppressed(to, () => { started = true; })).rejects.toMatchObject({ sqlState: "55P03" });
    } finally {
      await t.sql.query("rollback");
      await short.close(1_000);
    }
    expect(started).toBe(false);
    await t.sql.query("begin");
    try {
      await t.sql.query("set local lock_timeout = 0");
      const { rows: [applied] } = await t.sql.query(
        `select set_config('lock_timeout', coalesce(least(nullif(setting::integer, 0), 4000), 4000)::text, true) as v
         from pg_settings where name = 'lock_timeout'`,
      );
      expect(applied.v).toBe("4s");
    } finally {
      await t.sql.query("rollback");
    }
  });

  it("waits behind an uncommitted webhook and sees its suppression in a fresh snapshot", async () => {
    const to = address();
    let started = false;
    // Hold the event insert after the webhook has locked the address. Observe both actual lock
    // requests before releasing the writer, so the test cannot pass by running sequentially.
    const waiting = (mode: string, granted: boolean) => expect.poll(async () => {
      const result = await t.sql.query(`select exists(select from pg_locks
        where database = (select oid from pg_database where datname = current_database())
          and locktype = 'advisory' and classid = 5 and mode = $1 and granted = $2) as present`, [mode, granted]);
      return result.rows[0].present;
    }, { interval: 10 }).toBe(true);
    await t.sql.query("begin; lock table email_events in share mode");
    const writer = events.record(bounce(to));
    let reader: Promise<boolean>;
    try {
      await waiting("ExclusiveLock", true);
      reader = list.whileNotSuppressed(to, () => { started = true; });
      await waiting("ShareLock", false);
    } finally {
      await t.sql.query("rollback");
    }
    expect((await writer).recorded).toBe(true);
    expect(await reader).toBe(false);
    expect(started).toBe(false);
  });

  it("deduplicates event IDs and addresses, returns the stored identity and only upgrades bounces", async () => {
    const [one, two, other] = [address(), address(), address()];
    const first = bounce(one, two, one);
    expect(await events.record(first)).toEqual({ recorded: true, event: first.event });
    expect(await events.record(first)).toEqual({ recorded: false, event: first.event });
    expect(await events.record({ ...bounce(other), eventId: first.eventId })).toEqual({
      recorded: false, event: { ...first.event, permanent: false },
    });
    expect(await list.whileNotSuppressed(other, () => undefined)).toBe(true);
    await events.record({
      ...bounce(one), event: { type: "complained", providerId: uid("message") },
      suppress: { reason: "complaint", addresses: [one] },
    });
    await events.record(bounce(one));
    for (const [to, reason] of [[one, "complaint"], [two, "hard_bounce"]] as const) {
      const result = await t.sql.query("select reason from email_suppressions where email_hmac_hex = $1", [emailAddressHmac(to, key)]);
      expect(result.rows).toEqual([{ reason }]);
    }
    const soft = { ...bounce(other), event: { ...bounce(other).event, permanent: false }, suppress: null };
    expect((await events.record(soft)).event).toMatchObject({ permanent: false });
    expect((await events.record(soft)).event).toMatchObject({ permanent: false });
    const permNoSuppress = { ...bounce(other), suppress: null };
    expect((await events.record(permNoSuppress)).event).toMatchObject({ permanent: true });
    expect((await events.record(permNoSuppress)).event).toMatchObject({ permanent: true });
  });

  const delivery = async (): Promise<MailEnqueue> => {
    const orderId = await seedOrder(t.sql, { lines: 1 });
    return {
      id: uid("mail"), templateName: "refund_issued", idempotencyKey: uid("key"), orderId,
      orderGeneration: 1, recipientEmail: address(), templateRefs: { order_id: orderId },
    };
  };
  const claim = (id: string, leaseMs = 60_000) => queue.claim({ id, nowMs: Date.now(), leaseMs });

  it("distinguishes duplicate, suppressed, erased recipient and erased buyer without hiding invalid references", async () => {
    const input = await delivery();
    expect(await queue.enqueue(input)).toBe("created");
    expect(await queue.enqueue(input)).toBe("exists");
    expect(await queue.enqueue({ ...input, id: uid("mail") })).toBe("exists");
    await expectRefused(queue.enqueue({ ...await delivery(), templateRefs: { html: "body" } }), "email_outbox_refs_check");
    const privateInput = await delivery();
    let leaked: unknown;
    try {
      await queue.enqueue({ ...privateInput, templateRefs: { html: "body" } });
    } catch (error) {
      leaked = error;
    }
    expect(leaked).toBeInstanceOf(Error);
    const seen = new WeakSet<object>();
    const containsAddress = (value: unknown): boolean => {
      if (typeof value === "string") return value.includes(privateInput.recipientEmail);
      if (!value || typeof value !== "object") return false;
      if (seen.has(value)) return false;
      seen.add(value);
      return Object.getOwnPropertyNames(value).some((name) => containsAddress((value as Record<string, unknown>)[name]));
    };
    expect(containsAddress(leaked)).toBe(false);
    await events.record(bounce(input.recipientEmail));
    expect(await queue.enqueue(input)).toBe("exists");
    expect(await queue.enqueue({ ...await delivery(), recipientEmail: input.recipientEmail })).toBe("suppressed");
    await t.sql.query("insert into erased_email_hashes values ($1)", [emailAddressHmac(input.recipientEmail, key)]);
    expect(await queue.enqueue(input)).toBe("exists");
    const erased = await delivery();
    await t.sql.query("insert into erased_email_hashes values ($1)", [emailAddressHmac(erased.recipientEmail, key)]);
    expect(await queue.enqueue(erased)).toBe("erased");
    const buyer = await delivery();
    const { rows: [customer] } = await t.sql.query("select customer_id from orders where id = $1", [buyer.orderId]);
    await t.sql.query("select rapt_erase_customer($1, $2)", [customer.customer_id, emailAddressHmac(`${customer.customer_id}@example.test`, key)]);
    expect(await queue.enqueue(buyer)).toBe("erased");
    expect(await queue.acknowledgeLate({ id: input.id, providerMessageId: uid("msg"), sentAt: new Date() })).toBe(false);
  });

  it("joins a transaction: a known refusal leaves the rest of it alone, and any other error ends it unchanged", async () => {
    const blocked = await delivery();
    await events.record(bounce(blocked.recipientEmail));
    const fine = await delivery();
    const note = uid("batch");
    const results = await t.database.withTransaction(async (tx) => {
      const before = await queue.enqueue(blocked, tx);
      await tx.execute(sql`insert into erased_email_hashes values (${sha256(note)})`);
      return [before, await queue.enqueue(fine, tx), await queue.enqueue(fine, tx), await queue.enqueue(blocked, tx)];
    });
    expect(results).toEqual(["suppressed", "created", "exists", "suppressed"]);
    const stored = (hash: string) => t.sql.query("select 1 from erased_email_hashes where email_hmac_hex = $1", [hash]).then(({ rowCount }) => rowCount);
    expect(await stored(sha256(note))).toBe(1);

    // The caller cannot go on after an error that it does not know, even if it catches it.
    const wrong = { ...await delivery(), templateRefs: { html: "body" } };
    const other = sha256(uid("batch"));
    await expect(t.database.withTransaction(async (tx) => {
      await tx.execute(sql`insert into erased_email_hashes values (${other})`);
      await expectRefused(queue.enqueue(wrong, tx), "email_outbox_refs_check");
      await tx.execute(sql`select 1`);
    })).rejects.toThrow();
    expect(await stored(other)).toBe(0);
    // In a transaction that has already failed, the reason stays the one Postgres gives for that.
    const failed = await t.database.withTransaction(async (tx) => {
      await tx.execute(sql`select 1 / 0`).catch(() => undefined);
      await queue.enqueue(fine, tx);
    }).then(() => null, (error: unknown) => safeDbError(error).sqlState);
    expect(failed).toBe("25P02");
    // Or the next test that asks for work gets this mail.
    await t.sql.query("update email_outbox set status = 'canceled' where id = $1", [fine.id]);
  });

  it("cancels a suppressed head row, drains >maxSkips suppressed rows, uses DB clock, and validates pending settle", async () => {
    const blocked: string[] = [];
    for (let i = 0; i < 27; i++) {
      const row = await delivery();
      await queue.enqueue(row);
      await t.sql.query("update email_outbox set next_attempt_at = now() - interval '10 minutes' where id = $1", [row.id]);
      await events.record(bounce(row.recipientEmail));
      blocked.push(row.id);
    }
    const eligible = await delivery();
    await queue.enqueue(eligible);
    await t.sql.query("update email_outbox set next_attempt_at = now() - interval '5 minutes' where id = $1", [eligible.id]);
    const skipped: Array<[string, string]> = [];
    const claimed = (await queue.claimNext({
      nowMs: Date.now() - 120_000,
      leaseMs: 60_000,
      onSkipped: (id, constraint) => { skipped.push([id, constraint]); },
    }))!;
    expect(claimed.row.id).toBe(eligible.id);
    expect(skipped).toHaveLength(27);
    expect(skipped.every(([, constraint]) => constraint === "email_outbox_suppressed")).toBe(true);
    const { rows: canceled } = await t.sql.query(
      "select id, status, recipient_email, template_refs from email_outbox where id = any($1::text[])",
      [blocked],
    );
    expect(canceled).toHaveLength(27);
    expect(canceled.every((r) => r.status === "canceled" && r.recipient_email === null && Object.keys(r.template_refs).length === 0)).toBe(true);
    expect(claimed.row.leaseExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 30_000);
    await expect(queue.settle({ id: eligible.id, leaseToken: claimed.row.leaseToken, outcome: "pending" }))
      .rejects.toThrow("nextAttemptAt");
    expect(await queue.settle({ id: eligible.id, leaseToken: claimed.row.leaseToken, outcome: "failed" })).toBe(true);

    const extra = await delivery();
    await queue.enqueue(extra);
    expect(await queue.cancel({ id: extra.id })).toBe(true);
    expect(await queue.cancel({ id: extra.id })).toBe(false);
  });

  const suppressed = async (minutesDue: number) => {
    const row = await delivery();
    await queue.enqueue(row);
    await t.sql.query("update email_outbox set next_attempt_at = now() - $2 * interval '1 minute' where id = $1", [row.id, minutesDue]);
    await events.record(bounce(row.recipientEmail));
    return row.id;
  };

  it("names every mail it skipped when it may cancel and skip no more", async () => {
    const ids = [await suppressed(3), await suppressed(2), await suppressed(1)];
    const skipped: Array<[string, string]> = [];
    try {
      await expectRefused(queue.claimNext({
        nowMs: Date.now(), leaseMs: 60_000, maxCancels: 0, maxSkips: 1, onSkipped: (...skip) => { skipped.push(skip); },
      }), "email_outbox_suppressed");
      expect(skipped).toEqual(ids.slice(0, 2).map((id) => [id, "email_outbox_suppressed"]));
    } finally {
      for (const id of ids) await queue.cancel({ id });
    }
  });

  // Another worker has the mail again between the refused claim and the cancellation.
  it.each([
    ["a new claim, even if that one has expired too", true, "lease_token = gen_random_uuid(), attempts = attempts + 1"],
    ["a renewal of the same lease", true, "lease_expires_at = now() + interval '1 minute'"],
    ["an attempt that was put back", false, "attempts = attempts + 1, next_attempt_at = now() + interval '1 hour'"],
  ])("does not cancel a mail after %s", async (_, leased, change) => {
    const row = await delivery();
    const meanwhile = (set: string) => t.sql.query(
      `begin; set local session_replication_role = replica; update email_outbox set ${set} where id = '${row.id}'; commit`,
    );
    let units = 0;
    const database = new Proxy(t.database, {
      get(target, name) {
        const value: unknown = Reflect.get(target, name, target);
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          if (name === "withTransaction" && ++units === 2) await meanwhile(change);
          return value.apply(target, args);
        };
      },
    });
    const skipped: Array<[string, string]> = [];
    try {
      await queue.enqueue(row);
      if (leased) {
        expect(await claim(row.id)).not.toBeNull();
        await meanwhile("lease_expires_at = now() - interval '1 second'");
      }
      await events.record(bounce(row.recipientEmail));
      expect(await new PostgresMailOutbox(database, key).claimNext({
        nowMs: Date.now(), leaseMs: 60_000, onSkipped: (...skip) => { skipped.push(skip); },
      })).toBeNull();
      expect(skipped).toEqual([[row.id, "email_outbox_suppressed"]]);
      expect(units).toBe(3);
      const { rows: [now] } = await t.sql.query("select status, recipient_email from email_outbox where id = $1", [row.id]);
      expect(now).toEqual({ status: leased ? "sending" : "pending", recipient_email: row.recipientEmail });
    } finally {
      await meanwhile("status = 'canceled', lease_token = null, lease_expires_at = null, recipient_email = null, recipient_email_hmac = null, template_refs = '{}'");
    }
  });

  it("returns exists on idempotent redelivery after a payment hold", async () => {
    const input = await delivery();
    const { charge } = await pay(t.sql, input.orderId);
    const { rows: [item] } = await t.sql.query("select id, edition_id from order_items where order_id = $1", [input.orderId]);
    const [batch, keyId, copy] = [uid("batch"), uid("key"), uid("copy")];
    await insert(t.sql, "edition_pointers", {
      edition_id: item.edition_id, design_id: uid("design"), bundle_sha256: sha256(item.edition_id),
      bundle_url: "https://cdn.example.test/art", min_shell_version: "1",
    });
    await insert(t.sql, "card_batches", { id: batch, edition_id: item.edition_id, key_id: keyId, quantity: 1 });
    await insert(t.sql, "card_entitlements", {
      order_id: input.orderId, order_generation: 1, order_item_id: item.id, copy_id: copy,
      edition_id: item.edition_id, batch_id: batch, key_id: keyId, secret_hmac_hex: sha256(copy),
    });
    const confirmation = { ...input, templateName: "order_confirmation" as const };
    expect(await queue.enqueue(confirmation)).toBe("created");
    await insert(t.sql, "payment_restrictions", { stripe_charge_id: charge, hold: "refund" });
    expect(await queue.enqueue(confirmation)).toBe("exists");
  });

  it("clears uncertainty on a known refusal and erases the address on successful settlement", async () => {
    const input = await delivery();
    const { id } = input;
    await queue.enqueue(input);
    const first = (await claim(id))!;
    expect(await queue.settle({
      id, leaseToken: first.row.leaseToken, outcome: "pending", uncertainSinceAt: null,
      nextAttemptAt: new Date(), lastErrorCode: "rate_limited",
    })).toBe(true);
    const second = (await claim(id))!;
    expect(second.previousUncertainSinceAt).toBeNull();
    const sent = { id, leaseToken: second.row.leaseToken, outcome: "sent", providerMessageId: uid("message") } as const;
    expect(await queue.settle(sent)).toBe(true);
    expect(await queue.settle(sent)).toBe(false);
    const result = await t.sql.query(`select status, recipient_email, recipient_email_hmac, lease_token, uncertain_since_at,
      provider_message_id, sent_at from email_outbox where id = $1`, [id]);
    expect(result.rows[0]).toEqual({
      status: "sent", recipient_email: null, recipient_email_hmac: null, lease_token: null,
      uncertain_since_at: null, provider_message_id: sent.providerMessageId, sent_at: expect.any(Date),
    });
  });

  it("skips locked rows, preserves the first uncertainty on reclaim and fences the old settlement", async () => {
    const input = await delivery();
    const { id } = input;
    await queue.enqueue(input);
    await t.sql.query("begin");
    try {
      await t.sql.query("select id from email_outbox where id = $1 for update", [id]);
      expect(await claim(id)).toBeNull();
    } finally {
      await t.sql.query("rollback");
    }
    const first = (await claim(id, 200))!;
    expect(first.previousUncertainSinceAt).toBeNull();
    expect(first.row.uncertainSinceAt).toBeInstanceOf(Date);
    expect(first.row.recipientEmailHmac).toBe(emailAddressHmac(input.recipientEmail, key));
    expect(await claim(id)).toBeNull();
    await t.sql.query("select pg_sleep(0.21)");
    const next = (await queue.claimNext({ nowMs: Date.now(), leaseMs: 60_000 }))!;
    expect(next.row.id).toBe(id);
    expect(next.row.attempts).toBe(2);
    expect(next.row.leaseToken).not.toBe(first.row.leaseToken);
    expect(next.previousUncertainSinceAt).toEqual(first.row.uncertainSinceAt);
    expect(next.row.uncertainSinceAt).toEqual(first.row.uncertainSinceAt);
    expect(await queue.settle({ id, leaseToken: first.row.leaseToken, outcome: "failed" })).toBe(false);
    const retryAt = new Date(Date.now() + 60_000);
    expect(await queue.settle({
      id, leaseToken: next.row.leaseToken, outcome: "pending", lastErrorCode: "network_error",
      nextAttemptAt: retryAt, uncertainSinceAt: next.previousUncertainSinceAt,
    })).toBe(true);
    expect(await claim(id)).toBeNull();
    await t.sql.query("update email_outbox set status = 'canceled' where id = $1", [id]);
  });

  it("cancels a refused retry after a payment hold and accepts one late acknowledgement", async () => {
    const input = await delivery();
    const { orderId, id } = input;
    const { charge } = await pay(t.sql, orderId);
    const { rows: [item] } = await t.sql.query("select id, edition_id from order_items where order_id = $1", [orderId]);
    const edition_id = item.edition_id;
    const [batch, keyId, copy] = [uid("batch"), uid("key"), uid("copy")];
    await insert(t.sql, "edition_pointers", {
      edition_id, design_id: uid("design"), bundle_sha256: sha256(edition_id),
      bundle_url: "https://cdn.example.test/art", min_shell_version: "1",
    });
    await insert(t.sql, "card_batches", { id: batch, edition_id, key_id: keyId, quantity: 1 });
    await insert(t.sql, "card_entitlements", {
      order_id: orderId, order_generation: 1, order_item_id: item.id, copy_id: copy,
      edition_id, batch_id: batch, key_id: keyId, secret_hmac_hex: sha256(copy),
    });
    await queue.enqueue({ ...input, templateName: "order_confirmation" });
    const { row } = (await claim(id))!;
    await insert(t.sql, "payment_restrictions", { stripe_charge_id: charge, hold: "refund" });
    expect(await queue.settle({ id, leaseToken: row.leaseToken, outcome: "pending", nextAttemptAt: new Date() })).toBe("canceled");
    const read = () => t.sql.query(`select status, recipient_email, recipient_email_hmac, lease_token, template_refs
      from email_outbox where id = $1`, [id]);
    expect((await read()).rows[0]).toEqual({
      status: "canceled", recipient_email: null, recipient_email_hmac: null, lease_token: null, template_refs: {},
    });
    const ack = { id, providerMessageId: uid("message"), sentAt: new Date() };
    expect(await queue.acknowledgeLate(ack)).toBe(true);
    expect(await queue.acknowledgeLate(ack)).toBe(false);
    expect((await read()).rows[0].status).toBe("sent");
  });
});
