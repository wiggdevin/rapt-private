# Deletion store contract

What a database-backed `DurableDeletionStore` must do. The interface is in `src/deletion/ports.ts`, and
`InMemoryDurableDeletionStore` is the reference. Why it matters: [fence.md](fence.md).

## Three rules

1. **Every method is one atomic step.** Check and change in the same transaction, with the order row locked. Reading
   first and writing later brings back every race the fence exists to prevent.
2. **The store's clock is the only clock.** The caller never passes a time. In Postgres, use `clock_timestamp()` after
   the row is locked. `now()` is the start of the transaction, which can be long before that.
3. **Every method can be repeated.** The caller retries when a reply is lost.

All methods that check the state must lock the order row, including the ones that only read it, such as
`authorizeStagingGrant`. A plain `SELECT` can still see ACTIVE while a deletion is being committed.

## The methods

| Method | One atomic step |
|---|---|
| `createActiveOrder` | Insert as ACTIVE, generation 1. If the order exists, return it unchanged |
| `authorizeStagingGrant` | If ACTIVE: return the generation and `clock + lifeMs` |
| `registerCopy` | If ACTIVE and the generation matches: insert the copy. The same `copyId` again is still one copy |
| `releaseCopy` | Delete that copy. Works in every state, and when it is already gone |
| `authorizeExternalCopy` | If ACTIVE and the generation matches: mark the copy `outstanding` |
| `beginDeletion` | See below |
| `recordDurableDeleteOrder` | Write `DELETE_ORDER` to both durable logs. One entry per order and generation |
| `markDurableDeleteRecorded` | Set the flag. Refuse an ACTIVE order |
| `beginSweep` | Number the sweep, and store with it whether it may prove anything. Refuse an ACTIVE order |
| `recordSweep` | See below |
| `updateExternalCopy` | Change one copy on the receipt. `confirmed` stays, and FINAL never changes. Refuse if there is no receipt |
| `getOrder`, `getReceipt`, `listRegisteredCopies` | Read |

A refusal is `{ ok: false, reason }`: `order_not_found`, `order_state_DELETING`, `order_state_DELETED` or
`stale_generation`. Check the state before the generation.

### `beginDeletion`

On an ACTIVE order, all of this or nothing:

- state `DELETING` and generation + 1
- start time from the store's clock, and horizon = start + `horizonMs`
- `durableDeleteRecorded: false`. This is the durable request for `DELETE_ORDER`: a worker can find these rows
- a PROVISIONAL receipt that takes over the state of the three external copies

On a `DELETING` order it only moves the horizon, to the later of the stored one and start + `horizonMs`. On a `DELETED`
order it changes nothing.

### `beginSweep` and `recordSweep`

`beginSweep` runs before the first file is deleted or listed. The sweep **qualifies** if at that moment the horizon has
passed, no copy is registered and `DELETE_ORDER` is durable. Store the answer. Judging it when the sweep ends would accept
a listing that was made too early.

`recordSweep` is **the only step that can make a receipt FINAL**:

- FINAL already: change nothing.
- Leftovers: clear `internalPrefixEmptyVerifiedAt`, and remember the highest sweep number so far. Clean results up to that
  number no longer count, because those sweeps may have looked before the leftovers arrived.
- Clean and still valid: record it as the last sweep. If no copy was registered when it began, storage is verified empty.
- Clean and qualifying: also set `horizonSatisfied` and `DELETED`. If no external copy is outstanding, set FINAL and
  `finalizedAt`.
- Once storage is verified after the horizon, a later clean sweep keeps the first verification time and `issuedAt`.

`updateExternalCopy` never sets FINAL, not even for the last copy. The fence checks storage once more and records that
sweep.

## Postgres example

Not tested against a database, and table names are examples. It uses the default isolation level, READ COMMITTED.

```sql
-- registerCopy: lock, check, insert. No row returned: read the order to find the reason.
with o as (
  select id from orders
  where id = $1 and deletion_state = 'ACTIVE' and order_generation = $2
  for update
), added as (
  insert into deletion_copies (copy_id, order_id, final_key, registered_at)
  select $3, o.id, $4, clock_timestamp() from o
  on conflict (copy_id) do nothing
)
select id from o;

-- authorizeExternalCopy('print_vendor')
update orders set print_vendor = 'outstanding'
where id = $1 and deletion_state = 'ACTIVE' and order_generation = $2
returning id;

-- beginDeletion
begin;
select deletion_state from orders where id = $1 for update;
-- only if ACTIVE:
with t as (select clock_timestamp() as at)
update orders set
  deletion_state = 'DELETING',
  order_generation = order_generation + 1,
  deletion_started_at = t.at,
  horizon_expires_at = t.at + $2 * interval '1 millisecond',
  durable_delete_recorded = false
from t where id = $1;
insert into deletion_receipts (...) select ... from orders where id = $1;
commit;

-- updateExternalCopy: one column, so two vendors cannot overwrite each other
update deletion_receipts set print_vendor = $2
where order_id = $1 and status <> 'FINAL' and print_vendor <> 'confirmed';
```

For `beginSweep` and `recordSweep`, lock the order row first, then the receipt. Use that order everywhere, or two calls
can wait for each other.

`recordDurableDeleteOrder` writes to two logs outside the database, so it cannot share the transaction. Write them first,
then call `markDurableDeleteRecorded`. A crash in between only writes the same entry again.

## Check your store

```ts
import { describeDeletionStoreContract } from "./store-contract.js";

describeDeletionStoreContract("Postgres", async () => ({ store, nowMs, advance, dispose }));
```

The kit is `tests/deletion/store-contract.ts`. `nowMs` and `advance` control the **store's** clock, so the store needs a
way to replace `clock_timestamp()` in tests. Use a pool with more than one connection: with one, the concurrent checks run
one after another and prove nothing.

The kit starts calls at the same time, but it cannot force a database into every order. The row locks give that guarantee,
so review them by hand.
