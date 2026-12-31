import type pg from "pg";
import { PlaneCDatabase } from "../../src/db/client.js";
import type { DurableDeletionStore } from "../../src/deletion/ports.js";
import type { DeletionStoreFixture } from "../deletion/store-kit.js";
import type { TestDatabase } from "./support.js";

type Statement = (...args: unknown[]) => Promise<unknown>;
/** The parts of a pooled connection that the tests need and `pg` does not describe. */
type Connection = pg.PoolClient & { processID: number; connection: { stream: { destroy(): void } } };

/** Counts the pause points of one call and does something at one of them: before each statement, and after what commits. */
export class PausePoints {
  /** How often the store has looked for something: every statement, and every call to the ledger if there is one. */
  lookups = 0;
  private passed = 0;
  private at = 0;
  private action: ((connection?: Connection) => Promise<void> | void) | undefined;

  arm(at: number, action: (connection?: Connection) => Promise<void> | void): void {
    this.passed = 0;
    this.at = at;
    this.action = action;
  }
  disarm(): void {
    this.action = undefined;
  }
  async pause(connection?: Connection): Promise<void> {
    if (!this.action || ++this.passed !== this.at) return;
    const { action } = this;
    this.disarm();
    await action(connection);
  }

  /** Every statement of `database` passes here, `begin` and `commit` included. */
  watch(database: PlaneCDatabase): void {
    const pool = Reflect.get(database, "pool") as pg.Pool;
    pool.on("connect", (client) => {
      const connection = client as Connection;
      const send = client.query.bind(client) as Statement;
      let isInTransaction = false;
      const watched: Statement = async (...args) => {
        this.lookups++;
        await this.pause(connection);
        const result = await send(...args);
        const text = typeof args[0] === "string" ? args[0] : "";
        if (text.startsWith("begin")) isInTransaction = true;
        if (["commit", "rollback"].includes(text)) isInTransaction = false;
        // What was written is committed, and the answer has not reached the store yet.
        if (!isInTransaction) await this.pause(connection);
        return result;
      };
      Object.assign(client, { query: watched });
    });
  }
}

/** What a store under test is made of. */
export interface StoreParts {
  database: PlaneCDatabase;
  /** Of the connection that the kit holds and cuts. The second one never pauses. */
  points?: PausePoints;
}
export interface Harness {
  open(): Promise<DeletionStoreFixture>;
  close(): Promise<void>;
}

/** Two connections as the application role, and a clock that only the test moves. */
export async function openHarness(
  t: TestDatabase,
  build: (parts: StoreParts) => DurableDeletionStore,
  readLogs: (orderId: string) => Promise<number[][]> = async () => [],
): Promise<Harness> {
  // The kit provokes deadlocks. Postgres normally waits a second before it looks for one.
  await t.sql.query(`alter database ${t.name} set deadlock_timeout = '20ms'`);
  await t.sql.query("create table if not exists test_clock (now timestamptz not null)");
  await t.sql.query("grant select on test_clock to rapt_app");
  await t.sql.query("insert into test_clock select now() where not exists (select from test_clock)");
  await t.sql.query(`create or replace function rapt_deletion_clock() returns timestamptz language sql volatile
    set search_path = pg_catalog, public, pg_temp as 'select now from test_clock'`);
  let nowMs = 0;
  const setClock = async (ms: number) => {
    nowMs = ms;
    await t.sql.query("update test_clock set now = $1", [new Date(ms)]);
  };

  const connect = () => new PlaneCDatabase({ ...t.connection(), options: "-c role=rapt_app" }, { max: 1 });
  const [first, second] = [connect(), connect()];
  const points = new PausePoints();
  points.watch(first);
  const store = build({ database: first, points });
  const other = build({ database: second });

  /** Resolves when some connection waits for a lock that `holder` has, or when `isOver` says that none will. */
  const isWaitedFor = async (holder: Connection | undefined, isOver: () => boolean) => {
    while (!isOver()) {
      const { rows } = await t.sql.query(
        "select from pg_stat_activity where datname = current_database() and $1 = any (pg_blocking_pids(pid))",
        [holder?.processID ?? 0],
      );
      if (rows.length > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  };

  return {
    async open() {
      await setClock(Date.now());
      return {
        store,
        other,
        clock: { nowMs: () => nowMs, advance: (ms) => setClock(nowMs + ms) },
        async overlap(call, meanwhile, point) {
          let running: Promise<void> | undefined;
          points.arm(point, async (connection) => {
            let isOver = false;
            running = meanwhile().finally(() => (isOver = true));
            await Promise.race([running, isWaitedFor(connection, () => isOver)]);
          });
          await call();
          points.disarm();
          await running;
          return running !== undefined;
        },
        async cut(call, point) {
          let isCut = false;
          points.arm(point, (connection) => {
            isCut = true;
            connection?.connection.stream.destroy();
            throw new Error("The connection was lost");
          });
          await call();
          points.disarm();
          return isCut;
        },
        lookups: () => points.lookups,
        deleteOrderLogs: readLogs,
      };
    },
    async close() {
      await Promise.all([first.close(1_000), second.close(1_000)]);
    },
  };
}
