import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { connectionConfigFromEnv, isLocalHost, type Env } from "./config.js";
import { DatabaseConfigError } from "./errors.js";
import { runMigrations } from "./migrate.js";
import { loadMigrations, MIGRATIONS_DIR } from "./migrations.js";
import * as schema from "./schema.js";

/**
 * SQL that `npm run db:generate` would still write: empty when the TypeScript schema and the
 * committed migrations agree. It compares snapshots and needs no database; findCatalogDrift reads
 * the SQL itself.
 */
export async function findSchemaDrift(
  current: Record<string, unknown> = schema,
  dir: string = MIGRATIONS_DIR,
): Promise<string[]> {
  const latest = loadMigrations(dir).at(-1);
  if (!latest) return ["no migrations found"];
  const file = join(dir, "meta", `${latest.tag.slice(0, 4)}_snapshot.json`);
  if (!existsSync(file)) return [`missing snapshot for ${latest.tag}`];
  // Imported here because drizzle-kit is a dev dependency and production never runs this.
  const { generateDrizzleJson, generateMigration } = await import("drizzle-kit/api");
  const snapshot = JSON.parse(readFileSync(file, "utf8")) as Awaited<ReturnType<typeof generateDrizzleJson>>;
  return generateMigration(snapshot, generateDrizzleJson(current, snapshot.id));
}

/** Tables, columns, constraints and indexes of the public schema, one line each. */
const CATALOG = `
  with tables as (
    select oid, relname from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p')
  )
  select 'table ' || relname as line from tables
  union all
  select format('column %s.%s %s%s%s%s', relname, attname, format_type(atttypid, atttypmod),
      case when attnotnull then ' not null' end,
      case when attidentity <> '' then ' identity ' || attidentity::text end,
      case when attgenerated <> '' then ' generated ' else ' default ' end || pg_get_expr(adbin, adrelid))
    from tables
    join pg_attribute a on a.attrelid = tables.oid and attnum > 0 and not attisdropped
    left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  union all
  -- Constraint triggers come from the hand-written rules, which the schema does not describe.
  select format('constraint %s.%s %s', relname, conname, pg_get_constraintdef(c.oid))
    from tables join pg_constraint c on c.conrelid = tables.oid and contype <> 't'
  union all
  select 'index ' || pg_get_indexdef(indexrelid) from tables join pg_index on indrelid = tables.oid`;

async function withClient<T>(config: pg.ClientConfig, body: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ ...config, connectionTimeoutMillis: 10_000, query_timeout: 60_000 });
  client.on("error", () => {});
  await client.connect();
  try {
    return await body(client);
  } finally {
    await client.end().catch(() => {});
  }
}

const catalog = (config: pg.ClientConfig): Promise<string[]> =>
  withClient(config, async (client) => (await client.query<{ line: string }>(CATALOG)).rows.map((r) => r.line));

/**
 * Builds one scratch database from the committed migrations and one from the TypeScript schema and
 * returns what differs, so a change made only in SQL is noticed. Triggers, functions, policies and
 * grants are not compared: the schema has none, and tests/db/rules.test.ts covers them.
 */
export async function findCatalogDrift(
  server: pg.ClientConfig,
  current: Record<string, unknown> = schema,
  dir: string = MIGRATIONS_DIR,
): Promise<string[]> {
  if (!isLocalHost(server.host ?? "")) throw new Error("Scratch databases are only created on a local Postgres");
  const migrations = loadMigrations(dir);
  const { generateDrizzleJson, generateMigration } = await import("drizzle-kit/api");
  const fromSchema = await generateMigration(generateDrizzleJson({}), generateDrizzleJson(current));
  const id = randomBytes(6).toString("hex");
  const [migrated, generated] = [`rapt_check_${id}_migrated`, `rapt_check_${id}_schema`];
  return withClient(server, async (admin) => {
    try {
      for (const name of [migrated, generated]) await admin.query(`create database ${name} template template0`);
      await runMigrations({ ...server, database: migrated }, { migrations });
      await withClient({ ...server, database: generated }, (client) => client.query(fromSchema.join("\n")));
      const have = await catalog({ ...server, database: migrated });
      const want = await catalog({ ...server, database: generated });
      const missing = (from: string[], other: string[], where: string) =>
        from.filter((line) => !other.includes(line)).map((line) => `only in the ${where}: ${line.replace(/\s+/g, " ")}`);
      return [...missing(have, want, "migrations"), ...missing(want, have, "TypeScript schema")].sort();
    } finally {
      for (const name of [migrated, generated]) await admin.query(`drop database if exists ${name} with (force)`);
    }
  });
}

/** The local server to build scratch databases on, or why there is none. CI may not go without. */
export function catalogServer(env: Env = process.env): { server: pg.ClientConfig } | { skipped: string } {
  if (!env["DATABASE_URL"]) {
    if (env["CI"]) throw new DatabaseConfigError("DATABASE_URL must be set in CI: the catalog comparison may not be skipped there");
    return { skipped: "DATABASE_URL is not set" };
  }
  const server = connectionConfigFromEnv("DATABASE_URL", env);
  return isLocalHost(server.host ?? "") ? { server } : { skipped: "DATABASE_URL is not a local server" };
}

async function main(): Promise<void> {
  const drift = await findSchemaDrift();
  const target = catalogServer();
  const catalogDrift = "server" in target ? await findCatalogDrift(target.server) : [];
  if ("skipped" in target) console.log(`catalog comparison skipped: ${target.skipped}; only the snapshot was compared`);
  if (drift.length === 0 && catalogDrift.length === 0) {
    console.log("schema and migrations match");
    return;
  }
  const hint = drift.length > 0 ? 'run "npm run db:generate"' : "the migration SQL was changed by hand; fix it or the schema";
  console.error([`schema and migrations differ; ${hint}`, ...drift, ...catalogDrift].join("\n"));
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "drift check failed");
    process.exitCode = 1;
  });
}
