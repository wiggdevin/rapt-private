# The deletion tables

Five tables hold where an order stands in its deletion, what it had allowed, and its receipts. The rules of the store
that writes them are in [`src/deletion/ports.ts`](../../src/deletion/ports.ts). The columns are described in
[`src/db/schema/deletion.ts`](../../src/db/schema/deletion.ts).

## What the database refuses by itself

This holds for every connection, also for one that does not use the store. Each refusal is SQLSTATE 23514 with one of
these names. A name that ends in `_check` is a constraint of its table.

| Name | Refuses |
|---|---|
| `fence_starts_active`, `fence_moves_forward`, `fence_generation` | Any other way than ACTIVE, DELETING, DELETED, with one new generation at the start of the deletion |
| `fence_horizon`, `order_fences_horizon_check` | An earlier horizon, and one before the start of the deletion |
| `order_not_active` | A grant or a promotion for an order that is not ACTIVE at that generation. The write locks the order, so it cannot slip past a deletion that is starting |
| `staging_grants_limits_check`, `staging_grants_expires_check` | A grant that `grantSettledAtMs` could not read. The limits are exactly the five of `DeletionHorizonLimits`, in whole seconds that are one year or less together, and the expiry is before the year 9999 |
| `media_promotions_key_check` | A final key that `isFinalKeyOf` does not accept for this order |
| `write_once`, `append_only` | Changing a time, a release or a confirmation that is set |
| `receipt_revision_order`, `receipt_needs_deletion` | A revision that does not follow the last one of the same receipt, or belongs to another generation |
| `receipt_first` | A revision 1 that is FINAL, or not issued at the start of the deletion |
| `receipt_unproven` | A satisfied horizon or a verification time in revision 1 or while the order is not DELETED, and a verification time before the deletion started |
| `receipt_horizon` | A horizon that was satisfied and no longer is |
| `receipt_correction` | A revision after a FINAL one that does not name it, or that gives another opening time than the revision that opened the correction |
| `receipt_final` | FINAL for an order that is not DELETED, or with a copy that is not confirmed |

The verification time does go back to null when media is found again after it. The horizon stays satisfied then.

## Duties of the store

The database does not check these. The conformance kit of the store does:

- It writes revision 1 in the transaction that starts the deletion. An order that is DELETING without a receipt is
  accepted by the database.
- It works out the first horizon while it holds the lock on the order, from every grant that is stored by then. The
  database only sees that the horizon is not before the start and never moves earlier.
- It states every external copy of the order in the receipt.
