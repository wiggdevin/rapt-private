import { AsyncLocalStorage } from "node:async_hooks";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { connectionConfigFromEnv, isLocalHost, poolMaxFromEnv, type Env } from "./config.js";
import {
  CommitOutcomeUnknownError,
  DatabaseBusyError,
  DatabaseUsageError,
  isRetryableTransactionError,
  PlaneCDatabaseError,
  safeDbError,
  sanitizeQueryError,
} from "./errors.js";
import { AdmissionGate } from "./gate.js";
import { watchQueries } from "./on-query.js";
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
  /**
   * Called before every query that goes to the server. A single statement on `db` is three: BEGIN, itself, COMMIT. It
   * must be synchronous and must not throw, see `watchQueries`.
   */
  onQuery?: () => void;
}

export interface TransactionOptions {
  /**
   * Default `read committed`, which the trigger rules rely on: writes to orders, refunds, print
   * jobs, approvals and receipts refuse the stricter levels (`read_committed_required`).
   */
  isolation?: "read committed" | "repeatable read" | "serializable";
  readOnly?: boolean;
  /** Total tries, including the first: 4 by default, never more than 20. Only 40001 and 40P01 are retried. */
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

/** Added to the server's limit to get the client's, so the server normally ends a statement first. */
const CLIENT_MARGIN_MS = 2_000;
/** Longest delay a Node timer holds: a longer one fires at once. */
const MAX_TIMEOUT_MS = 2_147_483_647 - CLIENT_MARGIN_MS;
/** How long `close` waits for connections to end, after the work on them has. */
const END_LIMIT_MS = 2_000;
const MAX_ATTEMPTS = 20;
const MAX_BACKOFF_MS = 1_000;

/** The transaction the current async call chain is in. `ended` covers work it left running. */
const insideTransaction = new AsyncLocalStorage<{ database: PlaneCDatabase; ended: boolean }>();

type Query = (...args: unknown[]) => Promise<unknown>;

/** One checkout. A `broken` connection is closed instead of going back to the pool. */
interface Checkout {
  readonly client: pg.PoolClient;
  broken: boolean;
}
const noAnswer = () => new PlaneCDatabaseError({ sqlState: null, constraint: null, table: null });

/** Whether `done` succeeds within `ms`. */
async function within(ms: number, done: Promise<unknown>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const succeeded = done.then(
    () => true,
    () => false,
  );
  try {
    return await Promise.race([succeeded, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Sends on a checkout and notes a connection that must not be used again. */
async function send(checkout: Checkout, ...args: unknown[]): Promise<unknown> {
  try {
    return await (checkout.client.query as Query)(...args);
  } catch (error) {
    // After a client-side timeout the statement may still be running on that connection, and
    // after a FATAL reply Postgres is about to close it.
    if (!(error instanceof pg.DatabaseError) || error.severity === "FATAL") checkout.broken = true;
    throw error;
  }
}

/** Drizzle reads a timestamp with `new Date(text)`. In another DateStyle 1 February comes back as 2 January. */
const ISO_DATES = "set_config('DateStyle', 'ISO, MDY', true)";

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
        // Drizzle wraps it, and it must not turn into an ordinary failure that looks safe to retry.
        const cause = (error as Error).cause;
        if (cause instanceof CommitOutcomeUnknownError) throw cause;
        throw sanitizeQueryError(error);
      }
    };
    return prepared;
  };
  return db;
}

/** 0 switches a timeout off, in Postgres and in `pg`, so it is refused rather than passed on. */
function checkedMs(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    throw new DatabaseUsageError(`${name} must be a whole number from 1 to ${MAX_TIMEOUT_MS}`);
  }
  return value;
}

/**
 * A bounded pool that is safe behind a transaction pooler (pgBouncer, Supavisor): nothing depends
 * on session state, so timeouts and the date format are set with `set_config(..., true)` inside each transaction,
 * single statements included, and there are no named prepared statements, LISTEN or session advisory locks.
 */
export class PlaneCDatabase {
  /** Single statements. Each gets its own short transaction, so use `withTransaction` for two or more writes. */
  readonly db: PlaneCQueryable;
  private readonly pool: pg.Pool;
  private readonly gate: AdmissionGate;
  private readonly timeouts: { statement: number; lock: number };
  /** Every connection in use, with the function that cuts it off. */
  private readonly checkedOut = new Map<pg.PoolClient, () => void>();
  private cutOff = false;
  private closing: Promise<{ drained: boolean }> | null = null;

  constructor(connection: pg.ClientConfig, options: PlaneCDatabaseOptions = {}) {
    // The factories below check the URL. This stops settings that somebody put together by hand; a
    // connectionString would replace the host and the TLS settings that are checked here.
    const { host, ssl, connectionString } = connection;
    const verified = typeof ssl === "object" && ssl.rejectUnauthorized === true && !ssl.checkServerIdentity;
    if (connectionString !== undefined || !(isLocalHost(host ?? "") || verified)) {
      throw new DatabaseUsageError("A remote database needs `ssl` with the certificate and host name checked, and no connectionString");
    }
    const max = options.max ?? poolMaxFromEnv({});
    const limit = (name: keyof typeof DEFAULTS & keyof PlaneCDatabaseOptions) => checkedMs(name, options[name] ?? DEFAULTS[name]);
    const statement = limit("statementTimeoutMs");
    this.timeouts = { statement, lock: limit("lockTimeoutMs") };
    this.pool = new pg.Pool({
      ...connection,
      max,
      application_name: options.applicationName ?? "rapt-plane-c",
      connectionTimeoutMillis: limit("connectTimeoutMs"),
      idleTimeoutMillis: limit("idleTimeoutMs"),
      // Client-side limit, for a server or pooler that stops answering.
      query_timeout: statement + CLIENT_MARGIN_MS,
      allowExitOnIdle: true,
    });
    // Without a listener, an idle connection dropped by the pooler would crash the process.
    this.pool.on("error", (error) => options.onIdleError?.({ sqlState: safeDbError(error).sqlState }));
    const { onQuery } = options;
    if (onQuery) this.pool.on("connect", (client) => watchQueries(client, onQuery));
    this.gate = new AdmissionGate(
      max,
      options.maxWaiting ?? DEFAULTS.maxWaiting,
      limit("waitTimeoutMs"),
    );
    this.db = drizzleOn((...args) => {
      // Taking a second connection while holding one deadlocks once every slot is in a transaction.
      if (this.inTransaction()) {
        return Promise.reject(new DatabaseUsageError("Inside withTransaction, use the transaction handle it passes in"));
      }
      return this.single(args);
    });
  }

  private inTransaction(): boolean {
    const current = insideTransaction.getStore();
    return current?.database === this && !current.ended;
  }

  /** One statement, in a transaction of its own so that it runs under the same limits. */
  private single(args: unknown[], waitTimeoutMs?: number): Promise<unknown> {
    return this.gate.run(
      () =>
        this.withClient((checkout) =>
          this.transaction(checkout, "read committed", this.timeouts.statement, () => send(checkout, ...args)),
        ),
      waitTimeoutMs,
    );
  }

  /** Checks a connection out, where `close` can cut it off. */
  private async withClient<T>(use: (checkout: Checkout) => Promise<T>): Promise<T> {
    let client: pg.PoolClient;
    try {
      client = await this.pool.connect(); // can also throw at once, and quote a setting it does not accept
    } catch (error) {
      throw sanitizeQueryError(error);
    }
    const checkout: Checkout = { client, broken: false };
    // A checked-out client that loses its connection emits 'error', which would crash the process.
    const onError = () => {
      checkout.broken = true;
    };
    client.on("error", onError);
    const release = () => {
      if (!this.checkedOut.delete(client)) return; // already cut off
      client.off("error", onError);
      client.release(checkout.broken);
    };
    const cut = () => {
      checkout.broken = true;
      // Closing the socket makes a pending query fail. Releasing here as well means that `close`
      // does not wait for work that is busy with something other than the database.
      (client as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy();
      release();
    };
    this.checkedOut.set(client, cut);
    try {
      if (this.cutOff) {
        cut(); // it was still connecting when `close` ran out of patience
        throw new DatabaseBusyError("shutting_down");
      }
      return await use(checkout);
    } finally {
      release();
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
    if (options.statementTimeoutMs !== undefined) checkedMs("statementTimeoutMs", options.statementTimeoutMs);
    const maxAttempts = Math.min(MAX_ATTEMPTS, Math.max(1, options.maxAttempts ?? 4));
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.gate.run(() => this.attempt(work, options));
      } catch (error) {
        if (attempt < maxAttempts && isRetryableTransactionError(error)) {
          const backoff = Math.random() * Math.min(MAX_BACKOFF_MS, 25 * 2 ** attempt);
          await new Promise((r) => setTimeout(r, backoff)); // slot is free while waiting
          continue;
        }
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
    return this.withClient(async (checkout) => {
      const current = { database: this as PlaneCDatabase, ended: false };
      const tx = drizzleOn((...args) =>
        // The connection goes on to serve someone else, so a late statement must never reach it.
        current.ended
          ? Promise.reject(new DatabaseUsageError("The transaction has ended; await every statement inside withTransaction"))
          : send(checkout, ...args),
      ) as PlaneCTransaction;
      const mode = `${isolation}${options.readOnly ? " read only" : ""}`;
      return this.transaction(checkout, mode, statementTimeout, async () => {
        try {
          return await insideTransaction.run(current, () => work(tx));
        } finally {
          current.ended = true;
        }
      });
    });
  }

  /** BEGIN with its limits, `work`, then COMMIT, or ROLLBACK when anything throws. */
  private async transaction<T>(checkout: Checkout, mode: string, statementMs: number, work: () => Promise<T>): Promise<T> {
    const limit = (name: string, ms: number) => `set_config('${name}', '${ms}', true)`;
    try {
      // One round trip. Every value in the text is from a fixed list or a checked whole number.
      await send(
        checkout,
        `begin isolation level ${mode}; select ${limit("statement_timeout", statementMs)}, ${limit("lock_timeout", this.timeouts.lock)}, ${limit("idle_in_transaction_session_timeout", statementMs)}, ${ISO_DATES}`,
      ).catch((error: unknown) => {
        throw sanitizeQueryError(error);
      });
      const result = await work();
      await this.commit(checkout);
      return result;
    } catch (error) {
      // A broken connection is closed, not reused, and that rolls back whatever was not committed.
      if (!checkout.broken) {
        await checkout.client.query("rollback").catch(() => {
          checkout.broken = true;
        });
      }
      throw error;
    }
  }

  private async commit(checkout: Checkout): Promise<void> {
    // Lost before COMMIT was sent, for example while the callback did something slow: rolled back.
    if (checkout.broken) throw noAnswer();
    let result: pg.QueryResult;
    try {
      result = await checkout.client.query("commit");
    } catch (error) {
      // A server reply (deferred constraint, serialization failure) means it definitely rolled back.
      if (error instanceof pg.DatabaseError && !/^(08|57P)/.test(error.code ?? "")) throw sanitizeQueryError(error);
      // A read that lands here is reported the same way: a SELECT can call a function that writes.
      checkout.broken = true;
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
    checkedMs("timeoutMs", timeoutMs);
    const started = performance.now();
    // The probe leaves the queue at the same moment, so probes do not pile up in front of real work.
    const ok = await within(timeoutMs, this.single(["select 1"], timeoutMs));
    return { ok, latencyMs: Math.round(performance.now() - started), pool: this.stats() };
  }

  /**
   * Refuses new work, lets running and queued work finish for up to `graceMs`, then closes the
   * connections and waits 2 seconds at most for that. One that is still being opened is closed as
   * soon as it opens. `drained: false` means work was cut off: it was rolled back, unless it reports
   * `CommitOutcomeUnknownError`. Idempotent.
   */
  close(graceMs = 10_000): Promise<{ drained: boolean }> {
    this.closing ??= (async () => {
      const drained = await within(graceMs, this.gate.close());
      if (!drained) {
        this.cutOff = true;
        this.gate.rejectWaiting();
        for (const cut of [...this.checkedOut.values()]) cut();
      }
      // One that is still connecting is not in the list above. It gives up by itself.
      await within(END_LIMIT_MS, this.pool.end());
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
