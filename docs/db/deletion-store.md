# The deletion store on Postgres

`PostgresDeletionStore` keeps the state of a deletion for the port in
[`src/deletion/ports.ts`](../../src/deletion/ports.ts). The rules every store has to keep are in
[store-contract.md](../deletion/store-contract.md). This page says how they are kept here.

```ts
const store = new PostgresDeletionStore(database); // a PlaneCDatabase
```

It has everything up to the start of a deletion, and the receipts. The sweeps, `DELETE_ORDER` and the step to
DELETED are not there yet. Until then the database refuses DELETED, and so a FINAL receipt.

## Tables

| Table | Holds | The application may |
|---|---|---|
| `order_fences` | One row per order: state, generation, start, horizon, when the list of external copies was closed | insert, update all but the id |
| `staging_grants` | Every upload link that was allowed, with its limits | insert |
| `media_promotions` | Copies from staging to final. A row without a file is an id that was released before it was registered | insert, set the release |
| `external_copies` | Copies outside our storage, by an id that is unique across all orders | insert, set the confirmation |
| `deletion_receipt_revisions` | Every revision of a receipt. The highest one is current | insert |

Nothing is ever deleted from them. A table for orders refers to `order_fences.order_id` and does not repeat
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

What the database refuses by itself, also for a connection that does not use the store, is in
[deletion-tables.md](deletion-tables.md).

## Tests

`tests/db/deletion-store.test.ts` runs the conformance kit on two connections as `rapt_app`.
`tests/db/deletion-fixture.ts` holds or cuts the first connection before any statement and after COMMIT, and
replaces `rapt_deletion_clock()` with a clock that the test moves. The same file gives the kit a store that commits
after every statement, and expects the kit to reject it. `tests/db/deletion-rules.test.ts` tests the names in deletion-tables.md.
