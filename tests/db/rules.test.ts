import { sql } from "drizzle-orm";
import { getTableConfig, PgTable, pgTable, text } from "drizzle-orm/pg-core";
import pg from "pg";
import { expect, it } from "vitest";
import { writeAudit } from "../../src/db/audit.js";
import { newId } from "../../src/db/ids.js";
import { loadMigrations } from "../../src/db/migrations.js";
import * as schema from "../../src/db/schema.js";
import { auditLog } from "../../src/db/schema/audit.js";
import { catalogDrift } from "./catalog.js";
import { describeWithDatabase, expectRefused } from "./support.js";

const tableNames = Object.values<unknown>(schema)
  .filter((v): v is PgTable => v instanceof PgTable)
  .map((table) => getTableConfig(table).name)
  .sort();

/** What rapt_app may do with a whole table that is not of the class `deletable`. */
const rights: Record<string, string> = {
  audit_log: "INSERT,SELECT",
  auth_users: "INSERT,SELECT", // and UPDATE of everything but the id and when it was made
  card_batches: "INSERT,SELECT",
  card_entitlements: "INSERT,SELECT", // and UPDATE of status and the media prefix
  card_withdrawals: "INSERT,SELECT",
  consumed_approvals: "INSERT,SELECT",
  content_approvals: "INSERT,SELECT",
  content_items: "INSERT,SELECT",
  content_posts: "INSERT,SELECT",
  content_revisions: "INSERT,SELECT",
  crm_contact_tags: "DELETE,INSERT,SELECT",
  crm_contacts: "INSERT,SELECT",
  crm_interactions: "INSERT,SELECT",
  crm_notes: "DELETE,INSERT,SELECT",
  crm_tags: "INSERT,SELECT",
  customers: "INSERT,SELECT", // and UPDATE of the email, the name and the Stripe id
  delete_orders: "INSERT,SELECT",
  deletion_incidents: "INSERT,SELECT",
  deletion_receipt_revisions: "INSERT,SELECT",
  deletion_reviews: "INSERT,SELECT",
  deletion_sweeps: "INSERT,SELECT", // and UPDATE of the result
  disputes: "INSERT,SELECT", // and UPDATE of what a later report can change
  edition_pointers: "INSERT,SELECT", // and UPDATE of publication fields and status
  email_events: "INSERT,SELECT",
  email_outbox: "INSERT,SELECT", // and UPDATE of delivery state, lease and acknowledgement fields
  email_suppressions: "INSERT,SELECT", // and UPDATE of reason
  erased_email_hashes: "INSERT,SELECT",
  external_copies: "INSERT,SELECT", // and UPDATE of the confirmation
  inventory_movements: "INSERT,SELECT",
  inventory_reservations: "INSERT,SELECT,UPDATE",
  kept_stripe_commands: "DELETE,INSERT,SELECT",
  media_bucket_identity: "SELECT",
  media_promotions: "INSERT,SELECT", // and UPDATE of the release
  mode_b_jobs: "INSERT,SELECT", // and UPDATE of processing and lease fields
  order_checkouts: "INSERT,SELECT", // and filling in either half of a checkout once
  order_fences: "INSERT,SELECT", // and UPDATE of everything but the id
  order_items: "DELETE,INSERT,SELECT", // and UPDATE of the quantity, the price and whether it is personalized
  order_recipients: "DELETE,INSERT,SELECT", // and UPDATE of everything but the order and the times
  orders: "INSERT,SELECT", // and UPDATE of what no trigger works out and nothing refers to
  payment_restrictions: "INSERT,SELECT",
  payments: "INSERT,SELECT",
  pending_restrictions: "DELETE,INSERT,SELECT",
  print_artworks: "INSERT,SELECT",
  print_inventory: "DELETE,INSERT,SELECT", // and UPDATE of the columns that no trigger maintains
  print_job_items: "INSERT,SELECT", // and filling in the artwork digest once
  print_jobs: "INSERT,SELECT", // and UPDATE of submission, fulfillment and withdrawal fields
  print_parcels: "INSERT,SELECT", // and UPDATE of what the carrier says. They are deleted with the address
  publication_approvals: "INSERT,SELECT", // and UPDATE of decision fields
  qa_decisions: "INSERT,SELECT",
  qa_exceptions: "INSERT,SELECT", // and UPDATE of the claim and the resolution
  qa_review_events: "SELECT",
  refund_totals: "INSERT,SELECT",
  refunds: "INSERT,SELECT", // and UPDATE of what a later report can change
  registered_media_copies: "INSERT,SELECT", // and UPDATE of deleted_at once
  reinstatements: "INSERT,SELECT",
  staging_grants: "INSERT,SELECT",
  staging_upload_grants: "INSERT,SELECT",
  stripe_commands: "INSERT,SELECT",
  stripe_events: "INSERT,SELECT", // and UPDATE of where it is in the work
  stripe_sweep_cursor: "INSERT,SELECT,UPDATE",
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
    for (const value of ['{"count":1.5}', '{"count":1234567890123}', '{"e":"a@example.test"}', '{"order_id":"Jamie Example"}', '{"reason":"Jamie called"}', '{"order_id":"a@example.test"}', '{"count":"3"}', '{"count":{"name":"Jamie"}}', '{"automatic":"yes"}', '["Jamie"]', '{"order_id":null}']) {
      await refuse("audit_log_details_typed", details, [value]);
    }
    await q(details, ['{"order_id":"ord_1","reason":"stale","count":3,"automatic":true}']);
    const target = "insert into audit_log (actor_kind, action, outcome, target_type, target_id) values ('anonymous', 'test.pii', 'denied', $1, $2)";
    for (const id of ["a@example.test", "Jamie Example", "1 Test St"]) await refuse("audit_log_target_id_check", target, ["order", id]);
    await refuse("audit_log_target_type_check", target, ["jamie", "x"]);
  });

  it("audit log: takes ids and listed roles only, in the writer and in the database", async () => {
    const entry = { action: "test.ids", outcome: "denied" } as const;
    const row = "insert into audit_log (actor_kind, action, outcome, actor_id, actor_role, request_id) values ('human', 'test.ids', 'denied', $1, $2, $3)";
    for (const text of ["a@example.test", "Jamie Example", "jamie.example", "", "_x", "u1\n", "x".repeat(129)]) {
      await expect(writeAudit(t.database.db, { ...entry, actor: { id: text, kind: "human" } })).rejects.toThrow("Invalid audit actor id");
      await expect(writeAudit(t.database.db, { ...entry, actor: null, requestId: text })).rejects.toThrow("Invalid audit request id");
      await expect(writeAudit(t.database.db, { ...entry, actor: null, target: { type: "user", id: text } })).rejects.toThrow("Invalid audit target id");
      await expect(writeAudit(t.database.db, { ...entry, actor: { id: "u1", kind: "human", role: text as "owner" } })).rejects.toThrow("Invalid audit actor role");
      await refuse("audit_log_actor_id_check", row, [text, null, null]);
      await refuse("audit_log_actor_role_check", row, ["u1", text, null]);
      await refuse("audit_log_request_id_check", row, ["u1", null, text]);
    }
    await refuse("audit_log_actor_role_check", row, ["u1", "admin", null]);
    for (const role of ["owner", "operator", "agent"] as const) {
      await writeAudit(t.database.db, { ...entry, actor: { id: newId("usr"), kind: "human", role }, requestId: crypto.randomUUID() });
    }
    // System actors have a short name for an id, and no role.
    for (const id of ["bootstrap", "recovery"]) await writeAudit(t.database.db, { ...entry, actor: { id, kind: "system" } });
    expect((await q("select 1 from audit_log where action = 'test.ids'")).rowCount).toBe(5);
  });

  it("audit log: takes listed kinds, outcomes and shapes only", async () => {
    const usual = { actor_kind: "human", actor_id: "u1", actor_role: null, action: "test.shape", outcome: "denied", reason_code: null, details: "{}" };
    const write = (change: Partial<Record<keyof typeof usual, string | null>>) => {
      const row = { ...usual, ...change };
      return [`insert into audit_log (${Object.keys(row).join(", ")}) values ($1, $2, $3, $4, $5, $6, $7)`, Object.values(row)] as const;
    };
    const nobody = { actor_kind: "anonymous", actor_id: null };
    await refuse("audit_log_actor_kind_check", ...write({ actor_kind: "robot" }));
    await refuse("audit_log_actor_check", ...write({ actor_id: null }));
    await refuse("audit_log_actor_check", ...write({ actor_kind: "anonymous" }));
    for (const action of ["", "test", "Test.shape", "test.", ".shape", "test shape", "test.shape\n"]) await refuse("audit_log_action_check", ...write({ action }));
    await refuse("audit_log_outcome_check", ...write({ outcome: "maybe" }));
    for (const reason of ["", "Jamie called", "a@example.test", "x".repeat(121)]) await refuse("audit_log_reason_check", ...write({ reason_code: reason }));
    // Every key and value is a listed one, so only the length can refuse it.
    const ids = ["user", "session", "passkey", "invite", "approval", "order", "order_item", "customer", "contact", "payment", "refund", "dispute", "event", "print_job", "mode_b_job", "copy", "batch", "edition", "receipt", "reinstatement", "reservation", "content", "email", "grant", "request"];
    const long = (count: number) => JSON.stringify(Object.fromEntries(ids.slice(0, count).map((name) => [`${name}_id`, "x".repeat(128)])));
    const tooLong = JSON.stringify({ ...JSON.parse(long(ids.length)), ...Object.fromEntries(["reason", "kind", "status", "vendor", "channel"].map((name) => [name, "x".repeat(64)])) });
    await refuse("audit_log_details_check", ...write({ details: tooLong }));
    for (const change of [{}, nobody, { reason_code: "a:b.c-1" }, { details: long(20) }]) await q(...write(change));
  });

  it("audit log: the database gives the id, whatever the caller supplies", async () => {
    const connection = t.open({ max: 1 });
    const insert = async (client: Pick<typeof connection.db, "execute">, statement: string) =>
      (await client.execute(statement)).rows.map(({ id }) => Number(id))[0]!;
    const plain = "insert into audit_log (actor_kind, action, outcome) values ('anonymous', 'test.id', 'denied') returning id";
    const chosen = (id: number) =>
      plain.replace("(actor_kind", "(id, actor_kind").replace("values (", `overriding system value values (${id}, `);
    try {
      // On a connection that has drawn no number yet, a future number and one that is in use.
      const first = await insert(connection.db, chosen(900_000));
      expect(first).toBeLessThan(1_000);
      const second = await insert(connection.db, chosen(first));
      expect(second).toBeGreaterThan(first);
      // The number that this connection drew last, in a transaction that was rolled back.
      let drawn = 0;
      await expect(connection.withTransaction(async (tx) => {
        drawn = await insert(tx, plain);
        throw new Error("rolled back");
      })).rejects.toThrow("rolled back");
      expect(await insert(connection.db, chosen(drawn))).toBeGreaterThan(drawn);
      // An insert by Drizzle gets the number that is stored.
      const entry = { actorKind: "anonymous", action: "test.returned", outcome: "denied" } as const;
      const [row] = await connection.db.insert(auditLog).values(entry).returning({ id: auditLog.id });
      expect((await q("select id::int from audit_log where action = 'test.returned'")).rows).toEqual([row]);
    } finally {
      await connection.close(1_000);
    }
    // For the owner as well.
    const { rows: owned } = await q(chosen(900_000));
    expect(Number(owned[0].id)).toBeLessThan(1_000);
    const many = "insert into audit_log (actor_kind, action, outcome) select 'anonymous', 'test.many', 'denied' from generate_series(1, 50) n order by n desc returning id";
    const { rows } = await app(many);
    expect(new Set(rows.map(({ id }) => id)).size).toBe(50);
    await denied("select nextval('audit_log_id_seq')");
  });

  it("a function that runs as the owner or guards application tables uses nothing that somebody else put into the public schema", async () => {
    const { rows } = await q("select proname::text as name, proconfig as settings from pg_proc where (prosecdef or proname ~ '^rapt_(auth|inventory|orders|payments|email|crm|erase|content|media|print|qa|stripe|approver|card|consume|edition|publication|reinstatement|restricted|restriction)_') and pronamespace = 'public'::regnamespace order by 1");
    const names = ["rapt_apply_inventory_movement", "rapt_apply_inventory_reservation", "rapt_approver_is_current",
      "rapt_auth_invites_cancel_others", "rapt_auth_invites_guard", "rapt_auth_passkeys_guard", "rapt_auth_passkeys_use_invite", "rapt_auth_users_audit",
      "rapt_card_entitlement_guard", "rapt_consume_approval_guard", "rapt_content_approval_guard", "rapt_content_post_guard",
      "rapt_crm_child_guard", "rapt_crm_contact_guard", "rapt_crm_contact_sweep", "rapt_crm_customer_guard", "rapt_crm_customer_sweep", "rapt_crm_hash_guard", "rapt_crm_hash_sweep", "rapt_crm_live", "rapt_crm_order_live",
      "rapt_edition_pointer_guard",
      "rapt_email_check", "rapt_email_eligibility", "rapt_email_fence_sweep", "rapt_email_outbox_guard", "rapt_email_privacy", "rapt_email_suppression_guard", "rapt_erase_customer",
      "rapt_generated_id", "rapt_inventory_audit", "rapt_inventory_quantity_guard", "rapt_inventory_reserved_names", "rapt_inventory_stamp",
      "rapt_media_check", "rapt_media_copy_guard", "rapt_media_eligibility", "rapt_media_job_guard",
      "rapt_orders_audit", "rapt_orders_customer_guard", "rapt_orders_dates", "rapt_orders_forget_recipient", "rapt_orders_guard", "rapt_orders_line_changed", "rapt_orders_line_guard", "rapt_orders_may_play_or_print", "rapt_orders_need_active", "rapt_orders_recipient_customer", "rapt_orders_recipient_guard", "rapt_outdate_sweeps",
      "rapt_payments_audit", "rapt_payments_created", "rapt_payments_guard", "rapt_payments_handover", "rapt_payments_lock", "rapt_payments_order_paid", "rapt_payments_pay_order", "rapt_payments_report",
      "rapt_print_artworks_guard", "rapt_print_check_claim", "rapt_print_commit_claim", "rapt_print_handover_guard", "rapt_print_job_items_guard", "rapt_print_jobs_guard", "rapt_print_lock_order", "rapt_print_mark_restriction", "rapt_print_need_recipient",
      "rapt_publication_approval_guard", "rapt_qa_clock", "rapt_qa_exception_guard", "rapt_qa_forget_order", "rapt_qa_review_event", "rapt_reinstatement_guard", "rapt_restricted_again", "rapt_restriction_guard", "rapt_stripe_checkout_guard", "rapt_stripe_events_guard", "rapt_stripe_events_restricted"];
    expect(rows).toEqual(names.map((name) => ({ name, settings: ["search_path=pg_catalog, pg_temp"] })));
    // It fits the call in rapt_generated_id better than the real one, which takes a regclass.
    await q("create function public.nextval(text) returns bigint language sql as 'select 900000::bigint'");
    const connection = t.open({ max: 1 }); // One that has not run the trigger yet, and so has no plan of it.
    try {
      const { rows: [row] } = await connection.db.execute("insert into audit_log (actor_kind, action, outcome) values ('anonymous', 'test.shadow', 'denied') returning id::int");
      expect(row!.id).toBeLessThan(1_000);
    } finally {
      await connection.close(1_000);
      await q("drop function public.nextval(text)");
    }
  });

  it("the one row policy of each table is for rapt_app only", async () => {
    const { rows } = await q("select tablename::text as name, roles::text[] as roles from pg_policies where schemaname = 'public' order by tablename");
    expect(rows).toEqual(tableNames.map((name) => ({ name, roles: ["rapt_app"] })));
  });

  it("rapt_app has its three time limits in a migrated database", async () => {
    const { rows } = await q(`select unnest(setconfig) as setting from pg_db_role_setting
      where setdatabase = (select oid from pg_database where datname = current_database()) and setrole = 'rapt_app'::regrole order by 1`);
    expect(rows.map(({ setting }) => setting)).toEqual(["idle_in_transaction_session_timeout=10s", "lock_timeout=5s", "statement_timeout=10s"]);
  });

  it("closes every table and opens it to rapt_app by its class", async () => {
    const tables = await q("select relname as name, relrowsecurity as rls from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' order by 1");
    expect(tables.rows).toEqual(tableNames.map((name) => ({ name, rls: true })));
    const { rows } = await q(`select table_name as name, string_agg(privilege_type, ',' order by privilege_type) as may
      from information_schema.role_table_grants where grantee = 'rapt_app' and table_schema = 'public' group by 1`);
    expect(rows).toEqual(tableNames.map((name) => ({ name, may: rights[name] ?? "DELETE,INSERT,SELECT,UPDATE" })));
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
    await denied("select rapt_generated_id()");
    await denied("select rapt_close('table audit_log')");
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

  it("gives nobody more when every new table, sequence and function is granted to them", async () => {
    const rest = ["anon", "authenticated", "service_role"];
    const everybody = ["rapt_app", ...rest];
    /** Every right on a table, a column or a sequence, and on the functions that work with the owner's rights. */
    const rights = async () => {
      const { rows } = await t.sql.query(
        `select r.name || ' ' || what as may from unnest($1::text[]) as r (name), lateral (
           select c.relname || ' ' || a.privilege_type as what from pg_class c, aclexplode(c.relacl) a
             where c.relnamespace = 'public'::regnamespace and a.grantee = r.name::regrole
           union all select c.relname || '.' || k.attname || ' ' || a.privilege_type from pg_class c join pg_attribute k on k.attrelid = c.oid, aclexplode(k.attacl) a
             where c.relnamespace = 'public'::regnamespace and a.grantee = r.name::regrole
           union all select p.proname from pg_proc p where p.pronamespace = 'public'::regnamespace
             and (p.prosecdef or p.proname in ('rapt_own_table', 'rapt_close')) and has_function_privilege(r.name, p.oid, 'execute')
         ) as found order by 1`,
        [everybody],
      );
      return rows.map(({ may }) => may as string);
    };
    let usual: string[] = [];
    await migrated(everybody.map(role).join(""), async () => void (usual = await rights()));
    expect(usual).toContain("rapt_app audit_log INSERT");
    expect(usual.filter((may) => !may.startsWith("rapt_app ") || may.includes("_seq") || /audit_log (?!INSERT|SELECT)/.test(may))).toEqual([]);
    const grants = ["all on tables", "all on sequences", "execute on functions"].map((what) => `alter default privileges in schema public grant ${what} to ${everybody.join(", ")};`);
    await migrated([...everybody.map(role), ...grants].join(""), async () => expect(await rights()).toEqual(usual));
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
