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

/** Reads the migrations in journal order and refuses gaps, stray files, destructive SQL and transaction control. */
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
    refuseTransactionControl(entry.tag, sql);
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
  const code = searchableSql(sql);
  return DESTRUCTIVE.find(([, pattern]) => pattern.test(code))?.[0] ?? null;
}

/**
 * The runner commits each file together with its history row. A file that ends or replaces that
 * transaction could be applied in part, or recorded without being applied.
 */
export function refuseTransactionControl(tag: string, sql: string): void {
  for (const statement of statements(lex(sql))) {
    const keyword = transactionControl(statement.slice(0, 2).map(word));
    if (keyword) throw new MigrationError(`${tag}.sql contains ${keyword}; the runner owns the transaction of each file`);
  }
}

/**
 * SAVEPOINT and RELEASE change nothing, so they pass. ROLLBACK TO stays inside the transaction but
 * undoes work the file would then be recorded for, so it is refused with every other ROLLBACK.
 */
function transactionControl([first, second]: string[]): string | null {
  switch (first) {
    case "begin":
    case "commit":
    case "end":
    case "abort":
    case "rollback":
      return first.toUpperCase();
    case "start":
      return "START TRANSACTION";
    case "prepare":
      // PREPARE name AS ... only prepares a statement.
      return second === "transaction" ? "PREPARE TRANSACTION" : null;
    default:
      return null;
  }
}

interface Token {
  /** A gap is white space or a comment; a body is a dollar-quoted string. */
  kind: "gap" | "quoted" | "body" | "word" | "symbol";
  text: string;
}

const TOKEN =
  /(\s+|--[^\r\n]*)|(\/\*)|([eE]'(?:\\[\s\S]|''|[^'\\])*'?|'(?:''|[^'])*'?|"(?:""|[^"])*"?)|(\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$)|([A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*)|([\s\S])/y;

/** Just enough of the Postgres lexer to tell SQL from the inside of strings and comments. */
function lex(sql: string): Token[] {
  const tokens: Token[] = [];
  for (let at = 0; at < sql.length; ) {
    TOKEN.lastIndex = at;
    const [text, gap, comment, quoted, tag, name] = TOKEN.exec(sql)!;
    let end = at + text.length;
    if (comment) end = commentEnd(sql, at);
    if (tag) {
      const close = sql.indexOf(tag, end);
      end = close < 0 ? sql.length : close + tag.length;
    }
    const kind = gap || comment ? "gap" : quoted ? "quoted" : tag ? "body" : name ? "word" : "symbol";
    tokens.push({ kind, text: sql.slice(at, end) });
    at = end;
  }
  return tokens;
}

/** Block comments nest in Postgres. */
function commentEnd(sql: string, start: number): number {
  const marks = /\/\*|\*\//g;
  marks.lastIndex = start;
  let depth = 0;
  for (let mark = marks.exec(sql); mark; mark = marks.exec(sql)) {
    depth += mark[0] === "/*" ? 1 : -1;
    if (depth === 0) return marks.lastIndex;
  }
  return sql.length;
}

const word = (token: Token | undefined): string => (token?.kind === "word" ? token.text.toLowerCase() : (token?.text ?? ""));

/** True when the statement is CREATE [OR REPLACE] of one of these kinds. */
const creates = (statement: Token[], kinds: string): boolean =>
  new RegExp(`^create (or replace )?(${kinds}) `).test(statement.slice(0, 4).map(word).join(" ") + " ");

/**
 * Top-level statements, without gaps. A semicolon inside parentheses or inside the BEGIN ATOMIC ...
 * END body of a function does not end one.
 */
function statements(tokens: Token[]): Token[][] {
  const all: Token[][] = [];
  let current: Token[] = [];
  let parens = 0;
  let blocks = 0;
  for (const token of tokens) {
    if (token.kind === "gap") continue;
    const text = word(token);
    const previous = word(current.at(-1));
    if (text === ";" && parens === 0 && blocks === 0) {
      all.push(current);
      current = [];
      continue;
    }
    if (text === "(") parens++;
    else if (text === ")") parens--;
    else if (text === "atomic" && previous === "begin" && creates(current, "function|procedure")) blocks++;
    // After AS or a dot these two are only names.
    else if (blocks > 0 && previous !== "as" && previous !== ".") blocks += text === "case" ? 1 : text === "end" ? -1 : 0;
    current.push(token);
  }
  all.push(current);
  return all;
}

/** The SQL with comments blanked, in DO bodies too, and function bodies emptied. */
function searchableSql(sql: string): string {
  const tokens = lex(sql);
  const skipped = new Set(
    statements(tokens)
      .filter((statement) => creates(statement, "function"))
      .flatMap((statement) => statement.filter((t, i) => t.kind === "body" && word(statement[i - 1]) === "as")),
  );
  return tokens
    .map((token) => {
      if (token.kind === "gap") return " ";
      if (skipped.has(token)) return "''";
      if (token.kind !== "body") return token.text;
      const tag = token.text.slice(0, token.text.indexOf("$", 1) + 1);
      return tag + searchableSql(token.text.slice(tag.length, -tag.length)) + tag;
    })
    .join("");
}
