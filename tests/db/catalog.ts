import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import type pg from "pg";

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

const catalog = async (client: pg.Client): Promise<string[]> => (await client.query<{ line: string }>(CATALOG)).rows.map((r) => r.line);

/** What differs between a migrated database and an empty one in which the TypeScript schema is then built. */
export async function catalogDrift(migrated: pg.Client, empty: pg.Client, schema: Record<string, unknown>): Promise<string[]> {
  const statements = await generateMigration(generateDrizzleJson({}), generateDrizzleJson(schema));
  await empty.query(statements.join("\n"));
  const [have, want] = [await catalog(migrated), await catalog(empty)];
  const missing = (from: string[], other: string[], where: string) =>
    from.filter((line) => !other.includes(line)).map((line) => `only in the ${where}: ${line.replace(/\s+/g, " ")}`);
  return [...missing(have, want, "migrations"), ...missing(want, have, "TypeScript schema")].sort();
}
