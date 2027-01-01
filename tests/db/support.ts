import { randomBytes } from "node:crypto";
import net from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { PlaneCDatabase, type PlaneCDatabaseOptions } from "../../src/db/client.js";
import { connectionConfigFromEnv, isLocalHost } from "../../src/db/config.js";
import { violatesConstraint } from "../../src/db/errors.js";
import { runMigrations } from "../../src/db/migrate.js";

const configured = Boolean(process.env["DATABASE_URL"]);
if (!configured && process.env["CI"]) {
  throw new Error("DATABASE_URL must be set in CI: the database tests may not be skipped there");
}

/** The server named by DATABASE_URL. Tests create and drop databases, so only a local one is allowed. */
function server(): pg.ClientConfig {
  const config = connectionConfigFromEnv("DATABASE_URL");
  if (!isLocalHost(config.host ?? "")) throw new Error("Database tests only run against a local Postgres");
  const folder = process.env["DATABASE_TEST_SOCKET"];
  if (folder && !folder.startsWith("/")) throw new Error("DATABASE_TEST_SOCKET has to be the full path of a folder");
  return folder ? { ...config, host: folder } : config;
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
  /** A plain socket to the server, for a proxy in front of it. */
  reach(): net.Socket {
    const { host, port } = server();
    return host!.startsWith("/") ? net.connect(`${host}/.s.PGSQL.${port}`) : net.connect(Number(port), host);
  }
  async create(options: { migrate: boolean }): Promise<void> {
    // A fixed template and locale keeps ordering the same on every machine.
    await admin(`create database ${this.name} template template0 encoding 'UTF8' lc_collate 'C' lc_ctype 'C'`);
    if (options.migrate) await runMigrations(this.connection());
    this.sql = new pg.Client(this.connection());
    await this.sql.connect();
    // Runs as the application role, so a missing grant or policy fails the suite.
    const role = options.migrate ? { options: "-c role=rapt_app" } : {};
    this.database = new PlaneCDatabase({ ...this.connection(), ...role }, { max: 5 });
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

/** Suite with its own migrated database, or an empty one with `migrate: false`. Without DATABASE_URL it is reported as skipped, with the reason. */
export function describeWithDatabase(
  title: string,
  body: (test: TestDatabase) => void,
  options: { migrate: boolean } = { migrate: true },
): void {
  if (!configured) {
    describe.skip(`${title} [skipped: DATABASE_URL is not set]`, () => body(new TestDatabase()));
    return;
  }
  describe(title, () => {
    const test = new TestDatabase();
    beforeAll(() => test.create(options), 60_000);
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

/** Two connections of the application in a transaction each. What waits for the other one is given back. */
export async function twoConnections(
  t: TestDatabase,
  work: (first: pg.Client, second: pg.Client, waits: (client: pg.Client) => Promise<void>) => Promise<void>,
): Promise<void> {
  const clients = [new pg.Client(t.connection()), new pg.Client(t.connection())] as const;
  const waits = async (client: pg.Client) => {
    const pid = (client as unknown as { processID: number }).processID;
    await expect.poll(async () => (await t.sql.query("select wait_event_type as w from pg_stat_activity where pid = $1", [pid])).rows[0].w, { interval: 10 }).toBe("Lock");
  };
  try {
    for (const client of clients) {
      await client.connect();
      await client.query("set role rapt_app; begin");
    }
    await work(...clients, waits);
  } finally {
    for (const client of clients) await client.end();
  }
}
