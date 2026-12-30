import { defineConfig } from "drizzle-kit";

/** Generation only. Migrations are applied by src/db/migrate.ts, never by drizzle-kit. */
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  strict: true,
  verbose: true,
});
