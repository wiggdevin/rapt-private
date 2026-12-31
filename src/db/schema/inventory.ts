import { sql } from "drizzle-orm";
import { boolean, check, index, integer, pgTable, text, unique, uniqueIndex } from "drizzle-orm/pg-core";
import { createdAtColumn, oneOf, opaqueId, reasonCode, tstz, updatedAtColumn, usableTimes } from "./columns.js";

/**
 * One row per sellable SKU. `on_hand_qty` and `reserved_qty` are maintained by triggers from
 * `inventory_movements` and `inventory_reservations`; a direct UPDATE of either is refused.
 * A trigger writes an audit row when a SKU is added, changed or removed.
 */
export const printInventory = pgTable(
  "print_inventory",
  {
    sku: text("sku").primaryKey(),
    editionId: text("edition_id").notNull(),
    vendor: text("vendor").notNull(), // prodigi | truesense | cardly | local_la
    stockMode: text("stock_mode").notNull().default("pod_unlimited"), // pod_unlimited | physical_stock
    onHandQty: integer("on_hand_qty").notNull().default(0),
    reservedQty: integer("reserved_qty").notNull().default(0),
    reorderThreshold: integer("reorder_threshold").notNull().default(50),
    unitCostCents: integer("unit_cost_cents").notNull(),
    retailPriceCents: integer("retail_price_cents").notNull(),
    currency: text("currency").notNull().default("USD"),
    active: boolean("active").notNull().default(true),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    unique("print_inventory_sku_edition_key").on(t.sku, t.editionId),
    index("print_inventory_edition_idx").on(t.editionId),
    index("print_inventory_reorder_idx")
      .on(t.sku)
      .where(sql`stock_mode = 'physical_stock' and active and on_hand_qty - reserved_qty <= reorder_threshold`),
    check("print_inventory_sku_check", opaqueId("sku")),
    check("print_inventory_edition_check", opaqueId("edition_id")),
    check("print_inventory_times_check", usableTimes("created_at", "updated_at")),
    check("print_inventory_vendor_check", oneOf("vendor", ["prodigi", "truesense", "cardly", "local_la"])),
    check("print_inventory_stock_mode_check", oneOf("stock_mode", ["pod_unlimited", "physical_stock"])),
    check(
      "print_inventory_quantities_check",
      sql`reserved_qty >= 0 and on_hand_qty >= reserved_qty and reorder_threshold >= 0 and (stock_mode = 'physical_stock' or on_hand_qty = 0)`,
    ),
    check("print_inventory_money_check", sql`unit_cost_cents >= 0 and retail_price_cents >= 0`),
    check("print_inventory_currency_check", sql`currency ~ '^[A-Z]{3}$'`),
  ],
);

/** A hold on physical stock: held, then either committed (stock leaves) or released. A trigger sets `created_at` and `settled_at`. */
export const inventoryReservations = pgTable(
  "inventory_reservations",
  {
    id: text("id").primaryKey(),
    sku: text("sku")
      .notNull()
      .references(() => printInventory.sku, { onDelete: "restrict" }),
    /** Order id or checkout reference this hold belongs to. One unreleased hold per (reference, sku). */
    reference: text("reference").notNull(),
    quantity: integer("quantity").notNull(),
    status: text("status").notNull().default("held"), // held | committed | released
    expiresAt: tstz("expires_at"),
    createdAt: createdAtColumn(),
    settledAt: tstz("settled_at"),
  },
  (t) => [
    uniqueIndex("inventory_reservations_reference_idx").on(t.reference, t.sku).where(sql`status <> 'released'`),
    index("inventory_reservations_sku_idx").on(t.sku),
    index("inventory_reservations_expiry_idx").on(t.expiresAt).where(sql`status = 'held'`),
    check("inventory_reservations_status_check", oneOf("status", ["held", "committed", "released"])),
    check("inventory_reservations_quantity_check", sql`quantity > 0`),
    check("inventory_reservations_settled_check", sql`(status = 'held') = (settled_at is null)`),
    check("inventory_reservations_id_check", opaqueId("id")),
    check("inventory_reservations_reference_check", opaqueId("reference")),
    check("inventory_reservations_times_check", usableTimes("expires_at", "created_at", "settled_at")),
  ],
);

/**
 * Append-only stock ledger. Inserting a row changes `on_hand_qty` in the same transaction. A trigger sets `created_at`.
 * Ids with `mov_` and keys with `reservation:` belong to the movements of committed holds; any other insert of one is refused.
 */
export const inventoryMovements = pgTable(
  "inventory_movements",
  {
    id: text("id").primaryKey(),
    sku: text("sku")
      .notNull()
      .references(() => printInventory.sku, { onDelete: "restrict" }),
    delta: integer("delta").notNull(),
    kind: text("kind").notNull(), // received | sold | damaged | adjustment | returned
    /** Makes a repeated delivery or count idempotent. */
    idempotencyKey: text("idempotency_key").notNull(),
    reasonCode: text("reason_code"),
    actorId: text("actor_id"),
    createdAt: createdAtColumn(),
  },
  (t) => [
    uniqueIndex("inventory_movements_idempotency_idx").on(t.idempotencyKey),
    index("inventory_movements_sku_idx").on(t.sku, t.createdAt),
    check("inventory_movements_actor_check", opaqueId("actor_id")),
    check("inventory_movements_kind_check", oneOf("kind", ["received", "sold", "damaged", "adjustment", "returned"])),
    check(
      "inventory_movements_delta_check",
      sql`delta <> 0 and (kind not in ('received', 'returned') or delta > 0) and (kind not in ('sold', 'damaged') or delta < 0)`,
    ),
    check("inventory_movements_reason_check", reasonCode("reason_code")),
  ],
);
