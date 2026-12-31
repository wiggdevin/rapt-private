import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe } from "vitest";
import { PlaneCDatabase, type PlaneCDatabaseOptions } from "../../src/db/client.js";
import { connectionConfigFromEnv, isLocalHost } from "../../src/db/config.js";
import { violatesConstraint } from "../../src/db/errors.js";

const configured = Boolean(process.env["DATABASE_URL"]);
if (!configured && process.env["CI"]) {
  throw new Error("DATABASE_URL must be set in CI: the database tests may not be skipped there");
}

/** The server named by DATABASE_URL. Tests create and drop databases, so only a local one is allowed. */
function server(): pg.ClientConfig {
  const config = connectionConfigFromEnv("DATABASE_URL");
  if (!isLocalHost(config.host ?? "")) throw new Error("Database tests only run against a local Postgres");
  return config;
}

async function admin(sql: string): Promise<void> {
  const client = new pg.Client(server());
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

export class TestDatabase {
  readonly name = `rapt_test_${randomBytes(6).toString("hex")}`;
  database!: PlaneCDatabase;
  /** The superuser's connection for raw SQL. */
  sql!: pg.Client;

  connection(): pg.ClientConfig {
    return { ...server(), database: this.name };
  }
  async create(): Promise<void> {
    // A fixed template and locale keeps ordering the same on every machine.
    await admin(`create database ${this.name} template template0 encoding 'UTF8' lc_collate 'C' lc_ctype 'C'`);
    this.sql = new pg.Client(this.connection());
    await this.sql.connect();
    this.database = this.open({ max: 5 });
  }
  open(options: PlaneCDatabaseOptions): PlaneCDatabase {
    return new PlaneCDatabase(this.connection(), options);
  }
  async destroy(): Promise<void> {
    await this.database?.close(1_000);
    await this.sql?.end();
    await admin(`drop database if exists ${this.name} with (force)`);
  }
}

/** Suite with its own empty database. Without DATABASE_URL it is reported as skipped, with the reason. */
export function describeWithDatabase(title: string, body: (test: TestDatabase) => void): void {
  if (!configured) {
    describe.skip(`${title} [skipped: DATABASE_URL is not set]`, () => body(new TestDatabase()));
    return;
  }
  describe(title, () => {
    const test = new TestDatabase();
    beforeAll(() => test.create(), 60_000);
    afterAll(() => test.destroy(), 60_000);
    body(test);
  });
}

/** Resolves when `promise` is refused by exactly this constraint or rule; anything else fails. */
export async function expectRefused(promise: Promise<unknown>, constraint: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    if (violatesConstraint(error, constraint)) return;
    throw error;
  }
  throw new Error(`expected ${constraint} to refuse this write, but it succeeded`);
}
