import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { connectionConfigFromEnv } from "./config.js";
import { DatabaseConfigError, safeDbError } from "./errors.js";
import { checkMigration, loadMigrations, MigrationError, type MigrationFile } from "./migrations.js";
import { watchQueries } from "./on-query.js";

/** Any constant shared by every runner. Transaction-scoped, so a crash or a pooler cannot strand it. */
const LOCK_KEY = 7_242_026_123;

/** A migration may rewrite a large table, but nothing here runs without a limit. */
const DEFAULT_TIMEOUTS = { lockWaitMs: 300_000, statementTimeoutMs: 900_000, idleTimeoutMs: 60_000 };
/** Client-side limit for the one statement sent before the server-side limits exist. */
const OPEN_TIMEOUT_MS = 10_000;
type Timeouts = typeof DEFAULT_TIMEOUTS;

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
  options: { migrations?: MigrationFile[]; log?: (line: string) => void; onQuery?: () => void } & Partial<Timeouts> = {},
): Promise<MigrationResult> {
  const migrations = options.migrations ?? loadMigrations();
  for (const file of migrations) checkMigration(file.tag, file.sql);
  const timeouts = timeoutsFrom(options);
  const client = new pg.Client({ ...connection, application_name: "rapt-plane-c-migrate", connectionTimeoutMillis: 10_000 });
  watchQueries(client, { onQuery: options.onQuery });
  // An idle disconnect would otherwise crash the process; the next query reports it.
  client.on("error", () => {});
  // A migration can go on after something it could not do; whoever runs it has to know. The severity
  // comes in the server's language, the code (class 01) does not.
  const warnings: string[] = [];
  client.on("notice", (notice) => {
    if (notice.severity === "WARNING" || notice.code?.startsWith("01")) warnings.push(`warning: ${notice.message}`);
  });
  const logWarnings = () => {
    for (const line of warnings.splice(0)) options.log?.(line);
  };
  await client.connect();
  const applied: string[] = [];
  try {
    for (;;) {
      const tag = await applyNext(client, migrations, timeouts);
      logWarnings();
      if (tag === null) return { applied, alreadyApplied: migrations.length - applied.length };
      applied.push(tag);
      options.log?.(`applied ${tag}`);
    }
  } catch (error) {
    try {
      logWarnings();
    } catch {
      // The failure itself matters more.
    }
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

/** Postgres reads 0 as no limit, so only whole positive milliseconds pass. */
function timeoutsFrom(options: Partial<Timeouts>): Timeouts {
  const timeouts = { ...DEFAULT_TIMEOUTS };
  for (const name of Object.keys(timeouts) as Array<keyof Timeouts>) {
    const value = options[name] ?? timeouts[name];
    if (!Number.isInteger(value) || value < 1 || value > 2_000_000_000) {
      throw new MigrationError(`${name} must be a whole number of milliseconds, at least 1`);
    }
    timeouts[name] = value;
  }
  return timeouts;
}

async function applyNext(client: pg.Client, migrations: MigrationFile[], timeouts: Timeouts): Promise<string | null> {
  const { lockWaitMs, statementTimeoutMs, idleTimeoutMs } = timeouts;
  // One round trip, so no transaction is ever open without its limits. The statement limit is above
  // the lock wait until the lock is held. With the string setting, Postgres reads the file as lex() does.
  const open: pg.QueryConfig & { query_timeout: number } = {
    text: `begin;
      set local lock_timeout = ${lockWaitMs};
      set local statement_timeout = ${lockWaitMs + 5_000};
      set local idle_in_transaction_session_timeout = ${idleTimeoutMs};
      set local standard_conforming_strings = on;
      set local search_path = public`,
    query_timeout: OPEN_TIMEOUT_MS,
  };
  await client.query(open);
  let current: string | null = null;
  try {
    await client.query("select pg_advisory_xact_lock($1)", [LOCK_KEY]);
    await client.query("select set_config('statement_timeout', $1, true)", [String(statementTimeoutMs)]);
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
      await commit(client, "The check of the migration history");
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
    await commit(client, next.tag);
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

/**
 * Once COMMIT is sent, only an ordinary error from Postgres says that it did not happen. A lost connection
 * says nothing, and neither do the codes about one (08, 57P) or 40003, which means exactly that. Postgres
 * translates the severity, so on a server in another language more reads as unknown; the next run settles it.
 */
async function commit(client: pg.Client, what: string): Promise<void> {
  const done = await client.query("commit").catch((error: unknown) => {
    const refused = error instanceof pg.DatabaseError && error.severity === "ERROR" && error.code;
    if (refused && !/^(08|57P|40003)/.test(refused)) throw error;
    throw new MigrationError(`${what}: COMMIT was not confirmed, so the result is unknown; run the migrations again`);
  });
  if (done.command !== "COMMIT") throw new MigrationError(`${what} was rolled back`);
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
