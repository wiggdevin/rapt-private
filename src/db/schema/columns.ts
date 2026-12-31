import { sql, type SQL } from "drizzle-orm";
import { timestamp } from "drizzle-orm/pg-core";

/** `timestamptz` column. Every time in Plane C is stored with a zone. */
export const tstz = (name: string) => timestamp(name, { withTimezone: true });
/** The same in whole milliseconds, for times that code compares: a JavaScript date holds no more. */
export const tstzMs = (name: string) => timestamp(name, { withTimezone: true, precision: 3 });
/** Refuses `infinity` and every other time that `assertTimestampMs` does not take. A missing time is not looked at. */
export function usableTimes(...columns: [string, ...string[]]): SQL {
  const [first, last] = columns.length === 1 ? [columns[0], columns[0]] : ["least", "greatest"].map((f) => `${f}(${columns.join(", ")})`);
  return sql.raw(`${first} >= '1970-01-01 00:00:00+00' and ${last} < '10000-01-01 00:00:00+00'`);
}
export const createdAtColumn = () => tstz("created_at").notNull().defaultNow();
/** Kept current by the `touch_updated_at` trigger, not by callers. */
export const updatedAtColumn = () => tstz("updated_at").notNull().defaultNow();

/** Refuses text that is empty or only white space. */
export const filled = (...columns: [string, ...string[]]): SQL => sql.raw(columns.map((c) => `${c} ~ '[^[:space:]]'`).join(" and "));

/** `column in ('a','b')` for CHECK constraints. Values are literals from this repo, never input. */
export function oneOf(column: string, values: readonly string[]): SQL {
  return sql.raw(`"${column}" in (${values.map((v) => `'${v}'`).join(", ")})`);
}
export const HEX64 = /^[0-9a-f]{64}$/;
export const hex64 = (column: string): SQL => sql.raw(`"${column}" ~ '${HEX64.source}'`);
/** Order ids become storage path segments and email references, so the alphabet is closed. */
export const pathSafeId = (column: string): SQL => sql.raw(`"${column}" ~ '^[A-Za-z0-9_-]{1,64}$'`);
export const currencyCode = (column: string): SQL => sql.raw(`"${column}" ~ '^[A-Z]{3}$'`);
/** What the audit log takes as an id. It has no "@", dot or space, so no address or full name fits. */
export const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const opaqueId = (column: string): SQL => sql.raw(`("${column}" is null or "${column}" ~ '${OPAQUE_ID.source}')`);
/** Machine reason codes such as `dpi_below_300:250`. Keeps free text (and names) out of codes. */
export const reasonCode = (column: string): SQL =>
  sql.raw(`("${column}" is null or "${column}" ~ '^[A-Za-z0-9_.:-]{1,120}$')`);
/** What `StripeIdSchema` takes. A missing id is not looked at. */
export const stripeId = (column: string): SQL => sql.raw(`"${column}" ~ '^[A-Za-z0-9_]{1,255}$'`);
/** Stripe adds statuses and reasons, and we add review reasons, so the shape is checked and not the word. */
export const codeWord = (column: string): SQL => sql.raw(`"${column}" ~ '^[a-z_]{1,64}$'`);
/** Why a card is off: `HoldKind`. */
export const HOLD_KINDS = ["refund", "inquiry", "dispute"];
