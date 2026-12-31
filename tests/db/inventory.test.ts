import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import * as schema from "../../src/db/schema.js";
import { insert, type Row, seedSku, uid } from "./fixtures.js";
import { describeWithDatabase, expectRefused } from "./support.js";

describeWithDatabase("inventory", (t) => {
  const q = (text: string, values: unknown[] = []) => t.sql.query(text, values);
  const app = (text: string) => t.database.db.execute(sql.raw(text));
  const refuse = (rule: string, text: string, values: unknown[] = []) => expectRefused(q(text, values), rule);
  const refuseInsert = (rule: string, table: string, row: Row) => expectRefused(insert(t.sql, table, row), rule);
  const stocked = async (qty: number) => {
    const { sku } = await seedSku(t.sql, { stock_mode: "physical_stock" });
    await insert(t.sql, "inventory_movements", { id: uid("mov"), sku, delta: qty, kind: "received", idempotency_key: uid("k") });
    return sku;
  };
  const stock = async (sku: string) => (await q("select on_hand_qty as on_hand, reserved_qty as reserved from print_inventory where sku = $1", [sku])).rows[0];

  it("cannot be oversold by concurrent reservations", async () => {
    const sku = await stocked(3);
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => t.database.db.insert(schema.inventoryReservations).values({ id: uid("res"), sku, reference: uid("cart"), quantity: 1 })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    expect(await stock(sku)).toEqual({ on_hand: 3, reserved: 3 });
  });

  it("commits and releases exactly once, and refuses direct edits", async () => {
    const sku = await stocked(5);
    const [sold, dropped] = [uid("res"), uid("res")];
    for (const id of [sold, dropped]) await insert(t.sql, "inventory_reservations", { id, sku, reference: id, quantity: 2 });
    // As the application, which may not write what the triggers write for it.
    await app(`update inventory_reservations set status = 'committed', settled_at = now() where id = '${sold}'`);
    await app(`update inventory_reservations set status = 'released', settled_at = now() where id = '${dropped}'`);
    expect(await stock(sku)).toEqual({ on_hand: 3, reserved: 0 });
    await refuse("inventory_reservations_final", "update inventory_reservations set status = 'released' where id = $1", [sold]);
    await refuse("print_inventory_quantities_derived", "update print_inventory set on_hand_qty = 99 where sku = $1", [sku]);
    await refuse("append_only", "delete from inventory_movements where sku = $1", [sku]);
    const ledger = await q("select delta, kind from inventory_movements where sku = $1 order by delta", [sku]);
    expect(ledger.rows).toEqual([{ delta: -2, kind: "sold" }, { delta: 5, kind: "received" }]);
  });

  it("takes only movements and holds whose facts agree", async () => {
    const sku = await stocked(5);
    for (const wrong of [{ kind: "sold", delta: 1 }, { kind: "received", delta: -1 }]) {
      await refuseInsert("inventory_movements_delta_check", "inventory_movements", { id: uid("mov"), sku, idempotency_key: uid("k"), ...wrong });
    }
    const hold = { id: uid("res"), sku, reference: uid("cart"), quantity: 1 };
    await refuseInsert("inventory_reservations_settled_check", "inventory_reservations", { ...hold, settled_at: new Date() });
    await refuseInsert("inventory_reservations_start_held", "inventory_reservations", { ...hold, status: "released", settled_at: new Date() });
    await insert(t.sql, "inventory_reservations", hold);
    for (const change of ["quantity = 2", "reference = 'other'", "id = 'other'"]) {
      await refuse("inventory_reservations_frozen", `update inventory_reservations set ${change} where id = $1`, [hold.id]);
    }
    await refuse("inventory_reservations_settled_check", "update inventory_reservations set settled_at = now() where id = $1", [hold.id]);
    await q("update inventory_reservations set status = 'released', settled_at = now() where id = $1", [hold.id]);
    for (const change of ["settled_at = now() + interval '1 second'", "expires_at = now()", "created_at = now()"]) {
      await refuse("inventory_reservations_final", `update inventory_reservations set ${change} where id = $1`, [hold.id]);
    }
  });

  it("allows a new hold after a release, and one live hold at a time", async () => {
    const sku = await stocked(5);
    const hold = (): Row => ({ id: uid("res"), sku, reference: "cart", quantity: 1 });
    const first = hold();
    await insert(t.sql, "inventory_reservations", first);
    await refuseInsert("inventory_reservations_reference_idx", "inventory_reservations", hold());
    await q("update inventory_reservations set status = 'released', settled_at = now() where id = $1", [first.id]);
    await insert(t.sql, "inventory_reservations", hold());
    expect(await stock(sku)).toEqual({ on_hand: 5, reserved: 1 });
  });

  it("gives rapt_app no way around the ledger, not even through its own trigger", async () => {
    const sku = await stocked(5);
    const attempts = [
      ["table print_inventory", `update print_inventory set on_hand_qty = 99 where sku = '${sku}'`],
      ["table print_inventory", `update print_inventory set reserved_qty = 1 where sku = '${sku}'`],
      ["function public.rapt_apply_inventory_movement", `create temp table probe (sku text, delta integer); create trigger probe after insert on probe for each row execute function public.rapt_apply_inventory_movement()`],
      ["function public.rapt_apply_inventory_reservation", `create temp table probe (sku text); create trigger probe after insert on probe for each row execute function public.rapt_apply_inventory_reservation()`],
      ["table print_inventory", `create temp table probe (sku text); create function pg_temp.f() returns trigger language plpgsql as $$ begin update print_inventory set on_hand_qty = 99 where sku = new.sku; return null; end $$; create trigger probe after insert on probe for each row execute function pg_temp.f(); insert into probe values ('${sku}')`],
    ];
    for (const [what, attempt] of attempts) {
      await q("begin; set local role rapt_app");
      await expect(q(attempt!)).rejects.toThrow(`permission denied for ${what}`);
      await q("rollback");
    }
    await t.database.db.update(schema.printInventory).set({ reorderThreshold: 1 }); // the rest stays editable
    expect(await stock(sku)).toEqual({ on_hand: 5, reserved: 0 });
  });

  it("keeps print-on-demand SKUs out of stock tracking", async () => {
    const { sku } = await seedSku(t.sql);
    await refuseInsert("inventory_physical_stock_only", "inventory_movements", { id: uid("mov"), sku, delta: 1, kind: "received", idempotency_key: uid("k") });
    await refuseInsert("inventory_physical_stock_only", "inventory_reservations", { id: uid("res"), sku, reference: uid("cart"), quantity: 1 });
  });

  it("starts every SKU at 0", async () => {
    for (const start of [{ on_hand_qty: 5 }, { on_hand_qty: 1, reserved_qty: 1 }]) {
      await expectRefused(seedSku(t.sql, { stock_mode: "physical_stock", ...start }), "print_inventory_quantities_derived");
    }
  });
});
