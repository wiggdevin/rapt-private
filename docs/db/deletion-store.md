# The deletion store on Postgres

`PostgresDeletionStore` keeps the state of a deletion for the port in
[`src/deletion/ports.ts`](../../src/deletion/ports.ts). The rules every store has to keep are in
[store-contract.md](../deletion/store-contract.md). This page says how they are kept here.

```ts
const store = new PostgresDeletionStore(database, appendDeleteOrder); // a PlaneCDatabase, and the ledger
```

## The ledger

The two durable logs of `DELETE_ORDER` are not in Postgres. The store reaches them through a function:

```ts
type AppendDeleteOrder = (orderId: string, orderGeneration: number) => Promise<{ ledgerSeq: number; headHash: string }>;
```

- It answers only when both logs have the entry. `headHash` is the hash of that entry, in 64 lowercase hex digits,
  and `ledgerSeq` its number, from 1.
- It can be called again for the same order and generation, after a failure and after a success. Then it adds only
  what is missing, and gives the same answer.

`recordDurableDeleteOrder` calls it first, with no transaction and no connection held, and then keeps the answer in
`delete_orders`. Without a usable answer it stores nothing. An answer that differs from the stored one is an error,
and the stored one stays. `markDurableDeleteRecorded` does not ask the ledger again: it needs the stored answer for
the order's present generation.

## Tables

| Table | Holds | The application may |
|---|---|---|
| `order_fences` | One row per order: state, generation, start, horizon, when the list of external copies was closed, which steps are done, up to which sweep a result proves nothing, and which transaction made it DELETED | insert, update all but the id, the outdated sweeps and the transaction that made it DELETED |
| `staging_grants` | Every upload link that was allowed, with its limits | insert |
| `media_promotions` | Copies from staging to final. A row without a file is an id that was released before it was registered | insert, set the release |
| `external_copies` | Copies outside our storage, by an id that is unique across all orders | insert, set the confirmation |
| `deletion_receipt_revisions` | Every revision of a receipt. The highest one is current | insert |
| `delete_orders` | The ledger's answer for `DELETE_ORDER`, per order and generation. It does not refer to `order_fences` | insert |
| `deletion_sweeps` | Every sweep that began. Without a result it is still running, or its process died | insert, set the result |
| `deletion_incidents` | What was found after a FINAL receipt | insert |
| `deletion_reviews` | Who found out why media turned up again, for which finding | insert |
| `media_bucket_identity` | [Which bucket](../deletion/fence.md#which-bucket) holds the media of this database. One row at most | read |

Nothing is ever deleted from them. The rows of the [print quality check](qa.md) are: they go in the same transaction that
makes an order DELETING, by the trigger `order_fences_forget_qa`. A table for orders refers to `order_fences.order_id` and does not repeat
the state: a second copy of it could say something else.

## How a write works

One transaction per call, READ COMMITTED:

1. Lock the row in `order_fences`, in a statement of its own.
2. Read the clock with `rapt_deletion_clock()`, then the rest of the state.
3. Decide in TypeScript, with the functions that the in-memory store uses.
4. Write.

`PlaneCDatabase.withTransaction` repeats a call after a deadlock or a serialization failure. A lost connection
comes out as `PlaneCDatabaseError` with `sqlState: null`, or as `CommitOutcomeUnknownError` if it was lost during
COMMIT. Both mean UNKNOWN to the caller: repeat the call with the same input, or read the state.

Two orders meet only at the id of an external copy. The unique key decides there, and the one that comes second
is told that the id is used.

One call can add at most 16,383 distinct new external copies, because a statement takes 65,535 values. Repeats and
copies the order already has do not count. With more new copies, the call fails as a whole and adds nothing.

A clean second sweep is refused with `clock_behind_receipt` while the clock is behind the current receipt or behind
any recorded confirmation of an external copy. That also holds when only a PROVISIONAL receipt would result.

If the clock goes back between the read in step 2 and a write, the database refuses the write as dated ahead, and the
call stores nothing. `violatesConstraint(error, "deletion_time")` tells this apart from other refusals: repeat the call.

`beginDeletion` answers with the start and the horizon that the database stored. The start can be a little later than
the clock it read, by the time between its read and its write. The horizon is worked out from the stored start: the
later of the requested wait and what each grant needs. If a grant needs more, that is a second write in the same
transaction.

Deadlines work for database clocks up to the year 9998.

A repeated `beginDeletion` also writes revision 1 if it is missing, dated with the start of the deletion.

Every row the store reads is checked against the CHECK rules of its table before it is used, also the ledger's answer
and a promotion that is registered again, and its times have to be usable. A row that breaks one can only come from a
table that lost its rules. The call then fails with `A stored row breaks <name of the rule>`, or with `A stored time
is not a usable timestamp`, and changes nothing. What the triggers enforce is not checked again.

What the database refuses by itself, also for a connection that does not use the store, is in
[deletion-tables.md](deletion-tables.md).

## Beside the port

- `PostgresDeletionRequests` shows the owner what a deletion ends, and starts it. Checking the person, comparing the
  facts, the audit entry and the start are one transaction. Locked in this order: the order, then its fence.
- `addExternalCopy` adds a copy in the transaction of a caller that already holds a shared lock on the ACTIVE order, such
  as the route for print links.
- `PostgresDeletionWork` finds the deletions to carry on, and the buyers to write to.

## Tests

`tests/db/deletion-store.test.ts` runs the conformance kit on two connections as `rapt_app`.
`tests/db/deletion-fixture.ts` holds or cuts the first connection before any statement and after COMMIT, and replaces
`rapt_deletion_clock()` with a clock that the test moves. The same file gives the kit a store that commits after every
statement, and expects the kit to reject it. `tests/db/deletion-rules.test.ts` tests the names in deletion-tables.md,
and `tests/db/deletion-guards.test.ts` what a faulty application could write as `rapt_app`.
`tests/db/deletion-store-more.test.ts` tests what the kit does not: the ledger, contested ids, and receipt revisions.
`tests/db/deletion-store-findings.test.ts` tests what is found late, a clock that moves in the middle of a call, calls
that must change nothing, and damaged tables. `tests/db/deletion-rows.test.ts` tests the check of each rule on a row.
