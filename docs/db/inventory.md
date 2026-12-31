# Inventory

`drizzle/0004_inventory.sql` adds three tables.

| Table | Class | Holds |
|---|---|---|
| `print_inventory` | `deletable` | One row per SKU: edition, vendor, prices, the quantity in stock and the quantity reserved |
| `inventory_reservations` | `keep_rows` | Holds on physical stock: `held`, then `committed` or `released` |
| `inventory_movements` | `append_only` | The stock ledger |

## Changing stock

- A new SKU starts at 0. Insert a `received` movement for the first stock.
- Stock changes only by inserting a movement, or by inserting or settling a reservation. Triggers then
  update the two quantities in the same transaction. A direct update is refused.
- A reservation that would exceed the stock fails on `print_inventory_quantities_check`, also when
  many arrive at once. Answer "sold out". A movement that would leave too little stock for the holds, or
  more than an integer takes, fails on the same check.
- Settle a reservation by its `status`; the database sets `settled_at`. `committed` writes the `sold` movement
  itself, with the id `mov_<id>` and the key `reservation:<id>`. Do not insert one as well.
- Ids that begin with `mov_` and keys that begin with `reservation:` belong to those movements. Any other
  movement with one of them is refused with `inventory_movements_reserved_names`. Use another prefix.
- A reference has one unreleased hold per SKU. A settled hold is final.
- Only SKUs with `stock_mode = 'physical_stock'` have stock. Print-on-demand SKUs take no movements or holds.
- The database dates new SKUs, movements and reservations itself, whatever the caller sends.
- **Several SKUs in one transaction:** lock them first, in one order:
  `select from print_inventory where sku in (…) order by sku for no key update`. Without that, two carts with
  the same SKUs in another order can deadlock.
- **Holds before SKUs:** a transaction that locks SKUs and settles holds locks the holds first, with
  `select from inventory_reservations where id in (…) order by id for no key update`. Settling a hold takes the
  hold and then its SKU. In the other order it can deadlock with somebody who settles the same hold.
- PostgreSQL ends one side of a deadlock with `40P01`. Under `REPEATABLE READ` or `SERIALIZABLE`, writers of
  the same SKU or hold can also fail with `40001`. Nothing of such a transaction is stored, and it has to be
  repeated as a whole. `PlaneCDatabase.withTransaction` does that.
- `expires_at` releases nothing by itself. A job has to settle holds that have run out.

`rapt_app` may update `edition_id`, `vendor`, `stock_mode`, `reorder_threshold`, `unit_cost_cents`,
`retail_price_cents`, `currency` and `active` of a SKU. A column added later needs a grant of its own.

An order line refers to a SKU together with its edition, so the `edition_id` of a SKU with order lines cannot change.
`edition_id` and `reference` have no foreign key themselves. The edition tables come in a later slice.

## What leaves a trace

Stock changes are in `inventory_movements` and `inventory_reservations`, and neither can be deleted. What the
application writes to a SKU itself leaves an audit row in the same transaction: `inventory.add_sku`,
`inventory.change_sku` or `inventory.remove_sku`, for the target `sku`. The actor is `system` / `database`,
because the database does not know the person. The application has to record who it was.

`details` holds the SKU after the write: `edition_id`, `vendor`, `kind` (the stock mode), `status` (`active` or
`inactive`), `amount_cents` (the retail price) and `currency`. The values before are in the SKU's previous row.
A change of only `unit_cost_cents` or `reorder_threshold` writes no row, because the audit log has no key for
them. Nor does a new `expires_at` of a hold.

A SKU can be removed only while it has no movements, no reservations and no order lines, also when the same
statement adds it again. Set `active` to false otherwise. Under `READ COMMITTED`, a receipt that waits while an empty
SKU is deleted and added again can fail with `23503`: look at the SKU again before you repeat it, and do not
repeat other foreign-key failures automatically.

## Ids

`sku`, `edition_id`, `reference`, `actor_id` and the id of a reservation have the form that the audit log
takes: a letter or a digit first, then letters, digits, `-` and `_`, up to 128 characters in all. These tables
hold no personal data. Use an order or cart id as `reference`.
