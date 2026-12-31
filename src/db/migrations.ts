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
    checkMigration(entry.tag, sql);
    return { position, tag: entry.tag, sql, checksum: createHash("sha256").update(sql).digest("hex") };
  });
  if (files.size > 0) throw new MigrationError(`SQL files missing from the journal: ${[...files].sort().join(", ")}`);
  return migrations;
}

/**
 * Refuses a file that could destroy data or that controls its own transaction. Every migration passes
 * here before anything runs, whether it comes from the folder or from the caller. A guard against
 * mistakes, not against an author who hides SQL on purpose, which review has to catch.
 */
export function checkMigration(tag: string, sql: string): void {
  const destructive = findDestructiveStatement(sql);
  if (destructive) throw new MigrationError(`${tag}.sql would destroy data (${destructive}); write a forward fix instead`);
  refuseTransactionControl(tag, sql);
}

/** The first statement the rule refuses, or null. */
function findDestructiveStatement(sql: string): string | null {
  let statement: string[] = [];
  for (const text of [...searchableTokens(sql), ";"]) {
    if (text !== ";") {
      statement.push(text);
      continue;
    }
    for (let i = 0; i < statement.length; i++) {
      const refused = refusedAt(statement, i);
      if (refused) return refused;
    }
    statement = [];
  }
  return null;
}

const DROPPABLE = new Set(["trigger", "function", "procedure", "index", "view", "policy", "rule"]);
/** Stands where a string begins or ends, so that words on both sides of it are not neighbours. */
const EDGE = "'";
/** What stands before the first word of a statement. Nothing does at the start and after a semicolon. */
const BEFORE_STATEMENT = new Set([undefined, EDGE, "begin", "then", "else", "loop"]);

/**
 * Refuses by word and permits by exact sequence, so what this does not know is refused: a statement
 * refused by mistake costs a rename, one accepted by mistake costs data.
 */
function refusedAt(statement: string[], i: number): string | null {
  const [before, text, next] = [statement[i - 1], statement[i], statement[i + 1]];
  switch (text) {
    case "drop":
      if (!mayDrop(statement, i)) return /^[a-z]/.test(next ?? "") ? `DROP ${next!.toUpperCase()}` : "DROP";
      return statement.includes("cascade", i) ? "DROP ... CASCADE" : null;
    case "truncate": {
      const event = ["before", "after", "or"].includes(before ?? "") && ["on", "or"].includes(next ?? "");
      const granted = statement.slice(0, i).some((t) => t === "grant" || t === "revoke");
      return event || (granted && ["on", ","].includes(next ?? "")) ? null : "TRUNCATE";
    }
    case "delete":
      return next === "from" ? "DELETE FROM" : before === "then" ? "THEN DELETE" : null;
    case "refresh":
      return statement.slice(i).join(" ").includes(" with no data") ? "REFRESH ... WITH NO DATA" : null;
    case "type":
      // Also when it would lose nothing: which conversions do is not for this check to know.
      return statement.includes("using", i) ? "ALTER COLUMN TYPE ... USING" : null;
    default:
      return null;
  }
}

function mayDrop(statement: string[], i: number): boolean {
  const [next, afterNext] = [statement[i + 1] ?? "", statement[i + 2]];
  if (next === "constraint") return true;
  // After ALTER TABLE t, all of these are ordinary column names. A semicolon in a string can hide the
  // ALTER, so the DROP has to be the first word of its statement too.
  if (DROPPABLE.has(next)) return BEFORE_STATEMENT.has(statement[i - 1]) && !statement.slice(0, i).includes("alter");
  if (["default", "identity", "expression"].includes(next) || (next === "not" && afterNext === "null")) {
    const start = statement[i - 2] === "column" ? i - 3 : i - 2;
    return statement[start] === "alter" && /^["a-z_\u0080-\uffff]/.test(statement[i - 1]!);
  }
  return false;
}

/**
 * The runner commits each file together with its history row. A file that ends or replaces that
 * transaction could be applied in part, or recorded without being applied.
 */
function refuseTransactionControl(tag: string, sql: string): void {
  const tokens = lex(sql);
  // The semicolons in such a body do not end the statement. Refusing it keeps every COMMIT visible.
  const code = tokens.filter((token) => token.kind !== "gap").map(word);
  if (code.some((text, i) => text === "atomic" && code[i - 1] === "begin")) {
    throw new MigrationError(`${tag}.sql contains BEGIN ATOMIC; write the function body as a string (AS $$ ... $$)`);
  }
  for (const statement of statements(tokens)) {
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
  /([ \t\n\r\f\v]+|--[^\r\n]*)|(\/\*)|([eE]'(?:\\[\s\S]|''|[^'\\])*'?|'(?:''|[^'])*'?|"(?:""|[^"])*"?)|(\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$)|([A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*)|([\s\S])/y;

/** A string goes on after a line break, and an E'' string then still has its backslash escapes. */
const E_CONTINUED = /[ \t\f\v]*(?:--[^\r\n]*)?[\r\n](?:[ \t\n\r\f\v]|--[^\r\n]*[\r\n])*'(?:\\[\s\S]|''|[^'\\])*'?/y;

/**
 * Just enough of the Postgres lexer to tell SQL from the inside of strings and comments. Only the six
 * ASCII characters above are white space to Postgres; any character beyond ASCII is part of a name.
 */
function lex(sql: string): Token[] {
  const tokens: Token[] = [];
  for (let at = 0; at < sql.length; ) {
    TOKEN.lastIndex = at;
    const [text, gap, comment, quoted, tag, name] = TOKEN.exec(sql)!;
    let end = at + text.length;
    if (comment) end = commentEnd(sql, at);
    if (quoted && /^e/i.test(quoted)) {
      for (E_CONTINUED.lastIndex = end; E_CONTINUED.test(sql); ) end = E_CONTINUED.lastIndex;
    }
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

const ESCAPE = /\\(?:([0-7]{1,3})|x([\da-fA-F]{1,2})|u([\da-fA-F]{4})|U([\da-fA-F]{8})|([\s\S]))/g;
const CONTROL: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/** What an E'' string holds, so that `\n` between two words separates them. */
function unescaped(content: string): string {
  return content.replace(ESCAPE, (_, octal?: string, hex?: string, u4?: string, u8?: string, char = "") => {
    if (!octal && !hex && !u4 && !u8) return CONTROL[char] ?? char;
    const code = octal ? parseInt(octal, 8) & 0xff : parseInt((hex ?? u4 ?? u8)!, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd"; // Postgres refuses a larger one
  });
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

const createsFunction = (statement: Token[]): boolean =>
  /^create (or replace )?function /.test(statement.slice(0, 4).map(word).join(" ") + " ");

/** Top-level statements, without gaps. A semicolon inside parentheses (CREATE RULE) does not end one. */
function statements(tokens: Token[]): Token[][] {
  const all: Token[][] = [];
  let current: Token[] = [];
  let parens = 0;
  for (const token of tokens) {
    if (token.kind === "gap") continue;
    const text = word(token);
    if (text === ";" && parens === 0) {
      all.push(current);
      current = [];
      continue;
    }
    if (text === "(") parens++;
    else if (text === ")") parens--;
    current.push(token);
  }
  all.push(current);
  return all;
}

/**
 * The words and symbols of the SQL in one row, without comments. A quoted name is one item that keeps its
 * quotes, so it never equals a keyword. The insides of DO bodies and of strings are included, because
 * EXECUTE can run a string. Bodies of CREATE FUNCTION are left out: they only run later, as triggers.
 *
 * A string can be a piece of a statement (`'" drop column "' || name`), so inside one its comments count,
 * and so does everything between double quotes that holds white space. The comments come after the string's
 * own words, so that they do not separate two of them.
 */
function searchableTokens(sql: string, inString = false): string[] {
  const tokens = lex(sql);
  const skipped = new Set(
    (inString ? [] : statements(tokens))
      .filter((statement) => createsFunction(statement))
      .flatMap((statement) => statement.filter((t, i) => t.kind === "body" && word(statement[i - 1]) === "as")),
  );
  const inside = (text: string, string: boolean) => [EDGE, ...searchableTokens(text, string), EDGE];
  const comments: string[] = [];
  const words = tokens.flatMap((token): string[] => {
    const { kind, text } = token;
    if (skipped.has(token)) return [EDGE];
    if (kind === "gap") {
      if (inString && /^(--|\/\*)/.test(text)) comments.push(...inside(text.slice(2), true));
      return [];
    }
    if (kind === "body") {
      const tag = text.slice(0, text.indexOf("$", 1) + 1);
      return inside(text.slice(tag.length).replace(tag, ""), inString);
    }
    if (kind !== "quoted") return [word(token)];
    if (text.startsWith('"')) return inString && /\s/.test(text) ? inside(text.slice(1).replace(/"$/, ""), true) : [text];
    const content = text.replace(/^e?'/i, "").replace(/'$/, "");
    return inside(/^e/i.test(text) ? unescaped(content) : content, true);
  });
  return [...words, ...comments];
}
