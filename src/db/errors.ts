/** Postgres facts that are safe to log. Never carries SQL text, parameters or row values. */
export interface SafeDbError {
  sqlState: string | null;
  constraint: string | null;
  table: string | null;
}

/**
 * Finds the Postgres error under Drizzle's wrapper. Drizzle puts the bound parameters into its
 * error message, so log the result of this and never the original error.
 */
export function safeDbError(error: unknown): SafeDbError {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && typeof current === "object" && current !== null; depth++) {
    const e = current as Record<string, unknown>;
    if (typeof e["code"] === "string" && /^(?=.*\d)[0-9A-Z]{5}$/.test(e["code"])) {
      return {
        sqlState: e["code"],
        constraint: typeof e["constraint"] === "string" ? e["constraint"] : null,
        table: typeof e["table"] === "string" ? e["table"] : null,
      };
    }
    if (typeof e["sqlState"] === "string") {
      return {
        sqlState: e["sqlState"],
        constraint: typeof e["constraint"] === "string" ? e["constraint"] : null,
        table: typeof e["table"] === "string" ? e["table"] : null,
      };
    }
    current = e["cause"];
  }
  return { sqlState: null, constraint: null, table: null };
}

/** A statement that failed. The message is safe to log. `sqlState` is null when the connection failed. */
export class PlaneCDatabaseError extends Error implements SafeDbError {
  override readonly name = "PlaneCDatabaseError";
  readonly sqlState: string | null;
  readonly constraint: string | null;
  readonly table: string | null;
  constructor(info: SafeDbError) {
    super(
      info.sqlState === null
        ? "The statement got no answer from Postgres: the connection failed or timed out"
        : `Postgres refused the statement (SQLSTATE ${info.sqlState}${info.constraint ? `, ${info.constraint}` : ""})`,
    );
    this.sqlState = info.sqlState;
    this.constraint = info.constraint;
    this.table = info.table;
  }
}

/** COMMIT was sent and the reply never arrived. The work may or may not be durable; never auto-retried. */
export class CommitOutcomeUnknownError extends Error {
  override readonly name = "CommitOutcomeUnknownError";
  constructor() {
    super("The connection failed during COMMIT, so the outcome is unknown. Check by idempotency key before retrying.");
  }
}

/** The bounded wait queue is full, or a unit waited longer than allowed. Nothing was sent to Postgres. */
export class DatabaseBusyError extends Error {
  override readonly name = "DatabaseBusyError";
  constructor(readonly reason: "queue_full" | "wait_timeout" | "shutting_down") {
    super(`Database work was not started: ${reason}`);
  }
}

/** Missing or invalid configuration. Names the variable, never its value. */
export class DatabaseConfigError extends Error {
  override readonly name = "DatabaseConfigError";
}

/** The database handle was used in a way that cannot work. A bug in the caller, never retried. */
export class DatabaseUsageError extends Error {
  override readonly name = "DatabaseUsageError";
}

/**
 * Drizzle's own error puts the SQL and every bound value in its message. This is what callers get
 * instead, for every statement: our own errors unchanged, anything else as safe facts.
 */
export function sanitizeQueryError(error: unknown): Error {
  const cause = error instanceof Error ? error.cause : undefined;
  for (const e of [error, cause]) {
    if (e instanceof DatabaseBusyError || e instanceof DatabaseUsageError || e instanceof PlaneCDatabaseError) return e;
  }
  return new PlaneCDatabaseError(safeDbError(error));
}

export const isRetryableTransactionError = (error: unknown): boolean => {
  const { sqlState } = safeDbError(error);
  return sqlState === "40001" || sqlState === "40P01";
};

/** True when `error` is the named constraint or rule refusing a write. */
export const violatesConstraint = (error: unknown, constraint: string): boolean =>
  safeDbError(error).constraint === constraint;
