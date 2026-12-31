import { sql } from "drizzle-orm";
import { getTableConfig, PgTable, pgTable, text } from "drizzle-orm/pg-core";
import pg from "pg";
import { expect, it } from "vitest";
import { writeAudit } from "../../src/db/audit.js";
import { newId } from "../../src/db/ids.js";
import { loadMigrations } from "../../src/db/migrations.js";
import * as schema from "../../src/db/schema.js";
import { catalogDrift } from "./catalog.js";
import { describeWithDatabase, expectRefused } from "./support.js";

const tableNames = Object.values<unknown>(schema)
  .filter((v): v is PgTable => v instanceof PgTable)
  .map((table) => getTableConfig(table).name)
  .sort();

/** What rapt_app may do with a whole table that is not of the class `deletable`. */
const rights: Record<string, string> = {
  audit_log: "INSERT,SELECT",
  delete_orders: "INSERT,SELECT",
  deletion_incidents: "INSERT,SELECT",
  deletion_receipt_revisions: "INSERT,SELECT",
  deletion_sweeps: "INSERT,SELECT", // and UPDATE of the result
  external_copies: "INSERT,SELECT", // and UPDATE of the confirmation
  inventory_movements: "INSERT,SELECT",
  inventory_reservations: "INSERT,SELECT,UPDATE",
  media_promotions: "INSERT,SELECT", // and UPDATE of the release
  order_fences: "INSERT,SELECT", // and UPDATE of everything but the id
  print_inventory: "DELETE,INSERT,SELECT", // and UPDATE of the columns that no trigger maintains
  staging_grants: "INSERT,SELECT",
};

it("makes ids that are safe in a path and do not repeat", () => {
  const ids = Array.from({ length: 1_000 }, () => newId("ord"));
  expect(new Set(ids).size).toBe(1_000);
  for (const id of ids) expect(id).toMatch(/^ord_[0-9a-hjkmnp-tv-z]{26}$/);
  expect(() => newId("Ord/")).toThrow("id prefix");
});

describeWithDatabase("shared rules", (t) => {
  const q = (text: string, values: unknown[] = []) => t.sql.query(text, values);
  const refuse = (rule: string, text: string, values: unknown[] = []) => expectRefused(q(text, values), rule);
  const app = (text: string) => t.database.db.execute(sql.raw(text));
  const denied = (text: string) => expect(app(text), text).rejects.toMatchObject({ sqlState: "42501" });

  it("audit log: takes inserts only, sets its own time, and refuses personal data", async () => {
    await writeAudit(t.database.db, { actor: { id: "u1", kind: "human", role: "owner" }, action: "order.refund", outcome: "allowed", target: { type: "order", id: "o1" } });
    await writeAudit(t.database.db, { actor: null, action: "auth.sign_in", outcome: "denied" });
    const written = await q("select actor_id, actor_kind, actor_role, action, outcome, target_type, target_id, details from audit_log order by id");
    expect(written.rows).toEqual([
      { actor_id: "u1", actor_kind: "human", actor_role: "owner", action: "order.refund", outcome: "allowed", target_type: "order", target_id: "o1", details: {} },
      { actor_id: null, actor_kind: "anonymous", actor_role: null, action: "auth.sign_in", outcome: "denied", target_type: null, target_id: null, details: {} },
    ]);
    // Refused by trigger for the superuser too, and not granted to the application.
    for (const change of ["update audit_log set action = 'x.y'", "delete from audit_log", "truncate audit_log"]) {
      await refuse("append_only", change);
      await denied(change);
    }
    await q("insert into audit_log (occurred_at, actor_kind, action, outcome) values ('2001-01-01', 'anonymous', 'test.time', 'denied')");
    const { rows } = await q("select occurred_at > now() - interval '1 minute' as recent from audit_log where action = 'test.time'");
    expect(rows).toEqual([{ recent: true }]);
    const details = "insert into audit_log (actor_kind, action, outcome, details) values ('anonymous', 'test.pii', 'denied', $1)";
    for (const value of ['{"e":"a@example.test"}', '{"order_id":"Jamie Example"}', '{"reason":"Jamie called"}', '{"order_id":"a@example.test"}', '{"count":"3"}', '{"count":{"name":"Jamie"}}', '{"automatic":"yes"}', '["Jamie"]', '{"order_id":null}']) {
      await refuse("audit_log_details_typed", details, [value]);
    }
    await q(details, ['{"order_id":"ord_1","reason":"stale","count":3,"automatic":true}']);
    const target = "insert into audit_log (actor_kind, action, outcome, target_type, target_id) values ('anonymous', 'test.pii', 'denied', $1, $2)";
    for (const id of ["a@example.test", "Jamie Example", "1 Test St"]) await refuse("audit_log_target_id_check", target, ["order", id]);
    await refuse("audit_log_target_type_check", target, ["jamie", "x"]);
  });

  it("closes every table and opens it to rapt_app by its class", async () => {
    const tables = await q("select relname as name, relrowsecurity as rls from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' order by 1");
    expect(tables.rows).toEqual(tableNames.map((name) => ({ name, rls: true })));
    const { rows } = await q(`select table_name as name, string_agg(privilege_type, ',' order by privilege_type) as may
      from information_schema.role_table_grants where grantee = 'rapt_app' and table_schema = 'public' group by 1`);
    expect(rows).toEqual(tableNames.map((name) => ({ name, may: rights[name] ?? "DELETE,INSERT,SELECT,UPDATE" })));
  });

  it("runs a function with its owner's rights only through a trigger, and with a fixed search path", async () => {
    const { rows } = await q(`select proname as name, has_function_privilege('rapt_app', oid, 'execute') as may, proconfig::text like '%search_path=pg_catalog%' as fixed
      from pg_proc where pronamespace = 'public'::regnamespace and prosecdef order by 1`);
    expect(rows).toEqual(["rapt_apply_inventory_movement", "rapt_apply_inventory_reservation"].map((name) => ({ name, may: false, fixed: true })));
  });

  it("gives each class its own rights, and nothing to a table no migration names", async () => {
    // What each class may do, and the rule that refuses the rest for the superuser.
    const classes: Record<string, { may: string[]; rules: Array<string | null> }> = {
      append_only: { may: ["insert"], rules: ["append_only", "append_only", "append_only"] },
      derived: { may: [], rules: ["append_only", "append_only", "append_only"] },
      keep_rows: { may: ["insert", "update"], rules: [null, "no_delete", "no_delete"] },
      deletable: { may: ["insert", "update", "delete"], rules: [null, null, null] },
    };
    await q("create table theirs (id text)");
    for (const [name, { may, rules }] of Object.entries(classes)) {
      const table = `class_${name}`;
      await q(`create table ${table} (id text, updated_at timestamptz not null default '2001-01-01')`);
      await q("select rapt_own_table($1, $2)", [`public.${table}`, name]);
      await q(`insert into ${table} values ('a')`);
      const { rows } = await app(`select id from ${table}`);
      expect(rows).toEqual([{ id: "a" }]);
      const changes = [`update ${table} set id = 'b'`, `delete from ${table}`, `truncate ${table}`];
      for (const [i, change] of [`insert into ${table} values ('c')`, ...changes].entries()) {
        if (may.includes(["insert", "update", "delete", "truncate"][i]!)) await app(change);
        else await denied(change);
      }
      for (const [i, change] of changes.entries()) {
        await q(`insert into ${table} values ('d')`);
        if (rules[i]) await refuse(rules[i], change);
        else await q(change);
        if (i === 0 && !rules[0]) {
          const touched = await q(`select bool_and(updated_at > now() - interval '1 minute') as touched from ${table} where id = 'b'`);
          expect(touched.rows).toEqual([{ touched: true }]);
        }
      }
    }
    await expect(q("select rapt_own_table('public.theirs', 'anything')")).rejects.toThrow("unknown table class");
    await denied("select * from theirs");
    await denied("select rapt_own_table('public.theirs', 'deletable')");
    const own = await q("select has_function_privilege('rapt_app', 'rapt_own_table(regclass, text)', 'execute') as may");
    expect(own.rows).toEqual([{ may: false }]);
    const { rows } = await q("select relrowsecurity as rls, relacl::text as acl from pg_class where oid = 'theirs'::regclass");
    expect(rows).toEqual([{ rls: false, acl: null }]);
  });

  it("turns a reported time into one that has happened, and asks for read committed", async () => {
    const { rows } = await q(`select rapt_not_future(now() + interval '2 seconds', 'x') <= clock_timestamp() as capped,
      rapt_not_future('2001-01-01', 'x') = '2001-01-01' as kept, rapt_not_future(null, 'x') is null as empty`);
    expect(rows).toEqual([{ capped: true, kept: true, empty: true }]);
    await refuse("not_in_the_future", "select rapt_not_future(now() + interval '1 minute', 'x')");
    await q("select rapt_require_read_committed()");
    await q("begin isolation level repeatable read");
    await refuse("read_committed_required", "select rapt_require_read_committed()");
    await q("rollback");
  });
});

/** Builds the schema of the TypeScript files in the suite's own database and compares it with `migrated`. */
describeWithDatabase("the migrations and the TypeScript schema", (t) => {
  const drift = async (current: Record<string, unknown>) => {
    const empty = `${t.name}_schema`;
    await t.sql.query(`create database ${empty} template template0`);
    const client = new pg.Client({ ...t.connection(), database: empty });
    try {
      await client.connect();
      return await catalogDrift(t.sql, client, current);
    } finally {
      await client.end();
      await t.sql.query(`drop database ${empty} with (force)`);
    }
  };

  it("describe the same tables, columns, constraints and indexes", async () => {
    expect(await drift(schema)).toEqual([]);
  }, 60_000);

  it("are reported when one of them has something the other does not", async () => {
    expect(await drift({ ...schema, extra: pgTable("not_migrated", { id: text("id") }) })).toEqual([
      "only in the TypeScript schema: column not_migrated.id text",
      "only in the TypeScript schema: table not_migrated",
    ]);
    await t.sql.query("alter table audit_log add constraint only_in_sql check (id > 0)");
    expect(await drift(schema)).toEqual(["only in the migrations: constraint audit_log.only_in_sql CHECK ((id > 0))"]);
  }, 60_000);
});

describeWithDatabase("migrating on a server that has its own roles", (t) => {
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
  const role = (name: string) => `do $$ begin if not exists (select 1 from pg_roles where rolname = '${name}') then create role ${name}; end if; end $$;`;

  it("closes the tables and the owner's functions to REST roles that are granted everything new", async () => {
    const rest = ["anon", "authenticated", "service_role"];
    await migrated(`${rest.map(role).join("")} alter default privileges in schema public grant all on tables to ${rest.join(", ")}; alter default privileges in schema public grant all on functions to ${rest.join(", ")};`, async () => {
      const { rows } = await t.sql.query(
        `select r.name, bool_or(has_table_privilege(r.name, c.oid, p.name)) as may
         from unnest($1::text[]) as r (name), pg_class c, unnest(array['select', 'insert', 'update', 'delete', 'truncate']) as p (name)
         where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' group by 1 order by 1`,
        [rest],
      );
      expect(rows).toEqual(rest.map((name) => ({ name, may: false })));
      const functions = await t.sql.query(
        `select r.name, p.proname, has_function_privilege(r.name, p.oid, 'execute') as may from unnest($1::text[]) as r (name), pg_proc p
         where p.pronamespace = 'public'::regnamespace and p.prosecdef`,
        [rest],
      );
      expect(functions.rows.length).toBeGreaterThan(0);
      expect(functions.rows.filter((row) => row.may)).toEqual([]);
    });
  });

  it("works for a database owner who may not change an existing rapt_app", async () => {
    const notices: string[] = [];
    t.sql.on("notice", (notice) => notices.push(notice.message ?? ""));
    const owner = `${t.name}_owner`;
    await migrated(`${role("rapt_app")} create role ${owner} createrole; grant create on database ${t.name} to ${owner}; alter schema public owner to ${owner}; set local role ${owner};`, async () => {
      const { rows } = await t.sql.query("select current_user::text as who, pg_get_userbyid(relowner)::text as owner from pg_class where oid = 'audit_log'::regclass");
      expect(rows).toEqual([{ who: owner, owner }]);
      expect(notices.join("\n")).toContain("rapt_app timeouts not set");
    });
  });
}, { migrate: false });
