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

## What the database refuses by itself

The rules below hold for every connection, also for one that does not use the store. Each refusal is SQLSTATE
23514 with one of these names.

| Name | Refuses |
|---|---|
| `fence_starts_active`, `fence_moves_forward`, `fence_generation` | Any other way than ACTIVE, DELETING, DELETED, with one new generation at the start of the deletion |
| `fence_horizon` | An earlier horizon |
| `order_not_active` | A grant or a promotion for an order that is not ACTIVE at that generation. The write locks the order, so it cannot slip past a deletion that is starting |
| `write_once` | Changing a time, a release or a confirmation that is set |
| `receipt_revision_order`, `receipt_needs_deletion`, `receipt_correction` | A revision that does not follow the last one |
| `receipt_final` | FINAL for an order that is not DELETED, or with a copy that is not confirmed |

The database does not check that the horizon waits for every grant, or that a receipt states every copy. The
store does.

## Tests

`tests/db/deletion-store.test.ts` runs the conformance kit on two connections as `rapt_app`.
`tests/db/deletion-fixture.ts` holds or cuts the first connection before any statement and after COMMIT, and
replaces `rapt_deletion_clock()` with a clock that the test moves. The same file gives the kit a store that commits
after every statement, and expects the kit to reject it. `tests/db/deletion-rules.test.ts` tests the names above.
