// Throwaway Postgres adapter for the ports in src/stripe/ports.ts. Only here to prove that the
// conformance kit can be met on a real database, and that it fails on real SQL mistakes.
import pg from "pg";
import { contradicts, disputeSupersedes, isChargeable, paymentConflict, refundFits, refundsExceed, refundSupersedes, restrictionOf } from "./dist/src/stripe/index.js";

const { Pool, Client } = pg;
// It drops and creates its tables with every store, so it only takes the socket of a throwaway cluster.
if (!process.env.PGSOCK?.startsWith("/") || !process.env.PGPORT_T) throw new Error("set PGSOCK (a socket folder) and PGPORT_T of a throwaway cluster");
const connection = { host: process.env.PGSOCK, port: Number(process.env.PGPORT_T), user: "postgres", database: "postgres" };

const SCHEMA = `
drop table if exists stripe_pending, stripe_permanent, stripe_inbox, order_commands, aside, orders, refunds, disputes cascade;
create table stripe_inbox (
  seq bigint generated always as identity,
  event_id text primary key, type text not null, created_at bigint not null, livemode boolean not null,
  api_version text not null, handled boolean not null, start_lane text, facts jsonb,
  lane text, status text not null, attempt int not null default 0,
  due_at timestamptz not null default now(), note text, hold text);
create index on stripe_inbox (lane, due_at, seq) where status in ('waiting', 'leased');
create table stripe_pending (event_id text primary key references stripe_inbox, payment_intent_id text, charge_id text, hold text not null);
create table stripe_permanent (event_id text primary key, payment_intent_id text, charge_id text, hold text not null);
create table order_commands (command_id text primary key, command jsonb not null, review text);
create table orders (order_id text primary key, amount bigint not null, currency text not null, status text not null default 'pending_payment',
  deleting_at timestamptz, request jsonb, session jsonb, session_id text unique, payment_intent_id text unique, charge_id text unique);
create table refunds (order_id text not null references orders, refund_id text not null, status text not null, occurred_at bigint not null,
  amount bigint not null, currency text not null, primary key (order_id, refund_id));
create table disputes (order_id text not null references orders, dispute_id text not null, status text not null, occurred_at bigint not null,
  primary key (order_id, dispute_id));
create table aside (command_id text primary key, payment_intent_id text, charge_id text, command jsonb not null);
`;

const eventOf = (row) => ({ eventId: row.event_id, type: row.type, createdAt: Number(row.created_at), livemode: row.livemode,
  apiVersion: row.api_version, handled: row.handled, lane: row.start_lane, facts: row.facts });
const neededBy = (row) => (row.handled ? restrictionOf(eventOf(row)) : null);
const HELD = "status = 'leased' and attempt = $2 and due_at > now()";
const LATE = "status = 'leased' and attempt = $2";

export function makeStore(mistake = null) {
  return async function open() {
    const admin = new Client(connection);
    await admin.connect();
    await admin.query(SCHEMA);
    // A foreign key locks the inbox row as well, so without it the missing lock shows.
    if (mistake?.startsWith("no foreign key")) await admin.query("alter table stripe_pending drop constraint stripe_pending_event_id_fkey");
    const pools = [];

    async function worker(atStep = async () => undefined) {
      const pool = new Pool({ ...connection, max: 6 });
      pool.on("error", () => undefined);
      pools.push(pool);

      /** One connection for one unit of work. Dead means no more statements, and the socket closed. */
      async function unit(work) {
        const client = await pool.connect();
        client.on("error", () => undefined);
        let dead = false;
        const step = async () => {
          try { await atStep(); } catch (error) { dead = true; throw error; }
        };
        const query = async (text, values) => {
          if (dead) throw new Error("dead");
          await step();
          const result = await client.query(text, values);
          await step();
          return result;
        };
        try {
          const result = await work(query);
          client.removeAllListeners("error");
          client.release();
          return result;
        } catch (error) {
          if (!dead) await client.query("rollback").catch(() => (dead = true));
          client.release(dead);
          throw error;
        }
      }
      const one = (text, values) => unit((query) => query(text, values));
      const tx = (work) =>
        unit(async (query) => {
          await query("begin isolation level read committed");
          await query("select set_config('lock_timeout', '10s', true)");
          const result = await work(query);
          // A rejected command leaves nothing behind, not even its id.
          await query(result?.outcome === "rejected" ? "rollback" : "commit");
          return result;
        });

      const inbox = {
        async insertIfNew(event, pending) {
          const row = [event.eventId, event.type, event.createdAt, event.livemode, event.apiVersion, event.handled,
            event.handled ? event.lane : null, event.handled ? JSON.stringify(event.facts) : null, event.handled ? "waiting" : "ignored"];
          const insertRow = (query) => query(
            `insert into stripe_inbox (event_id, type, created_at, livemode, api_version, handled, start_lane, lane, facts, status)
             values ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9) on conflict (event_id) do nothing`, row);
          const insertPending = (query) => query(
            "insert into stripe_pending values ($1, $2, $3, $4)", [event.eventId, pending.paymentIntentId, pending.chargeId, pending.hold]);
          if (mistake === "two transactions") {
            const { rowCount } = await tx(insertRow);
            if (rowCount && pending) await tx(insertPending);
            return rowCount ? "inserted" : "duplicate";
          }
          return tx(async (query) => {
            const { rowCount } = await insertRow(query);
            if (rowCount && pending) await insertPending(query);
            return rowCount ? "inserted" : "duplicate";
          });
        },
        async ensurePending(eventId, delivered) {
          const done = tx(async (query) => {
            // Its own statement: the next one has to see what the handover committed meanwhile.
            const lock = mistake === "repair without a lock" || mistake === "no foreign key, repair without a lock" ? "" : "for update";
            const { rows: [row] } = await query(`select * from stripe_inbox where event_id = $1 ${lock}`, [eventId]);
            if (!row && mistake === "unknown event is fine") return;
            if (!row) throw new Error("event is not stored");
            const own = neededBy(row);
            const needed = mistake === "repairs from the delivery" ? delivered : mistake === "stored event only" ? own : own ?? delivered;
            if (!needed) return;
            const conflict = mistake === "replaces the pending" ? "do update set payment_intent_id = $2, charge_id = $3" : "do nothing";
            await query(`insert into stripe_pending select $1, $2, $3, $4
              where not exists (select 1 from stripe_permanent where event_id = $1
                and payment_intent_id is not distinct from $2 and charge_id is not distinct from $3) on conflict (event_id) ${conflict}`,
              [eventId, needed.paymentIntentId, needed.chargeId, needed.hold]);
          });
          await (mistake === "acknowledges a failed repair" ? done.catch(() => undefined) : done);
        },
        async claim({ lane, limit, leaseMs }) {
          const lock = mistake === "no row locks" ? "" : "for update skip locked";
          const { rows } = await one(
            `with due as (
               select event_id from stripe_inbox
               where lane = $1 and status in ('waiting', 'leased') and due_at <= now()
               order by due_at, seq limit $2 ${lock})
             update stripe_inbox i set status = 'leased', attempt = attempt + 1, due_at = now() + $3 * interval '1 millisecond'
             from due where i.event_id = due.event_id returning i.*`, [lane, limit, leaseMs]);
          return rows.map((row) => ({
            event: { eventId: row.event_id, type: row.type, createdAt: mistake === "bigint as text" ? row.created_at : Number(row.created_at),
              livemode: row.livemode, apiVersion: row.api_version, handled: true, lane: row.start_lane, facts: row.facts },
            lane, attempt: row.attempt,
          }));
        },
        async moveToAccounting({ event, attempt }) {
          return tx(async (query) => {
            if (mistake === "correct, handover nowait") await query("lock table orders in exclusive mode nowait");
            const { rows: [row] } = await query(`select * from stripe_inbox where event_id = $1 and ${mistake === "late handover" ? LATE : HELD} for update`, [event.eventId, attempt]);
            if (!row) return false;
            const needed = mistake === "trusts the event handed in" ? restrictionOf(event) : neededBy(row);
            if (needed && mistake !== "trusts the caller") {
              const same = mistake === "permanent by event id" ? "" :
                mistake === "null equals nothing" ? "and payment_intent_id = $2 and charge_id = $3" :
                  "and payment_intent_id is not distinct from $2 and charge_id is not distinct from $3";
              const own = await query(`select 1 from stripe_permanent where event_id = $1 ${same}`,
                same ? [event.eventId, needed.paymentIntentId, needed.chargeId] : [event.eventId]);
              if (!own.rowCount) return false;
            }
            const { rowCount } = await query(
              `update stripe_inbox set lane = 'accounting', status = 'waiting', due_at = now(), note = null where event_id = $1 and ${mistake === "late handover" ? LATE : HELD}`,
              [event.eventId, attempt]);
            if (rowCount && (needed || mistake === "drops what a repeat set")) await query("delete from stripe_pending where event_id = $1", [event.eventId]);
            return rowCount === 1;
          });
        },
        async complete({ event, attempt }, outcome) {
          const held = mistake === "late finish" ? "status = 'leased' and attempt = $2" : HELD;
          const { rowCount } = await one(
            `update stripe_inbox set status = $3, note = $4, hold = $5 where event_id = $1 and ${held}`,
            [event.eventId, attempt, outcome.status, outcome.reason ?? null, outcome.hold ?? null]);
          return rowCount === 1;
        },
        async release({ event, attempt }, { delayMs, failure }) {
          const { rowCount } = await one(
            `update stripe_inbox set status = 'waiting', note = $4, due_at = now() + $3 * interval '1 millisecond' where event_id = $1 and ${HELD}`,
            [event.eventId, attempt, delayMs, failure]);
          return rowCount === 1;
        },
      };

      const rejected = (reason) => ({ outcome: "rejected", reason });
      const answer = (outcome, review) => (review ? { outcome, review } : { outcome });
      const paidOf = (order) => ({ amountMinor: Number(order.amount), currency: order.currency });
      const referenceOf = (order) => ({ paymentIntentId: order.payment_intent_id, chargeId: order.charge_id });
      const NAMED = "(payment_intent_id = $1 or charge_id = $2)";

      /** One statement for each lock, in a fixed order, before anything that depends on it. */
      async function lockIds(query, { paymentIntentId, chargeId }) {
        const ids = mistake === "locks the payment intent only" ? [paymentIntentId] : mistake === "locks the charge only" ? [chargeId] : [paymentIntentId, chargeId];
        for (const id of ids.filter((id) => id !== null).sort()) {
          if (mistake === "correct, try lock") {
            const { rows: [{ ok }] } = await query("select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as ok", [id]);
            if (!ok) throw new Error("not yet");
          } else await query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [id]);
        }
      }

      async function sessionProblem(query, order, sessionId) {
        if (order.session_id !== null && order.session_id !== sessionId) return "order_bound_to_another_session";
        const taken = await query("select 1 from orders where session_id = $1 and order_id <> $2", [sessionId, order.order_id]);
        if (taken.rowCount) return "session_bound_to_another_order";
        return order.session_id === null && mistake !== "takes any session" ? "unknown_session" : null;
      }

      /** Books one refund or dispute of a payment whose order row is locked. */
      async function book(query, order, command) {
        if (contradicts(command, referenceOf(order))) return rejected("payment_reference_conflict");
        if (!refundFits(command, paidOf(order))) return rejected("refund_does_not_fit_payment");
        if (command.kind === "record_refund_total") return answer("applied");
        if (mistake === "trigger on the refund total" && command.kind === "record_refund" && command.status === "succeeded") {
          const { rows: [{ sum }] } = await query("select coalesce(sum(amount), 0) as sum from refunds where order_id = $1 and refund_id <> $2 and status = 'succeeded'", [order.order_id, command.refundId]);
          if (Number(sum) + command.amount.amountMinor > Number(order.amount)) throw new Error("refunds_within_payment");
        }
        if (mistake === "refunds without a lock, slow read") await query("select pg_sleep(0.07)");
        const [table, key, id, supersedes] = command.kind === "record_refund"
          ? ["refunds", "refund_id", command.refundId, refundSupersedes] : ["disputes", "dispute_id", command.disputeId, disputeSupersedes];
        const { rows: [current] } = await query(`select status, occurred_at from ${table} where order_id = $1 and ${key} = $2`, [order.order_id, id]);
        if (mistake !== "the last status wins" && !supersedes(command, current && { status: current.status, occurredAt: Number(current.occurred_at) })) return answer("duplicate");
        await query(`delete from ${table} where order_id = $1 and ${key} = $2`, [order.order_id, id]);
        if (command.kind === "record_dispute") {
          await query("insert into disputes values ($1, $2, $3, $4)", [order.order_id, id, command.status, command.occurredAt]);
          return answer("applied");
        }
        await query("insert into refunds values ($1, $2, $3, $4, $5, $6)",
          [order.order_id, id, command.status, command.occurredAt, command.amount.amountMinor, command.amount.currency]);
        return answer("applied", command.status === "succeeded" ? await overRefunded(query, order) : undefined);
      }
      async function overRefunded(query, order) {
        const { rows } = await query("select status, amount, currency from refunds where order_id = $1", [order.order_id]);
        const all = rows.map(({ status, amount, currency }) => ({ status, amount: { amountMinor: Number(amount), currency } }));
        return refundsExceed(all, paidOf(order)) ? "refunds_exceed_payment" : undefined;
      }

      async function markPaid(query, command) {
        const lock = mistake === "reads the order without a lock" ? "" : "for update";
        const { rows: [order] } = await query(`select * from orders where order_id = $1 ${lock}`, [command.orderId]);
        if (!order) return rejected("unknown_order");
        if (order.payment_intent_id !== null) return rejected("paid_by_another_payment");
        if (order.status === "canceled" || order.deleting_at !== null) return rejected("order_closed");
        const problem = await sessionProblem(query, order, command.checkoutSessionId);
        if (problem) return rejected(problem);
        const ids = [command.paymentIntentId, command.chargeId];
        if ((await query(`select 1 from orders where ${NAMED}`, ids)).rowCount) return rejected("payment_bound_to_another_order");
        if (command.amount.currency !== order.currency) return rejected("currency_mismatch");
        if (command.amount.amountMinor !== Number(order.amount)) return rejected("amount_mismatch");
        if (!isChargeable(command.amount)) return rejected("amount_not_chargeable");
        const { rows: [paid] } = await query(
          "update orders set status = 'paid', deleting_at = $4, session_id = $5, payment_intent_id = $2, charge_id = $3 where order_id = $1 returning *",
          [command.orderId, ...ids, order.deleting_at, command.checkoutSessionId]);
        const { rows: named } = await query(`select command from aside where ${NAMED}`, ids);
        let [conflicts, misfits] = [0, 0];
        for (const { command: early } of named) {
          if (contradicts(early, command)) { conflicts += 1; continue; }
          await query("delete from aside where command_id = $1", [early.commandId]);
          if ((await book(query, paid, early)).outcome === "rejected") misfits += 1;
        }
        return answer("applied", conflicts ? "payment_reference_conflict" : misfits ? "refund_does_not_fit_payment" : await overRefunded(query, paid));
      }

      async function record(query, command) {
        const ids = [command.paymentIntentId, command.chargeId];
        const { rows: [found] } = mistake === "locks and looks in one statement"
          ? await query(`with l as materialized (select pg_advisory_xact_lock(hashtextextended(id, 0)) from (select id from unnest(array[$1, $2]) id where id is not null order by id) i),
              done as materialized (select count(*) from l) select o.* from done, orders o where ${NAMED}`, ids)
          : await query(`select * from orders where ${NAMED}`, ids);
        if (!found) {
          if (mistake === "one early report for each refund" && command.kind === "record_refund" &&
            (await query("select 1 from aside where command->>'refundId' = $1", [command.refundId])).rowCount) return answer("applied");
          await query("insert into aside values ($1, $2, $3, $4)", [command.commandId, ...ids, JSON.stringify(command)]);
          return answer("applied");
        }
        // Two refunds can name one payment by different ids, so the locks on the ids are not enough.
        if (mistake !== "locks the ids only" && !mistake?.startsWith("refunds without a lock")) await query("select 1 from orders where order_id = $1 for update", [found.order_id]);
        return book(query, found, command);
      }

      const orders = {
        async apply(command) {
          return tx(async (query) => {
            const unlocked = command.kind === "withdraw_playback" || command.kind === "mark_payment_failed" || mistake === "no locks on ids" ||
              ((mistake === "locks and looks in one statement" || mistake?.startsWith("refunds without a lock")) && command.kind !== "mark_paid");
            if (!unlocked) await lockIds(query, command);
            const { rowCount } = await query("insert into order_commands values ($1, $2) on conflict do nothing", [command.commandId, JSON.stringify(command)]);
            if (rowCount && mistake === "remembered before booked" && command.kind === "record_refund") { await query("commit"); await query("begin"); }
            if (!rowCount) {
              const { rows: [before] } = await query("select command, review from order_commands where command_id = $1", [command.commandId]);
              const conflict = command.kind === "mark_paid" && mistake !== "goes by the command id" ? paymentConflict(before.command, command) : null;
              return conflict ? rejected(conflict) : answer("duplicate", before.review);
            }
            if (command.kind === "withdraw_playback") {
              if (mistake === "locks the order") {
                await query("select 1 from orders where payment_intent_id = $1 or status = 'pending_payment' for update", [command.paymentIntentId]);
              }
              if (mistake === "swallows") {
                await query("savepoint s");
                try { await query("insert into stripe_permanent values ($1, $2, $3, $4)", [command.eventId, command.paymentIntentId, command.chargeId, command.hold]); } catch { return { outcome: "applied" }; }
                return { outcome: "applied" };
              }
              await query(`insert into stripe_permanent values ($1, $2, $3, $4) on conflict (event_id) ${mistake === "replaces the permanent" ? "do update set payment_intent_id = $2, charge_id = $3" : "do nothing"}`,
                [command.eventId, command.paymentIntentId, command.chargeId, command.hold]);
              return { outcome: "applied" };
            }
            let result;
            if (command.kind === "mark_paid") result = await markPaid(query, command);
            else if (command.kind === "mark_payment_failed") {
              const { rows: [order] } = await query(`select * from orders where order_id = $1 ${mistake === "fails a payment without a lock" ? "" : "for update"}`, [command.orderId]);
              const problem = !order ? "unknown_order" : order.payment_intent_id !== null ? "already_paid" : await sessionProblem(query, order, command.checkoutSessionId);
              const closed = order && (order.status === "canceled" || order.deleting_at !== null);
              if (closed && (!problem || problem === "unknown_session") && mistake !== "asks about a closed order") result = answer("duplicate");
              else if (problem) result = rejected(problem);
              else {
                if (mistake !== "fails a payment without a lock") await query("update orders set status = 'payment_failed' where order_id = $1 and status = 'pending_payment'", [command.orderId]);
                else if (order.status === "pending_payment") await query("update orders set status = 'payment_failed' where order_id = $1", [command.orderId]);
                result = answer("applied");
              }
            } else result = await record(query, command);
            if (result.review) await query("update order_commands set review = $2 where command_id = $1", [command.commandId, result.review]);
            return result;
          });
        },
        async saveCheckoutRequest(request) {
          const value = mistake === "last request wins" ? "$2" : "coalesce(request, $2)";
          const { rows: [row] } = await one(`update orders set request = ${value} where order_id = $1 returning request, session`, [request.orderId, JSON.stringify(request)]);
          return { request: row.request, session: row.session };
        },
        async saveCheckoutSession(orderId, session) {
          const free = mistake === "session replaced" ? "true" : "(session_id is null or session_id = $2)";
          try {
            const { rowCount } = await one(`update orders set session_id = $2, session = $3 where order_id = $1 and ${free}`, [orderId, session.id, JSON.stringify(session)]);
            return rowCount === 1;
          } catch (error) {
            if (error.code === "23505") return false;
            throw error;
          }
        },
        async mayPlayOrPrint(orderId) {
          const OPEN = mistake === "ignores deletion" ? "" : "and deleting_at is null";
          const names = "(r.payment_intent_id = o.payment_intent_id or r.charge_id = o.charge_id)";
          if (mistake === "correct, handover nowait") {
            return tx(async (query) => {
              await query("select 1 from orders where order_id = $1 for share", [orderId]);
              return (await query(`select exists (select 1 from orders o where order_id = $1 and status = 'paid' ${OPEN}
               and not exists (select 1 from stripe_pending r where ${names})
               and not exists (select 1 from stripe_permanent r where ${names})) as ok`, [orderId])).rows[0].ok;
            });
          }
          if (mistake === "two reads") {
            return unit(async (query) => {
              const read = async (table) => (await query(
                `select exists (select 1 from orders o where order_id = $1 and status = 'paid' ${OPEN}
                 and not exists (select 1 from ${table} r where ${names})) as ok`, [orderId])).rows[0].ok;
              return (await read("stripe_permanent")) && (await read("stripe_pending"));
            });
          }
          const { rows } = await one(
            `select exists (select 1 from orders o where order_id = $1 and status = 'paid' ${OPEN}
               and not exists (select 1 from stripe_pending r where ${names})
               and not exists (select 1 from stripe_permanent r where ${names})) as ok`, [orderId]);
          return rows[0].ok;
        },
      };
      return { inbox, orders };
    }

    return {
      worker,
      addOrder: ({ orderId, total }) =>
        admin.query("insert into orders (order_id, amount, currency) values ($1, $2, $3)", [orderId, total.amountMinor, total.currency]).then(() => undefined),
      closeOrder: (orderId, why) =>
        admin.query(why === "canceled" ? "update orders set status = 'canceled' where order_id = $1" : "update orders set deleting_at = now() where order_id = $1", [orderId]).then(() => undefined),
      losePending: (eventId) => admin.query("delete from stripe_pending where event_id = $1", [eventId]).then(() => undefined),
      elapse: (ms) => admin.query("update stripe_inbox set due_at = due_at - $1 * interval '1 millisecond'", [ms]).then(() => undefined),
      inboxRow: async (eventId) => (await admin.query("select lane, status, attempt, note, hold from stripe_inbox where event_id = $1", [eventId])).rows[0] ?? null,
      holds: async ({ paymentIntentId, chargeId }, stage) =>
        (await admin.query(`select distinct hold from stripe_${stage} where payment_intent_id = $1 or charge_id = $2 order by hold`, [paymentIntentId, chargeId])).rows.map((r) => r.hold),
      close: async () => {
        await Promise.all(pools.map((pool) => pool.end()));
        await admin.end();
      },
    };
  };
}
