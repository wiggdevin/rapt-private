import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTableConfig, PgTable, pgTable, text } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import pg from "pg";
import { catalogServer, findCatalogDrift, findSchemaDrift } from "../../src/db/check.js";
import { nextMigration, runMigrations } from "../../src/db/migrate.js";
import {
  findDestructiveStatement,
  loadMigrations,
  MIGRATIONS_DIR,
  MigrationError,
  refuseTransactionControl,
  type MigrationFile,
} from "../../src/db/migrations.js";
import * as schema from "../../src/db/schema.js";
import { describeWithDatabase } from "./support.js";

const tables = Object.values<unknown>(schema).filter((v): v is PgTable => v instanceof PgTable);
const extra = (position: number, sql: string, checksum = "x"): MigrationFile => ({ position, tag: `000${position}_extra`, sql, checksum });

describe("schema and migration files", () => {
  it("have no drift", async () => {
    expect(await findSchemaDrift()).toEqual([]);
  });

  it("reports drift when a table is added without a migration", async () => {
    const drift = await findSchemaDrift({ ...schema, extra: pgTable("not_migrated", { id: text("id").primaryKey() }) });
    expect(drift.join("\n")).toContain('CREATE TABLE "not_migrated"');
  });

  it.each([
    ["drop table orders;", "DROP TABLE"],
    ['ALTER TABLE "orders" DROP COLUMN "status";', "DROP COLUMN"],
    ['alter table orders drop "status";', "DROP COLUMN"],
    ["truncate orders;", "TRUNCATE"],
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
    "create trigger t before truncate on orders for each statement execute function f();",
  ])("allows: %s", (sql) => {
    expect(findDestructiveStatement(sql)).toBeNull();
  });

  it("says why the catalog comparison is skipped, and does not skip it in CI", () => {
    expect(catalogServer({})).toEqual({ skipped: "DATABASE_URL is not set" });
    expect(catalogServer({ DATABASE_URL: "postgres://u@db.example.com/x" })).toEqual({ skipped: "DATABASE_URL is not a local server" });
    expect(catalogServer({ DATABASE_URL: "postgres://u@127.0.0.1/x", CI: "true" })).toHaveProperty("server.database", "x");
    expect(() => catalogServer({ CI: "true" })).toThrow(/may not be skipped/);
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
    const [file] = loadMigrations();
    const recorded = [{ position: 0, tag: "0000_renamed", checksum: file!.checksum }];
    expect(() => nextMigration(recorded, [file!])).toThrow(/history differs at position 0/);
  });

  it.each([
    ["drop table orders;", /would destroy data \(DROP TABLE\)/],
    ["select 1; commit;", /0000_bad\.sql contains COMMIT/],
  ])("refuses a journaled file: %s", (sql, message) => {
    const dir = mkdtempSync(join(tmpdir(), "rapt-migrations-"));
    try {
      mkdirSync(join(dir, "meta"));
      writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify({ entries: [{ idx: 0, tag: "0000_bad" }] }));
      writeFileSync(join(dir, "0000_bad.sql"), sql);
      expect(() => loadMigrations(dir)).toThrow(message);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("refuses a SQL file that is not in the journal", () => {
    const dir = mkdtempSync(join(tmpdir(), "rapt-migrations-"));
    try {
      mkdirSync(join(dir, "meta"));
      writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify({ entries: [] }));
      writeFileSync(join(dir, "0000_stray.sql"), "select 1;");
      expect(() => loadMigrations(dir)).toThrow(/missing from the journal/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describeWithDatabase(
  "migration runner",
  (t) => {
    const files = loadMigrations();

    it("applies everything from empty once, even with concurrent runners", async () => {
      const results = await Promise.all([1, 2, 3].map(() => runMigrations(t.connection())));
      expect(results.flatMap((r) => r.applied).sort()).toEqual(files.map((f) => f.tag));
      const { rows } = await t.sql.query("select tag, checksum from rapt_migrations.applied order by position");
      expect(rows).toEqual(files.map(({ tag, checksum }) => ({ tag, checksum })));
      expect((await runMigrations(t.connection())).applied).toEqual([]);
    });

    it("created every table and column in the Drizzle schema", async () => {
      const { rows } = await t.sql.query<{ name: string }>(
        "select table_name || '.' || column_name as name from information_schema.columns where table_schema = 'public'",
      );
      const expected = tables.flatMap((table) => {
        const config = getTableConfig(table);
        return config.columns.map((c) => `${config.name}.${c.name}`);
      });
      expect(rows.map((r) => r.name).sort()).toEqual(expected.sort());
    });

    it("refuses to run when an applied migration was edited", async () => {
      const edited = files.map((f, i) => (i === 0 ? { ...f, checksum: "0".repeat(64) } : f));
      await expect(runMigrations(t.connection(), { migrations: edited })).rejects.toThrow(/changed after it was applied/);
    });

    it("refuses when the database is ahead of the checkout", async () => {
      await expect(runMigrations(t.connection(), { migrations: files.slice(0, 1) })).rejects.toThrow(/deploy newer code/);
    });

    it("rolls back a failing migration completely, without quoting row values", async () => {
      const bad = extra(files.length, "create table half_done (id text); insert into half_done values ('secret-value'); alter table half_done add constraint c check (id = 'x');");
      const failure = await runMigrations(t.connection(), { migrations: [...files, bad] }).catch((e: Error) => e);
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
        await expect(runMigrations(t.connection(), { migrations: [...files, bad] })).rejects.toThrow(/contains (COMMIT|ROLLBACK)/);
        expect(await absent("public.piece")).toBe(true);
        const { rows } = await t.sql.query("select 1 from rapt_migrations.applied where tag = $1", [bad.tag]);
        expect(rows).toEqual([]);
      },
    );

    it("cuts off a statement that runs too long, after waiting out the runner ahead of it", async () => {
      const slow = extra(files.length, "create table slow (id text); select pg_sleep(5);");
      const holder = new pg.Client(t.connection());
      await holder.connect();
      try {
        await holder.query("begin; select pg_advisory_xact_lock(7242026123)");
        const run = runMigrations(t.connection(), { migrations: [...files, slow], statementTimeoutMs: 200 }).catch((e: Error) => e);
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
        await expect(runMigrations(t.connection(), { lockWaitMs: 100 })).rejects.toMatchObject({ code: "55P03" });
      } finally {
        await holder.end();
      }
    });

    it.each(["lockWaitMs", "statementTimeoutMs", "idleTimeoutMs"])("refuses %s = 0, which would mean no limit", async (name) => {
      await expect(runMigrations(t.connection(), { [name]: 0 })).rejects.toThrow(`${name} must be`);
    });

    it("passes on a warning, and reads backslashes in strings the way the check does", async () => {
      await runMigrations(t.connection());
      await t.sql.query(`alter database ${t.name} set standard_conforming_strings = off`);
      try {
        const lines: string[] = [];
        const next = extra(files.length, "do $$ begin raise notice 'quiet'; raise warning 'not done'; end $$; create table slash as select '\\' as v; select ';';", "warn");
        await runMigrations(t.connection(), { migrations: [...files, next], log: (line) => lines.push(line) });
        expect(lines).toEqual(["warning: not done", `applied ${next.tag}`]);
        expect((await t.sql.query("select v from slash")).rows).toEqual([{ v: "\\" }]);
      } finally {
        await t.sql.query(`alter database ${t.name} reset standard_conforming_strings; drop table if exists slash; delete from rapt_migrations.applied where tag like '%_extra'`);
      }
    });

    it("logs what came before a failure, and knows a warning by its code", async () => {
      await runMigrations(t.connection());
      const lines: string[] = [];
      const sql = "do $$ begin raise warning 'first'; raise notice 'second' using errcode = '01000'; raise notice 'quiet'; end $$; select 1 / 0";
      const run = runMigrations(t.connection(), { migrations: [...files, extra(files.length, sql)], log: (line) => lines.push(line) });
      await expect(run).rejects.toThrow(MigrationError);
      expect(lines).toEqual(["warning: first", "warning: second"]);
    });

    it("reports the failed migration even when its log fails too", async () => {
      await runMigrations(t.connection());
      const sql = "do $$ begin raise warning 'first'; end $$; select 1 / 0";
      const log = () => {
        throw new Error("log failed");
      };
      await expect(runMigrations(t.connection(), { migrations: [...files, extra(files.length, sql)], log })).rejects.toThrow(MigrationError);
    });

    it("rejects when its log fails on a warning", async () => {
      await runMigrations(t.connection());
      const next = extra(files.length, "do $$ begin raise warning 'not done'; end $$", "warn");
      try {
        const run = runMigrations(t.connection(), {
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
      await runMigrations(t.connection(), { migrations: [...files, extra(files.length, sql, "limits")] });
      const { rows } = await t.sql.query("select name, ms from limits order by name");
      expect(rows).toEqual([
        { name: "idle_in_transaction_session_timeout", ms: 60_000 },
        { name: "lock_timeout", ms: 10_000 },
        { name: "statement_timeout", ms: 900_000 },
      ]);
      await t.sql.query("drop table limits; delete from rapt_migrations.applied where tag like '%_extra'");
    });

    it("finds no difference between the migrated catalog and the schema", async () => {
      expect(await findCatalogDrift(t.connection())).toEqual([]);
    }, 60_000);

    it("reports a check that was changed only in SQL", async () => {
      const dir = mkdtempSync(join(tmpdir(), "rapt-migrations-"));
      try {
        cpSync(MIGRATIONS_DIR, dir, { recursive: true });
        const file = join(dir, `${files[0]!.tag}.sql`);
        const sql = readFileSync(file, "utf8");
        expect(sql).toContain("CHECK (amount_cents > 0)");
        writeFileSync(file, sql.replace("CHECK (amount_cents > 0)", "CHECK (amount_cents >= 0)"));
        expect(await findSchemaDrift(schema, dir)).toEqual([]);
        const drift = await findCatalogDrift(t.connection(), schema, dir);
        expect(drift).toHaveLength(2);
        for (const line of drift) expect(line).toContain("constraint refunds.refunds_amount_check");
      } finally {
        rmSync(dir, { recursive: true });
      }
    }, 60_000);

    it("applies a later migration on top of the existing history", async () => {
      const next = extra(files.length, "create table later (id text);", "later");
      expect((await runMigrations(t.connection(), { migrations: [...files, next] })).applied).toEqual([next.tag]);
    });
  },
  { migrate: false },
);

describeWithDatabase(
  "migrating on a server that has its own roles",
  (t) => {
    /** Everything happens in one transaction that is rolled back, because roles belong to the whole server. */
    const migrated = async (before: string, check: () => Promise<void>) => {
      await t.sql.query("begin");
      try {
        await t.sql.query(before);
        for (const file of loadMigrations()) await t.sql.query(file.sql);
        await check();
      } finally {
        await t.sql.query("rollback");
      }
    };
    const role = (name: string, options = "") =>
      `do $$ begin if not exists (select 1 from pg_roles where rolname = '${name}') then create role ${name} ${options}; end if; end $$;`;

    it("keeps the promotion counter from REST roles that are granted every new function", async () => {
      const rest = ["anon", "authenticated", "service_role"];
      await migrated(`${rest.map((name) => role(name)).join("")} alter default privileges in schema public grant execute on functions to ${rest.join(", ")};`, async () => {
        const { rows } = await t.sql.query(
          `select r.name, p.proname, has_function_privilege(r.name, p.oid, 'execute') as may
           from unnest($1::text[]) as r (name), pg_proc p where p.proname in ('rapt_acquire_promotion_slot', 'rapt_release_promotion_slot') order by 1, 2`,
          [[...rest, "rapt_app"]],
        );
        expect(rows).toHaveLength(8);
        for (const row of rows) expect(row).toMatchObject({ may: row.name === "rapt_app" });
      });
    });

    it("works for a database owner who may not change an existing rapt_app", async () => {
      const notices: string[] = [];
      t.sql.on("notice", (notice) => notices.push(notice.message ?? ""));
      const owner = `${t.name}_owner`;
      await migrated(`${role("rapt_app")} create role ${owner} createrole; grant create on database ${t.name} to ${owner}; alter schema public owner to ${owner}; set local role ${owner};`, async () => {
        const { rows } = await t.sql.query("select current_user::text as who, pg_get_userbyid(relowner)::text as owner from pg_class where oid = 'orders'::regclass");
        expect(rows).toEqual([{ who: owner, owner }]);
        expect(notices.join("\n")).toContain("rapt_app timeouts not set");
      });
    });
  },
  { migrate: false },
);
