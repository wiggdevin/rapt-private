import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTableConfig, PgTable, pgTable, text } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { findSchemaDrift } from "../../src/db/check.js";
import { runMigrations } from "../../src/db/migrate.js";
import { findDestructiveStatement, loadMigrations, type MigrationFile } from "../../src/db/migrations.js";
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

    it("applies a later migration on top of the existing history", async () => {
      const next = extra(files.length, "create table later (id text);", "later");
      expect((await runMigrations(t.connection(), { migrations: [...files, next] })).applied).toEqual([next.tag]);
    });
  },
  { migrate: false },
);
