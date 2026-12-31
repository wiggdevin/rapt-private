# Deletion store contract

What a `DurableDeletionStore` must do, how to build one on Postgres, and how to check it. Spec §4.

The rules for each method are the comments in [`src/deletion/ports.ts`](../../src/deletion/ports.ts). This document does
not repeat them. It holds what they leave open: how to get an atomic step from a database, what the numbers and
confirmations given to the store must mean, and how to run the conformance kit.
[`InMemoryDeletionStore`](../../src/deletion/memory.ts) is the reference. `PostgresDeletionStore` keeps the
same rules on Postgres: [deletion-store.md](../db/deletion-store.md).

## What the store has to be told

The store never looks into a bucket and never talks to a provider. It believes two statements of its caller. If one of
them is wrong, a FINAL receipt is wrong, and no check in the store or in the kit can notice.

### `leftovers`: what counts as empty

`recordSweep({ leftovers: 0 })` says that nothing of this order was left in **every bucket that can hold its media**,
under each of its media prefixes (`mediaPrefixesFor`). What has to be counted depends on what the bucket does, not on
who runs it:

| Left under a media prefix | Counts |
|---|---|
| An object | in every bucket |
| A multipart upload that was started and not finished | in every bucket. An object listing does not show it |
| An old version of an object, or a delete marker | in every bucket that keeps versions |

- **R2 keeps no old versions.** There, empty means no object and no unfinished multipart upload.
- **A bucket that keeps versions**, as B2 buckets do by default, is empty only if the listing of versions is empty too.
  A plain delete there only adds a delete marker, and the media is still stored.
- **Entries of the ledger and its witness are not media.** They are outside the media prefixes. No sweep deletes them or
  counts them, and `DELETE_ORDER` is one of them.
- **The listing must be complete.** Every page has to be read, for every kind in the table. If one listing fails, there
  is no result: do not call `recordSweep`. The ticket then blocks nothing.

Which buckets can hold media is configuration of the caller. A new one, or versioning turned on for an old one, has to
reach the sweep before the first order's media does.

### A confirmation: when a copy elsewhere is gone

`confirmExternalCopy` says that this one copy **no longer exists**. Call it only with evidence of that, and put the
reference to that evidence into `evidenceRef`.

| What is known about the copy | Call `confirmExternalCopy`? | Receipt |
|---|---|---|
| A deletion was requested, and the ticket is open | no | PROVISIONAL |
| The provider confirmed that the job or the print was cancelled | no | PROVISIONAL |
| The ticket was closed without a statement about the copy | no | PROVISIONAL |
| The provider stated that the copy was deleted | yes | FINAL once a clean second sweep is recorded after the last confirmation |

A cancellation stops work. It does not delete what the provider had already received. So a ticket that is still open
keeps the receipt PROVISIONAL, also when the cancellation is confirmed.

The store cannot enforce this. `evidenceRef` is a reference that it stores and does not read, so the number of an open
ticket would be accepted like any other. A confirmation is never taken back, and its id is used up. If one was given too
early, declare the copy again under a new id. After a FINAL receipt that opens a correction.

## Rules for every method

1. **One atomic step.** Everything a method checks and everything it writes belongs to one transaction that holds the
   lock on the order's row. This includes the calls that only add a record, such as `authorizeStagingGrant`: a plain
   `SELECT` still sees ACTIVE while a deletion commits.
2. **Copy the input, lock the order, read the clock, read the state, decide, write.** In this order. A clock that is
   read before the lock can be older than what another call wrote during the wait.
3. **The store's clock is the only clock.** No caller passes a time.
4. **The store repeats what the database rolled back.** A deadlock or a serialization failure changed nothing, so the
   store tries again itself. It must not come out as a refusal.
5. **A lost connection means UNKNOWN.** Let the error through. The caller repeats the call, and `ports.ts` says for each
   method what a repeat does. Never answer with a refusal when the commit is in doubt.
6. **Readers see whole steps.** Nothing is visible before the commit. Whoever sees DELETING also finds revision 1.
7. **History only grows.** Grants, receipt revisions and incidents are never changed or deleted. A confirmation and the
   result of a sweep are written once. Set `firstSweepDoneAtMs` when a clean result of a `first` sweep is accepted for
   the first time. Later results keep that time (use `COALESCE` on Postgres). Released promotion ids and external copy
   ids stay used up.

### Also required

The kit checks these too. `ports.ts` does not state them, or only by example:

- An order id has 1 to 64 letters, digits, `_` or `-`. The id of a promotion or a copy, `confirmedBy` and `evidenceRef`
  have 1 to 120 letters, digits, `_`, `.`, `:` or `-`. Anything else throws.
- The order id is checked before the first statement and before the logs are asked, and that it is a string is part of
  the check: a database would find the order `"12345"` for the number 12345.
- `receiptId` and the times of a receipt are what the deletion email accepts, see `src/emails/schemas.ts`. Every receipt
  has a `receiptId`. It has 1 to 128 letters, digits, `_`, `.`, `:` or `-`, and must not name the store's web address
  (`raptcards.com`). A time is in ISO 8601 with `Z` or an offset such as `+00:00`, and has at most three decimals.
- `markDurableDeleteRecorded` never writes to a log. If an entry is missing, it throws, and the entry stays missing.
- A generation that is not exactly the current number, such as `null` or the text `"1"`, is refused as
  `stale_generation`. Do not let the database convert it.
- `detectedAtMs` of an incident is the real reading of the store's clock, also when the issue time of the receipt is
  held back.
- One call adds at most one receipt revision, and none if status, verification time and external copies stay the same.
- One call that finds something after a FINAL receipt adds one incident. It names every copy that is new in that call,
  and none that was already known. This also holds while a correction is open: `contradictsRevision` is then still the
  last FINAL revision.

Free to choose: how tickets are numbered, the form of `receiptId` and the notation of the times within the limits above,
the order of all lists except receipt revisions, and whether a call with an old generation on an order that is no longer
ACTIVE is refused for the one or for the other.

## On Postgres

A sketch, not tested against a database. The names of tables and columns are examples. It uses the default isolation
level, READ COMMITTED.

```sql
-- beginDeletion
begin;
-- 1. The lock is a statement of its own.
select * from orders where id = $1 for update;
-- 2. The clock, after the wait for the lock. now() would be the start of the transaction.
select clock_timestamp();
-- 3. The state, in new statements.
select * from staging_grants where order_id = $1;
select * from external_copies where order_id = $1;
-- 4. Decide in code, with the functions the reference store uses: grantSettledAtMs, firstReceiptRevision.
update orders set deletion_state = 'DELETING', order_generation = order_generation + 1, ... where id = $1;
insert into deletion_receipts (order_id, revision, ...) values ($1, 1, ...);
commit;
```

- **Do not lock and read in one statement.** Under READ COMMITTED a statement sees other tables as they were when it
  started, which is before the wait. A grant that was committed during the wait would be missing from the horizon.
- **Lock the order row first in every method,** then write to the other tables. Two orders meet only at the ids of
  external copies, which are unique across all orders. Insert a batch in sorted order, and roll all of it back if one id
  belongs to another order.
- **`createActiveOrder` has no row to lock yet.** Use `insert ... on conflict do nothing`, then read the order.
- **Let constraints back the rules up:** the primary key `(order_id, revision)` on receipts and `(order_id, seq)` on
  sweeps, a unique `copy_id`, and a unique `(order_id, promotion_id)` that also covers released ids.
- **Keep times as whole milliseconds,** and round once, when the clock is read. `timestamptz` has microseconds, and two
  values that look equal in the receipt would not compare as equal.
- **`recordDurableDeleteOrder` is outside the transaction.** It writes to two logs, and either write can fail alone. It
  succeeds only when both have the entry, and a repeat adds only what is missing. If the store reaches the logs through
  a function that answers only then, it can keep the answer. Hold no connection while that function runs.
  `markDurableDeleteRecorded` then needs the stored answer for the order's present generation, and does not ask the logs
  again. An unknown order can also have a `DELETE_ORDER` entry. A table that keeps these confirmations must therefore
  allow an order id with no matching row in `order_fences`, so omit that foreign key.

## The conformance kit

The kit is in `tests/deletion/store-kit*.ts`. It uses the methods of the interface only, and never looks into a store. A
store is done when every check passes. `store-kit.test.ts` runs the kit against the reference store and
against another correct one. It also has faulty stores and useless harnesses that the kit must reject.

```ts
describeDeletionStore("Postgres", openFixture, [...ORDER_CHECKS, ...COPY_CHECKS, ...SWEEP_CHECKS]);
```

There are two kinds of checks. The first kind states a rule of `ports.ts` with its exact result. The second kind takes
one write and gives three checks:

- **While it runs, another call comes.** The results and the final state must be those of one of the possible orders in
  which the calls could have come one after the other. The kit gets these from the same store. A call with an old
  generation for an order that is not ACTIVE may be refused for either reason, because both are true.
- **The connection is lost.** The state is the one before the call or the one after it, and a repeat works.
- **Another connection reads.** It sees the state before the call or the one after it, and never goes back.

### What a store has to bring

`openFixture` returns a `DeletionStoreFixture`:

| Field | On Postgres |
|---|---|
| `store`, `other` | Two stores on the same database, each with its own connection |
| `clock` | The store's clock, under control of the test. It stands still until `advance` moves it, also backwards. Put `clock_timestamp()` behind a function that the test can replace |
| `overlap` | Runs `call` on the connection of `store` and holds it at its n-th pause point. Then it starts `meanwhile` from there, inside the store's own method, and lets `call` go on when `meanwhile` has ended or waits for a lock. Check `pg_blocking_pids` on a third connection. Wait for both calls to finish |
| `cut` | Terminate the Postgres backend or close the socket at the n-th pause point so any uncommitted locks are released. Rejecting a promise alone leaves the session open. The next call gets a new connection |
| `lookups` | How often `store` has looked for something. Count the statements in the wrapper with the pause points, and the calls to the logs |
| `deleteOrderLogs` | Returns `Promise<number[][]>` with the generations of this order's `DELETE_ORDER` entries read directly from each log. One array per log, in any order |
| `dispose` | Closes the connections. The database need not be emptied: every check uses new order ids |

Both `overlap` and `cut` take a point numbered from 1 and return `Promise<boolean>`. They resolve to `true` if the
call reached that point. If it had fewer points, let it finish normally, leave `meanwhile` unstarted and return `false`.

**The pause points are what makes the kit prove something.** Wrap the function through which the store sends its
statements. There is one point before each statement, BEGIN and COMMIT included, and one more when the last statement
has been answered and the method has not returned yet. A cut there loses the answer of a call that is committed.

Start `meanwhile` in that wrapper. The kit follows the async context of `call` and does not believe an `overlap` that
starts `meanwhile` beside it. A signal that goes through an event emitter or a queue can lose that context.

The kit fails with a message that starts with `Harness:` in these cases:

- A call was never held or cut.
- The second call did not start from inside the first one, or one of them was still running at the end.
- The first call never waited at a pause point until the second one had ended.
- A cut call still got its answer, or a write was not cut both before and after its commit.
- `recordDurableDeleteOrder` was not cut before the first log had the entry, between two logs, and after all of them had
  it. So the writes to the logs need pause points too, also if they do not go through the database. **A store with two
  logs needs one between the two writes.** Without it, the kit could not see a store that counts one log as enough.
- A method looked for an order, and `lookups` did not count it.

It cannot see a point that is missing between two statements. So show first that the harness works: give it a
store that commits between the lock and the write, and see the kit reject it.

### What it does not show

- It tries the pairs of calls that are listed in it, not all of them. Review the locks by hand as well.
- It does not check that a listing was complete, or that a confirmation was true. See above.
- A clock that is not a usable time, and input that changes while the store reads it, are tested for the reference store
  only, in `authorizations.test.ts` and `sweeps.test.ts`.
