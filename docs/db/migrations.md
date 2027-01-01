# Migrations

`src/db/migrate.ts` applies SQL files to Postgres, forward only. It reads a folder with one file per
migration, `0000_<name>.sql`, and `meta/_journal.json`, which gives their order:

```json
{ "entries": [{ "idx": 0, "tag": "0000_<name>" }] }
```

The folder is `drizzle/`. `npm run db:migrate` builds the project and applies what is missing. It connects
with `DATABASE_DIRECT_URL`.

## Making a change

1. Edit `src/db/schema/*.ts`, and write the same change as the next SQL file. Add the file to the journal.
2. For each new table, call `rapt_own_table('public.<table>', '<class>')` in the file that creates it. That
   turns on row security, takes every right on the table and its sequences away, also what the server's
   default privileges gave, and adds the policy, the grants and the triggers of its class. A table that no
   migration names is not touched, and the application cannot use it unless default privileges allow it.

   | Class | The application may |
   |---|---|
   | `append_only` | read and insert |
   | `keep_rows` | read, insert and update |
   | `deletable` | read, insert, update and delete |
   | `derived` | read. Only triggers write it |

   In a table with an identity column a trigger gives every new row the next number of the table's sequence, for
   every role. A number that the insert supplies is replaced without an error, and `returning` gives the stored one.
   An insert loses the number that the column's default had drawn, so there are gaps. To load rows with their old
   ids, the owner disables that trigger first.
   Call `rapt_close('function <name>(<types>)')` for a `security definer` function. Such a function has
   `search_path = pg_catalog, pg_temp` and writes `public.` before everything of ours that it uses.

3. Run `npm test` with a local `DATABASE_URL`. One test builds a database from the migrations and one from
   the TypeScript schema, and compares their tables, columns, constraints and indexes. Triggers, functions,
   policies and grants are not in the schema, so they need tests of their own.

Never edit a migration that has been applied anywhere. The runner stores each file's SHA-256 and
refuses to run if one changed.

## Tests

`npm test` runs the database tests against the server in `DATABASE_URL`. That has to be a local one:
every suite creates a database of its own there and drops it afterwards. Without `DATABASE_URL` they
are reported as skipped; in CI that is an error.

They open thousands of short connections. On a Mac some of those by TCP take seconds or fail while the computer is busy, and then a
test fails with `port_failed` or a timeout (seen mostly in `tests/db/stripe-inbox-conformance.test.ts`). Measured with 12 at a
time: 39 of 3,939 took over a second and 23 failed, against none of 33,078 by Unix socket. `DATABASE_TEST_SOCKET` names the folder of
the server's socket (`unix_socket_directories`), and the tests then use that. The user, the port and the rest still come from
`DATABASE_URL`. It has to reach the same server by TCP, because the test of the command line uses it as it is.

## How the runner behaves

- It takes a transaction-level advisory lock, so parallel deploys take turns.
- Each file commits together with its checksum row in `rapt_migrations.applied`. A failure rolls
  that file back completely, with one exception: values taken from or set on a sequence stay
  (`nextval`, `setval`), so do not reset sequences in a migration. Statements that cannot run in a
  transaction, such as `CREATE INDEX CONCURRENTLY`, are not supported.
- It refuses a changed checksum, a changed order, and a database that is ahead of the checkout.
- It refuses files that could destroy data, before it runs any of them. The rule refuses by word and
  permits by exact sequence, so what it does not know is refused:
  - `DROP` passes only as `DROP CONSTRAINT`, as `DROP` with `TRIGGER`, `FUNCTION`, `PROCEDURE`, `INDEX`,
    `VIEW`, `POLICY` or `RULE` as a statement of its own, and as `ALTER [COLUMN] <name> DROP` with
    `NOT NULL`, `DEFAULT`, `IDENTITY` or `EXPRESSION`. `CASCADE` after it is always refused. To drop a
    constraint and add one `ON DELETE CASCADE`, write two statements.
  - `TRUNCATE` passes only as a trigger event or a privilege. `DELETE FROM` and `THEN DELETE` are refused.
  - `REFRESH MATERIALIZED VIEW ... WITH NO DATA` and `ALTER COLUMN ... TYPE ... USING` are refused, the
    second also when it would lose nothing.
  - A quoted name is never read as a keyword. Quote or rename a column called `drop` or `truncate`.
  - Strings and `DO` bodies are searched too, because `EXECUTE` could run the string. Reword it. The body
    of a `CREATE FUNCTION` is not searched when it is written as `AS $$ ... $$`.
  - Escapes in strings are decoded roughly, so a harmless file that spells such words with escapes may be
    refused. Write them out.
- It refuses files that begin, commit or roll back a transaction, before it runs any of them. Such a
  file could be applied in part, or recorded without being applied. `ROLLBACK TO` a savepoint counts.
  `BEGIN ATOMIC` function bodies are refused too; write the body as a string (`AS $$ ... $$`).
- A `COMMIT` inside a `DO` block is not found by that check. It is sent, Postgres refuses it (SQLSTATE
  2D000), and the whole file is rolled back.
- When COMMIT is not confirmed, for example because the connection is lost, the message says that the
  result is unknown. Run it again: the next run reads the history and applies the file only if it is
  missing.
- It waits up to 5 minutes for another runner and at most 10 seconds for a table lock. After a timeout,
  run it again. That limits the waiting for a lock, not the holding: a lock that was taken lasts until
  the file commits, so keep files that lock busy tables short. One statement may take 15 minutes, and a
  pause inside the transaction 1 minute. Do not raise these limits inside a migration file.
- Errors show the SQLSTATE and constraint name, never row values. A code of your own is
  shown when it is five capital letters and digits with at least one digit, such as `Z1234`. Any other
  code, such as `PTEST`, is shown as unknown. Warnings are printed as the server sent them and can quote
  values, so do not raise a warning with row values.

## Undoing a bad migration

There is no down migration. Write a new one that fixes the problem and ship it.

1. Deploy the previous application version if the new one is failing. This works when each
   migration only adds things, so add first and remove later.
   Never go back to a build without `0002_deletion_sweeps` once that migration is applied, and stop every such build
   before you apply it. It does not know incidents and sweeps, so it must not write to these tables.
   Until its file commits, `0002_deletion_sweeps` blocks every use of `order_fences`, `deletion_receipt_revisions`,
   `external_copies` and `media_promotions`. It reads their rows once for the new checks, and stops at a time that is
   `infinity`, before 1970 or after the year 9999, and at a verification time without a satisfied horizon. Nothing is
   deployed yet, so these tables are empty.
2. Write the forward fix, test it from empty and on a copy with the bad migration applied, and ship it.
3. To retire a column, stop writing it, then stop reading it, and leave it in place. Removing data
   is a manual decision with a backup, outside this runner.
