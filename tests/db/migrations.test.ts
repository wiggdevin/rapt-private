import net from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import pg from "pg";
import { nextMigration, runMigrations } from "../../src/db/migrate.js";
import {
  findDestructiveStatement,
  loadMigrations,
  MigrationError,
  refuseTransactionControl,
  type MigrationFile,
} from "../../src/db/migrations.js";
import { describeWithDatabase } from "./support.js";

const extra = (position: number, sql: string, checksum = "x"): MigrationFile => ({ position, tag: `000${position}_extra`, sql, checksum });

/** Loads a migration folder that holds these files. `journal` lists the tags when it should differ from them, numbered from `firstIdx`. */
function loadFolder(sql: Record<string, string>, journal: string[] = Object.keys(sql), firstIdx = 0): MigrationFile[] {
  const dir = mkdtempSync(join(tmpdir(), "rapt-migrations-"));
  try {
    mkdirSync(join(dir, "meta"));
    writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify({ entries: journal.map((tag, i) => ({ idx: firstIdx + i, tag })) }));
    for (const [tag, text] of Object.entries(sql)) writeFileSync(join(dir, `${tag}.sql`), text);
    return loadMigrations(dir);
  } finally {
    rmSync(dir, { recursive: true });
  }
}

/** A stand-in for the real migrations: a table, then a trigger function that a DELETE scan has to skip. */
const EXAMPLE = {
  "0000_parcels": "create table parcels (id text primary key, grams integer not null check (grams > 0));\n",
  "0001_parcel_rules": `create function parcels_keep() returns trigger language plpgsql as $$
begin
  delete from parcels where grams < 0;
  return null;
end $$;
--> statement-breakpoint
create trigger parcels_keep after insert on parcels for each row execute function parcels_keep();
`,
};

describe("migration files", () => {
  it("loads the files in journal order, with the same checksum for Windows line endings", () => {
    const files = loadFolder(EXAMPLE);
    expect(files.map((f) => [f.position, f.tag])).toEqual([[0, "0000_parcels"], [1, "0001_parcel_rules"]]);
    const windows = loadFolder(Object.fromEntries(Object.entries(EXAMPLE).map(([tag, sql]) => [tag, sql.replaceAll("\n", "\r\n")])));
    expect(windows).toEqual(files);
  });

  it.each([
    ["drop table orders;", "DROP TABLE"],
    ['ALTER TABLE "orders" DROP COLUMN "status";', "DROP COLUMN"],
    ['alter table orders drop "status";', "DROP COLUMN"],
    ["alter table orders drop статус;", "DROP COLUMN"],
    ['alter table orders drop"status";', "DROP COLUMN"],
    ["truncate orders;", "TRUNCATE"],
    ['TRUNCATE"orders";', "TRUNCATE"],
    ["truncate заказы;", "TRUNCATE"],
    ["merge into orders o using old on o.id = old.id when matched then delete;", "MERGE ... THEN DELETE"],
    ["delete from orders;", "DELETE"],
    ["create procedure p() language sql as $$ delete from orders $$;", "DELETE"],
    ["do $$ begin execute 'drop table orders'; end $$;", "DROP TABLE"],
    ["drop function f cascade;", "DROP ... CASCADE"],
    ["alter table t alter column c type integer using 0;", "ALTER COLUMN TYPE ... USING"],
  ])("refuses destructive SQL: %s", (sql, name) => {
    expect(findDestructiveStatement(sql)).toBe(name);
  });

  it.each([
    "alter table orders drop constraint orders_money_check;",
    "alter table orders alter column status drop default;",
    "create function f() returns trigger language plpgsql as $$ begin delete from x; end $$;",
    "-- drop table orders\nselect 1;",
    'alter table orders add column "drop" integer, add column "truncate" integer;',
    "create trigger t before truncate on orders for each statement execute function f();",
  ])("allows: %s", (sql) => {
    expect(findDestructiveStatement(sql)).toBeNull();
  });

  it.each([
    ["CREATE TABLE piece (id int); COMMIT; SELECT 1/0;", "COMMIT"],
    ["CREATE TABLE piece (id int); ROLLBACK;", "ROLLBACK"],
    ["begin;", "BEGIN"],
    ["Start Transaction isolation level serializable;", "START TRANSACTION"],
    ["select 1;\n--> statement-breakpoint\nEND", "END"],
    ["abort work;", "ABORT"],
    ["rollback transaction and chain;", "ROLLBACK"],
    ["savepoint a; create table piece (id int); rollback to a;", "ROLLBACK"],
    ["prepare transaction 'x';", "PREPARE TRANSACTION"],
    ["commit prepared 'x';", "COMMIT"],
    ["rollback prepared 'x';", "ROLLBACK"],
    ["/* a /* nested */ comment */ commit;", "COMMIT"],
    ["select 'a\\'; commit; --';", "COMMIT"],
    ["select E'a\\''; commit;", "COMMIT"],
    ['select 1 as "a;"; commit;', "COMMIT"],
    ["select $a$ $b$ ; $a$; commit;", "COMMIT"],
    ["select 1 as a$x$; commit; select 1 as b$x$;", "COMMIT"],
    ["select E'a'\n'\\''; commit; select '';", "COMMIT"],
    ["select E'a' -- more\n  -- and more\n  '\\''; commit; select '';", "COMMIT"],
    ["select 1 as \u00a0$$; commit; select 1 as \u00a0$$;", "COMMIT"],
    ["select 1 as \u3000$$; commit; select 1 as \u3000$$;", "COMMIT"],
    ["create function f(begin int) returns int language sql return 1; commit;", "COMMIT"],
  ])("refuses transaction control: %s", (sql, keyword) => {
    expect(() => refuseTransactionControl("0009_x", sql)).toThrow(`0009_x.sql contains ${keyword};`);
  });

  it.each([
    "savepoint a; release savepoint a;",
    "do $$ begin perform 1; end $$;",
    "create function f() returns int language plpgsql as $f$ begin return 1; end; $f$;",
    "select case when true then 1\nend;",
    "select 'a'\n'\\'; select '; commit;';",
    "select E'a' '\\'; select '; commit;';",
    "select 'it''s; commit;', E'\\'; commit;', \"; commit;\";",
    "-- commit;\n/* /* */ commit; */ select 1;",
    "prepare p as select 1;",
    "create rule r as on insert to t do also (select 1; select 2);",
  ])("leaves the transaction alone: %s", (sql) => {
    expect(() => refuseTransactionControl("0009_x", sql)).not.toThrow();
  });

  it.each([
    "create function f() returns int language sql begin atomic select 1; end;",
    "create function f() returns int language sql begin atomic select 1 case; end; commit;",
    "create procedure p() begin /* x */ ATOMIC select 1; end;",
  ])("refuses a function body that is not a string: %s", (sql) => {
    expect(() => refuseTransactionControl("0009_x", sql)).toThrow("0009_x.sql contains BEGIN ATOMIC;");
  });

  it("does not let a string that looks like a comment hide destructive SQL", () => {
    expect(findDestructiveStatement("select '/*'; drop table orders; select '*/';")).toBe("DROP TABLE");
    expect(findDestructiveStatement("do $$ begin -- drop table orders\n null; end $$;")).toBeNull();
  });

  it("refuses a recorded migration under another name, even with the same content", () => {
    const [file] = loadFolder(EXAMPLE);
    const recorded = [{ position: 0, tag: "0000_renamed", checksum: file!.checksum }];
    expect(() => nextMigration(recorded, [file!])).toThrow(/history differs at position 0/);
  });

  it("refuses a recorded migration at another position", () => {
    const [file] = loadFolder(EXAMPLE);
    const recorded = [{ position: 1, tag: file!.tag, checksum: file!.checksum }];
    expect(() => nextMigration(recorded, [file!])).toThrow(/history differs at position 0/);
  });

  it("refuses a journal whose numbers do not start at 0", () => {
    expect(() => loadFolder({ "0000_first": "select 1;" }, undefined, 1)).toThrow(/entry 0 is out of order/);
  });

  it.each([
    ["drop table orders;", /would destroy data \(DROP TABLE\)/],
    ["select 1; commit;", /0000_bad\.sql contains COMMIT/],
  ])("refuses a journaled file: %s", (sql, message) => {
    expect(() => loadFolder({ "0000_bad": sql })).toThrow(message);
  });

  it.each([
    ["a file that is not in the journal", { "0000_stray": "select 1;" }, [], /missing from the journal: 0000_stray\.sql/],
    ["a journal entry without its file", {}, ["0000_gone"], /Missing migration file 0000_gone\.sql/],
    ["a badly named entry", { "first": "select 1;" }, ["first"], /out of order or badly named/],
  ])("refuses %s", (_what, sql, journal, message) => {
    expect(() => loadFolder(sql, journal)).toThrow(message);
  });
});

describeWithDatabase("migration runner", (t) => {
  const files = loadFolder(EXAMPLE);
  const migrate = (options: Parameters<typeof runMigrations>[1] = {}) => runMigrations(t.connection(), { migrations: files, ...options });

  it("applies everything from empty once, even with concurrent runners", async () => {
    const results = await Promise.all([1, 2, 3].map(() => migrate()));
    expect(results.flatMap((r) => r.applied).sort()).toEqual(files.map((f) => f.tag));
    const { rows } = await t.sql.query("select tag, checksum from rapt_migrations.applied order by position");
    expect(rows).toEqual(files.map(({ tag, checksum }) => ({ tag, checksum })));
    expect((await migrate()).applied).toEqual([]);
  });

  it("refuses to run when an applied migration was edited", async () => {
    const edited = files.map((f, i) => (i === 0 ? { ...f, checksum: "0".repeat(64) } : f));
    await expect(migrate({ migrations: edited })).rejects.toThrow(/changed after it was applied/);
  });

  it("refuses when the database is ahead of the checkout", async () => {
    await expect(migrate({ migrations: files.slice(0, 1) })).rejects.toThrow(/deploy newer code/);
  });

  it("rolls back a failing migration completely, without quoting row values", async () => {
    const bad = extra(files.length, "create table half_done (id text); insert into half_done values ('secret-value'); alter table half_done add constraint c check (id = 'x');");
    const failure = await migrate({ migrations: [...files, bad] }).catch((e: Error) => e);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("23514");
    expect((failure as Error).message).not.toContain("secret-value");
    const { rows } = await t.sql.query("select to_regclass('public.half_done') as t");
    expect(rows[0]).toEqual({ t: null });
  });

  const absent = async (table: string) => (await t.sql.query("select to_regclass($1) is null as absent", [table])).rows[0].absent;

  it.each(["CREATE TABLE piece (id int); COMMIT; SELECT 1/0;", "CREATE TABLE piece (id int); ROLLBACK;"])(
    "runs and records nothing of a file that controls the transaction: %s",
    async (sql) => {
      const bad = extra(files.length, sql);
      await expect(migrate({ migrations: [...files, bad] })).rejects.toThrow(/contains (COMMIT|ROLLBACK)/);
      expect(await absent("public.piece")).toBe(true);
      const { rows } = await t.sql.query("select 1 from rapt_migrations.applied where tag = $1", [bad.tag]);
      expect(rows).toEqual([]);
    },
  );

  // The commit takes a moment, so that the connection can be cut while it runs.
  const slowCommit = `create table piece (id int);
    create function piece_slow() returns trigger language plpgsql as $$ begin perform pg_sleep(0.3); return null; end $$;
    create constraint trigger piece_slow after insert on piece deferrable initially deferred for each row execute function piece_slow();
    insert into piece values (1);`;

  it.each(["while COMMIT runs", "after COMMIT is stored, before its answer arrives"])(
    "calls the result unknown when the connection is lost %s",
    async (when) => {
      await migrate();
      const all = [...files, extra(files.length, slowCommit)];
      let sent = false;
      const proxy = net.createServer((client) => {
        const server = net.connect(Number(t.connection().port), String(t.connection().host));
        for (const socket of [client, server]) socket.on("error", () => {});
        client.on("data", (chunk) => {
          sent ||= chunk.includes("commit\0");
          server.write(chunk, () => {
            if (sent && when === "while COMMIT runs") client.destroy();
          });
        });
        server.on("data", (chunk) => (sent ? client.destroy() : client.write(chunk)));
        client.on("close", () => server.end());
      });
      await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
      try {
        const connection = { ...t.connection(), host: "127.0.0.1", port: (proxy.address() as net.AddressInfo).port };
        const failure = await runMigrations(connection, { migrations: all }).catch((e: unknown) => e);
        expect(sent).toBe(true);
        expect(failure).toBeInstanceOf(MigrationError);
        expect(String(failure)).toMatch(/0002_extra: .* result is unknown; run the migrations again/);
        expect(String(failure)).not.toContain("rolled back");
        // The next run waits for the lost one. Everything was stored, so it has nothing to do.
        expect(await migrate({ migrations: all })).toEqual({ applied: [], alreadyApplied: all.length });
        expect(await absent("public.piece")).toBe(false);
      } finally {
        proxy.close();
        await t.sql.query("drop table if exists piece; drop function if exists piece_slow; delete from rapt_migrations.applied where tag like '%_extra'");
      }
    },
  );

  it("calls the result unknown when the server ends the connection during COMMIT, and applies the file next time", async () => {
    await migrate();
    const all = [...files, extra(files.length, slowCommit)];
    const run = migrate({ migrations: all }).catch((e: unknown) => e);
    try {
      let ended = 0;
      for (let i = 0; i < 100 && ended === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const { rowCount } = await t.sql.query(
          "select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and query = 'commit' and state = 'active'",
        );
        ended = rowCount ?? 0;
      }
      expect(ended).toBe(1);
      expect(String(await run)).toContain("result is unknown; run the migrations again");
      expect(await absent("public.piece")).toBe(true);
      expect((await migrate({ migrations: all })).applied).toEqual(["0002_extra"]);
    } finally {
      await run;
      await t.sql.query("drop table if exists piece; drop function if exists piece_slow; delete from rapt_migrations.applied where tag like '%_extra'");
    }
  });

  it("still says rolled back when Postgres refuses the COMMIT", async () => {
    const sql = "create table piece (id int unique deferrable initially deferred); insert into piece values (1), (1);";
    await expect(migrate({ migrations: [...files, extra(files.length, sql)] })).rejects.toThrow(/failed and was rolled back \(SQLSTATE 23505/);
    expect(await absent("public.piece")).toBe(true);
  });

  it("does not report a file as applied when COMMIT is answered with ROLLBACK", async () => {
    await migrate();
    const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
    const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      return query.apply(this, args[0] === "commit" ? ["rollback"] : args);
    } as never);
    try {
      await expect(migrate({ migrations: [...files, extra(files.length, "create table piece (id int);")] })).rejects.toThrow("0002_extra was rolled back");
    } finally {
      spy.mockRestore();
    }
    expect(await absent("public.piece")).toBe(true);
  });

  it("cuts off a statement that runs too long, after waiting out the runner ahead of it", async () => {
    const slow = extra(files.length, "create table slow (id text); select pg_sleep(5);");
    const holder = new pg.Client(t.connection());
    await holder.connect();
    try {
      await holder.query("begin; select pg_advisory_xact_lock(7242026123)");
      const run = migrate({ migrations: [...files, slow], statementTimeoutMs: 200 }).catch((e: Error) => e);
      await new Promise((resolve) => setTimeout(resolve, 600));
      await holder.query("commit");
      // 57014 from the file itself: the wait for the lock was longer than the statement limit.
      expect(String(await run)).toContain(`${slow.tag} failed and was rolled back (SQLSTATE 57014)`);
      expect(await absent("public.slow")).toBe(true);
    } finally {
      await holder.end();
    }
  });

  it("gives up waiting for another runner", async () => {
    const holder = new pg.Client(t.connection());
    await holder.connect();
    try {
      await holder.query("begin; select pg_advisory_xact_lock(7242026123)");
      await expect(migrate({ lockWaitMs: 100 })).rejects.toMatchObject({ code: "55P03" });
    } finally {
      await holder.end();
    }
  });

  it.each(["lockWaitMs", "statementTimeoutMs", "idleTimeoutMs"])("refuses %s = 0, which would mean no limit", async (name) => {
    await expect(migrate({ [name]: 0 })).rejects.toThrow(`${name} must be`);
  });

  it("passes on a warning, and reads backslashes in strings the way the check does", async () => {
    await migrate();
    await t.sql.query(`alter database ${t.name} set standard_conforming_strings = off`);
    try {
      const lines: string[] = [];
      const next = extra(files.length, "do $$ begin raise notice 'quiet'; raise warning 'not done'; end $$; create table slash as select '\\' as v; select ';';", "warn");
      await migrate({ migrations: [...files, next], log: (line) => lines.push(line) });
      expect(lines).toEqual(["warning: not done", `applied ${next.tag}`]);
      expect((await t.sql.query("select v from slash")).rows).toEqual([{ v: "\\" }]);
    } finally {
      await t.sql.query(`alter database ${t.name} reset standard_conforming_strings; drop table if exists slash; delete from rapt_migrations.applied where tag like '%_extra'`);
    }
  });

  it("logs what came before a failure, and knows a warning by its code", async () => {
    await migrate();
    const lines: string[] = [];
    const sql = "do $$ begin raise warning 'first'; raise notice 'second' using errcode = '01000'; raise notice 'quiet'; end $$; select 1 / 0";
    const run = migrate({ migrations: [...files, extra(files.length, sql)], log: (line) => lines.push(line) });
    await expect(run).rejects.toThrow(MigrationError);
    expect(lines).toEqual(["warning: first", "warning: second"]);
  });

  it("reports the failed migration even when its log fails too", async () => {
    await migrate();
    const sql = "do $$ begin raise warning 'first'; end $$; select 1 / 0";
    const log = () => {
      throw new Error("log failed");
    };
    await expect(migrate({ migrations: [...files, extra(files.length, sql)], log })).rejects.toThrow(MigrationError);
  });

  it("rejects when its log fails on a warning", async () => {
    await migrate();
    const next = extra(files.length, "do $$ begin raise warning 'not done'; end $$", "warn");
    try {
      const run = migrate({
        migrations: [...files, next],
        log: (line) => {
          if (line.startsWith("warning")) throw new Error("log failed");
        },
      });
      await expect(run).rejects.toThrow("log failed");
    } finally {
      await t.sql.query("delete from rapt_migrations.applied where tag like '%_extra'");
    }
  });

  it("runs every migration with statement, lock and idle limits", async () => {
    const sql = `create table limits as select name, setting::int as ms from pg_settings
      where name in ('statement_timeout', 'lock_timeout', 'idle_in_transaction_session_timeout')`;
    await migrate({ migrations: [...files, extra(files.length, sql, "limits")] });
    const { rows } = await t.sql.query("select name, ms from limits order by name");
    expect(rows).toEqual([
      { name: "idle_in_transaction_session_timeout", ms: 60_000 },
      { name: "lock_timeout", ms: 10_000 },
      { name: "statement_timeout", ms: 900_000 },
    ]);
    await t.sql.query("drop table limits; delete from rapt_migrations.applied where tag like '%_extra'");
  });

  it("applies a later migration on top of the existing history", async () => {
    const next = extra(files.length, "create table later (id text);", "later");
    expect((await migrate({ migrations: [...files, next] })).applied).toEqual([next.tag]);
  });
});
