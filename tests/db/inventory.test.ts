import { eq, sql } from "drizzle-orm";
import pg from "pg";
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
    await insert(t.sql, "inventory_movements", { id: uid("change"), sku, delta: qty, kind: "received", idempotency_key: uid("k") });
    return sku;
  };
  const stock = async (sku: string) => (await q("select on_hand_qty as on_hand, reserved_qty as reserved from print_inventory where sku = $1", [sku])).rows[0];

  const max = 2_147_483_647;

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
    await app(`update inventory_reservations set status = 'committed' where id = '${sold}'`);
    await app(`update inventory_reservations set status = 'released', settled_at = now() where id = '${dropped}'`);
    expect(await stock(sku)).toEqual({ on_hand: 3, reserved: 0 });
    await refuse("inventory_reservations_final", "update inventory_reservations set status = 'released' where id = $1", [sold]);
    await refuse("inventory_reservations_final", "update inventory_reservations set status = 'committed' where id = $1", [dropped]);
    for (const change of ["on_hand_qty = 99", "reserved_qty = 1"]) {
      await refuse("print_inventory_quantities_derived", `update print_inventory set ${change} where sku = $1`, [sku]);
    }
    await refuse("append_only", "delete from inventory_movements where sku = $1", [sku]);
    const ledger = await q("select delta, kind from inventory_movements where sku = $1 order by delta", [sku]);
    expect(ledger.rows).toEqual([{ delta: -2, kind: "sold" }, { delta: 5, kind: "received" }]);
    const names = await q("select id, idempotency_key from inventory_movements where sku = $1 and kind = 'sold'", [sku]);
    expect(names.rows).toEqual([{ id: `mov_${sold}`, idempotency_key: `reservation:${sold}` }]);
  });

  it("keeps the names of a committed hold's movement free for it", async () => {
    const [sku, hold] = [await stocked(5), uid("res")];
    await insert(t.sql, "inventory_reservations", { id: hold, sku, reference: hold, quantity: 2 });
    const rule = "inventory_movements_reserved_names";
    const change = (names: Row): Row => ({ id: uid("change"), sku, delta: 1, kind: "received", idempotency_key: uid("k"), ...names });
    const values = (row: Row) => `(id, sku, delta, kind, idempotency_key) values ('${row.id}', '${row.sku}', ${row.delta}, '${row.kind}', '${row.idempotency_key}')`;
    for (const names of [{ id: `mov_${hold}` }, { idempotency_key: `reservation:${hold}` }, { id: "mov_" }, { idempotency_key: "reservation:" }]) {
      await refuseInsert(rule, "inventory_movements", change(names));
      await expectRefused(app(`insert into inventory_movements ${values(change(names))}`), rule);
      await expectRefused(app(`insert into inventory_movements ${values(change(names))} on conflict do nothing`), rule);
      // From a trigger of the application's own as well.
      await q("begin; set local role rapt_app");
      try {
        await q(`create temp table probe (n integer); create function pg_temp.f() returns trigger language plpgsql as $$ begin insert into public.inventory_movements ${values(change(names))}; return null; end $$; create trigger probe after insert on probe for each row execute function pg_temp.f()`);
        await refuse(rule, "insert into probe values (1)");
      } finally {
        await q("rollback");
      }
    }
    // Only the beginning counts, and the underscore is no wildcard.
    await insert(t.sql, "inventory_movements", change({ id: `movx${hold}`, idempotency_key: `x-reservation:${hold}` }));
    await app(`update inventory_reservations set status = 'committed' where id = '${hold}'`);
    expect(await stock(sku)).toEqual({ on_hand: 4, reserved: 0 });
  });

  it("keeps a SKU with a history when one statement removes it and adds it again", async () => {
    const sku = await stocked(5);
    const replace = () => app(`with gone as (delete from print_inventory where sku = '${sku}' returning *)
      insert into print_inventory (sku, edition_id, vendor, stock_mode, unit_cost_cents, retail_price_cents)
      select sku, edition_id, vendor, stock_mode, unit_cost_cents, retail_price_cents from gone`);
    await expectRefused(replace(), "inventory_movements_sku_print_inventory_sku_fk");
    await insert(t.sql, "inventory_reservations", { id: uid("res"), sku, reference: uid("cart"), quantity: 2 });
    await expect(replace()).rejects.toMatchObject({ sqlState: "23503" }); // both foreign keys refuse it
    expect(await stock(sku)).toEqual({ on_hand: 5, reserved: 2 });
  });

  it("refuses quantities beyond an integer like any that do not fit", async () => {
    const [sku, full] = [await stocked(5), await stocked(max)];
    const rule = "print_inventory_quantities_check";
    const hold = (of: string, quantity: number): Row => ({ id: uid("res"), sku: of, reference: uid("cart"), quantity });
    const change = (of: string, delta: number): Row => ({ id: uid("change"), sku: of, delta, kind: "adjustment", idempotency_key: uid("k") });
    await insert(t.sql, "inventory_reservations", hold(sku, 1));
    for (const quantity of [5, max]) await refuseInsert(rule, "inventory_reservations", hold(sku, quantity));
    for (const delta of [-5, -max - 1, max - 4, max]) await refuseInsert(rule, "inventory_movements", change(sku, delta));
    await insert(t.sql, "inventory_movements", change(sku, max - 5));
    expect(await stock(sku)).toEqual({ on_hand: max, reserved: 1 });
    const all = hold(full, max);
    await insert(t.sql, "inventory_reservations", all);
    await refuseInsert(rule, "inventory_reservations", hold(full, 1));
    await refuseInsert(rule, "inventory_movements", change(full, 1));
    await q("update inventory_reservations set status = 'committed' where id = $1", [all.id]);
    expect(await stock(full)).toEqual({ on_hand: 0, reserved: 0 });
  });

  it("takes only movements and holds whose facts agree", async () => {
    const [sku, another] = [await stocked(5), await stocked(5)];
    for (const wrong of [{ kind: "sold", delta: 1 }, { kind: "received", delta: -1 }]) {
      await refuseInsert("inventory_movements_delta_check", "inventory_movements", { id: uid("change"), sku, idempotency_key: uid("k"), ...wrong });
    }
    const hold = { id: uid("res"), sku, reference: uid("cart"), quantity: 1 };
    await refuseInsert("inventory_reservations_settled_check", "inventory_reservations", { ...hold, settled_at: new Date() });
    await refuseInsert("inventory_reservations_start_held", "inventory_reservations", { ...hold, status: "released", settled_at: new Date() });
    await insert(t.sql, "inventory_reservations", hold);
    const frozen = async () => {
      for (const change of ["quantity = 2", "reference = 'other'", "id = 'other'", "created_at = now()", `sku = '${another}'`]) {
        await refuse("inventory_reservations_frozen", `update inventory_reservations set ${change} where id = $1`, [hold.id]);
      }
    };
    await frozen();
    await refuse("inventory_reservations_frozen", `update inventory_reservations set status = 'committed', sku = '${another}' where id = $1`, [hold.id]);
    await refuse("inventory_reservations_settled_check", "update inventory_reservations set settled_at = now() where id = $1", [hold.id]);
    await q("update inventory_reservations set status = 'released', settled_at = now() where id = $1", [hold.id]);
    for (const change of ["settled_at = now() + interval '1 second'", "expires_at = now()"]) {
      await refuse("inventory_reservations_final", `update inventory_reservations set ${change} where id = $1`, [hold.id]);
    }
    await frozen();
    for (const of of [sku, another]) expect(await stock(of)).toEqual({ on_hand: 5, reserved: 0 });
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
    const { rows } = await q(`select array_agg(attname::text order by attname) as names from pg_attribute
      where attrelid = 'print_inventory'::regclass and attnum > 0 and has_column_privilege('rapt_app', attrelid, attnum, 'update')`);
    expect(rows[0].names).toEqual(["active", "currency", "edition_id", "reorder_threshold", "retail_price_cents", "stock_mode", "unit_cost_cents", "vendor"]);
    expect(await stock(sku)).toEqual({ on_hand: 5, reserved: 0 });
  });

  it("records what is written to a SKU, and not what its stock does", async () => {
    const [sku, editionId] = [uid("sku"), uid("edition")];
    const { printInventory: skus } = schema;
    const state = { edition_id: editionId, vendor: "prodigi", kind: "physical_stock", status: "active", amount_cents: 900, currency: "USD" };
    const audit = async () => (await q("select action, actor_kind, actor_id, outcome, details from audit_log where target_type = 'sku' and target_id = $1 order by id", [sku])).rows;
    const row = (action: string, changed: Row = {}) => ({ action: `inventory.${action}`, actor_kind: "system", actor_id: "database", outcome: "allowed", details: { ...state, ...changed } });
    const change = (values: Partial<typeof skus.$inferInsert>) => t.database.db.update(skus).set(values).where(eq(skus.sku, sku));
    const add = () => t.database.db.insert(skus).values({ sku, editionId, vendor: "prodigi", stockMode: "physical_stock", unitCostCents: 150, retailPriceCents: 900 });
    await add();
    await add().onConflictDoNothing();
    await change({ unitCostCents: 160, reorderThreshold: 1, active: true });
    expect(await audit()).toEqual([row("add_sku")]);
    const steps = [
      { set: { retailPriceCents: 1200 }, to: { amount_cents: 1200 } },
      { set: { active: false }, to: { status: "inactive" } },
      { set: { vendor: "cardly" }, to: { vendor: "cardly" } },
      { set: { stockMode: "pod_unlimited" }, to: { kind: "pod_unlimited" } },
      { set: { editionId: "other" }, to: { edition_id: "other" } },
      { set: { currency: "EUR" }, to: { currency: "EUR" } },
    ];
    const written = [row("add_sku")];
    let now: Row = {};
    for (const { set, to } of steps) {
      await change(set);
      written.push(row("change_sku", (now = { ...now, ...to })));
    }
    expect(await audit()).toEqual(written);
    await q("alter table audit_log add constraint no_sku check (action not like 'inventory.%') not valid");
    try {
      await expectRefused(change({ retailPriceCents: 1 }), "no_sku");
      await expectRefused(t.database.db.delete(skus).where(eq(skus.sku, sku)), "no_sku");
    } finally {
      await q("alter table audit_log drop constraint no_sku");
    }
    await t.database.db.delete(skus).where(eq(skus.sku, sku));
    expect(await audit()).toEqual([...written, row("remove_sku", now)]);
    // Only the owner of the table can change the id of a SKU, and that is recorded too.
    const [old, renamed] = [(await seedSku(t.sql)).sku, uid("sku")];
    await q("update print_inventory set sku = $2 where sku = $1", [old, renamed]);
    expect((await q("select action from audit_log where target_id = $1", [renamed])).rows).toEqual([{ action: "inventory.change_sku" }]);
    // Stock has its own ledger, and a SKU with one stays.
    const kept = await stocked(5);
    await refuse("inventory_movements_sku_print_inventory_sku_fk", "delete from print_inventory where sku = $1", [kept]);
    await insert(t.sql, "inventory_reservations", { id: uid("res"), sku: kept, reference: uid("cart"), quantity: 1 });
    expect((await q("select action from audit_log where target_id = $1", [kept])).rows).toEqual([{ action: "inventory.add_sku" }]);
  });

  it("dates SKUs, movements and holds by its own clock", async () => {
    const far = new Date(Date.UTC(3000, 0, 1));
    const [movement, hold, sale] = [uid("change"), uid("res"), uid("res")];
    const isNow = async (column: string, table: string, id: string) =>
      (await q(`select ${column} > now() and ${column} <= clock_timestamp() as is_now from ${table} where ${table === "print_inventory" ? "sku" : "id"} = $1`, [id])).rows[0].is_now;
    await q("begin");
    try {
      const { sku } = await seedSku(t.sql, { stock_mode: "physical_stock", created_at: far, updated_at: far });
      for (const column of ["created_at", "updated_at"]) expect(await isNow(column, "print_inventory", sku)).toBe(true);
      await insert(t.sql, "inventory_movements", { id: movement, sku, delta: 5, kind: "received", idempotency_key: uid("k"), created_at: far });
      for (const id of [hold, sale]) await insert(t.sql, "inventory_reservations", { id, sku, reference: id, quantity: 1, created_at: far });
      await q("update inventory_reservations set status = 'released', settled_at = $2 where id = $1", [hold, far]);
      await q("update inventory_reservations set status = 'committed', settled_at = $2 where id = $1", [sale, far]);
      expect(await isNow("created_at", "inventory_movements", movement)).toBe(true);
      for (const id of [hold, sale]) {
        for (const column of ["created_at", "settled_at"]) expect(await isNow(column, "inventory_reservations", id)).toBe(true);
      }
    } finally {
      await q("rollback");
    }
  });

  it("takes only ids that the audit log takes, and usable times, and settles a hold once", async () => {
    const sku = await stocked(5);
    const hold = () => ({ id: uid("res"), sku, reference: uid("cart"), quantity: 1 });
    for (const id of ["a.b", "a@example.test", "", "_a", "x".repeat(129)]) {
      await expectRefused(seedSku(t.sql, { sku: id }), "print_inventory_sku_check");
      await expectRefused(seedSku(t.sql, { edition_id: id }), "print_inventory_edition_check");
      await refuseInsert("inventory_reservations_id_check", "inventory_reservations", { ...hold(), id });
      await refuseInsert("inventory_reservations_reference_check", "inventory_reservations", { ...hold(), reference: id });
      await refuseInsert("inventory_movements_actor_check", "inventory_movements", { id: uid("change"), sku, delta: 1, kind: "received", idempotency_key: uid("k"), actor_id: id });
    }
    for (const never of ["infinity", "-infinity"]) {
      await refuse("print_inventory_times_check", "update print_inventory set created_at = $2 where sku = $1", [sku, never]);
      await refuseInsert("inventory_reservations_times_check", "inventory_reservations", { ...hold(), expires_at: never });
    }
    // The longest id can still be sold.
    const longest = { ...hold(), id: "x".repeat(128) };
    await insert(t.sql, "inventory_reservations", longest);
    await q("update inventory_reservations set status = 'committed' where id = $1", [longest.id]);
    expect(await stock(sku)).toEqual({ on_hand: 4, reserved: 0 });
    // Settling it the same way again changes nothing.
    const settled = async () => (await q("select settled_at::text from inventory_reservations where id = $1", [longest.id])).rows;
    const before = await settled();
    await q("update inventory_reservations set status = 'committed' where id = $1", [longest.id]);
    expect([await settled(), await stock(sku)]).toEqual([before, { on_hand: 4, reserved: 0 }]);
  });

  it("lets two carts take the same SKUs in another order when each locks them first", async () => {
    const skus = [await stocked(5), await stocked(5)];
    const carts = await Promise.all([skus, [...skus].reverse()].map(async (order) => {
      const client = new pg.Client(t.connection());
      await client.connect();
      return { client, order };
    }));
    try {
      for (const { client } of carts) await client.query("set role rapt_app; begin");
      await Promise.all(carts.map(async ({ client, order }) => {
        await client.query("select from print_inventory where sku = any ($1) order by sku for no key update", [order]);
        for (const sku of order) await insert(client, "inventory_reservations", { id: uid("res"), sku, reference: uid("cart"), quantity: 2 });
        await client.query("commit");
      }));
    } finally {
      for (const { client } of carts) await client.end();
    }
    for (const sku of skus) expect(await stock(sku)).toEqual({ on_hand: 5, reserved: 4 });
  });

  it("keeps print-on-demand SKUs out of stock tracking", async () => {
    const { sku } = await seedSku(t.sql);
    await refuseInsert("inventory_physical_stock_only", "inventory_movements", { id: uid("change"), sku, delta: 1, kind: "received", idempotency_key: uid("k") });
    await refuseInsert("inventory_physical_stock_only", "inventory_reservations", { id: uid("res"), sku, reference: uid("cart"), quantity: 1 });
  });

  it("starts every SKU at 0", async () => {
    for (const start of [{ on_hand_qty: 5 }, { on_hand_qty: 1, reserved_qty: 1 }]) {
      await expectRefused(seedSku(t.sql, { stock_mode: "physical_stock", ...start }), "print_inventory_quantities_derived");
    }
  });
});
