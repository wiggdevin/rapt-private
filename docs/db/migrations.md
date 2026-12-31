# Migrations

`src/db/migrate.ts` applies SQL files to Postgres, forward only. It reads a folder with one file per
migration, `0000_<name>.sql`, and `meta/_journal.json`, which gives their order:

```json
{ "entries": [{ "idx": 0, "tag": "0000_<name>" }] }
```

There is no such folder yet. The first migration brings it, as `drizzle/`, together with an npm command
that builds the project and runs `dist/db/migrate.js`. That program connects with `DATABASE_DIRECT_URL`.

Never edit a migration that has been applied anywhere. The runner stores each file's SHA-256 and
refuses to run if one changed.

## Tests

`npm test` runs the database tests against the server in `DATABASE_URL`. That has to be a local one:
every suite creates a database of its own there and drops it afterwards. Without `DATABASE_URL` they
are reported as skipped; in CI that is an error.

## How the runner behaves

- It takes a transaction-level advisory lock, so parallel deploys take turns.
- Each file commits together with its checksum row in `rapt_migrations.applied`. A failure rolls
  that file back completely. Statements that cannot run in a transaction, such as
  `CREATE INDEX CONCURRENTLY`, are not supported.
- It refuses files that drop, truncate or delete data, a changed checksum, a changed order, and a
  database that is ahead of the checkout.
- Those words are refused inside a quoted name or a string as well, on purpose: `EXECUTE` could run
  the string. Reword it.
- It refuses files that begin, commit or roll back a transaction, before it runs any of them. Such a
  file could be applied in part, or recorded without being applied. `ROLLBACK TO` a savepoint counts.
  `BEGIN ATOMIC` function bodies are refused too; write the body as a string (`AS $$ ... $$`).
- A `COMMIT` inside a `DO` block is not found by that check. It is sent, Postgres refuses it (SQLSTATE
  2D000), and the whole file is rolled back.
- When the connection is lost during COMMIT, the message says that the result is unknown. Run it again:
  the next run reads the history and applies the file only if it is missing.
- It waits up to 5 minutes for another runner and at most 10 seconds for a table lock, so it cannot
  stall live traffic. Run it again. One statement may take 15 minutes, and a pause inside the
  transaction 1 minute. Do not raise these limits inside a migration file.
- Errors show the SQLSTATE and constraint name, never row values.

## Undoing a bad migration

There is no down migration. Write a new one that fixes the problem and ship it.

1. Deploy the previous application version if the new one is failing. This works when each
   migration only adds things, so add first and remove later.
2. Write the forward fix, test it from empty and on a copy with the bad migration applied, and ship it.
3. To retire a column, stop writing it, then stop reading it, and leave it in place. Removing data
   is a manual decision with a backup, outside this runner.
