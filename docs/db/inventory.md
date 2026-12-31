# Inventory

`drizzle/0002_inventory.sql` adds three tables.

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
  many arrive at once. Answer "sold out".
- Settle a reservation with `status` and `settled_at` together. `committed` writes the `sold` movement
  itself, with the key `reservation:<id>`. Do not insert one as well.
- A reference has one unreleased hold per SKU. A settled hold is final.
- Only SKUs with `stock_mode = 'physical_stock'` have stock. Print-on-demand SKUs take no movements or holds.
- `expires_at` releases nothing by itself. A job has to settle holds that have run out.

`rapt_app` may update `edition_id`, `vendor`, `stock_mode`, `reorder_threshold`, `unit_cost_cents`,
`retail_price_cents`, `currency` and `active` of a SKU. A column added later needs a grant of its own.

`edition_id` and `reference` are plain text. The edition and order tables come in later slices.

These tables hold no personal data. Keep names and addresses out of `reference`; use an order or cart id.
