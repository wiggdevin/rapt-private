import { AsyncLocalStorage } from "node:async_hooks";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { connectionConfigFromEnv, poolMaxFromEnv, type Env } from "./config.js";
import {
  CommitOutcomeUnknownError,
  DatabaseUsageError,
  isRetryableTransactionError,
  PlaneCDatabaseError,
  safeDbError,
  sanitizeQueryError,
} from "./errors.js";
import { AdmissionGate } from "./gate.js";
import * as schema from "./schema.js";

/**
 * Drizzle handle without `.transaction()`: Drizzle's own version leaks the connection when BEGIN
 * fails and does not retry. Use `PlaneCDatabase.withTransaction`.
 */
export type PlaneCQueryable = Omit<NodePgDatabase<typeof schema>, "transaction">;
/** Handle for work inside `withTransaction`. Helpers that must be atomic with their caller take this. */
export type PlaneCTransaction = PlaneCQueryable & { readonly __transaction: true };

export interface PlaneCDatabaseOptions {
  /** Shown in pg_stat_activity. */
  applicationName?: string;
  max?: number;
  /** Units allowed to wait for a slot before new ones are refused. */
  maxWaiting?: number;
  waitTimeoutMs?: number;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
  /** Receives safe facts about a connection that died while idle. */
  onIdleError?: (info: { sqlState: string | null }) => void;
}

export interface TransactionOptions {
  /**
   * Default `read committed`, which the trigger rules rely on: writes to orders, refunds, print
   * jobs, approvals and receipts refuse the stricter levels (`read_committed_required`).
   */
  isolation?: "read committed" | "repeatable read" | "serializable";
  readOnly?: boolean;
  /** Total tries, including the first. Only 40001 and 40P01 are retried. */
  maxAttempts?: number;
  /** Can only shorten the pool's statement timeout. */
  statementTimeoutMs?: number;
}

export interface DatabaseHealth {
  ok: boolean;
  latencyMs: number;
  pool: { max: number; open: number; idle: number; active: number; waiting: number };
}

const DEFAULTS = {
  maxWaiting: 1_000,
  waitTimeoutMs: 15_000,
  connectTimeoutMs: 5_000,
  idleTimeoutMs: 10_000,
  statementTimeoutMs: 10_000,
  lockTimeoutMs: 5_000,
};

/** The transaction the current async call chain is in. `ended` covers work it left running. */
const insideTransaction = new AsyncLocalStorage<{ database: PlaneCDatabase; ended: boolean }>();

type Query = (...args: unknown[]) => Promise<unknown>;

function drizzleOn(query: Query): PlaneCQueryable {
  const db = drizzle({ query } as unknown as pg.PoolClient, { schema });
  Object.defineProperty(db, "transaction", {
    value: () => {
      throw new DatabaseUsageError("Use PlaneCDatabase.withTransaction instead of db.transaction");
    },
  });
  // Every builder and `execute` runs through a query prepared here, so this is the one place where
  // Drizzle's error, with the bound values in its message, can be replaced for all of them.
  const { session } = db._ as unknown as { session: { prepareQuery(...args: unknown[]): { queryWithCache: Query } } };
  const prepare = session.prepareQuery.bind(session);
  session.prepareQuery = (...args) => {
    const prepared = prepare(...args);
    const run = prepared.queryWithCache.bind(prepared);
    prepared.queryWithCache = async (...a) => {
      try {
        return await run(...a);
      } catch (error) {
        throw sanitizeQueryError(error);
      }
    };
    return prepared;
  };
  return db;
}

/** 0 would switch a Postgres timeout off, so it is refused rather than passed on. */
function timeoutMs(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) throw new DatabaseUsageError(`${name} must be a whole number of at least 1`);
  return value;
}

/**
 * A bounded pool that is safe behind a transaction pooler (pgBouncer, Supavisor): nothing depends
 * on session state, so timeouts are set with `set_config(..., true)` inside each transaction and
 * there are no named prepared statements, LISTEN or session advisory locks.
 */
export class PlaneCDatabase {
  /** Single statements. Each is its own transaction, so use `withTransaction` for two or more writes. */
  readonly db: PlaneCQueryable;
  private readonly pool: pg.Pool;
  private readonly gate: AdmissionGate;
  private readonly timeouts: { statement: number; lock: number };
  private readonly checkedOut = new Set<pg.PoolClient>();
  private closing: Promise<{ drained: boolean }> | null = null;

  constructor(connection: pg.ClientConfig, options: PlaneCDatabaseOptions = {}) {
    const max = options.max ?? poolMaxFromEnv({});
    const statement = timeoutMs("statementTimeoutMs", options.statementTimeoutMs ?? DEFAULTS.statementTimeoutMs);
    this.timeouts = { statement, lock: timeoutMs("lockTimeoutMs", options.lockTimeoutMs ?? DEFAULTS.lockTimeoutMs) };
    this.pool = new pg.Pool({
      ...connection,
      max,
      application_name: options.applicationName ?? "rapt-plane-c",
      connectionTimeoutMillis: options.connectTimeoutMs ?? DEFAULTS.connectTimeoutMs,
      idleTimeoutMillis: options.idleTimeoutMs ?? DEFAULTS.idleTimeoutMs,
      // Client-side limit. Slightly longer than the server's, so the server normally ends it first.
      query_timeout: statement + 2_000,
      allowExitOnIdle: true,
    });
    // Without a listener, an idle connection dropped by the pooler would crash the process.
    this.pool.on("error", (error) => options.onIdleError?.({ sqlState: safeDbError(error).sqlState }));
    this.gate = new AdmissionGate(
      max,
      options.maxWaiting ?? DEFAULTS.maxWaiting,
      options.waitTimeoutMs ?? DEFAULTS.waitTimeoutMs,
    );
    this.db = drizzleOn((...args) => {
      // Taking a second connection while holding one deadlocks once every slot is in a transaction.
      if (this.inTransaction()) {
        return Promise.reject(new DatabaseUsageError("Inside withTransaction, use the transaction handle it passes in"));
      }
      return this.single(...args);
    });
  }

  private inTransaction(): boolean {
    const current = insideTransaction.getStore();
    return current?.database === this && !current.ended;
  }

  /** One statement on its own connection. */
  private single(...args: unknown[]): Promise<unknown> {
    return this.gate.run(() =>
      this.withClient(async (client, discard) => {
        try {
          return await (client.query as Query)(...args);
        } catch (error) {
          // After a client-side timeout the statement may still be running on that connection, and
          // after a FATAL reply Postgres is about to close it.
          if (!(error instanceof pg.DatabaseError) || error.severity === "FATAL") discard();
          throw error;
        }
      }),
    );
  }

  /** Checks a connection out, where `close` can cut it off. `discard` closes it instead of reusing it. */
  private async withClient<T>(use: (client: pg.PoolClient, discard: () => void) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    this.checkedOut.add(client);
    let broken = false;
    const discard = () => {
      broken = true;
    };
    // A checked-out client that loses its connection emits 'error', which would crash the process.
    client.on("error", discard);
    try {
      return await use(client, discard);
    } finally {
      client.off("error", discard);
      this.checkedOut.delete(client);
      client.release(broken);
    }
  }

  /**
   * Runs `work` in one transaction. Rolls back when it throws, retries serialization failures and
   * deadlocks, and never retries an ambiguous COMMIT. `work` may run more than once, so it must
   * only touch the database: call Stripe, print vendors and mail after this returns.
   */
  async withTransaction<T>(work: (tx: PlaneCTransaction) => Promise<T>, options: TransactionOptions = {}): Promise<T> {
    if (this.inTransaction()) {
      throw new DatabaseUsageError("withTransaction cannot be nested; pass the transaction handle down instead");
    }
    if (options.statementTimeoutMs !== undefined) timeoutMs("statementTimeoutMs", options.statementTimeoutMs);
    const maxAttempts = Math.max(1, options.maxAttempts ?? 4);
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.gate.run(() => this.attempt(work, options));
      } catch (error) {
        if (attempt < maxAttempts && isRetryableTransactionError(error)) {
          await new Promise((r) => setTimeout(r, Math.random() * 25 * 2 ** attempt)); // slot is free while waiting
          continue;
        }
        // BEGIN and COMMIT do not go through Drizzle, and pg's own error can quote row values.
        const info = safeDbError(error);
        if (info.sqlState !== null && !(error instanceof PlaneCDatabaseError)) throw new PlaneCDatabaseError(info);
        throw error;
      }
    }
  }

  private attempt<T>(work: (tx: PlaneCTransaction) => Promise<T>, options: TransactionOptions): Promise<T> {
    const isolation = options.isolation ?? "read committed";
    if (!["read committed", "repeatable read", "serializable"].includes(isolation)) {
      throw new DatabaseUsageError("unknown isolation level");
    }
    const statementTimeout = Math.min(options.statementTimeoutMs ?? Infinity, this.timeouts.statement);
    return this.withClient(async (client, discard) => {
      const current = { database: this as PlaneCDatabase, ended: false };
      try {
        await client.query(`begin isolation level ${isolation}${options.readOnly ? " read only" : ""}`);
        await client.query(
          "select set_config('statement_timeout', $1, true), set_config('lock_timeout', $2, true), set_config('idle_in_transaction_session_timeout', $3, true)",
          [String(statementTimeout), String(this.timeouts.lock), String(statementTimeout)],
        );
        const tx = drizzleOn((...args) =>
          // The connection goes on to serve someone else, so a late statement must never reach it.
          current.ended
            ? Promise.reject(new DatabaseUsageError("The transaction has ended; await every statement inside withTransaction"))
            : (client.query as Query)(...args),
        ) as PlaneCTransaction;
        const result = await insideTransaction.run(current, () => work(tx));
        current.ended = true;
        await this.commit(client);
        return result;
      } catch (error) {
        current.ended = true;
        if (error instanceof CommitOutcomeUnknownError) discard();
        else await client.query("rollback").catch(discard);
        throw error;
      }
    });
  }

  private async commit(client: pg.PoolClient): Promise<void> {
    let result: pg.QueryResult;
    try {
      result = await client.query("commit");
    } catch (error) {
      // A server reply (deferred constraint, serialization failure) means it definitely rolled back.
      if (error instanceof pg.DatabaseError && !/^(08|57P)/.test(error.code ?? "")) throw error;
      throw new CommitOutcomeUnknownError();
    }
    // If `work` swallowed a failed statement, Postgres answers COMMIT with ROLLBACK and no error.
    if (result.command !== "COMMIT") {
      throw new Error("The transaction was rolled back because an earlier statement failed and its error was swallowed");
    }
  }

  stats(): DatabaseHealth["pool"] {
    return {
      max: this.gate.limit,
      open: this.pool.totalCount,
      idle: this.pool.idleCount,
      active: this.gate.active,
      waiting: this.gate.waiting,
    };
  }

  async health(timeoutMs = 2_000): Promise<DatabaseHealth> {
    const started = performance.now();
    let timer: NodeJS.Timeout | undefined;
    const probe = this.single("select 1").then(
      () => true,
      () => false,
    );
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    const ok = await Promise.race([probe, timeout]);
    clearTimeout(timer);
    return { ok, latencyMs: Math.round(performance.now() - started), pool: this.stats() };
  }

  /**
   * Refuses new work, lets running and queued work finish for up to `graceMs`, then closes every
   * connection. `drained: false` means work was cut off and Postgres rolled it back. Idempotent.
   */
  close(graceMs = 10_000): Promise<{ drained: boolean }> {
    this.closing ??= (async () => {
      let timer: NodeJS.Timeout | undefined;
      const drained = await Promise.race([
        this.gate.close().then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), graceMs);
        }),
      ]);
      clearTimeout(timer);
      if (!drained) {
        this.gate.rejectWaiting();
        for (const client of this.checkedOut) {
          // Closing the socket makes the pending query fail, which releases the client.
          (client as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy();
        }
      }
      await this.pool.end();
      return { drained };
    })();
    return this.closing;
  }
}

/** Pooled handle for request handlers: DATABASE_URL, bounded by DATABASE_POOL_MAX. */
export function createPooledDatabase(options: PlaneCDatabaseOptions = {}, env: Env = process.env): PlaneCDatabase {
  return new PlaneCDatabase(connectionConfigFromEnv("DATABASE_URL", env), { max: poolMaxFromEnv(env), ...options });
}

/** Direct handle for queue workers that need session features: DATABASE_DIRECT_URL, two connections. */
export function createDirectDatabase(options: PlaneCDatabaseOptions = {}, env: Env = process.env): PlaneCDatabase {
  return new PlaneCDatabase(connectionConfigFromEnv("DATABASE_DIRECT_URL", env), {
    max: 2,
    applicationName: "rapt-plane-c-direct",
    ...options,
  });
}
