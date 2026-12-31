import { sql } from "drizzle-orm";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import type { PlaneCDatabase } from "../../src/db/client.js";
import { PostgresWebhookInbox } from "../../src/db/stripe-inbox.js";
import {
  FAILURE_CODES,
  HANDLED_EVENT_TYPES,
  restrictionOf,
  toInboxEvent,
  type ClaimedEvent,
  type InboxEvent,
  type InboxLane,
} from "../../src/stripe/index.js";
import { REVIEW_REASONS } from "../../src/stripe/commands.js";
import { OrderIdSchema } from "../../src/stripe/events.js";
import { insert, paymentRow, type Row, seedCustomer, seedOrder, uid } from "./fixtures.js";
import { openAsApp } from "./stripe-store.js";
import { describeWithDatabase, expectRefused, twoConnections } from "./support.js";

const MINUTE = 60_000;
const LAST_SECOND = 253_402_300_799;
const huge = Number.MAX_SAFE_INTEGER;
const long = (prefix: string) => prefix.padEnd(255, "x");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What Stripe sends, as far as we read it. */
const sent = (type: string, object: Row, envelope: Row = {}) =>
  toInboxEvent({ id: uid("evt"), type, created: 1_800_000_000, livemode: false, data: { object }, ...envelope });
const refunded = (envelope: Row = {}, object: Row = {}) =>
  sent("refund.updated", {
    object: "refund", id: uid("re"), amount: 900, currency: "usd", status: "succeeded", payment_intent: uid("pi"), charge: uid("ch"), ...object,
  }, envelope);
const nameless = () => refunded({}, { payment_intent: null, charge: null });
const paid = (envelope: Row = {}, object: Row = {}) =>
  sent("checkout.session.completed", {
    object: "checkout.session", id: uid("cs"), mode: "payment", status: "complete", payment_status: "paid", payment_intent: uid("pi"),
    amount_total: 900, currency: "usd", metadata: { order_id: uid("ord") }, ...object,
  }, envelope);
const restriction = (event: InboxEvent) => (event.handled ? restrictionOf(event) : null);

describeWithDatabase("the Stripe inbox", (t) => {
  const q = (text: string, values: unknown[] = []) => t.sql.query(text, values);
  const refuse = (rule: string, text: string, values: unknown[] = []) => expectRefused(q(text, values), rule);
  const stored = async (event: InboxEvent): Promise<Row | undefined> => (await q("select * from stripe_events where event_id = $1", [event.eventId])).rows[0];
  const held = async (event: InboxEvent) =>
    (await q("select (select count(*)::int from pending_restrictions where event_id = $1) as pending, (select count(*)::int from payment_restrictions where event_id = $1) as permanent", [event.eventId])).rows[0];
  const withdraw = async (event: InboxEvent) => {
    const { eventId, paymentIntentId, chargeId, hold } = restriction(event)!;
    await insert(t.sql, "payment_restrictions", { event_id: eventId, stripe_payment_intent_id: paymentIntentId, stripe_charge_id: chargeId, hold });
  };
  /** Runs `work` in a transaction of the owner that is always rolled back. */
  const trial = async (work: () => Promise<unknown>, rules: "on" | "off" = "on") => {
    await q("begin");
    try {
      // Without the triggers, for a row that they would refuse before the check in question.
      if (rules === "off") await q("set local session_replication_role = replica");
      await work();
    } finally {
      await q("rollback");
    }
  };
  const withInbox = async <T>(work: (inbox: PostgresWebhookInbox, database: PlaneCDatabase) => Promise<T>, options: Parameters<typeof openAsApp>[1] = {}): Promise<T> => {
    const database = openAsApp(t, options);
    try {
      return await work(new PostgresWebhookInbox(database), database);
    } finally {
      await database.close(1_000);
    }
  };
  const store = (inbox: PostgresWebhookInbox, event: InboxEvent) => inbox.insertIfNew(event, restriction(event));
  /** Claims this event and no other one: the rest of the lane is put off first. */
  const claimed = async (inbox: PostgresWebhookInbox, event: InboxEvent, lane: InboxLane, leaseMs = MINUTE): Promise<ClaimedEvent> => {
    await q("update stripe_events set due_at = clock_timestamp() + interval '1 day' where event_id <> $1 and status in ('waiting', 'leased')", [event.eventId]);
    const [mine, ...others] = await inbox.claim({ lane, limit: 5, leaseMs });
    expect([mine?.event.eventId, others]).toEqual([event.eventId, []]);
    return mine!;
  };
  const timedOut = { sqlState: "55P03" };
  /** One connection holds a lock while `work` runs on another one. */
  const whileLocked = (lock: string, values: unknown[], work: () => Promise<void>) =>
    twoConnections(t, async (holder) => {
      // As the owner: the application has no right to lock a whole table.
      await holder.query("reset role");
      await holder.query(lock, values);
      await work();
    });
  const rowOf = "select from stripe_events where event_id = $1 for update";

  describe("the table", () => {
    const row = (overrides: Row = {}): Row => ({
      event_id: uid("evt"), type: "checkout.session.completed", occurred_at: "2026-01-01T00:00:00Z", livemode: false, api_version: "pinned",
      facts: { kind: "checkout_session", paymentIntentId: "pi_1" }, stripe_payment_intent_id: "pi_1", start_lane: "standard", lane: "standard", status: "waiting", ...overrides,
    });
    const ignored = { facts: null, stripe_payment_intent_id: null, start_lane: null, lane: null, status: "ignored" };

    it("takes no row whose parts do not belong together", async () => {
      const wrong: Array<[rule: string, overrides: Row]> = [
        ["event_check", { event_id: "evt-1" }], ["event_check", { event_id: "" }], ["event_check", { event_id: `${long("evt_")}x` }],
        ["event_check", { event_id: "pi_1" }], ["event_check", { event_id: "evt_" }],
        ["type_check", { type: "Refund" }], ["type_check", { type: "" }], ["type_check", { type: "a".repeat(121) }],
        ["times_check", { occurred_at: "1969-12-31T23:59:59Z" }], ["times_check", { occurred_at: "1970-01-01T00:00:00Z" }],
        ["times_check", { occurred_at: "2026-01-01T00:00:00.500Z" }], ["times_check", { occurred_at: "10000-01-01 00:00:00+00" }],
        ["times_check", { occurred_at: "infinity" }], ["times_check", { due_at: "infinity" }], ["times_check", { due_at: "-infinity" }],
        ["version_check", { api_version: "2026-01-01" }],
        ["handled_check", { facts: null, stripe_payment_intent_id: null }], ["handled_check", { status: "ignored" }],
        ["handled_check", { ...ignored, start_lane: "standard" }], ["handled_check", { ...ignored, facts: {} }],
        ["facts_check", { facts: "[]", stripe_payment_intent_id: null }], ["facts_check", { stripe_payment_intent_id: null }],
        ["facts_check", { stripe_payment_intent_id: "pi_2" }], ["facts_check", { stripe_charge_id: "ch_1" }],
        ["facts_check", { facts: { paymentIntentId: "pi-1" }, stripe_payment_intent_id: "pi-1" }],
        ["facts_check", { facts: { chargeId: "ch-1" }, stripe_payment_intent_id: null, stripe_charge_id: "ch-1" }],
        ["facts_check", { facts: { paymentIntentId: 123 }, stripe_payment_intent_id: "123" }],
        ["facts_check", { facts: { chargeId: true }, stripe_payment_intent_id: null, stripe_charge_id: "true" }],
        ["lane_check", { start_lane: "accounting", lane: "accounting" }], ["status_check", { status: "done", attempt: 1 }],
        ["kind_lane_check", { facts: { kind: "refund", paymentIntentId: "pi_1" } }],
        ["kind_lane_check", { facts: { kind: "dispute", paymentIntentId: "pi_1" } }],
        ["kind_lane_check", { facts: { kind: "charge_refunded", paymentIntentId: "pi_1" } }],
        ["kind_lane_check", { type: "refund.created", facts: { kind: "checkout_session", paymentIntentId: "pi_1" } }],
        ["kind_lane_check", { type: "charge.dispute.updated", facts: { kind: "checkout_session", paymentIntentId: "pi_1" } }],
        ["kind_lane_check", { type: "charge.refunded", facts: { kind: "checkout_session", paymentIntentId: "pi_1" } }],
      ];
      for (const [rule, overrides] of wrong) {
        await trial(() => expectRefused(insert(t.sql, "stripe_events", row(overrides)), `stripe_events_${rule}`), "off");
      }
      await insert(t.sql, "stripe_events", row());
      await insert(t.sql, "stripe_events", row(ignored));
    });

    it("keeps a result with the status it belongs to", async () => {
      const states: Array<[rule: string | null, overrides: Row]> = [
        [null, { status: "leased", attempt: 1 }], ["attempt_check", { status: "leased", attempt: 0 }],
        [null, { status: "waiting", attempt: 3, note: "port_failed" }], ["attempt_check", { attempt: -1 }], ["attempt_check", { ...ignored, attempt: 1 }],
        [null, { status: "processed", attempt: 1 }], ["attempt_check", { status: "processed" }], ["result_check", { status: "processed", attempt: 1, note: "port_failed" }],
        [null, { status: "needs_review", attempt: 1, note: "unknown_session" }], ["result_check", { status: "needs_review", attempt: 1 }],
        ["attempt_check", { status: "needs_review", note: "unknown_session" }], ["result_check", { ...ignored, note: "port_failed" }],
        ["result_check", { note: "Port failed" }], ["result_check", { note: "a".repeat(65) }],
        [null, { status: "needs_review", attempt: 1, note: "unknown_session", hold: "refund" }], ["hold_check", { hold: "refund" }],
        ["hold_check", { status: "processed", attempt: 1, hold: "refund" }], ["hold_check", { status: "needs_review", attempt: 1, note: "unknown_session", hold: "other" }],
        ["lane_check", { lane: "restricting" }], ["lane_check", { lane: "accounting" }], [null, { start_lane: "restricting", lane: "accounting" }],
        ["lane_check", { start_lane: "restricting", lane: "standard" }],
      ];
      for (const [rule, overrides] of states) {
        await trial(() => {
          const written = insert(t.sql, "stripe_events", row(overrides));
          return rule ? expectRefused(written, `stripe_events_${rule}`) : written;
        }, "off");
      }
    });

    it("takes an event only as new, and gives it its own number and date", async () => {
      for (const overrides of [
        { status: "leased", attempt: 1 }, { attempt: 1 }, { note: "port_failed" }, { status: "processed", attempt: 1 },
        { status: "needs_review", attempt: 1, note: "unknown_session" }, { start_lane: "restricting", lane: "accounting" },
      ]) {
        await expectRefused(insert(t.sql, "stripe_events", row(overrides)), "stripe_events_starts_new");
      }
      const mine = row({ created_at: "2001-01-01T00:00:00Z" });
      await insert(t.sql, "stripe_events", mine);
      const { rows } = await q("select created_at > now() - interval '1 minute' as recent, id < 100000 as numbered from stripe_events where event_id = $1", [mine["event_id"]]);
      expect(rows).toEqual([{ recent: true, numbered: true }]);
    });

    it("lets an event take the steps of the inbox and no others", async () => {
      const states: Record<string, Row> = {
        waiting: { attempt: 1, note: "port_failed" }, leased: { attempt: 1 }, processed: { attempt: 1 }, needs_review: { attempt: 1, note: "unknown_session", hold: "refund" },
      };
      const allowed = ["waiting leased", "leased leased", "leased waiting", "leased processed", "leased needs_review", "needs_review waiting"];
      for (const [from, before] of Object.entries(states)) {
        for (const [to, after] of Object.entries(states)) {
          for (const step of [-1, 0, 1, 2]) {
            const mine = row({ ...before, status: from });
            const next: Row = { note: null, hold: null, ...after };
            const fine = (allowed.includes(`${from} ${to}`) && step === (to === "leased" ? 1 : 0)) || (from === to && step === 0);
            await trial(async () => {
              await insert(t.sql, "stripe_events", mine);
              await q("set local session_replication_role = origin");
              const update = q("update stripe_events set status = $2, attempt = attempt + $3, note = $4, hold = $5 where event_id = $1", [mine["event_id"], to, step, next["note"], next["hold"]]);
              await (fine ? update : expectRefused(update, "stripe_events_steps"));
            }, "off");
          }
        }
      }
      for (const to of ["waiting", "processed"]) {
        await trial(async () => {
          await insert(t.sql, "stripe_events", row({ ...ignored, event_id: "evt_ignored" }));
          await refuse("stripe_events_steps", "update stripe_events set status = $1 where event_id = 'evt_ignored'", [to]);
        });
      }
    });

    it("moves an event on only with its own permanent restriction, and only to wait there", async () => {
      await withInbox(async (inbox) => {
        const event = refunded();
        await store(inbox, event);
        const claim = await claimed(inbox, event, "restricting");
        const move = "update stripe_events set lane = 'accounting', status = 'waiting' where event_id = $1";
        await refuse("stripe_events_handover", move, [event.eventId]);
        const { paymentIntentId } = restriction(event)!;
        for (const wrong of [
          { event_id: uid("evt"), stripe_payment_intent_id: paymentIntentId, stripe_charge_id: restriction(event)!.chargeId },
          { event_id: event.eventId, stripe_payment_intent_id: paymentIntentId, stripe_charge_id: null },
          { event_id: event.eventId, stripe_payment_intent_id: null, stripe_charge_id: restriction(event)!.chargeId },
        ]) {
          await trial(async () => {
            await insert(t.sql, "payment_restrictions", { ...wrong, hold: "refund" });
            await refuse("stripe_events_handover", move, [event.eventId]);
          });
        }
        await withdraw(event);
        await refuse("stripe_events_steps", "update stripe_events set status = 'processed' where event_id = $1", [event.eventId]);
        await refuse("stripe_events_steps", "update stripe_events set lane = 'accounting', status = 'processed' where event_id = $1", [event.eventId]);
        await refuse("stripe_events_steps", "update stripe_events set lane = 'accounting' where event_id = $1", [event.eventId]);
        await trial(async () => {
          await q("update stripe_events set status = 'needs_review', note = 'inconsistent_event', hold = 'refund' where event_id = $1", [event.eventId]);
          await refuse("stripe_events_steps", "update stripe_events set lane = 'accounting', status = 'waiting', note = null, hold = null where event_id = $1", [event.eventId]);
        });
        expect(await inbox.moveToAccounting(claim)).toBe(true);
        await claimed(inbox, event, "accounting");
        await refuse("stripe_events_steps", "update stripe_events set lane = 'restricting', status = 'waiting' where event_id = $1", [event.eventId]);
      });
    });

    it("takes a refund or dispute that names a payment only together with its restriction", async () => {
      await withInbox(async (inbox) => {
        const event = refunded();
        const other = { ...restriction(event)!, chargeId: "ch_other" };
        for (const pending of [null, other, { ...other, chargeId: null }, { ...restriction(event)!, paymentIntentId: "pi_other" }]) {
          await expectRefused(inbox.insertIfNew(event, pending), "stripe_events_restricted");
          expect([await stored(event), await held(event)]).toEqual([undefined, { pending: 0, permanent: 0 }]);
        }
        expect(await store(inbox, event)).toBe("inserted");
        // One that names no payment, and a payment, need none.
        for (const free of [nameless(), paid()]) expect(await inbox.insertIfNew(free, null)).toBe("inserted");
        // A permanent one that is already there covers the event as well.
        const early = refunded();
        await withdraw(early);
        expect(await inbox.insertIfNew(early, null)).toBe("inserted");
      });
    });

    it("lets the application change where an event is, and nothing of what Stripe said", async () => {
      await withInbox(async (inbox, database) => {
        const event = refunded();
        await store(inbox, event);
        const columns = (await q("select attname::text as name from pg_attribute where attrelid = 'stripe_events'::regclass and attnum > 0 order by attnum")).rows.map(({ name }) => name as string);
        const may = (await q("select column_name::text as name from information_schema.column_privileges where grantee = 'rapt_app' and table_name = 'stripe_events' and privilege_type = 'UPDATE' order by 1")).rows.map(({ name }) => name as string);
        expect(may).toEqual(["attempt", "due_at", "hold", "lane", "note", "status"]);
        // No update can set an identity column, whoever asks.
        for (const column of columns.filter((name) => name !== "id" && !may.includes(name))) {
          await expect(database.db.execute(sql.raw(`update stripe_events set ${column} = ${column}`)), column).rejects.toMatchObject({ sqlState: "42501" });
        }
        await expect(database.db.execute(sql`delete from stripe_events`)).rejects.toMatchObject({ sqlState: "42501" });
        const claim = await claimed(inbox, event, "restricting");
        await expect(inbox.complete(claim, { status: "processed" })).rejects.toThrow("stripe_events_steps");
        await expect(database.db.execute(sql`update stripe_events set due_at = clock_timestamp() + interval '1 hour' where event_id = ${event.eventId}`)).rejects.toThrow("stripe_events_steps");
        // Nor does its owner by mistake.
        const others: Row = { event_id: "'evt_x'", type: "'x'", occurred_at: "now()", livemode: "true", api_version: "'other'", facts: "'{}'", stripe_payment_intent_id: "'pi_x'", stripe_charge_id: "'ch_x'", start_lane: "'standard'", created_at: "'2001-01-01'" };
        expect(Object.keys(others).sort()).toEqual(columns.filter((name) => name !== "id" && !may.includes(name)).sort());
        for (const [column, value] of Object.entries(others)) await refuse("write_once", `update stripe_events set ${column} = ${value} where event_id = $1`, [event.eventId]);
        await expect(q("delete from stripe_events where event_id = $1", [event.eventId])).rejects.toThrow();
      });
    });
  });

  describe("a wait for a lock", () => {
    const quick = { lockTimeoutMs: 100 };

    it("fails the method and leaves everything as it was", async () => {
      await withInbox(async (inbox) => {
        const event = refunded();
        await store(inbox, event);
        const claim = await claimed(inbox, event, "restricting");
        await withdraw(event);
        const before = await stored(event);
        const methods: Record<string, () => Promise<unknown>> = {
          ensurePending: () => inbox.ensurePending(event.eventId, null),
          moveToAccounting: () => inbox.moveToAccounting(claim),
          complete: () => inbox.complete(claim, { status: "processed" }),
          release: () => inbox.release(claim, { delayMs: 0, failure: "port_failed" }),
        };
        await whileLocked(rowOf, [event.eventId], async () => {
          for (const [name, method] of Object.entries(methods)) await expect(method(), name).rejects.toMatchObject(timedOut);
          // This one does not wait for a row, and goes on without it.
          expect(await inbox.claim({ lane: "restricting", limit: 5, leaseMs: MINUTE })).toEqual([]);
        });
        await whileLocked("lock table stripe_events in exclusive mode", [], async () => {
          await expect(inbox.claim({ lane: "restricting", limit: 5, leaseMs: MINUTE })).rejects.toMatchObject(timedOut);
          await expect(store(inbox, refunded())).rejects.toMatchObject(timedOut);
        });
        expect([await stored(event), await held(event)]).toEqual([before, { pending: 1, permanent: 1 }]);
        expect(await inbox.moveToAccounting(claim)).toBe(true);
      }, quick);
    });

    it("takes back what the same method did before it", async () => {
      await withInbox(async (inbox) => {
        const pendingOf = "select from pending_restrictions where event_id = $1 for update";
        const moved = refunded();
        await store(inbox, moved);
        const claim = await claimed(inbox, moved, "restricting");
        await withdraw(moved);
        const before = await stored(moved);
        await whileLocked(pendingOf, [moved.eventId], async () => {
          await expect(inbox.moveToAccounting(claim)).rejects.toMatchObject(timedOut);
        });
        expect([await stored(moved), await held(moved)]).toEqual([before, { pending: 1, permanent: 1 }]);

        // Somebody else is writing the restriction of an event that is stored for the first time, or repaired.
        const row = (event: InboxEvent) => [event.eventId, restriction(event)!.paymentIntentId, restriction(event)!.chargeId];
        const adding = "insert into pending_restrictions (event_id, stripe_payment_intent_id, stripe_charge_id, hold) values ($1, $2, $3, 'refund')";
        const fresh = refunded();
        await whileLocked(adding, row(fresh), async () => {
          await expect(store(inbox, fresh)).rejects.toMatchObject(timedOut);
        });
        expect([await stored(fresh), await held(fresh)]).toEqual([undefined, { pending: 0, permanent: 0 }]);
        const lost = nameless();
        await store(inbox, lost);
        const delivered = { ...restriction(fresh)!, eventId: lost.eventId };
        await whileLocked(adding, [lost.eventId, delivered.paymentIntentId, delivered.chargeId], async () => {
          await expect(inbox.ensurePending(lost.eventId, delivered)).rejects.toMatchObject(timedOut);
        });
        expect(await held(lost)).toEqual({ pending: 0, permanent: 0 });
        await inbox.ensurePending(lost.eventId, delivered);
        expect(await held(lost)).toEqual({ pending: 1, permanent: 0 });
      }, quick);
    });

    it("is never one for a payment, nor for a refund or a dispute", async () => {
      await withInbox(async (inbox) => {
        const orderId = await seedOrder(t.sql, { lines: 1 });
        const row = await paymentRow(t.sql, orderId);
        const event = refunded({}, { payment_intent: row["stripe_payment_intent_id"], charge: row["stripe_charge_id"] });
        await twoConnections(t, async (payer) => {
          await insert(payer, "payments", row);
          await insert(payer, "refunds", { stripe_refund_id: "re_held", stripe_payment_intent_id: row["stripe_payment_intent_id"], stripe_charge_id: null, amount_cents: 1, currency: "USD", status: "succeeded", occurred_at: "2026-01-01T00:00:00Z" });
          expect(await store(inbox, event)).toBe("inserted");
          await inbox.ensurePending(event.eventId, null);
          const claim = await claimed(inbox, event, "restricting");
          await withdraw(event);
          expect(await inbox.moveToAccounting(claim)).toBe(true);
          const again = await claimed(inbox, event, "accounting");
          expect(await inbox.release(again, { delayMs: 0, failure: "port_failed" })).toBe(true);
          expect(await inbox.complete(await claimed(inbox, event, "accounting"), { status: "processed" })).toBe(true);
          await payer.query("commit");
        });
        const { rows } = await q("select rapt_orders_may_play_or_print($1) as may", [orderId]);
        expect(rows).toEqual([{ may: false }]);
      }, quick);
    });
  });

  describe("a lease", () => {
    it("that runs out while a worker waits for the row is lost", async () => {
      await withInbox(async (inbox) => {
        const finish: Record<string, (claim: ClaimedEvent) => Promise<boolean>> = {
          moveToAccounting: (claim) => inbox.moveToAccounting(claim),
          complete: (claim) => inbox.complete(claim, { status: "processed" }),
          release: (claim) => inbox.release(claim, { delayMs: 0, failure: "port_failed" }),
        };
        for (const [name, method] of Object.entries(finish)) {
          for (const leaseMs of [400, MINUTE]) {
            const event = name === "complete" ? paid() : refunded();
            await store(inbox, event);
            if (name !== "complete") await withdraw(event);
            const claim = await claimed(inbox, event, name === "complete" ? "standard" : "restricting", leaseMs);
            const before = await stored(event);
            let answer: Promise<boolean> | undefined;
            await twoConnections(t, async (holder: pg.Client) => {
              await holder.query(rowOf, [event.eventId]);
              answer = method(claim);
              await expect.poll(async () => (await q("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rows[0].n, { interval: 10 }).toBe(1);
              // It began to wait with time left on the lease.
              const { rows } = await q("select due_at > clock_timestamp() as held from stripe_events where event_id = $1", [event.eventId]);
              expect(rows, `${name} came too late to wait`).toEqual([{ held: true }]);
              await sleep(500);
              await holder.query("commit");
            });
            expect(await answer, `${name} with a lease of ${leaseMs} ms`).toBe(leaseMs === MINUTE);
            if (leaseMs !== MINUTE) expect(await stored(event)).toEqual(before);
          }
        }
      });
    });

    it("is for one of two claimers: the second one takes what is left and does not wait", async () => {
      await withInbox(async (inbox) => {
        const events = Array.from({ length: 5 }, () => paid());
        for (const event of events) await store(inbox, event);
        const ids = events.map(({ eventId }) => eventId);
        await q("update stripe_events set due_at = clock_timestamp() + interval '1 day' where status = 'waiting' and not event_id = any ($1)", [ids]);
        const claim = async (limit: number) => (await inbox.claim({ lane: "standard", limit, leaseMs: MINUTE })).map(({ event }) => event.eventId);
        await whileLocked("select from stripe_events where event_id = any ($1) for update", [ids.slice(0, 2)], async () => {
          expect(await claim(2)).toEqual(ids.slice(2, 4));
          expect(await claim(2)).toEqual(ids.slice(4));
          expect(await claim(2)).toEqual([]);
        });
        expect(await claim(9)).toEqual(ids.slice(0, 2));
      }, { lockTimeoutMs: 100 });
    });
  });

  describe("dates and ids", () => {
    it("that the parser accepts are stored and come back", async () => {
      await withInbox(async (inbox) => {
        const events: InboxEvent[] = [
          refunded({ created: 1 }), refunded({ created: LAST_SECOND }), refunded({ id: `evt_${"x".repeat(250)}` }),
          refunded({}, { id: long("re_"), payment_intent: long("pi_"), charge: long("ch_"), amount: huge, status: "a".repeat(64) }),
          refunded({}, { payment_intent: "0" }), refunded({}, { charge: "_" }), refunded({}, { charge: null }), nameless(),
          sent("charge.dispute.created", { object: "dispute", id: long("dp_"), amount: huge, currency: "usd", reason: "a".repeat(64), status: "\u0000", payment_intent: uid("pi"), charge: "\u0000" }),
          sent("charge.refunded", { object: "charge", id: uid("ch"), amount: huge, amount_refunded: huge, currency: "usd", refunded: true, payment_intent: null }),
          paid({ livemode: true, api_version: "\u0000" }), paid({}, { amount_total: huge, metadata: { order_id: "\u0000" }, payment_intent: null, status: null }),
          paid({}, { metadata: { order_id: "a".repeat(64) }, id: long("cs_"), mode: "a".repeat(64) }),
        ];
        for (const event of events) {
          expect(await store(inbox, event)).toBe("inserted");
          expect(event.handled && (await claimed(inbox, event, event.lane)).event).toEqual(event);
        }
        const seen = sent("a".repeat(120), { anything: "\u0000" }, { created: LAST_SECOND });
        expect([await store(inbox, seen), await store(inbox, seen)]).toEqual(["inserted", "duplicate"]);
        expect(await stored(seen)).toMatchObject({ status: "ignored", facts: null, lane: null, attempt: 0 });
      });
    });

    it("that the tables do not take are refused by the parser", async () => {
      for (const envelope of [{ created: LAST_SECOND + 1 }, { created: 0 }, { id: `evt_${"x".repeat(251)}` }, { type: "a".repeat(121) }]) {
        expect(() => refunded(envelope)).toThrow("Unexpected Stripe event shape");
      }
      const late = { event_id: uid("evt"), type: "x", occurred_at: new Date((LAST_SECOND + 1) * 1_000), livemode: false, api_version: "missing", status: "ignored" };
      await expectRefused(insert(t.sql, "stripe_events", late), "stripe_events_times_check");
    });

    it("the parser and the orders table take the same order ids", async () => {
      const customer = await seedCustomer(t.sql);
      const ids = ["a", "Z9", "0", "a_", "a-", "a_-b", "a".repeat(64), "_a", "-a", "_", "-", "", "a".repeat(65), "a b", "a.b", "a/b", "é", "a\n", "\na"];
      const taken: Record<string, boolean> = {};
      for (const id of ids) {
        await trial(async () => {
          const written = insert(t.sql, "orders", { id, customer_id: customer });
          taken[id] = await written.then(() => true, (error: { constraint?: string }) => {
            expect(error.constraint).toBe("orders_id_check");
            return false;
          });
        }, "off");
      }
      expect(taken).toEqual(Object.fromEntries(ids.map((id) => [id, OrderIdSchema.safeParse(id).success])));
      expect(Object.values(taken).filter(Boolean)).toHaveLength(7);
    });
  });

  it("takes every type, every failure and every review that the code knows", async () => {
    await withInbox(async (inbox) => {
      for (const type of HANDLED_EVENT_TYPES) expect(await inbox.insertIfNew({ ...sent("customer.created", {}), type }, null)).toBe("inserted");
      const event = paid();
      await store(inbox, event);
      for (const failure of FAILURE_CODES) expect(await inbox.release(await claimed(inbox, event, "standard"), { delayMs: 0, failure })).toBe(true);
      for (const reason of REVIEW_REASONS) {
        expect(await inbox.complete(await claimed(inbox, event, "standard"), { status: "needs_review", reason, hold: "inquiry" })).toBe(true);
        expect(await stored(event)).toMatchObject({ status: "needs_review", note: reason, hold: "inquiry" });
        // How a person has it run again.
        await q("update stripe_events set status = 'waiting', hold = null, due_at = clock_timestamp() where event_id = $1", [event.eventId]);
      }
    });
  });

  it("numbers events in the order they were stored in, also those of the same second", async () => {
    await withInbox(async (inbox) => {
      const events = ["evt_order_c", "evt_order_a", "evt_order_b"].map((id) => refunded({ id }));
      for (const event of events) await store(inbox, event);
      await store(inbox, events[0]!);
      const { rows } = await q("select event_id from stripe_events where event_id like 'evt_order_%' order by occurred_at, id");
      expect(rows.map(({ event_id }) => event_id)).toEqual(events.map(({ eventId }) => eventId));
    });
  });

  it("stores an event as it was when it was handed in", async () => {
    await withInbox(async (inbox) => {
      const event = refunded();
      const before = structuredClone(event);
      const pending = restriction(event)!;
      const storing = inbox.insertIfNew(event, pending);
      if (event.handled && event.facts.kind === "refund") event.facts.paymentIntentId = "pi_later";
      pending.paymentIntentId = "pi_later";
      await storing;
      expect((await claimed(inbox, before, "restricting")).event).toEqual(before);
    });
  });

  it("hands events out by due time and then by number, wherever their rows are", async () => {
    // The index would hide a missing order: it is sorted that way itself.
    await q(`alter database ${t.name} set enable_indexscan = off`);
    try {
      await withInbox(async (inbox) => {
        const events = Array.from({ length: 4 }, () => paid());
        for (const event of events) await store(inbox, event);
        const ids = events.map(({ eventId }) => eventId);
        const claim = async () => (await inbox.claim({ lane: "standard", limit: 4, leaseMs: MINUTE })).map(({ event }) => event.eventId);
        await q("update stripe_events set due_at = clock_timestamp() + interval '1 day' where status in ('waiting', 'leased')");
        // One by one from the last to the first, so that their rows lie that way too.
        for (const id of [...ids].reverse()) await q("update stripe_events set due_at = '2026-01-01T00:00:00Z' where event_id = $1", [id]);
        expect(await claim()).toEqual(ids);
        // All in one statement, so that their rows stay in the order of their numbers.
        await q("update stripe_events set due_at = '2026-01-02T00:00:00Z'::timestamptz - id * interval '1 second' where event_id = any ($1)", [ids]);
        expect(await claim()).toEqual([...ids].reverse());
      });
    } finally {
      await q(`alter database ${t.name} reset enable_indexscan`);
    }
  });

  it("drops the note of the last failure when an event moves on", async () => {
    await withInbox(async (inbox) => {
      const event = refunded();
      await store(inbox, event);
      await inbox.release(await claimed(inbox, event, "restricting"), { delayMs: 0, failure: "port_failed" });
      const claim = await claimed(inbox, event, "restricting");
      expect(await stored(event)).toMatchObject({ note: "port_failed", attempt: 2 });
      await withdraw(event);
      expect(await inbox.moveToAccounting(claim)).toBe(true);
      expect(await stored(event)).toMatchObject({ lane: "accounting", start_lane: "restricting", status: "waiting", note: null, attempt: 2 });
    });
  });

  it("claims by the index, already in order", async () => {
    await trial(async () => {
      await q("set local enable_seqscan = off; set local enable_bitmapscan = off");
      const { rows } = await q(`explain select id from stripe_events where lane = 'standard' and status in ('waiting', 'leased')
        and due_at <= statement_timestamp() order by due_at, id limit 5 for update skip locked`);
      const plan = rows.map((row) => row["QUERY PLAN"] as string).join("\n");
      expect(plan).toContain("stripe_events_claim_idx");
      expect(plan).not.toContain("Sort");
    });
  });
});
