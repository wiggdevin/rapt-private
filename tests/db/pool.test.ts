import net from "node:net";
import { inspect } from "node:util";
import { eq, sql, type SQL } from "drizzle-orm";
import { pgTable, text } from "drizzle-orm/pg-core";
import pg from "pg";
import { beforeAll, expect, it, vi } from "vitest";
import { PlaneCDatabase, type PlaneCDatabaseOptions } from "../../src/db/client.js";
import { CommitOutcomeUnknownError, DatabaseBusyError, DatabaseUsageError, PlaneCDatabaseError, violatesConstraint } from "../../src/db/errors.js";
import { describeWithDatabase, expectRefused, type TestDatabase } from "./support.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Kills this database's connections of one application, leaving other test runs on the server alone. */
const terminate = (t: TestDatabase, applicationName: string) =>
  t.sql.query("select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and application_name = $1", [
    applicationName,
  ]);

/**
 * A pool that reaches the server through a proxy. The proxy opens the way after `openAfterMs`, drops every
 * reply once the client has sent `muteAfter`, and never closes a connection by itself.
 */
async function throughProxy(t: TestDatabase, { openAfterMs = 0, muteAfter, ...options }: PlaneCDatabaseOptions & { openAfterMs?: number; muteAfter?: RegExp }) {
  const { port, host } = t.connection();
  const proxy = net.createServer({ allowHalfOpen: true }, (from) => {
    let muted = false;
    const to = net.connect(Number(port ?? 5432), String(host)).on("error", () => {});
    from.on("error", () => {}).on("close", () => to.destroy());
    to.on("data", (reply) => muted || from.write(reply));
    setTimeout(() => {
      from.on("data", (sent) => {
        muted ||= muteAfter?.test(sent.toString("latin1").replace(/^[^]{5}/, "")) ?? false;
        to.write(sent);
      });
    }, openAfterMs).unref();
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  proxy.unref();
  return new PlaneCDatabase({ ...t.connection(), host: "127.0.0.1", port: (proxy.address() as net.AddressInfo).port }, { max: 1, ...options });
}
const limits = sql`select current_setting('statement_timeout') as statement, current_setting('lock_timeout') as lock,
  current_setting('idle_in_transaction_session_timeout') as idle`;

/** A table of the test's own, with a unique index and a check that can refuse a row. */
const people = pgTable("people", { id: text("id").primaryKey(), email: text("email").notNull() });

describeWithDatabase("pooled client", (t) => {
  beforeAll(async () => {
    await t.sql.query(`create table people (
      id text primary key,
      email text not null constraint people_email_lowercase_check check (email = lower(email)));
      create unique index people_email_idx on people (email)`);
  });

  it("runs 600 concurrent units through 4 connections without dropping one", async () => {
    const applicationName = `bound-${t.name}`;
    const pooled = t.open({ max: 4, applicationName, connectTimeoutMs: 1_000 });
    await t.sql.query("create table units (n integer primary key)");
    let peak = 0;
    let polling = true;
    const poll = (async () => {
      while (polling) {
        const { rows } = await t.sql.query<{ n: number }>(
          "select count(*)::int as n from pg_stat_activity where datname = current_database() and application_name = $1",
          [applicationName],
        );
        peak = Math.max(peak, rows[0]?.n ?? 0);
        await sleep(5);
      }
    })();
    const units = Array.from({ length: 600 }, (_, n) =>
      n % 2 === 0
        ? pooled.withTransaction(async (tx) => {
            await tx.execute(sql`select pg_sleep(0.01)`);
            await tx.execute(sql`insert into units values (${n})`);
          })
        : pooled.db.execute(sql`insert into units select ${n}::int from pg_sleep(0.01)`),
    );
    const settled = await Promise.allSettled(units);
    polling = false;
    await poll;
    expect(settled.filter((s) => s.status === "rejected")).toEqual([]);
    const { rows } = await t.sql.query("select count(*)::int as n from units");
    expect(rows[0]).toEqual({ n: 600 });
    // Measured by Postgres, not by the pool's own counters.
    expect(peak).toBe(4);
    expect(pooled.stats()).toMatchObject({ active: 0, waiting: 0 });
    await pooled.close();
  });

  it("refuses work beyond the wait queue instead of piling up", async () => {
    const pooled = t.open({ max: 1, maxWaiting: 2, waitTimeoutMs: 5_000 });
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => pooled.db.execute(sql`select pg_sleep(0.05)`)));
    const refused = results.filter((r) => r.status === "rejected");
    expect(refused).toHaveLength(2);
    await pooled.close();
  });

  it("applies timeouts per transaction and leaves no session state behind", async () => {
    const pooled = t.open({ max: 1, statementTimeoutMs: 1_234 });
    const inside = await pooled.withTransaction((tx) => tx.execute(sql`select current_setting('statement_timeout') as v`));
    expect(inside.rows).toEqual([{ v: "1234ms" }]);
    const after = await pooled.db.execute(sql`select current_setting('statement_timeout') as v`);
    expect(after.rows).toEqual([{ v: "1234ms" }]);
    await expect(
      pooled.withTransaction((tx) => tx.execute(sql`select pg_sleep(5)`), { statementTimeoutMs: 50 }),
    ).rejects.toMatchObject({ sqlState: "57014" });
    expect((await pooled.health()).ok).toBe(true);
    await pooled.close();
  });

  it("retries serialization failures until every increment lands", async () => {
    await t.sql.query("create table tally (id integer primary key, n integer not null); insert into tally values (1, 0)");
    let runs = 0;
    await Promise.all(
      Array.from({ length: 4 }, () =>
        t.database.withTransaction(
          async (tx) => {
            runs++;
            const { rows } = await tx.execute<{ n: number }>(sql`select n from tally where id = 1`);
            await sleep(10);
            await tx.execute(sql`update tally set n = ${(rows[0]?.n ?? 0) + 1} where id = 1`);
          },
          { isolation: "serializable", maxAttempts: 20 },
        ),
      ),
    );
    expect((await t.sql.query("select n from tally")).rows).toEqual([{ n: 4 }]);
    expect(runs).toBeGreaterThan(4);
  });

  it("stops retrying at the bound", async () => {
    let runs = 0;
    await expect(
      t.database.withTransaction(
        async (tx) => {
          runs++;
          await tx.execute(sql`do $$ begin raise exception using errcode = '40001'; end $$`);
        },
        { maxAttempts: 3 },
      ),
    ).rejects.toMatchObject({ sqlState: "40001" });
    expect(runs).toBe(3);
  });

  it("rolls back on error and keeps bound values out of the message", async () => {
    const failure = await t.database
      .withTransaction(async (tx) => {
        await tx.insert(people).values({ id: "c-leak", email: "person@example.test" });
        await tx.insert(people).values({ id: "c-leak2", email: "person@example.test" });
      })
      .catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(PlaneCDatabaseError);
    expect(failure).toMatchObject({ sqlState: "23505", constraint: "people_email_idx" });
    expect(JSON.stringify(failure) + String(failure) + String((failure as Error).stack)).not.toContain("person@");
    expect((await t.sql.query("select 1 from people where id = 'c-leak'")).rowCount).toBe(0);
  });

  it("reports a swallowed statement error instead of pretending to commit", async () => {
    await expect(
      t.database.withTransaction(async (tx) => {
        await tx.execute(sql`select 1/0`).catch(() => {});
      }),
    ).rejects.toThrow(/rolled back/);
  });

  it("refuses nesting and use of the pool inside a transaction", async () => {
    await expect(t.database.withTransaction(() => t.database.withTransaction(async () => 1))).rejects.toThrow(/nested/);
    await expect(t.database.withTransaction(async () => t.database.db.execute(sql`select 1`))).rejects.toThrow();
    expect(() => (t.database.db as unknown as { transaction: () => void }).transaction()).toThrow(/withTransaction/);
  });

  it("does not retry when the connection dies during COMMIT", async () => {
    await t.sql.query(`create table slow_commit (id integer);
      create function slow_commit() returns trigger language plpgsql as $$ begin perform pg_sleep(5); return null; end $$;
      create constraint trigger slow after insert on slow_commit deferrable initially deferred for each row execute function slow_commit();`);
    const pooled = t.open({ max: 1, applicationName: `commit-${t.name}` });
    let runs = 0;
    const work = pooled.withTransaction(async (tx) => {
      runs++;
      await tx.execute(sql`insert into slow_commit values (1)`);
    });
    const outcome = work.catch((e: unknown) => e);
    await sleep(200);
    await terminate(t, `commit-${t.name}`);
    expect(await outcome).toBeInstanceOf(CommitOutcomeUnknownError);
    expect(runs).toBe(1);
    expect((await pooled.health()).ok).toBe(true); // the broken connection was replaced
    await pooled.close();
  });

  it("drains on shutdown, refuses new work, and cuts off work past the grace period", async () => {
    const pooled = t.open({ max: 1 });
    // Drizzle queries start on `then`, so start them now.
    const running = pooled.db.execute(sql`select pg_sleep(0.05)`).then((r) => r);
    const queued = pooled.db.execute(sql`select 1`).then((r) => r);
    const closing = pooled.close();
    await expect(pooled.withTransaction(async () => 1)).rejects.toBeInstanceOf(DatabaseBusyError);
    expect(await closing).toEqual({ drained: true });
    await Promise.all([running, queued]);

    const stuck = t.open({ max: 1 });
    const cut = stuck.withTransaction((tx) => tx.execute(sql`select pg_sleep(8)`)).catch((e: unknown) => e);
    await sleep(100);
    const started = Date.now();
    expect(await stuck.close(50)).toEqual({ drained: false });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(await cut).toBeInstanceOf(Error);

    const single = t.open({ max: 1 });
    const cutToo = single.db.execute(sql`select pg_sleep(8)`).then(() => null, (e: unknown) => e);
    await sleep(100);
    const again = Date.now();
    expect(await single.close(50)).toEqual({ drained: false });
    expect(Date.now() - again).toBeLessThan(3_000);
    expect(await cutToo).toBeInstanceOf(Error);
  });

  it("closes on time while a callback is busy elsewhere, and calls that a rollback", async () => {
    await t.sql.query("create table busy (n integer)");
    const pooled = t.open({ max: 2 });
    const insertThen = (wait: Promise<unknown>) =>
      pooled.withTransaction(async (tx) => {
        await tx.execute(sql`insert into busy values (1)`);
        await wait;
      }).then(() => null, (e: unknown) => e);
    void insertThen(new Promise(() => {})); // never settles
    const slow = insertThen(sleep(600));
    await sleep(100);
    const started = Date.now();
    expect(await pooled.close(50)).toEqual({ drained: false });
    expect(Date.now() - started).toBeLessThan(400);
    expect(await slow).toBeInstanceOf(PlaneCDatabaseError); // definite: COMMIT was never sent
    expect((await t.sql.query("select 1 from busy")).rowCount).toBe(0);
  });

  it("does not start work on a connection that opens after the cut-off", async () => {
    await t.sql.query("create table opened_late (n integer)");
    const pooled = await throughProxy(t, { openAfterMs: 300 });
    const outcome = pooled.db.execute(sql`insert into opened_late values (1)`).then(() => null, (e: unknown) => e);
    await sleep(50);
    const started = Date.now();
    expect(await pooled.close(50)).toEqual({ drained: false });
    // The proxy never closes a connection by itself, so this one was cut off and not asked to end.
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(await outcome).toBeInstanceOf(DatabaseBusyError);
    expect((await t.sql.query("select 1 from opened_late")).rowCount).toBe(0);
  });

  it("closes, and answers for its health, on time while a server does not let it connect", async () => {
    const pooled = await throughProxy(t, { openAfterMs: 60_000, max: 2 });
    const outcome = pooled.db.execute(sql`select 1`).then(() => null, (e: unknown) => e);
    const asked = Date.now();
    expect((await pooled.health(50)).ok).toBe(false);
    expect(Date.now() - asked).toBeLessThan(1_500);
    const started = Date.now();
    expect(await pooled.close(50)).toEqual({ drained: false });
    expect(Date.now() - started).toBeLessThan(3_500); // the connect timeout is 5 s
    expect(await outcome).toBeInstanceOf(PlaneCDatabaseError);
  }, 15_000);

  it("gives up on a server that stops answering, and never uses that connection again", async () => {
    const [silent, noRollback] = await Promise.all([/'silent'/, /^rollback/].map((muteAfter) => throughProxy(t, { muteAfter, statementTimeoutMs: 100 })));
    const started = Date.now();
    const [first, second] = await Promise.all([
      silent!.db.execute(sql`select 'silent'`).then(() => null, (e: unknown) => e),
      noRollback!.db.execute(sql`select 1/0`).then(() => null, (e: unknown) => e),
    ]);
    // One client-side limit of 2.1 s. Asking the silent server for a rollback as well would take two.
    expect(Date.now() - started).toBeLessThan(3_500);
    expect(first).toMatchObject({ name: "PlaneCDatabaseError", sqlState: null });
    expect(second).toMatchObject({ sqlState: "22012" });
    for (const pooled of [silent!, noRollback!]) {
      expect(pooled.stats().open).toBe(0);
      expect((await pooled.db.execute(sql`select 1 as n`)).rows).toEqual([{ n: 1 }]);
      await pooled.close();
    }
  }, 15_000);

  it("keeps a setting that the driver refuses out of the error", async () => {
    const pooled = t.open({ max: 1 });
    vi.stubEnv("PGSSLNEGOTIATION", "not-a-mode");
    try {
      for (const work of [() => pooled.db.execute(sql`select 1`).then((r) => r), () => pooled.withTransaction(async () => 1)]) {
        const failure = await work().catch((e: unknown) => e);
        expect(failure).toBeInstanceOf(PlaneCDatabaseError);
        expect(inspect(failure, { depth: 10, showHidden: true })).not.toContain("not-a-mode");
      }
    } finally {
      vi.unstubAllEnvs();
    }
    expect((await pooled.health()).ok).toBe(true);
    await pooled.close();
  });

  it("refuses a remote server without checked TLS", () => {
    const remote = { host: "db.example.test", user: "u", database: "d" };
    const open = (connection: pg.ClientConfig) => () => new PlaneCDatabase(connection);
    for (const ssl of [undefined, false, true, {}, { rejectUnauthorized: false }, { rejectUnauthorized: true, checkServerIdentity: () => undefined }]) {
      expect(open({ ...remote, ssl }), JSON.stringify(ssl)).toThrow(DatabaseUsageError);
    }
    expect(open({ user: "u" })).toThrow(DatabaseUsageError); // PGHOST would decide
    expect(open({ host: "localhost", connectionString: "postgres://u@db.example.test/d" })).toThrow(DatabaseUsageError);
    expect(open({ ...remote, ssl: { rejectUnauthorized: true } })).not.toThrow();
  });

  it("takes a unit that waited too long, or a health probe, out of the queue", async () => {
    const pooled = t.open({ max: 1, waitTimeoutMs: 100 });
    let finish = () => {};
    const holding = pooled.withTransaction(() => new Promise<void>((resolve) => (finish = resolve)));
    const late = pooled.db.execute(sql`select 1`).then(() => null, (e: unknown) => e);
    expect(await pooled.health(20)).toMatchObject({ ok: false, pool: { active: 1, waiting: 1 } });
    expect(await late).toMatchObject({ name: "DatabaseBusyError", reason: "wait_timeout" });
    expect(pooled.stats()).toMatchObject({ active: 1, waiting: 0 });
    finish();
    await holding;
    // The slot went to nobody who had already left.
    expect(pooled.stats()).toMatchObject({ active: 0, waiting: 0 });
    expect((await pooled.health()).ok).toBe(true);
    await pooled.close();
  });

  it("calls a connection lost before COMMIT a rollback, not an unknown outcome", async () => {
    await t.sql.query("create table idle_too_long (n integer)");
    const outcome = await t.database
      .withTransaction(
        async (tx) => {
          await tx.execute(sql`insert into idle_too_long values (1)`);
          await sleep(300);
        },
        { statementTimeoutMs: 50 },
      )
      .catch((e: unknown) => e);
    expect(outcome).toBeInstanceOf(PlaneCDatabaseError);
    expect((await t.sql.query("select 1 from idle_too_long")).rowCount).toBe(0);
  });

  it("passes the callback's own errors through, even with a database error as the cause", async () => {
    class OutOfStock extends Error {}
    const own = await t.database
      .withTransaction((tx) => tx.execute(sql`select 1/0`).then(() => {}, (cause: unknown) => Promise.reject(new OutOfStock("none left", { cause }))))
      .catch((e: unknown) => e);
    expect(own).toBeInstanceOf(OutOfStock);
    const dead = new PlaneCDatabase({ host: "127.0.0.1", port: 1, user: "u", database: "d" }, { max: 1 });
    await expect(dead.withTransaction(async () => 1)).rejects.toBeInstanceOf(PlaneCDatabaseError);
    await expect(dead.db.execute(sql`select 1`)).rejects.toBeInstanceOf(PlaneCDatabaseError);
    await dead.close();
  });

  it("keeps bound values out of errors from single statements too", async () => {
    const { db } = t.database;
    const relational = Object.values(db.query)[0] as unknown as { findFirst(options: { where: SQL }): Promise<unknown> };
    const row = { id: "c-single", email: "single@example.test" };
    await db.insert(people).values(row);
    const failures = [
      await db.insert(people).values({ ...row, id: "c-single2" }).catch((e: unknown) => e),
      await db.update(people).set({ email: "LOUD@example.test" }).where(eq(people.id, row.id)).catch((e: unknown) => e),
      await db.select({ bad: sql`${"single@example.test"}::integer` }).from(people).catch((e: unknown) => e),
      await db.$count(people, sql`${"single@example.test"}::boolean`).then(() => null, (e: unknown) => e),
      // Any table of the schema file will do: none exists in this database, and the error must be clean as well.
      await relational.findFirst({ where: sql`${"single@example.test"}::boolean` }).catch((e: unknown) => e),
      await db.execute(sql`select ${"single@example.test"}::integer`).then(() => null, (e: unknown) => e),
    ];
    for (const failure of failures) {
      expect(failure).toBeInstanceOf(PlaneCDatabaseError);
      expect(inspect(failure, { depth: 10, showHidden: true })).not.toMatch(/@example/);
    }
    expect(violatesConstraint(failures[0], "people_email_idx")).toBe(true);
    expect(violatesConstraint(failures[1], "people_email_lowercase_check")).toBe(true);
  });

  it("says nothing about the statement when the connection drops under it", async () => {
    const pooled = t.open({ max: 1, applicationName: `drop-${t.name}` });
    const outcome = pooled.db.execute(sql`select pg_sleep(5), ${"single@example.test"}::text`).then(() => null, (e: unknown) => e);
    await sleep(100);
    await terminate(t, `drop-${t.name}`);
    const failure = await outcome;
    expect(failure).toBeInstanceOf(PlaneCDatabaseError);
    expect(inspect(failure, { depth: 10, showHidden: true })).not.toMatch(/@example/);
    expect((await pooled.health()).ok).toBe(true);
    await pooled.close();
  });

  it("never runs a late statement on a connection that has moved on", async () => {
    const pooled = t.open({ max: 1 });
    await t.sql.query("create table late (n integer)");
    let late: Promise<unknown> | undefined;
    await pooled.withTransaction(async (tx) => {
      late = sleep(50).then(() => tx.execute(sql`insert into late values (1)`));
      late.catch(() => {});
    });
    await expect(late).rejects.toBeInstanceOf(DatabaseUsageError);
    // Work started inside may use the pool normally once the transaction is over.
    let after: Promise<unknown> | undefined;
    await pooled.withTransaction(async () => {
      after = sleep(50).then(() => pooled.db.execute(sql`select 1`));
    });
    await after;
    expect((await t.sql.query("select 1 from late")).rowCount).toBe(0);
    await pooled.close();
  });

  it("refuses a timeout of 0 or below, or too long for a timer", async () => {
    for (const name of ["statementTimeoutMs", "lockTimeoutMs", "waitTimeoutMs", "connectTimeoutMs", "idleTimeoutMs"] as const) {
      for (const bad of [0, -1, 1.5, 2 ** 31]) expect(() => t.open({ [name]: bad }), `${name} ${bad}`).toThrow(name);
    }
    await expect(t.database.withTransaction(async () => 1, { statementTimeoutMs: 0 })).rejects.toThrow(/statementTimeoutMs/);
    for (const bad of [0, -1, Infinity]) await expect(t.database.health(bad)).rejects.toThrow(DatabaseUsageError);
  });

  it("runs single statements, transactions and health under limits when the server has none", async () => {
    for (const name of ["statement_timeout", "lock_timeout", "idle_in_transaction_session_timeout"]) {
      expect((await t.sql.query(`show ${name}`)).rows).toEqual([{ [name]: "0" }]);
    }
    const pooled = t.open({ max: 1, statementTimeoutMs: 1_234, lockTimeoutMs: 567 });
    const set = [{ statement: "1234ms", lock: "567ms", idle: "1234ms" }];
    expect((await pooled.db.execute(limits)).rows).toEqual(set);
    expect((await pooled.withTransaction((tx) => tx.execute(limits))).rows).toEqual(set);
    const sent = vi.spyOn(pg.Client.prototype, "query");
    try {
      expect((await pooled.health()).ok).toBe(true);
      expect(sent.mock.calls.map((call) => String(call[0]))).toEqual([
        expect.stringMatching(/^begin .*'statement_timeout', '1234'.*'lock_timeout', '567'.*'idle_in_transaction_session_timeout', '1234'/),
        "select 1",
        "commit",
      ]);
    } finally {
      sent.mockRestore();
    }
    await pooled.close();
  });

  it("cancels a single statement that runs or waits past its limit", async () => {
    await t.sql.query("create table held (n integer); insert into held values (1)");
    const slow = t.open({ max: 1, statementTimeoutMs: 100 });
    await expect(slow.db.execute(sql`select pg_sleep(5)`)).rejects.toMatchObject({ sqlState: "57014" });
    const blocked = t.open({ max: 1, statementTimeoutMs: 2_000, lockTimeoutMs: 100 });
    await t.sql.query("begin; update held set n = 2");
    try {
      await expect(blocked.db.execute(sql`update held set n = 3`)).rejects.toMatchObject({ sqlState: "55P03" });
    } finally {
      await t.sql.query("rollback");
    }
    await slow.close();
    await blocked.close();
  });

  it("hands the connection on with no transaction open and no setting changed", async () => {
    const applicationName = `clean-${t.name}`;
    const pooled = t.open({ max: 1, applicationName, statementTimeoutMs: 100 });
    const raw = (pooled as unknown as { pool: pg.Pool }).pool;
    const work = [
      () => pooled.db.execute(sql`select 1`),
      () => pooled.db.execute(sql`select 1/0`),
      () => pooled.db.execute(sql`select pg_sleep(5)`),
      () => pooled.withTransaction((tx) => tx.execute(sql`select 1`)),
    ];
    for (const run of work) {
      await run().then(undefined, () => {});
      const { rows } = await t.sql.query("select state from pg_stat_activity where datname = current_database() and application_name = $1", [
        applicationName,
      ]);
      expect(rows).toEqual([{ state: "idle" }]);
      const session = await raw.query("select current_setting('statement_timeout') as statement, current_setting('lock_timeout') as lock");
      expect(session.rows).toEqual([{ statement: "0", lock: "0" }]);
    }
    await pooled.close();
  });

  it("calls a single statement whose COMMIT got no answer an unknown outcome", async () => {
    await t.sql.query(`create table slow_single (id integer);
      create function slow_single() returns trigger language plpgsql as $$ begin perform pg_sleep(5); return null; end $$;
      create constraint trigger slow after insert on slow_single deferrable initially deferred for each row execute function slow_single();`);
    const applicationName = `single-commit-${t.name}`;
    const pooled = t.open({ max: 1, applicationName });
    const outcome = pooled.db.execute(sql`insert into slow_single values (1)`).then(() => null, (e: unknown) => e);
    await sleep(200);
    await terminate(t, applicationName);
    expect(await outcome).toBeInstanceOf(CommitOutcomeUnknownError);
    expect((await pooled.health()).ok).toBe(true);
    await pooled.close();
  });

  it("names the rule when a single statement is refused at COMMIT", async () => {
    await t.sql.query("create table late_rule (n integer constraint late_rule_once unique deferrable initially deferred)");
    await t.database.db.execute(sql`insert into late_rule values (1)`);
    await expectRefused(t.database.db.execute(sql`insert into late_rule values (1)`), "late_rule_once");
  });

  it("bounds the number of retries and the wait between them", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0.9999);
    const realTimeout = globalThis.setTimeout;
    const waits: number[] = [];
    // Only the randomised backoff has a fractional delay. It is recorded and skipped.
    const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((done: () => void, ms = 0) => {
      if (Number.isInteger(ms)) return realTimeout(done, ms);
      waits.push(ms);
      return realTimeout(done, 0);
    }) as typeof setTimeout);
    let runs = 0;
    try {
      await expect(
        t.database.withTransaction(
          async (tx) => {
            if (++runs > 50) throw new Error("still retrying");
            await tx.execute(sql`do $$ begin raise exception using errcode = '40001'; end $$`);
          },
          { maxAttempts: 1_000_000 },
        ),
      ).rejects.toMatchObject({ sqlState: "40001" });
    } finally {
      timers.mockRestore();
      random.mockRestore();
    }
    expect(runs).toBe(20);
    expect(Math.max(...waits)).toBeLessThanOrEqual(1_000);
  });

  it("reports every query, on each connection and also when a transaction fails", async () => {
    let queries = 0;
    const counted = t.open({ max: 2, onQuery: () => void queries++ });
    const during = async (work: () => Promise<unknown>) => {
      queries = 0;
      await work();
      return queries;
    };
    const one = () => counted.db.execute(sql`select pg_sleep(0.05)`);
    try {
      // BEGIN with its limits, the statement, COMMIT.
      expect(await during(one)).toBe(3);
      expect(await during(() => Promise.all([one(), one()]))).toBe(6);
      expect(counted.stats().open).toBe(2);
      expect(await during(() => counted.withTransaction(async (tx) => [await tx.execute(sql`select 1`), await tx.execute(sql`select 2`)]))).toBe(4);
      const failing = () => counted.withTransaction((tx) => tx.execute(sql`select 1/0`));
      expect(await during(() => expect(failing()).rejects.toMatchObject({ sqlState: "22012" }))).toBe(3);
    } finally {
      await counted.close(1_000);
    }
  });

  it("gives the caller's function nothing of the query, and leaves connections alone without one", async () => {
    const calls: unknown[][] = [];
    const watched = t.open({ max: 1, onQuery: (...args: unknown[]) => void calls.push(args) });
    const plain = t.open({ max: 1 });
    const connects = (database: PlaneCDatabase) => (Reflect.get(database, "pool") as pg.Pool).listenerCount("connect");
    try {
      await watched.db.execute(sql`select ${"private"}::text`);
      expect(calls).toEqual([[], [], []]);
      expect([connects(watched), connects(plain)]).toEqual([1, 0]);
    } finally {
      await Promise.all([watched.close(1_000), plain.close(1_000)]);
    }
  });

  it("stays usable when the caller's function throws, at any query", async () => {
    let queries = 0;
    let failAt = 0;
    const onQuery = () => {
      if (++queries === failAt) throw new Error("not for the caller");
    };
    const fragile = t.open({ max: 1, waitTimeoutMs: 1_000, onQuery });
    await t.sql.query("create table fragile (n integer)");
    try {
      // At BEGIN, at the statement, and at COMMIT.
      for (const at of [1, 2, 3]) {
        [queries, failAt] = [0, at];
        const failed = fragile.db.execute(sql`insert into fragile values (${at})`);
        await expect(failed).rejects.toBeInstanceOf(at === 3 ? CommitOutcomeUnknownError : PlaneCDatabaseError);
        failAt = 0;
        expect((await fragile.db.execute(sql`select n from fragile`)).rows).toEqual([]);
        expect((await fragile.health()).ok).toBe(true);
      }
      // At ROLLBACK, after a statement that failed. That connection is given up, with the transaction it has open.
      const pid = async () => (await fragile.db.execute(sql`select pg_backend_pid() as pid`)).rows[0]?.["pid"];
      const before = await pid();
      const failed = fragile.withTransaction(async (tx) => {
        await tx.execute(sql`insert into fragile values (4)`);
        [queries, failAt] = [0, 2];
        await tx.execute(sql`select 1 / 0`);
      });
      await expect(failed).rejects.toMatchObject({ sqlState: "22012" });
      expect(queries).toBe(2);
      expect(await pid()).not.toBe(before);
      expect((await fragile.db.execute(sql`select n from fragile`)).rows).toEqual([]);
      expect((await fragile.health()).ok).toBe(true);
    } finally {
      await fragile.close(1_000);
    }
  });

  it("reports an unreachable server as unhealthy rather than throwing", async () => {
    const dead = new PlaneCDatabase({ host: "127.0.0.1", port: 1, user: "u", database: "d" }, { max: 1 });
    expect((await dead.health()).ok).toBe(false);
    await dead.close();
  });

  it("names the refusing constraint through Drizzle's error wrapper", async () => {
    await expectRefused(t.database.db.insert(people).values({ id: "c-up", email: "UPPER@example.test" }), "people_email_lowercase_check");
  });
}, { migrate: false });
