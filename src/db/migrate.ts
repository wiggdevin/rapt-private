import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { connectionConfigFromEnv } from "./config.js";
import { DatabaseConfigError, safeDbError } from "./errors.js";
import { loadMigrations, MigrationError, type MigrationFile } from "./migrations.js";

/** Any constant shared by every runner. Transaction-scoped, so a crash or a pooler cannot strand it. */
const LOCK_KEY = 7_242_026_123;

export interface MigrationResult {
  applied: string[];
  alreadyApplied: number;
}

/**
 * Forward-only migration runner. Each migration commits together with its checksum row, under an
 * advisory lock, after the recorded history is checked again. Concurrent runners take turns and
 * find nothing left to do. There is no down path: fix a bad migration with a new one.
 */
export async function runMigrations(
  connection: pg.ClientConfig,
  options: { migrations?: MigrationFile[]; log?: (line: string) => void; lockWaitMs?: number } = {},
): Promise<MigrationResult> {
  const migrations = options.migrations ?? loadMigrations();
  const client = new pg.Client({ ...connection, application_name: "rapt-plane-c-migrate", connectionTimeoutMillis: 10_000 });
  // An idle disconnect would otherwise crash the process; the next query reports it.
  client.on("error", () => {});
  await client.connect();
  const applied: string[] = [];
  try {
    for (;;) {
      const tag = await applyNext(client, migrations, options.lockWaitMs ?? 300_000);
      if (tag === null) return { applied, alreadyApplied: migrations.length - applied.length };
      applied.push(tag);
      options.log?.(`applied ${tag}`);
    }
  } finally {
    await client.end().catch(() => {});
  }
}

async function applyNext(client: pg.Client, migrations: MigrationFile[], lockWaitMs: number): Promise<string | null> {
  await client.query("begin");
  let current: string | null = null;
  try {
    await client.query("select set_config('lock_timeout', $1, true), set_config('search_path', 'public', true)", [
      String(lockWaitMs),
    ]);
    await client.query("select pg_advisory_xact_lock($1)", [LOCK_KEY]);
    await client.query("create schema if not exists rapt_migrations");
    await client.query(`create table if not exists rapt_migrations.applied (
      position integer primary key,
      tag text not null unique,
      checksum text not null,
      applied_at timestamptz not null default clock_timestamp()
    )`);
    const { rows } = await client.query<{ position: number; tag: string; checksum: string }>(
      "select position, tag, checksum from rapt_migrations.applied order by position",
    );
    const next = nextMigration(rows, migrations);
    if (next === null) {
      await client.query("commit");
      return null;
    }
    current = next.tag;
    // Waiting long for a table lock would queue all live traffic behind this statement.
    await client.query("select set_config('lock_timeout', '10s', true)");
    await client.query(next.sql);
    await client.query("insert into rapt_migrations.applied (position, tag, checksum) values ($1, $2, $3)", [
      next.position,
      next.tag,
      next.checksum,
    ]);
    const done = await client.query("commit");
    if (done.command !== "COMMIT") throw new MigrationError(`${next.tag} was rolled back`);
    return next.tag;
  } catch (error) {
    await client.query("rollback").catch(() => {});
    if (error instanceof MigrationError || current === null) throw error;
    // Postgres errors can quote row values, so only the code and constraint leave this function.
    const info = safeDbError(error);
    throw new MigrationError(
      `${current} failed and was rolled back (SQLSTATE ${info.sqlState ?? "unknown"}${info.constraint ? `, ${info.constraint}` : ""})`,
    );
  }
}

/** The recorded history must be an exact prefix of the files in this checkout. */
export function nextMigration(
  recorded: ReadonlyArray<{ position: number; tag: string; checksum: string }>,
  migrations: readonly MigrationFile[],
): MigrationFile | null {
  recorded.forEach((row, index) => {
    const file = migrations[index];
    if (!file) throw new MigrationError(`The database has ${row.tag}, which this checkout does not; deploy newer code`);
    if (row.position !== index || row.tag !== file.tag) {
      throw new MigrationError(`Migration history differs at position ${index}: recorded ${row.tag}, found ${file.tag}`);
    }
    if (row.checksum !== file.checksum) {
      throw new MigrationError(`${file.tag} changed after it was applied; restore the file and add a new migration`);
    }
  });
  return migrations[recorded.length] ?? null;
}

async function main(): Promise<void> {
  const result = await runMigrations(connectionConfigFromEnv("DATABASE_DIRECT_URL"), { log: (l) => console.log(l) });
  console.log(`migrations: ${result.applied.length} applied, ${result.alreadyApplied} already there`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error: unknown) => {
    const safe = error instanceof MigrationError || error instanceof DatabaseConfigError;
    console.error(safe ? error.message : `migration failed (SQLSTATE ${safeDbError(error).sqlState ?? "none"})`);
    process.exitCode = 1;
  });
}
