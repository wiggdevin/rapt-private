# Connections

The app connects through a transaction pooler (Supabase Supavisor or pgBouncer) with
`DATABASE_URL`. Migrations and queue workers connect directly with `DATABASE_DIRECT_URL`.

| Setting | Value | Why |
|---|---|---|
| `DATABASE_POOL_MAX` | 5 by default, 50 at most | See the sum below |
| Waiting units of work | 1,000, for up to 15 s | A burst queues here and not in Postgres. After that callers get `DatabaseBusyError`; answer 503 |
| Connect timeout | 5 s | Fail while the caller can still retry |
| Idle timeout | 10 s | Give connections back to the pooler |
| Statement timeout | 10 s | One slow query cannot hold a slot. The client gives up 2 s later and closes the connection |
| Idle in transaction | the statement timeout | A stalled callback cannot hold its locks |
| Lock timeout | 5 s | A stuck lock shows up as an error, not as a full pool |
| Direct connection | 2 | Workers only |

**The sum.** 1,500 orders an hour is 0.42 a second. If an order takes 30 units of work of 20 ms
each, that is 0.42 x 30 x 0.02 = 0.25 connections busy on average. Five per instance leaves room for
bursts of 20 times that. The 30 and the 20 ms are assumptions; measure them when the slices exist. A
single statement is three round trips, which the 20 ms has to include. To measure, pass `onQuery` to `PlaneCDatabase`
or `runMigrations`. It is called once per round trip, without the text or the values. It has to be synchronous and must not throw.
Keep `instances x DATABASE_POOL_MAX` below the pooler's client limit.

## Rules behind a transaction pooler

- Nothing depends on the session: no `LISTEN`, session advisory locks, `SET` or named prepared
  statements. Timeouts and the date format are set inside each transaction. A single statement on `database.db` gets a
  short transaction of its own, so it runs under the same limits. That costs two more round trips:
  put several reads in one `withTransaction`.
- Use `database.withTransaction(async (tx) => ...)` for two or more writes. It retries SQLSTATE
  40001 and 40P01, four tries in all by default and never more than 20, so the callback must only touch the database. Call Stripe,
  printers and mail after it returns.
- `CommitOutcomeUnknownError` means the connection died during COMMIT. It is never retried: read the
  row to find out what happened.
- Await every statement inside the callback. One that runs after the transaction has ended is refused.
- Keep the default isolation level, read committed, unless the transaction only reads. The table
  rules that come with later migrations rely on it.
- A callback that never settles keeps its place in the pool until `close()`. Give outside waits a limit.
- Do not use `database.db` or start another transaction inside a transaction. Both are refused,
  because taking a second connection while holding one can deadlock the pool.
- Call `database.close()` on SIGTERM. It stops new work, waits up to 10 seconds for the rest and
  then cuts it off. After that it waits at most 2 more seconds for the connections to end. One that is
  still being opened at that moment can outlast `close()`: it is closed as soon as it opens, or gives
  up after `connectTimeoutMs`. `drained: false` means something was cut off: it was rolled back
  unless it reports `CommitOutcomeUnknownError`.
  A transaction waiting to retry at that moment is not retried: it was rolled back and fails with
  `DatabaseBusyError`, even when `drained` is true.

## Errors

Every failed statement throws `PlaneCDatabaseError` with the SQLSTATE and constraint name, and never
the SQL or its values, so it is safe to log. Errors your callback throws come out unchanged.
`sqlState` is null when Postgres gave no answer: the transaction was then rolled back. An SQLSTATE
without a digit is reported as null too, because Node's own codes such as `EPIPE` look the same. Give
a custom code in a database function at least one digit.
`CommitOutcomeUnknownError` can come from a single write on `database.db` too. `DatabaseUsageError`
means the calling code is wrong: nested transactions, a late statement, or a timeout of 0, which
Postgres would read as no limit.

Remote hosts always use TLS with the certificate and host name checked; `new PlaneCDatabase` refuses
other settings. For a private CA, add `?sslrootcert=/path/to/ca.crt` to the URL or set
`NODE_EXTRA_CA_CERTS`.

## The login role

Create it by hand, once for each environment, as a member of `rapt_app` and without `BYPASSRLS` or
ownership of any table. The migration gives `rapt_app` timeouts, or warns and goes on when somebody else
created that role. Postgres does not pass role settings on to members, so always set them on the login role:

```sql
alter role <login role> set statement_timeout = '10s';
alter role <login role> set lock_timeout = '5s';
alter role <login role> set idle_in_transaction_session_timeout = '10s';
```

They cover anything that connects without this client. Behind a pooler, reconnect the server
connections after changing them.

## Server logs

Postgres can write statement text and bound values to its log, and those contain names and addresses.
Set these on the database server, or in the settings of the managed host, before real data goes in:

| Setting | Value | Otherwise |
|---|---|---|
| `log_statement` | `none` or `ddl` | `mod` and `all` log every write with its text |
| `log_min_duration_statement`, `log_min_duration_sample` | `-1` | Slow statements are logged with their text |
| `log_transaction_sample_rate` | `0` | Sampled transactions are logged in full |
| `log_min_error_statement` | `panic` | A failed statement is logged with its text |
| `log_parameter_max_length` | `0` | Bound values are logged with statements |
| `log_parameter_max_length_on_error` | `0` (the default) | Bound values are logged with errors |
| `log_error_verbosity` | `terse` | `DETAIL` lines quote the row that broke a constraint |

`auto_explain` and `pgaudit` log statements too, so leave them off or without parameters. Check with
`select name, setting from pg_settings where name like 'log_%'`. The host's own query and pooler logs
are separate settings.
