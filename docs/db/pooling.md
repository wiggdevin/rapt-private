# Connections

The app connects through a transaction pooler (Supabase Supavisor or pgBouncer) with
`DATABASE_URL`. Migrations and queue workers connect directly with `DATABASE_DIRECT_URL`.

| Setting | Value | Why |
|---|---|---|
| `DATABASE_POOL_MAX` | 5 by default, 50 at most | See the sum below |
| Waiting units of work | 1,000, for up to 15 s | A burst queues here and not in Postgres. After that callers get `DatabaseBusyError`; answer 503 |
| Connect timeout | 5 s | Fail while the caller can still retry |
| Idle timeout | 10 s | Give connections back to the pooler |
| Statement timeout | 10 s | One slow query cannot hold a slot |
| Lock timeout | 5 s | A stuck lock shows up as an error, not as a full pool |
| Direct connection | 2 | Workers only |

**The sum.** 1,500 orders an hour is 0.42 a second. If an order takes 30 units of work of 20 ms
each, that is 0.42 x 30 x 0.02 = 0.25 connections busy on average. Five per instance leaves room for
bursts of 20 times that. The 30 and the 20 ms are assumptions; measure them when the slices exist.
Keep `instances x DATABASE_POOL_MAX` below the pooler's client limit.

## Rules behind a transaction pooler

- Nothing depends on the session: no `LISTEN`, session advisory locks, `SET` or named prepared
  statements. Timeouts are set inside each transaction. For single statements on `database.db` the
  limit is on the client side, so also set `statement_timeout` on the login role.
- Use `database.withTransaction(async (tx) => ...)` for two or more writes. It retries SQLSTATE
  40001 and 40P01 up to four times, so the callback must only touch the database. Call Stripe,
  printers and mail after it returns.
- `CommitOutcomeUnknownError` means the connection died during COMMIT. It is never retried: read the
  row to find out what happened.
- Await every statement inside the callback. One that runs after the transaction has ended is refused.
- Keep the default isolation level unless the transaction only reads or touches none of the tables
  listed under "Isolation" in [schema.md](schema.md).
- Do not use `database.db` or start another transaction inside a transaction. Both are refused,
  because taking a second connection while holding one can deadlock the pool.
- Call `database.close()` on SIGTERM. It stops new work, waits up to 10 seconds for the rest and
  then cuts it off. `drained: false` means something was cut off: transactions were rolled back
  unless they report `CommitOutcomeUnknownError`, and a single statement may still have finished.
  A transaction waiting to retry at that moment is not retried: it was rolled back and fails with
  `DatabaseBusyError`, even when `drained` is true.

## Errors

Every failed statement throws `PlaneCDatabaseError` with the SQLSTATE and constraint name, and never
the SQL or its values, so it is safe to log. Errors your callback throws come out unchanged.
`sqlState` is null when Postgres gave no answer: a transaction was then rolled back, but a single
write on `database.db` may have happened. `DatabaseUsageError` means the calling code is wrong: nested transactions, a late statement, or a
timeout of 0, which Postgres would read as no limit.

Remote hosts always use TLS with the certificate and host name checked. For a private CA, add
`?sslrootcert=/path/to/ca.crt` to the URL or set `NODE_EXTRA_CA_CERTS`.
