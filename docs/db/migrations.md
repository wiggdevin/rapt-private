# Migrations

| Command | Does |
|---|---|
| `npm run db:generate -- --name <what>` | Writes the next SQL file in `drizzle/` from the schema |
| `npm run db:generate -- --custom --name <what>` | Writes an empty file for triggers, grants or backfills |
| `npm run db:check` | Fails when `src/db/schema` and `drizzle/` disagree. Also a test. With a local `DATABASE_URL` it also builds one scratch database from the migrations and one from the schema and compares their tables, columns, constraints and indexes, so a change made only in SQL is noticed. Triggers, functions, policies and grants are covered by `tests/db/rules.test.ts` |
| `npm run db:migrate` | Applies what is missing, using `DATABASE_DIRECT_URL` |

## Making a change

1. Edit `src/db/schema/*.ts` and run `db:generate`.
2. Read the SQL. For each new table, add a custom migration that calls
   `rapt_own_table('<table>', '<class>')`. That turns on row security and adds the policy, the grants
   and the triggers of its class. Nothing is applied to a table that no migration names.

   | Class | The application may |
   |---|---|
   | `append_only` | read and insert |
   | `keep_rows` | read, insert and update |
   | `deletable` | read, insert, update and delete |
   | `derived` | read. Only triggers write it |

3. Run `npm test` with a local `DATABASE_URL`.

Never edit a migration that has been applied anywhere. The runner stores each file's SHA-256 and
refuses to run if one changed.

## How the runner behaves

- It takes a transaction-level advisory lock, so parallel deploys take turns.
- Each file commits together with its checksum row in `rapt_migrations.applied`. A failure rolls
  that file back completely. Statements that cannot run in a transaction, such as
  `CREATE INDEX CONCURRENTLY`, are not supported.
- It refuses files that drop, truncate or delete data, a changed checksum, a changed order, and a
  database that is ahead of the checkout.
- It refuses files that begin, commit or roll back a transaction, before it runs any of them. Such a
  file could be applied in part, or recorded without being applied. `ROLLBACK TO` a savepoint counts.
  `BEGIN ATOMIC` function bodies are refused too; write the body as a string (`AS $$ ... $$`).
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
