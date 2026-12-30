import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Same relative position from src/db and dist/db. */
export const MIGRATIONS_DIR = fileURLToPath(new URL("../../drizzle", import.meta.url));

export interface MigrationFile {
  position: number;
  tag: string;
  sql: string;
  /** SHA-256 of the SQL with line endings normalised, so a Windows checkout matches. */
  checksum: string;
}

export class MigrationError extends Error {
  override readonly name = "MigrationError";
}

/** Reads the migrations in journal order and refuses gaps, stray files and destructive SQL. */
export function loadMigrations(dir: string = MIGRATIONS_DIR): MigrationFile[] {
  const journal = JSON.parse(readFileSync(join(dir, "meta", "_journal.json"), "utf8")) as {
    entries: Array<{ idx: number; tag: string }>;
  };
  const files = new Set(readdirSync(dir).filter((f) => f.endsWith(".sql")));
  const migrations = journal.entries.map((entry, position): MigrationFile => {
    if (entry.idx !== position || !/^\d{4}_[a-z0-9_]+$/.test(entry.tag)) {
      throw new MigrationError(`Journal entry ${position} is out of order or badly named`);
    }
    if (!files.delete(`${entry.tag}.sql`)) throw new MigrationError(`Missing migration file ${entry.tag}.sql`);
    const sql = readFileSync(join(dir, `${entry.tag}.sql`), "utf8").replace(/\r\n/g, "\n");
    const destructive = findDestructiveStatement(sql);
    if (destructive) throw new MigrationError(`${entry.tag}.sql would destroy data (${destructive}); write a forward fix instead`);
    return { position, tag: entry.tag, sql, checksum: createHash("sha256").update(sql).digest("hex") };
  });
  if (files.size > 0) throw new MigrationError(`SQL files missing from the journal: ${[...files].sort().join(", ")}`);
  return migrations;
}

const DESTRUCTIVE: Array<[string, RegExp]> = [
  ["DROP TABLE", /\bdrop\s+table\b/i],
  ["DROP COLUMN", /\bdrop\s+column\b/i],
  // ALTER TABLE t DROP col: the COLUMN keyword is optional in Postgres.
  ["DROP COLUMN", /\balter\s+table\b[^;]*?\bdrop\s+(?!constraint\b|column\b|default\b|not\s+null\b|identity\b|expression\b)["\w]/i],
  ["DROP SCHEMA", /\bdrop\s+schema\b/i],
  ["DROP DATABASE", /\bdrop\s+database\b/i],
  ["DROP TYPE", /\bdrop\s+type\b/i],
  ["DROP OWNED", /\bdrop\s+owned\b/i],
  ["DROP ... CASCADE", /\bdrop\b[^;]*\bcascade\b/i],
  ["TRUNCATE", /\btruncate\s+(?!on\b|or\b)["\w]/i],
  ["DELETE", /\bdelete\s+from\b/i],
  ["ALTER COLUMN TYPE ... USING", /\btype\b[^;]*\busing\b/i],
];

/**
 * Names the first data-destroying statement, or null. Bodies of CREATE FUNCTION are skipped (they
 * only run later, as triggers); DO blocks are not. A guard against mistakes, not against an author
 * who hides SQL on purpose, which review has to catch.
 */
export function findDestructiveStatement(sql: string): string | null {
  const code = sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .replace(/(create\s+(?:or\s+replace\s+)?function\b[^;]*?\bas\s+)(\$\w*\$)[\s\S]*?\2/gi, "$1''");
  return DESTRUCTIVE.find(([, pattern]) => pattern.test(code))?.[0] ?? null;
}
