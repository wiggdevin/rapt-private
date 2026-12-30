import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadMigrations, MIGRATIONS_DIR } from "./migrations.js";
import * as schema from "./schema.js";

/**
 * SQL that `npm run db:generate` would still write: empty when the TypeScript schema and the
 * committed migrations agree. Needs no database. Triggers, policies and grants live in custom SQL
 * that Drizzle does not track; tests/db/rules.test.ts covers those against real Postgres.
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

async function main(): Promise<void> {
  const drift = await findSchemaDrift();
  if (drift.length === 0) {
    console.log("schema and migrations match");
    return;
  }
  console.error(`schema and migrations differ; run "npm run db:generate"\n${drift.join("\n")}`);
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "drift check failed");
    process.exitCode = 1;
  });
}
