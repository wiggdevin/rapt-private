import { AsyncLocalStorage } from "node:async_hooks";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { connectionConfigFromEnv, poolMaxFromEnv, type Env } from "./config.js";
import {
  CommitOutcomeUnknownError,
  isRetryableTransactionError,
  PlaneCDatabaseError,
  safeDbError,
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

const insideTransaction = new AsyncLocalStorage<PlaneCDatabase>();

function drizzleOn(client: unknown): PlaneCQueryable {
  const db = drizzle(client as pg.PoolClient, { schema });
  Object.defineProperty(db, "transaction", {
    value: () => {
      throw new Error("Use PlaneCDatabase.withTransaction instead of db.transaction");
    },
  });
  return db;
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
    const statement = options.statementTimeoutMs ?? DEFAULTS.statementTimeoutMs;
    this.timeouts = { statement, lock: options.lockTimeoutMs ?? DEFAULTS.lockTimeoutMs };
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
    this.db = drizzleOn({
      query: (...args: unknown[]) => {
        // Taking a second connection while holding one deadlocks once every slot is in a transaction.
        if (insideTransaction.getStore() === this) {
          return Promise.reject(new Error("Inside withTransaction, use the transaction handle it passes in"));
        }
        return this.gate.run(() => (this.pool.query as (...a: unknown[]) => Promise<unknown>)(...args));
      },
    });
  }

  /**
   * Runs `work` in one transaction. Rolls back when it throws, retries serialization failures and
   * deadlocks, and never retries an ambiguous COMMIT. `work` may run more than once, so it must
   * only touch the database: call Stripe, print vendors and mail after this returns.
   */
  async withTransaction<T>(work: (tx: PlaneCTransaction) => Promise<T>, options: TransactionOptions = {}): Promise<T> {
    if (insideTransaction.getStore() === this) {
      throw new Error("withTransaction cannot be nested; pass the transaction handle down instead");
    }
    const maxAttempts = Math.max(1, options.maxAttempts ?? 4);
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.gate.run(() => this.attempt(work, options));
      } catch (error) {
        if (attempt < maxAttempts && isRetryableTransactionError(error)) {
          await new Promise((r) => setTimeout(r, Math.random() * 25 * 2 ** attempt)); // slot is free while waiting
          continue;
        }
        // Drizzle's error message contains the bound values; replace it before anyone logs it.
        const info = safeDbError(error);
        if (info.sqlState !== null && !(error instanceof PlaneCDatabaseError)) throw new PlaneCDatabaseError(info);
        throw error;
      }
    }
  }

  private async attempt<T>(work: (tx: PlaneCTransaction) => Promise<T>, options: TransactionOptions): Promise<T> {
    const client = await this.pool.connect();
    this.checkedOut.add(client);
    let broken = false;
    // A checked-out client that loses its connection emits 'error', which would crash the process.
    const onError = () => {
      broken = true;
    };
    client.on("error", onError);
    try {
      const isolation = options.isolation ?? "read committed";
      if (!["read committed", "repeatable read", "serializable"].includes(isolation)) {
        throw new Error("unknown isolation level");
      }
      const statementTimeout = Math.min(options.statementTimeoutMs ?? Infinity, this.timeouts.statement);
      try {
        await client.query(`begin isolation level ${isolation}${options.readOnly ? " read only" : ""}`);
        await client.query(
          "select set_config('statement_timeout', $1, true), set_config('lock_timeout', $2, true), set_config('idle_in_transaction_session_timeout', $3, true)",
          [String(statementTimeout), String(this.timeouts.lock), String(statementTimeout)],
        );
        const tx = drizzleOn(client) as PlaneCTransaction;
        const result = await insideTransaction.run(this, () => work(tx));
        await this.commit(client);
        return result;
      } catch (error) {
        if (error instanceof CommitOutcomeUnknownError) {
          broken = true;
        } else {
          await client.query("rollback").catch(() => {
            broken = true;
          });
        }
        throw error;
      }
    } finally {
      client.off("error", onError);
      this.checkedOut.delete(client);
      client.release(broken);
    }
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
    const probe = this.gate.run(() => this.pool.query("select 1")).then(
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
