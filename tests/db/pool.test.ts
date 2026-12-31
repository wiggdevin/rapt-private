import net from "node:net";
import { inspect } from "node:util";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { connectionConfigFromEnv, poolMaxFromEnv } from "../../src/db/config.js";
import { CommitOutcomeUnknownError, DatabaseBusyError, DatabaseUsageError, PlaneCDatabaseError, violatesConstraint } from "../../src/db/errors.js";
import { customers } from "../../src/db/schema.js";
import { describeWithDatabase, expectRefused, type TestDatabase } from "./support.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Assembled at runtime so no credential-shaped literal is committed.
const url = (host: string, query = "") => `postgres://user:${"pw".repeat(4)}@${host}/db${query}`;

/** Kills this database's connections of one application, leaving other test runs on the server alone. */
const terminate = (t: TestDatabase, applicationName: string) =>
  t.sql.query("select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and application_name = $1", [
    applicationName,
  ]);
const limits = sql`select current_setting('statement_timeout') as statement, current_setting('lock_timeout') as lock,
  current_setting('idle_in_transaction_session_timeout') as idle`;

describe("connection configuration", () => {
  it("requires verified TLS for a remote host and none for a local one", () => {
    expect(connectionConfigFromEnv("DATABASE_URL", { DATABASE_URL: url("db.example.test:6543") })).toMatchObject({
      port: 6543,
      ssl: { rejectUnauthorized: true },
    });
    expect(connectionConfigFromEnv("DATABASE_URL", { DATABASE_URL: url("127.0.0.1:5432") }).ssl).toBe(false);
  });

  it.each(["disable", "no-verify", "prefer", "allow"])("refuses sslmode=%s for a remote host", (mode) => {
    expect(() => connectionConfigFromEnv("DATABASE_URL", { DATABASE_URL: url("db.example.test", `?sslmode=${mode}`) })).toThrow(
      /sslmode/,
    );
  });

  it("never quotes the connection string in an error", () => {
    for (const bad of ["not a url with-secret", "mysql://u:with-secret@h/db", url("h", "?with-secret=1"), "postgres://:with-secret@h/db"]) {
      try {
        connectionConfigFromEnv("DATABASE_URL", { DATABASE_URL: bad });
        expect.unreachable();
      } catch (error) {
        expect((error as Error).message).toContain("DATABASE_URL");
        expect((error as Error).message).not.toContain("with-secret");
      }
    }
    expect(() => connectionConfigFromEnv("DATABASE_DIRECT_URL", {})).toThrow("DATABASE_DIRECT_URL is not set");
  });

  it("validates DATABASE_POOL_MAX", () => {
    expect(poolMaxFromEnv({ DATABASE_POOL_MAX: "12" })).toBe(12);
    for (const bad of ["0", "51", "-1", "1.5", "ten"]) {
      expect(() => poolMaxFromEnv({ DATABASE_POOL_MAX: bad })).toThrow(/DATABASE_POOL_MAX/);
    }
  });
});

describeWithDatabase("pooled client", (t) => {
  it("runs 600 concurrent units through 4 connections without dropping one", async () => {
    const applicationName = `bound-${t.name}`;
    const pooled = t.open({ max: 4, applicationName, connectTimeoutMs: 1_000 });
    await t.sql.query("create table units (n integer primary key); grant all on units to rapt_app");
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
    await t.sql.query("create table tally (id integer primary key, n integer not null); insert into tally values (1, 0); grant all on tally to rapt_app");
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
        await tx.insert(customers).values({ id: "c-leak", email: "person@example.test" });
        await tx.insert(customers).values({ id: "c-leak2", email: "person@example.test" });
      })
      .catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(PlaneCDatabaseError);
    expect(failure).toMatchObject({ sqlState: "23505", constraint: "customers_email_idx" });
    expect(JSON.stringify(failure) + String(failure) + String((failure as Error).stack)).not.toContain("person@");
    expect((await t.sql.query("select 1 from customers where id = 'c-leak'")).rowCount).toBe(0);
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
    await t.sql.query("create table busy (n integer); grant all on busy to rapt_app");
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
    await t.sql.query("create table opened_late (n integer); grant all on opened_late to rapt_app");
    const { port, host } = t.connection();
    const proxy = net.createServer((from) => {
      from.on("error", () => {});
      setTimeout(() => {
        const to = net.connect(Number(port ?? 5432), String(host));
        to.on("error", () => {});
        from.pipe(to).pipe(from);
      }, 300);
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const { PlaneCDatabase } = await import("../../src/db/client.js");
    const pooled = new PlaneCDatabase({ ...t.connection(), host: "127.0.0.1", port: (proxy.address() as net.AddressInfo).port }, { max: 1 });
    const outcome = pooled.db.execute(sql`insert into opened_late values (1)`).then(() => null, (e: unknown) => e);
    await sleep(50);
    expect(await pooled.close(50)).toEqual({ drained: false });
    expect(await outcome).toBeInstanceOf(DatabaseBusyError);
    expect((await t.sql.query("select 1 from opened_late")).rowCount).toBe(0);
    proxy.close();
  });

  it("calls a connection lost before COMMIT a rollback, not an unknown outcome", async () => {
    await t.sql.query("create table idle_too_long (n integer); grant all on idle_too_long to rapt_app");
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
    const { PlaneCDatabase } = await import("../../src/db/client.js");
    const dead = new PlaneCDatabase({ host: "127.0.0.1", port: 1, user: "u", database: "d" }, { max: 1 });
    await expect(dead.withTransaction(async () => 1)).rejects.toBeInstanceOf(PlaneCDatabaseError);
    await expect(dead.db.execute(sql`select 1`)).rejects.toBeInstanceOf(PlaneCDatabaseError);
    await dead.close();
  });

  it("keeps bound values out of errors from single statements too", async () => {
    const { db } = t.database;
    const row = { id: "c-single", email: "single@example.test" };
    await db.insert(customers).values(row);
    const failures = [
      await db.insert(customers).values({ ...row, id: "c-single2" }).catch((e: unknown) => e),
      await db.update(customers).set({ email: "LOUD@example.test" }).where(eq(customers.id, row.id)).catch((e: unknown) => e),
      await db.select({ bad: sql`${"single@example.test"}::integer` }).from(customers).catch((e: unknown) => e),
      await db.$count(customers, sql`${"single@example.test"}::boolean`).then(() => null, (e: unknown) => e),
      await db.query.customers.findFirst({ where: sql`${"single@example.test"}::boolean` }).catch((e: unknown) => e),
      await db.execute(sql`select ${"single@example.test"}::integer`).then(() => null, (e: unknown) => e),
    ];
    for (const failure of failures) {
      expect(failure).toBeInstanceOf(PlaneCDatabaseError);
      expect(inspect(failure, { depth: 10, showHidden: true })).not.toMatch(/@example/);
    }
    expect(violatesConstraint(failures[0], "customers_email_idx")).toBe(true);
    expect(violatesConstraint(failures[1], "customers_email_lowercase_check")).toBe(true);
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
    await t.sql.query("create table late (n integer); grant all on late to rapt_app");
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
    await t.sql.query("create table held (n integer); insert into held values (1); grant all on held to rapt_app");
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
    await t.sql.query(`create table slow_single (id integer); grant all on slow_single to rapt_app;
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
    await t.sql.query("create table late_rule (n integer constraint late_rule_once unique deferrable initially deferred); grant all on late_rule to rapt_app");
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

  it("reports an unreachable server as unhealthy rather than throwing", async () => {
    const { PlaneCDatabase } = await import("../../src/db/client.js");
    const dead = new PlaneCDatabase({ host: "127.0.0.1", port: 1, user: "u", database: "d" }, { max: 1 });
    expect((await dead.health()).ok).toBe(false);
    await dead.close();
  });

  it("names the refusing constraint through Drizzle's error wrapper", async () => {
    await expectRefused(t.database.db.insert(customers).values({ id: "c-up", email: "UPPER@example.test" }), "customers_email_lowercase_check");
  });
});
