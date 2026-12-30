# Migrations

| Command | Does |
|---|---|
| `npm run db:generate -- --name <what>` | Writes the next SQL file in `drizzle/` from the schema |
| `npm run db:generate -- --custom --name <what>` | Writes an empty file for triggers, grants or backfills |
| `npm run db:check` | Fails when `src/db/schema` and `drizzle/` disagree. Also a test |
| `npm run db:migrate` | Applies what is missing, using `DATABASE_DIRECT_URL` |

## Making a change

1. Edit `src/db/schema/*.ts` and run `db:generate`.
2. Read the SQL. A new table also needs the row security, policy, grants and `append_only` or
   `no_delete` triggers shown at the end of `0001_plane_c_rules.sql`. That loop covered only the
   tables that existed then. The tests fail if a table has no row security.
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
- It waits at most 10 seconds for a table lock, so it cannot stall live traffic. Run it again.
- Errors show the SQLSTATE and constraint name, never row values.

## Undoing a bad migration

There is no down migration. Write a new one that fixes the problem and ship it.

1. Deploy the previous application version if the new one is failing. This works when each
   migration only adds things, so add first and remove later.
2. Write the forward fix, test it from empty and on a copy with the bad migration applied, and ship it.
3. To retire a column, stop writing it, then stop reading it, and leave it in place. Removing data
   is a manual decision with a backup, outside this runner.
