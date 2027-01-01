import pg from "pg";
import { beforeEach, expect, it, vi } from "vitest";
import { emailAddressHmac, PostgresMailOutbox, PostgresMailSuppression } from "../../src/db/mail-store.js";
import { createWorkerJobs } from "../../src/worker/jobs.js";
import { mailJob, staleMailJob } from "../../src/worker/mail.js";
import { JobFailure } from "../../src/worker/runner.js";
import { seedPrintable, startDeletion, uid } from "../db/fixtures.js";
import { describeWithDatabase } from "../db/support.js";

const QUIET = new AbortController().signal;
const KEY = Buffer.alloc(32, 1);
const WORK = { apiKey: "re_test", replyTo: "help@example.test" };
const DAY = 86_400_000;

interface Request { to: string[]; from: string; reply_to: string; subject: string; text: string; html: string; key: string }

describeWithDatabase("outgoing mail", (t) => {
  let requests: Request[];
  let answer: (request: Request) => Response | Promise<Response>;
  const sent = () => Response.json({ id: uid("message").replaceAll("_", "-") });
  const q = async (text: string, ...values: unknown[]) => (await t.sql.query(text, values)).rows;
  beforeEach(async () => {
    requests = [];
    answer = sent;
    // What an earlier test left behind is not this one's work.
    await force("update email_outbox set status = 'canceled', template_refs = '{}', recipient_email = null, recipient_email_hmac = null, lease_token = null, lease_expires_at = null where status in ('pending', 'sending')");
  });

  const open = (forMs = 60_000, changes: Partial<Parameters<typeof mailJob>[3]> = {}) => mailJob(t.database, KEY, WORK, {
    forMs, sleep: async () => undefined, rateLimiter: { take: () => 0 },
    fetch: async (_url, init) => {
      const request = { ...JSON.parse(String(init?.body)), key: new Headers(init?.headers).get("idempotency-key") } as Request;
      requests.push(request);
      return answer(request);
    },
    ...changes,
  });
  const run = (job = open(), signal = QUIET) => job.run(signal);
  const failure = async (running: Promise<unknown>) => {
    const error = await running.then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(JobFailure);
    return (error as JobFailure).facts;
  };
  const rowOf = async (id: string) => (await q("select * from email_outbox where id = $1", id))[0];
  const dueAgain = (id: string) => q("update email_outbox set next_attempt_at = clock_timestamp() where id = $1", id);
  /** As an owner: the application cannot set these. */
  const force = async (text: string, ...values: unknown[]) => {
    await q("set session_replication_role = replica");
    try {
      await q(text, ...values);
    } finally {
      await q("set session_replication_role = origin");
    }
  };

  async function queued({ active = true } = {}) {
    const { job: { orderId }, hold } = await seedPrintable(t.sql);
    if (active) await q("update card_entitlements set status = 'active' where order_id = $1", orderId);
    const [{ customer_id: customerId, email }] = await q("select customer_id, email from orders join customers on customers.id = customer_id where orders.id = $1", orderId);
    const id = uid("mail");
    const result = await new PostgresMailOutbox(t.database, KEY).enqueue({
      id, templateName: "order_confirmation", idempotencyKey: `order_confirmation/${orderId}`, orderId, orderGeneration: 1,
      customerId, recipientEmail: email, templateRefs: { order_id: orderId },
    });
    expect(result).toBe("created");
    return { id, orderId, customerId, email, hold };
  }

  it("writes the confirmation from the order, sends it once and forgets the address", async () => {
    const { id, orderId, email, customerId } = await queued();
    await q("update customers set name = 'Ann Example' where id = $1", customerId);
    expect(await run()).toEqual({ sent: 1 });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      to: [email], from: "Rapt Cards <orders@send.raptcards.com>", reply_to: WORK.replyTo, key: `order_confirmation/${orderId}`,
    });
    for (const part of ["Ann Example", "Jamie Example", "1 Test St", "Testville", "$9.00", orderId]) expect(requests[0]!.text).toContain(part);
    expect(await rowOf(id)).toMatchObject({ status: "sent", recipient_email: null, attempts: 1 });
    expect(await run()).toBeNull();
    expect(requests).toHaveLength(1);
  });

  it("leaves out a name and an address that the templates refuse", async () => {
    const { customerId } = await queued();
    await q("update customers set name = 'win at www.evil.example' where id = $1", customerId);
    expect(await run()).toEqual({ sent: 1 });
    expect(requests[0]!.text).not.toMatch(/evil|Test St/);
    expect(requests[0]!.text).toContain("$9.00");
  });

  it("passes over more mail on hold than the store does by default, and leaves it alone for a while", async () => {
    const held = [];
    for (let n = 0; n < 27; n++) {
      const mail = await queued();
      await mail.hold();
      held.push(mail.id);
    }
    const good = await queued();
    const job = open();
    const facts = await run(job);
    expect(facts).toMatchObject({ sent: 1, heldCount: 27 });
    expect((facts!["held"] as { mailId: string }[]).map(({ mailId }) => mailId).sort()).toEqual([...held].sort());
    expect((await rowOf(good.id)).status).toBe("sent");
    expect((await rowOf(held[0]!)).status).toBe("pending");
    expect(await run(job)).toBeNull();
  });

  it("does not send to a buyer or for an order that was erased after the claim", async () => {
    for (const erase of ["customer", "order"] as const) {
      const { id, orderId, email, customerId } = await queued();
      const job = open(60_000, {
        // No slot at first, so the mailer waits with the claim in hand. That is when the erasure comes.
        rateLimiter: { take: (() => { let asked = 0; return () => (asked++ === 0 ? 5 : 0); })() },
        sleep: async () => {
          if (erase === "order") await startDeletion(t.sql, orderId);
          else await q("select rapt_erase_customer($1, $2)", customerId, emailAddressHmac(email, KEY));
        },
      });
      expect(await run(job)).toEqual({ canceled: [{ mailId: id, reason: "erased_or_ineligible" }], canceledCount: 1 });
      expect(await rowOf(id)).toMatchObject({ status: "canceled", recipient_email: null });
      expect(requests).toEqual([]);
    }
  });

  it("notes that a mail went out although the order was erased meanwhile", async () => {
    const { id, orderId } = await queued();
    answer = async () => {
      await startDeletion(t.sql, orderId);
      return sent();
    };
    expect(await run()).toEqual({ sent: 1 });
    expect(await rowOf(id)).toMatchObject({ status: "sent", recipient_email: null });
  });

  it("stops at an outage, goes on with the next mail in the next run and repeats under the same key", async () => {
    const [first, second] = [await queued(), await queued()];
    answer = () => Response.json({ name: "missing_api_key" }, { status: 401 });
    expect(await failure(run())).toEqual({
      failure: "mail_not_sent", notSentCount: 1, notSent: [{ mailId: first.id, template: "order_confirmation", orderId: first.orderId, failure: "missing_api_key", httpStatus: 401 }],
    });
    expect(await rowOf(first.id)).toMatchObject({ status: "pending", last_error_code: "missing_api_key", uncertain_since_at: null });
    answer = sent;
    expect(await run()).toEqual({ sent: 1 });
    expect((await rowOf(second.id)).status).toBe("sent");
    await dueAgain(first.id);
    expect(await run()).toEqual({ sent: 1 });
    expect(requests.map(({ key }) => key)).toEqual([first, second, first].map(({ orderId }) => `order_confirmation/${orderId}`));
  });

  it("gives up on a mail that the provider refuses for good, and sends the next", async () => {
    const [bad, good] = [await queued(), await queued()];
    answer = ({ to }) => (to[0] === bad.email ? Response.json({ name: "validation_error" }, { status: 422 }) : sent());
    expect(await failure(run())).toMatchObject({ sent: 1, notSent: [{ mailId: bad.id, failure: "validation_error", final: true }] });
    expect([(await rowOf(bad.id)).status, (await rowOf(good.id)).status]).toEqual(["failed", "sent"]);
    expect((await rowOf(bad.id)).uncertain_since_at).toBeNull();
  });

  it("is not well again after an outage because nothing else is due", async () => {
    const { id } = await queued();
    answer = () => Response.json({ name: "missing_api_key" }, { status: 401 });
    const job = open();
    await failure(run(job));
    expect(await failure(run(job))).toEqual({ failure: "mail_outage", outage: { failure: "missing_api_key", httpStatus: 401 } });
    answer = sent;
    await queued();
    expect(await run(job)).toEqual({ sent: 1 });
    expect(await run(job)).toBeNull();
    // Or once the mail that waits is done with.
    answer = () => Response.json({ name: "missing_api_key" }, { status: 401 });
    await dueAgain(id);
    await failure(run(job));
    await new PostgresMailOutbox(t.database, KEY).cancel({ id });
    expect(await run(job)).toBeNull();
  });

  it("remembers every mail that waits for the outage, but not one that is on hold by now", async () => {
    const [first, second] = [await queued(), await queued()];
    answer = () => Response.json({ name: "missing_api_key" }, { status: 401 });
    const job = open();
    await failure(run(job));
    await failure(run(job));
    await new PostgresMailOutbox(t.database, KEY).cancel({ id: second.id });
    expect(await failure(run(job))).toMatchObject({ failure: "mail_outage" });
    await first.hold();
    expect(await failure(run(job))).toMatchObject({ failure: "mail_outage" });
    await force("update email_outbox set next_attempt_at = clock_timestamp() where id = $1", first.id);
    expect(await run(job)).toMatchObject({ held: [{ mailId: first.id }] });
    expect(await run(job)).toBeNull();
    // The same when that run ends at another mail that has to wait.
    const [third, fourth] = [await queued(), await queued()];
    const again = open();
    await failure(run(again));
    await third.hold();
    await force("update email_outbox set next_attempt_at = clock_timestamp() - interval '1 hour' where id = $1", third.id);
    expect(await failure(run(again))).toMatchObject({ failure: "mail_not_sent", held: [{ mailId: third.id }], notSent: [{ mailId: fourth.id }] });
    await new PostgresMailOutbox(t.database, KEY).cancel({ id: fourth.id });
    expect(await run(again)).toBeNull();
  });

  /** While the mailer waits for a slot with the claim in hand. */
  const meanwhile = (then: () => Promise<unknown>) => {
    let asked = 0;
    return open(60_000, { rateLimiter: { take: () => (asked++ === 0 ? 5 : 0) }, sleep: async () => void (await then()) });
  };

  it("does not send to an address that the buyer no longer has", async () => {
    const { id, email, customerId } = await queued();
    const other = await queued();
    await new PostgresMailOutbox(t.database, KEY).cancel(other);
    const job = meanwhile(async () => {
      await q("update customers set email = $2 where id = $1", customerId, `${uid("new")}@example.test`);
      await q("update customers set email = $2 where id = $1", other.customerId, email);
    });
    expect(await run(job)).toMatchObject({ canceledCount: 1 });
    expect(await rowOf(id)).toMatchObject({ status: "canceled", recipient_email: null });
    expect(requests).toEqual([]);
  });

  it("does not send after a refund that began meanwhile", async () => {
    const { id, hold } = await queued();
    expect(await run(meanwhile(hold))).toMatchObject({ canceledCount: 1 });
    // No request began, so it cannot have reached the buyer.
    expect(await rowOf(id)).toMatchObject({ status: "canceled", uncertain_since_at: null });
    expect(requests).toEqual([]);
  });

  it("still knows that an earlier attempt may have arrived when the next one is canceled", async () => {
    const { id, hold } = await queued();
    await force("update email_outbox set uncertain_since_at = clock_timestamp() - interval '1 hour', attempts = 1 where id = $1", id);
    const { uncertain_since_at } = await rowOf(id);
    expect(await run(meanwhile(hold))).toMatchObject({ canceledCount: 1 });
    expect(await rowOf(id)).toMatchObject({ status: "canceled", uncertain_since_at });
    expect(requests).toEqual([]);
  });

  it.each([[500, true], [429, false]])("knows whether its own request with the answer %i may have arrived when its next one is canceled", async (status, uncertain) => {
    const { id, hold } = await queued();
    answer = () => new Response("{}", { status });
    expect(await run(open(60_000, { sleep: async () => void (await hold()) }))).toMatchObject({ canceledCount: 1 });
    expect(requests).toHaveLength(1);
    const row = await rowOf(id);
    expect(row.status).toBe("canceled");
    expect(row.uncertain_since_at !== null).toBe(uncertain);
  });

  it.each([[500, true], [429, false]])("knows it too when the answer %i comes after the refund began", async (status, uncertain) => {
    const { id, hold } = await queued();
    answer = async () => {
      await hold();
      return new Response("{}", { status, headers: { "retry-after": "3600" } });
    };
    await run().catch(() => undefined);
    expect(requests).toHaveLength(1);
    const row = await rowOf(id);
    expect(row.status).toBe("canceled");
    expect(row.uncertain_since_at !== null).toBe(uncertain);
  });

  it("puts a mail back whose claim ran out, and does not take its address for a suppressed one", async () => {
    const { id, email } = await queued();
    const job = meanwhile(() => force("update email_outbox set lease_expires_at = clock_timestamp() - interval '1 second' where id = $1", id));
    expect(await failure(run(job))).toMatchObject({ notSent: [{ mailId: id, failure: "suppression_unavailable" }] });
    expect(await rowOf(id)).toMatchObject({ status: "pending", recipient_email: email, uncertain_since_at: null });
    expect(requests).toEqual([]);
  });

  it("refuses a second confirmation under another key", async () => {
    const { id, orderId } = await queued();
    await force("update email_outbox set idempotency_key = $2 where id = $1", id, `again/${orderId}`);
    expect(await failure(run())).toMatchObject({ notSent: [{ mailId: id, failure: "wrong_key" }] });
    expect(await rowOf(id)).toMatchObject({ status: "failed", last_error_code: "wrong_key", uncertain_since_at: null });
    expect(requests).toEqual([]);
  });

  it("goes by the database's clock when the worker's is wrong", async () => {
    for (const aheadMs of [5 * 60_000, -90 * 60_000]) {
      const { id } = await queued();
      answer = () => Promise.reject(new Error("no answer"));
      const real = Date.now;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + aheadMs);
      try {
        await failure(run());
        const row = await rowOf(id);
        expect(row).toMatchObject({ status: "pending", last_error_code: "network_error" });
        expect(Math.abs(row.uncertain_since_at.getTime() - real())).toBeLessThan(10_000);
        expect(Math.abs(row.next_attempt_at.getTime() - real())).toBeLessThan(2 * 60_000);
        // The provider has forgotten the key by then.
        await force("update email_outbox set next_attempt_at = now() - interval '2 hours', uncertain_since_at = now() - interval '24 hours 10 minutes' where id = $1", id);
        const before = (await rowOf(id)).uncertain_since_at;
        const asked = requests.length;
        expect(await failure(run())).toMatchObject({ notSent: [{ mailId: id, failure: "outcome_unknown", final: true }] });
        expect(requests).toHaveLength(asked);
        expect((await rowOf(id)).uncertain_since_at).toEqual(before);
      } finally {
        clock.mockRestore();
      }
    }
  });

  it("names a mail that another worker took over while it was being sent", async () => {
    const { id } = await queued();
    answer = async () => {
      await force("update email_outbox set lease_token = gen_random_uuid() where id = $1", id);
      return sent();
    };
    expect(await run()).toMatchObject({ leaseLost: [{ mailId: id, stored: "in_progress", httpStatus: 200 }] });
  });

  const second = async (work: (client: pg.Client) => Promise<void>) => {
    const client = new pg.Client(t.connection());
    await client.connect();
    try {
      await work(client);
    } finally {
      await client.end();
    }
  };

  it("sends the next mail while the buyer of the oldest is locked", async () => {
    const [stuck, good] = [await queued(), await queued()];
    await second(async (client) => {
      await client.query("begin");
      await client.query("select 1 from customers where id = $1 for update", [stuck.customerId]);
      expect(await run()).toMatchObject({ sent: 1, held: [{ mailId: stuck.id, reason: "busy" }] });
      await client.query("rollback");
    });
    expect((await rowOf(good.id)).status).toBe("sent");
    expect(await run()).toEqual({ sent: 1 });
  });

  it("goes on with the next mail when the buyer stays locked after the claim", async () => {
    const [stuck, good] = [await queued(), await queued()];
    await second(async (client) => {
      const job = meanwhile(async () => {
        await client.query("begin");
        await client.query("select 1 from customers where id = $1 for update", [stuck.customerId]);
      });
      expect(await run(job)).toEqual({
        sent: 1, notStoredCount: 1, notStored: [{ mailId: stuck.id, template: "order_confirmation", orderId: stuck.orderId }],
      });
      await client.query("rollback");
    });
    expect([(await rowOf(stuck.id)).status, (await rowOf(good.id)).status]).toEqual(["sending", "sent"]);
    await force("update email_outbox set lease_expires_at = clock_timestamp() where id = $1", stuck.id);
    expect(await run()).toEqual({ sent: 1 });
    expect(requests.map(({ key }) => key)).toEqual([good, stuck].map(({ orderId }) => `order_confirmation/${orderId}`));
  });

  it("starts a request only for a live claim, and waits for a change to it that is under way", async () => {
    const outbox = new PostgresMailOutbox(t.database, KEY);
    const list = new PostgresMailSuppression(t.database, KEY);
    const { id, email } = await queued();
    const { leaseToken } = (await outbox.claim({ id, nowMs: Date.now(), leaseMs: 60_000 }))!.row;
    const start = vi.fn(() => undefined);
    await expect(list.whileClaimed({ id, leaseToken: uid("other") }, email, start)).rejects.toThrow("claim is over");
    expect(await list.whileClaimed({ id, leaseToken }, email, start)).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
    await second(async (client) => {
      await client.query("begin");
      await client.query("update email_outbox set status = 'canceled' where id = $1", [id]);
      const answered = vi.fn();
      const asked = list.whileClaimed({ id, leaseToken }, email, start).then(answered, answered);
      await vi.waitFor(async () => {
        const [{ n }] = await q("select count(*)::int as n from pg_locks where not granted");
        expect(n).toBeGreaterThan(0);
      });
      expect(answered).not.toHaveBeenCalled();
      await client.query("commit");
      await asked;
      expect(answered.mock.calls[0]![0]).toMatchObject({ message: "The mail claim is over" });
    });
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("starts no request while the locks of an erasure are held", async () => {
    const outbox = new PostgresMailOutbox(t.database, KEY);
    const { id, email, customerId } = await queued();
    const { leaseToken } = (await outbox.claim({ id, nowMs: Date.now(), leaseMs: 60_000 }))!.row;
    const start = vi.fn(() => undefined);
    const ask = () => new PostgresMailSuppression(t.database, KEY).whileClaimed({ id, leaseToken }, email, start);
    for (const [lock, value] of [
      ["select 1 from customers where id = $1 for update", customerId],
      ["select pg_advisory_xact_lock(6, hashtext($1))", emailAddressHmac(email, KEY)],
    ] as const) {
      await second(async (client) => {
        await client.query("begin");
        await client.query(lock, [value]);
        await expect(ask()).rejects.toMatchObject({ sqlState: "40001" });
      });
    }
    expect(start).not.toHaveBeenCalled();
    expect((await rowOf(id)).status).toBe("sending");
    expect(await ask()).toBe(true);
  });

  it("keeps a mail that it cannot write, keeps what it knew about it, and sends the next", async () => {
    const [odd, good] = [await queued(), await queued()];
    await force("update email_outbox set template_name = 'card_delivered', uncertain_since_at = clock_timestamp() - interval '1 hour', attempts = 1 where id = $1", odd.id);
    const before = await rowOf(odd.id);
    expect(await failure(run())).toMatchObject({ sent: 1, notSent: [{ mailId: odd.id, failure: "no_template" }] });
    const after = await rowOf(odd.id);
    expect(after).toMatchObject({ status: "pending", last_error_code: "no_template", uncertain_since_at: before.uncertain_since_at });
    expect(after.next_attempt_at.getTime()).toBeGreaterThan(Date.now() + 50 * 60_000);
    expect((await rowOf(good.id)).status).toBe("sent");
  });

  it("stops between two mails when the worker stops or its time is over", async () => {
    await queued();
    await queued();
    const stop = new AbortController();
    answer = () => {
      stop.abort();
      return sent();
    };
    expect(await run(open(), stop.signal)).toEqual({ sent: 1 });
    expect(await run(open(0))).toBeNull();
    expect(requests).toHaveLength(1);
  });

  it("cancels old mail, also on hold, but not what is being sent or still young", async () => {
    const [old, held, sending, young] = [await queued(), await queued(), await queued(), await queued()];
    await held.hold();
    const outbox = new PostgresMailOutbox(t.database, KEY);
    expect((await outbox.claim({ id: sending.id, nowMs: Date.now(), leaseMs: 60_000 }))?.row.id).toBe(sending.id);
    await force("update email_outbox set created_at = created_at - interval '9 days' where id = any($1)", [old.id, held.id, sending.id]);
    await force("update email_outbox set created_at = created_at - interval '7 days' where id = $1", young.id);
    const facts = await staleMailJob(t.database, KEY, 60_000).run(QUIET);
    expect(facts).toMatchObject({ expiredCount: 2 });
    expect((facts!["expired"] as { mailId: string }[]).map(({ mailId }) => mailId).sort()).toEqual([old.id, held.id].sort());
    expect(await rowOf(held.id)).toMatchObject({ status: "canceled", recipient_email: null });
    expect([(await rowOf(sending.id)).status, (await rowOf(young.id)).status]).toEqual(["sending", "pending"]);
    expect(await staleMailJob(t.database, KEY, 60_000).run(QUIET)).toBeNull();
  });

  it("cancels old mail in batches until none is left", async () => {
    const { id } = await queued();
    await force(`insert into email_outbox select (jsonb_populate_record(o, jsonb_build_object('id', o.id || n, 'idempotency_key', o.id || n))).*
      from email_outbox o, generate_series(1, 500) n where o.id = $1`, id);
    await force("update email_outbox set created_at = created_at - interval '9 days' where id like $1 || '%'", id);
    expect(await staleMailJob(t.database, KEY, 60_000).run(QUIET)).toMatchObject({ expiredCount: 501 });
  });

  it("says where a mail stands", async () => {
    const outbox = new PostgresMailOutbox(t.database, KEY);
    const { id, orderId } = await queued();
    const state = () => outbox.stateOf(`order_confirmation/${orderId}`, Date.now());
    expect(await outbox.stateOf("order_confirmation/none", DAY)).toBeNull();
    expect(await state()).toMatchObject({ state: "pending", code: null, leased: false });
    const claim = await outbox.claim({ id, nowMs: Date.now(), leaseMs: 60_000 });
    expect(await state()).toMatchObject({ state: "pending", leased: true });
    await outbox.settle({ id, leaseToken: claim!.row.leaseToken, outcome: "sent", providerMessageId: "message-1" });
    expect(await state()).toEqual({ state: "sent", providerId: "message-1" });
    const other = await queued();
    await outbox.cancel(other);
    expect(await outbox.stateOf(`order_confirmation/${other.orderId}`, Date.now())).toEqual({ state: "failed", code: "canceled" });
  });
});

it("has the mail job only with its settings", () => {
  const names = (mail?: typeof WORK) => createWorkerJobs({
    ...(mail && { mail }), database: {}, restricting: {}, config: { emailHmacKey: KEY, callTimeoutMs: 100, livemode: false, sessionIdleMinutes: 30 },
  } as unknown as Parameters<typeof createWorkerJobs>[0]).map(({ name }) => name);
  expect(names()).not.toContain("mail-send");
  expect(names()).toEqual(expect.arrayContaining(["mail-expire", "orders-abandoned"]));
  expect(names(WORK)).toContain("mail-send");
});
