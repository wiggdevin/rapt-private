import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresDeletionStore } from "../../src/db/deletion-store.js";
import * as schema from "../../src/db/schema.js";
import { openHarness, type Harness } from "./deletion-fixture.js";
import { insert, lineRow, recipientRow, type Row, seedCustomer, seedOrder, seedSku, uid } from "./fixtures.js";
import { describeWithDatabase, expectRefused, type TestDatabase } from "./support.js";

const max = 2_147_483_647;
const STATUSES = ["pending_payment", "payment_failed", "paid", "generating", "qa_flagged", "printing", "shipped", "delivered", "refunded", "canceled"];
/** Where an order may go from each status. */
const MOVES: Record<string, string[]> = {
  pending_payment: ["paid", "payment_failed", "canceled"],
  paid: ["generating", "qa_flagged", "printing", "shipped", "canceled", "refunded"],
  generating: ["qa_flagged", "printing", "canceled", "refunded"],
  qa_flagged: ["generating", "printing", "canceled", "refunded"],
  printing: ["qa_flagged", "shipped", "canceled", "refunded"],
  shipped: ["delivered", "canceled", "refunded"],
  delivered: ["canceled", "refunded"],
  canceled: ["refunded"],
  payment_failed: [],
  refunded: [],
};
/** A way from pending_payment to each status. */
const WAYS: Record<string, string[]> = {
  pending_payment: [], payment_failed: ["payment_failed"], paid: ["paid"], generating: ["paid", "generating"], qa_flagged: ["paid", "qa_flagged"],
  printing: ["paid", "printing"], shipped: ["paid", "shipped"], delivered: ["paid", "shipped", "delivered"], refunded: ["paid", "refunded"], canceled: ["paid", "canceled"],
};
const PERSONAL = ["Jamie", "example.test", "1 Test St", "Testville", "Happy"];

const helpers = (t: TestDatabase) => {
  const q = (text: string, values: unknown[] = []) => t.sql.query(text, values);
  return {
    q,
    /** As the superuser: a rule that only a missing right enforces would let this through. */
    refuse: (rule: string, text: string, values: unknown[] = []) => expectRefused(q(text, values), rule),
    refuseInsert: (rule: string, table: string, row: Row) => expectRefused(insert(t.sql, table, row), rule),
    app: (text: string) => t.database.db.execute(sql.raw(text)),
    move: (id: string, status: string) => q("update orders set status = $2 where id = $1", [id, status]),
    amounts: async (id: string) =>
      Object.values((await q("select subtotal_cents, discount_cents, shipping_cents, tax_cents, total_cents from orders where id = $1", [id])).rows[0]),
    recipients: async (id: string) => (await q("select 1 from order_recipients where order_id = $1", [id])).rowCount,
    /** As the store does it, but without the store. */
    startDeletion: (client: Pick<pg.Client, "query">, id: string) =>
      client.query("update order_fences set deletion_state = 'DELETING', order_generation = 2, deletion_started_at = rapt_deletion_clock(), horizon_expires_at = rapt_deletion_clock() where order_id = $1", [id]),
  };
};

describeWithDatabase("orders", (t) => {
  const { q, refuse, refuseInsert, app, move, amounts, startDeletion } = helpers(t);
  const auditOf = async (id: string) =>
    (await q("select action, target_type, details from audit_log where target_id = $1 order by id", [id])).rows;
  const orderIn = async (status: string) => {
    const id = await seedOrder(t.sql, { lines: 1 });
    for (const next of WAYS[status]!) await move(id, next);
    return id;
  };
  const reprice = (id: string) => `update order_items set quantity = 2 where order_id = '${id}'`;

  /** Two connections of the application in a transaction each. What waits for the other one is given back. */
  const both = async (work: (first: pg.Client, second: pg.Client, waits: (client: pg.Client) => Promise<void>) => Promise<void>) => {
    const clients = [new pg.Client(t.connection()), new pg.Client(t.connection())] as const;
    const waits = async (client: pg.Client) => {
      const pid = (client as unknown as { processID: number }).processID;
      await expect.poll(async () => (await q("select wait_event_type as w from pg_stat_activity where pid = $1", [pid])).rows[0].w, { interval: 10 }).toBe("Lock");
    };
    try {
      for (const client of clients) {
        await client.connect();
        await client.query("set role rapt_app; begin");
      }
      await work(...clients, waits);
    } finally {
      for (const client of clients) await client.end();
    }
  };

  describe("amounts", () => {
    it("are worked out from the lines at every write of the application", async () => {
      const [{ sku, editionId }, id, item] = [await seedSku(t.sql), await seedOrder(t.sql, { shipping_cents: 500, tax_cents: 40 }), uid("item")];
      expect(await amounts(id)).toEqual([0, 0, 500, 40, 540]);
      const { orderItems: items, orders } = schema;
      const line = (lineNumber: number, quantity: number, unitPriceCents: number) => ({ id: lineNumber === 1 ? item : uid("item"), orderId: id, lineNumber, sku, editionId, quantity, unitPriceCents });
      await t.database.db.insert(items).values([line(1, 2, 900), line(2, 1, 250), line(3, 3, 0)]);
      expect(await amounts(id)).toEqual([2050, 0, 500, 40, 2590]);
      await t.database.db.update(orders).set({ discountCents: 1000, shippingCents: 0 }).where(eq(orders.id, id));
      expect(await amounts(id)).toEqual([2050, 1000, 0, 40, 1090]);
      await t.database.db.update(items).set({ quantity: 1, unitPriceCents: 800, personalized: true }).where(eq(items.id, item));
      expect(await amounts(id)).toEqual([1050, 1000, 0, 40, 90]);
      await expectRefused(t.database.db.delete(items).where(eq(items.id, item)), "orders_money_check"); // the discount would be more than the rest
      await t.database.db.update(orders).set({ discountCents: 0 }).where(eq(orders.id, id));
      await t.database.db.delete(items).where(eq(items.id, item));
      expect(await amounts(id)).toEqual([250, 0, 0, 40, 290]);
      // Whoever writes another subtotal or total gets the right one, and nobody starts with one.
      await q("update orders set subtotal_cents = 1, total_cents = 1 where id = $1", [id]);
      expect(await amounts(id)).toEqual([250, 0, 0, 40, 290]);
      for (const wrong of [{ subtotal_cents: 1 }, { total_cents: 1 }]) await expectRefused(seedOrder(t.sql, wrong), "orders_totals_derived");
    });

    it("that do not fit an integer or are negative are refused by name", async () => {
      const { sku, editionId } = await seedSku(t.sql);
      const id = await seedOrder(t.sql);
      const line = (n: number, quantity: number, price: number) => lineRow(t.sql, id, { line_number: n, sku, edition_id: editionId, quantity, unit_price_cents: price });
      await insert(t.sql, "order_items", await line(1, 1, max - 10));
      for (const [quantity, price] of [[1, 11], [100, max]] as const) await refuseInsert("orders_money_check", "order_items", await line(2, quantity, price));
      await insert(t.sql, "order_items", await line(2, 1, 10));
      expect(await amounts(id)).toEqual([max, 0, 0, 0, max]);
      await refuse("orders_money_check", "update orders set tax_cents = 1 where id = $1", [id]);
      await refuse("orders_money_check", "update orders set tax_cents = $2, shipping_cents = $2 where id = $1", [id, max]);
      // Only the sum of all four has to fit.
      await q("update orders set discount_cents = $2, tax_cents = $2 where id = $1", [id, max]);
      for (const column of ["discount_cents", "shipping_cents", "tax_cents"]) {
        await refuse("orders_money_check", `update orders set ${column} = -1 where id = $1`, [id]);
        await expectRefused(seedOrder(t.sql, { shipping_cents: 5, tax_cents: 5, [column]: -1 }), "orders_money_check");
      }
      await refuseInsert("order_items_price_check", "order_items", await line(3, 1, -1));
      for (const wrong of [{ quantity: 0 }, { quantity: 101 }, { line_number: 0 }, { line_number: 101 }]) {
        await refuseInsert("order_items_quantity_check", "order_items", { ...(await line(3, 1, 0)), ...wrong });
      }
    });

    it("are in one currency, which the order never changes", async () => {
      const yen = await seedSku(t.sql, { currency: "JPY" });
      const [dollars, inYen] = [await seedOrder(t.sql, { lines: 1 }), await seedOrder(t.sql, { currency: "JPY" })];
      const line = (orderId: string) => lineRow(t.sql, orderId, { line_number: 2, sku: yen.sku, edition_id: yen.editionId, unit_price_cents: 600 });
      await refuseInsert("order_items_currency", "order_items", await line(dollars));
      await insert(t.sql, "order_items", await line(inYen));
      expect([await amounts(dollars), await amounts(inYen)]).toEqual([[900, 0, 0, 0, 900], [600, 0, 0, 0, 600]]);
      // One statement that adds the line first and then its SKU.
      for (const currency of ["JPY", "USD"]) {
        await expectRefused(app(`with line as (insert into order_items (id, order_id, line_number, sku, edition_id, quantity, unit_price_cents)
            values ('${uid("item")}', '${dollars}', 3, '${uid("sku")}', 'late', 1, 900) returning sku, edition_id)
          insert into print_inventory (sku, edition_id, vendor, unit_cost_cents, retail_price_cents, currency) select sku, edition_id, 'prodigi', 150, 900, '${currency}' from line`), "order_items_sku_first");
      }
      await refuse("write_once", "update orders set currency = 'JPY' where id = $1", [dollars]);
      await refuse("write_once", "update order_items set sku = $2, edition_id = $3 where order_id = $1", [dollars, yen.sku, yen.editionId]);
      for (const currency of ["usd", "US", "DOLLAR"]) await expectRefused(seedOrder(t.sql, { currency }), "orders_currency_check");
    });

    it("and lines change only before the payment and before the checkout page is opened", async () => {
      const other = await orderIn("pending_payment");
      const open = await orderIn("pending_payment");
      await q("update orders set stripe_checkout_session_id = 'cs_test_1' where id = $1", [open]);
      const closed = [open];
      for (const status of STATUSES.slice(1)) closed.push(await orderIn(status));
      for (const id of closed) {
        const before = await amounts(id);
        await refuseInsert("order_items_frozen", "order_items", await lineRow(t.sql, id, { line_number: 2 }));
        await refuse("order_items_frozen", reprice(id));
        await refuse("order_items_frozen", "delete from order_items where order_id = $1", [id]);
        for (const change of ["discount_cents = 1", "shipping_cents = 1", "tax_cents = 1", "fulfillment_mode = 'direct_gift_mail'"]) {
          await refuse("orders_frozen", `update orders set ${change} where id = $1`, [id]);
        }
        if (id !== open) await refuse("orders_frozen", "update orders set stripe_checkout_session_id = 'cs_test_2' where id = $1", [id]);
        expect(await amounts(id)).toEqual(before);
      }
      // A line keeps its order, its number and its SKU.
      for (const change of [`order_id = '${other}'`, "line_number = 7", "id = 'item'", "sku = 'other'", "edition_id = 'other'", "created_at = now()"]) {
        await refuse("write_once", `update order_items set ${change} where order_id = $1`, [await orderIn("pending_payment")]);
      }
    });

    it("cannot part from the lines within one statement either", async () => {
      const id = await seedOrder(t.sql, { lines: 2 });
      const { rows: [{ id: item }] } = await q("select id from order_items where order_id = $1 and line_number = 2", [id]);
      const remove = `with gone as (delete from order_items where id = '${item}' returning id) update orders set status = 'paid' where id = '${id}'`;
      await expectRefused(app(remove), "order_items_frozen"); // paid first
      await app(`${remove} and exists (select from gone)`); // removed first
      expect(await amounts(id)).toEqual([900, 0, 0, 0, 900]);
    });
  });

  describe("two connections", () => {
    it("that add lines to one order both count", async () => {
      const id = await seedOrder(t.sql, { lines: 1 });
      const lines = [await lineRow(t.sql, id, { line_number: 2, unit_price_cents: 10 }), await lineRow(t.sql, id, { line_number: 3, unit_price_cents: 5 })];
      await both(async (first, second, waits) => {
        await insert(first, "order_items", lines[0]!);
        const stored = insert(second, "order_items", lines[1]!);
        await waits(second);
        await first.query("commit");
        await stored;
        await second.query("commit");
      });
      expect(await amounts(id)).toEqual([915, 0, 0, 0, 915]);
    });

    it("cannot change a line of an order that is being paid, and a payment sees every line", async () => {
      const paidFirst = await seedOrder(t.sql, { lines: 1 });
      await both(async (payment, change, waits) => {
        await payment.query("update orders set status = 'paid' where id = $1", [paidFirst]);
        const refused = expectRefused(change.query(reprice(paidFirst)), "order_items_frozen");
        await waits(change);
        await payment.query("commit");
        await refused;
      });
      const changedFirst = await seedOrder(t.sql, { lines: 1 });
      await both(async (change, payment, waits) => {
        await change.query(reprice(changedFirst));
        const paid = payment.query("update orders set status = 'paid' where id = $1 and total_cents = 900", [changedFirst]);
        await waits(payment);
        await change.query("commit");
        expect((await paid).rowCount).toBe(0); // it is 1800 by now
      });
      expect([await amounts(paidFirst), await amounts(changedFirst)]).toEqual([[900, 0, 0, 0, 900], [1800, 0, 0, 0, 1800]]);
    });

    it("cannot write to an order whose deletion is starting, and a deletion waits for such a write", async () => {
      const writes: Array<[string, (id: string) => Promise<string>]> = [
        ["a line", async (id) => reprice(id)],
        ["a line, without a new amount", async (id) => `update order_items set personalized = true where order_id = '${id}'`],
        ["an amount", async (id) => `update orders set tax_cents = 5 where id = '${id}'`],
        ["a checkout page", async (id) => `update orders set stripe_checkout_session_id = 'cs_${id}' where id = '${id}'`],
        ["a payment", async (id) => `update orders set status = 'paid' where id = '${id}'`],
        ["an address", async (id) => `update order_recipients set city = 'Elsewhere' where order_id = '${id}'`],
      ];
      const id = async () => {
        const order = await seedOrder(t.sql, { lines: 1 });
        await insert(t.sql, "order_recipients", recipientRow(order));
        return order;
      };
      for (const [what, write] of writes) {
        const [deletedFirst, writtenFirst] = [await id(), await id()];
        await both(async (deletion, late, waits) => {
          await startDeletion(deletion, deletedFirst);
          const refused = expectRefused(late.query(await write(deletedFirst)), "order_not_active");
          await waits(late);
          await deletion.query("commit");
          await refused;
        });
        await both(async (early, deletion, waits) => {
          await early.query(await write(writtenFirst));
          const started = startDeletion(deletion, writtenFirst);
          await waits(deletion);
          await early.query("commit");
          expect((await started).rowCount, what).toBe(1);
          await deletion.query("commit");
        });
      }
    });

    it("lock the order before its fence, so that a writer that has the order can go on", async () => {
      const id = await seedOrder(t.sql, { lines: 1 });
      await insert(t.sql, "order_recipients", recipientRow(id));
      const line = await lineRow(t.sql, id, { line_number: 2 });
      for (const write of [(late: pg.Client) => insert(late, "order_items", line), (late: pg.Client) => late.query("update order_recipients set city = 'x' where order_id = $1", [id])]) {
        await both(async (first, late, waits) => {
          await first.query("select from orders where id = $1 for no key update", [id]);
          const stored = write(late);
          await waits(late);
          await first.query("update orders set tax_cents = tax_cents + 1 where id = $1", [id]);
          await first.query("commit");
          await stored;
        });
      }
    });

    it("can write a new order and start its deletion in either order", async () => {
      const [first, second, customer] = [uid("ord"), uid("ord"), await seedCustomer(t.sql)];
      for (const order_id of [first, second]) await insert(t.sql, "order_fences", { order_id });
      await both(async (deletion, late, waits) => {
        await startDeletion(deletion, first);
        const refused = expectRefused(insert(late, "orders", { id: first, customer_id: customer }), "order_not_active");
        await waits(late);
        await deletion.query("commit");
        await refused;
      });
      await both(async (early, deletion, waits) => {
        await insert(early, "orders", { id: second, customer_id: customer });
        const started = startDeletion(deletion, second);
        await waits(deletion);
        await early.query("commit");
        await started;
        await deletion.query("commit");
      });
    });

    it("change an address while the order is shipped: the later one is refused", async () => {
      const id = await orderIn("printing");
      await insert(t.sql, "order_recipients", recipientRow(id));
      await both(async (shipping, late, waits) => {
        await shipping.query("update orders set status = 'shipped' where id = $1", [id]);
        const refused = expectRefused(late.query("update order_recipients set city = 'Elsewhere' where order_id = $1", [id]), "order_recipients_closed");
        await waits(late);
        await shipping.query("commit");
        await refused;
      });
    });

    it("have to read committed", async () => {
      const id = await seedOrder(t.sql, { lines: 1 });
      const [fenced, customer] = [uid("ord"), await seedCustomer(t.sql)];
      await insert(t.sql, "order_fences", { order_id: fenced });
      const line = await lineRow(t.sql, id, { line_number: 2 });
      const writes = [
        () => insert(t.sql, "orders", { id: fenced, customer_id: customer }),
        () => insert(t.sql, "order_items", line),
        () => q("delete from order_items where order_id = $1", [id]),
        () => q("update orders set tax_cents = 1 where id = $1", [id]),
        () => move(id, "paid"),
        () => insert(t.sql, "order_recipients", recipientRow(id)),
      ];
      for (const write of writes) {
        await q("begin isolation level repeatable read");
        await expectRefused(write(), "read_committed_required");
        await q("rollback");
      }
    });
  });

  describe("a status", () => {
    it("leads only to the ones after it", async () => {
      for (const from of STATUSES) {
        const id = await orderIn(from);
        for (const to of STATUSES) {
          await q("begin");
          if (from === to || MOVES[from]!.includes(to)) await move(id, to);
          else await expectRefused(move(id, to), "orders_status_transition");
          await q("rollback");
        }
      }
      await expectRefused(move(await orderIn("paid"), "archived"), "orders_status_transition");
    });

    it("starts as pending_payment, and paid needs a line, a price and the time of the database", async () => {
      for (const start of [{ status: "paid", paid_at: new Date() }, { status: "canceled" }, { paid_at: new Date() }, { stripe_checkout_session_id: "cs_1" }]) {
        await expectRefused(seedOrder(t.sql, start), "orders_start_unpaid");
      }
      await expectRefused(move(await seedOrder(t.sql, { shipping_cents: 500 }), "paid"), "orders_paid_needs_lines");
      const free = await seedOrder(t.sql, { lines: 1 });
      await q("update orders set discount_cents = 900 where id = $1", [free]);
      await expectRefused(move(free, "paid"), "orders_paid_check");
      const id = await seedOrder(t.sql, { lines: 1 });
      await refuse("orders_paid_check", "update orders set paid_at = now() where id = $1", [id]);
      await q("begin");
      await q("update orders set status = 'paid', paid_at = '2001-01-01' where id = $1", [id]);
      const { rows } = await q("select paid_at > now() and paid_at <= clock_timestamp() as is_now from orders where id = $1", [id]);
      await q("commit");
      expect(rows).toEqual([{ is_now: true }]);
      for (const change of ["paid_at = now()", "paid_at = null"]) await refuse("write_once", `update orders set ${change} where id = $1`, [id]);
      // Only what was paid is refunded.
      const unpaid = await orderIn("pending_payment");
      await move(unpaid, "canceled");
      await expectRefused(move(unpaid, "refunded"), "orders_paid_check");
    });

    it("of an order that is being deleted only stops it, or says what became of the parcel", async () => {
      const reach = async (from: string) => {
        const id = await orderIn(from);
        await startDeletion(t.sql, id);
        return id;
      };
      for (const from of STATUSES) {
        const id = await reach(from);
        await move(id, from); // written again
        // Each on its own, so that none of them slips through behind another one.
        if (from === "pending_payment") {
          for (const change of ["discount_cents = 1", "shipping_cents = 1", "tax_cents = 1", "fulfillment_mode = 'direct_gift_mail'", "stripe_checkout_session_id = 'cs_late'"]) {
            await refuse("order_not_active", `update orders set ${change} where id = $1`, [id]);
          }
        }
        for (const to of MOVES[from]!) {
          await q("begin");
          if (["paid", "generating", "qa_flagged", "printing"].includes(to)) await expectRefused(move(id, to), "order_not_active");
          else await move(id, to);
          await q("rollback");
        }
      }
    });
  });

  describe("an order", () => {
    it("needs its fence and its customer, and both stay with it", async () => {
      const customer = await seedCustomer(t.sql);
      await refuseInsert("order_not_active", "orders", { id: uid("ord"), customer_id: customer });
      for (const id of ["_x", "-x"]) {
        await insert(t.sql, "order_fences", { order_id: id });
        await refuseInsert("orders_id_check", "orders", { id, customer_id: customer });
      }
      await expectRefused(seedOrder(t.sql, { customer_id: "nobody" }), "orders_customer_id_customers_id_fk");
      const id = await seedOrder(t.sql, { lines: 1 });
      for (const change of [`customer_id = '${customer}'`, "id = 'other'", "created_at = now()"]) await refuse("write_once", `update orders set ${change} where id = $1`, [id]);
      for (const table of ["orders", "customers"]) await refuse("no_delete", `delete from ${table}`);
      // Also without the rule that keeps every row.
      await q("begin; alter table orders disable trigger user; alter table customers disable trigger user; alter table order_fences disable trigger user");
      const parents = [["orders", "id", id, "order_items_order_id_orders_id_fk"], ["order_fences", "order_id", id, "orders_id_order_fences_order_id_fk"],
        ["customers", "id", (await q("select customer_id from orders where id = $1", [id])).rows[0].customer_id, "orders_customer_id_customers_id_fk"]];
      for (const [table, key, value, rule] of parents) {
        await q("savepoint s");
        await refuse(rule!, `with gone as (delete from ${table} where ${key} = $1 returning *) insert into ${table} select * from gone`, [value]);
        await q("rollback to s");
      }
      await q("rollback");
    });

    it("keeps the SKUs of its lines", async () => {
      const { sku, editionId } = await seedSku(t.sql);
      const id = await seedOrder(t.sql);
      await refuseInsert("order_items_sku_edition_fk", "order_items", await lineRow(t.sql, id, { sku, edition_id: "other" }));
      await refuseInsert("order_items_sku_first", "order_items", await lineRow(t.sql, id, { sku: "unknown", edition_id: editionId }));
      await insert(t.sql, "order_items", await lineRow(t.sql, id, { sku, edition_id: editionId }));
      await expectRefused(app(`with gone as (delete from print_inventory where sku = '${sku}' returning *)
        insert into print_inventory (sku, edition_id, vendor, unit_cost_cents, retail_price_cents) select sku, edition_id, vendor, unit_cost_cents, retail_price_cents from gone`), "order_items_sku_edition_fk");
      await expectRefused(app(`update print_inventory set edition_id = 'other' where sku = '${sku}'`), "order_items_sku_edition_fk");
      await app(`update print_inventory set active = false, retail_price_cents = 1 where sku = '${sku}'`);
      expect(await amounts(id)).toEqual([900, 0, 0, 0, 900]);
      await refuseInsert("order_items_line_idx", "order_items", await lineRow(t.sql, id));
    });

    it("has one checkout page, and a page one order", async () => {
      const [id, other] = [await seedOrder(t.sql, { lines: 1 }), await seedOrder(t.sql, { lines: 1 })];
      const open = (order: string, session: string | null) => t.database.db.update(schema.orders).set({ stripeCheckoutSessionId: session }).where(eq(schema.orders.id, order));
      await open(id, "cs_test_x");
      await open(id, "cs_test_x"); // saved again
      for (const next of ["cs_test_y", null]) await expectRefused(open(id, next), "orders_frozen");
      await expectRefused(open(other, "cs_test_x"), "orders_stripe_session_idx");
      for (const wrong of ["", "cs-1", "x".repeat(256)]) await expectRefused(open(other, wrong), "orders_stripe_session_check");
      await expectRefused(q("update orders set fulfillment_mode = 'pigeon' where id = $1", [other]), "orders_fulfillment_mode_check");
      await move(id, "paid");
    });
  });

  describe("a recipient", () => {
    const write = (id: string) => insert(t.sql, "order_recipients", recipientRow(id));
    const remove = (id: string) => app(`delete from order_recipients where order_id = '${id}'`);

    it("is written until the order is shipped or stopped, and removed only after that", async () => {
      for (const status of STATUSES) {
        const id = await orderIn("pending_payment");
        await write(id);
        for (const next of WAYS[status]!) await move(id, next);
        const change = () => app(`update order_recipients set city = 'Elsewhere', gift_message = null where order_id = '${id}'`);
        if (["pending_payment", "paid", "generating", "qa_flagged", "printing"].includes(status)) await change();
        else await expectRefused(change(), "order_recipients_closed");
        if (["delivered", "payment_failed", "refunded", "canceled"].includes(status)) {
          await remove(id);
          await expectRefused(write(id), "order_recipients_closed");
        } else await expectRefused(remove(id), "order_recipients_needed");
      }
    });

    it("stays with its order, and needs one that is ACTIVE", async () => {
      const [id, other, gone] = [await orderIn("paid"), await orderIn("paid"), await orderIn("paid")];
      for (const order of [id, gone]) await write(order);
      await refuse("write_once", "update order_recipients set order_id = $2 where order_id = $1", [id, other]);
      await startDeletion(t.sql, gone);
      await refuse("order_not_active", "update order_recipients set city = 'x' where order_id = $1", [gone]);
      await remove(gone);
      await expectRefused(write(gone), "order_not_active");
      await expectRefused(write("unknown"), "order_not_active");
      await insert(t.sql, "order_fences", { order_id: "only-a-fence" });
      await expectRefused(write("only-a-fence"), "order_recipients_closed");
      await refuseInsert("order_items_frozen", "order_items", await lineRow(t.sql, "only-a-fence"));
      for (const [rule, wrong] of [["country_check", { country_code: "usa" }], ["filled_check", { recipient_name: " " }], ["filled_check", { address_line1: "" }], ["message_length_check", { gift_message: "x".repeat(1001) }]] as const) {
        await refuseInsert(`order_recipients_${rule}`, "order_recipients", recipientRow(other, wrong));
      }
      await insert(t.sql, "order_recipients", recipientRow(other, { gift_message: "x".repeat(1000), city: "", postal_code: "" }));
    });

    it("does not hold up the end of a deletion with a late change", async () => {
      const id = await orderIn("paid");
      await write(id);
      await startDeletion(t.sql, id);
      await both(async (deletion, late) => {
        await deletion.query("select from order_fences where order_id = $1 for update", [id]);
        await expectRefused(late.query("update order_recipients set city = 'x' where order_id = $1", [id]), "order_not_active");
      });
    });
  });

  it("leaves a trace of what the application writes, without personal data", async () => {
    const { customers, orders, orderItems, orderRecipients, orderFences } = schema;
    const { db } = t.database;
    const [customer, id, item, { sku, editionId }] = [uid("cus"), uid("ord"), uid("item"), await seedSku(t.sql)];
    await db.insert(customers).values({ id: customer, email: `${customer}@example.test`, name: "Jamie Example" });
    await db.update(customers).set({ name: "Jamie Q. Example" }).where(eq(customers.id, customer));
    await db.update(customers).set({ name: "Jamie Q. Example" }).where(eq(customers.id, customer)); // nothing new
    await db.insert(orderFences).values({ orderId: id });
    await db.insert(orders).values({ id, customerId: customer, shippingCents: 500 });
    await db.insert(orderItems).values({ id: item, orderId: id, lineNumber: 1, sku, editionId, quantity: 1, unitPriceCents: 900 });
    await db.update(orderItems).set({ quantity: 2 }).where(eq(orderItems.id, item));
    const recipient = { recipientName: "Jamie", addressLine1: "1 Test St", city: "Testville", postalCode: "0", countryCode: "US", giftMessage: "Happy birthday" };
    await db.insert(orderRecipients).values({ orderId: id, ...recipient });
    await db.insert(orderRecipients).values({ orderId: id, ...recipient }).onConflictDoUpdate({ target: orderRecipients.orderId, set: { city: "Elsewhere" } });
    await db.update(orders).set({ stripeCheckoutSessionId: `cs_${id}` }).where(eq(orders.id, id));
    for (const status of ["paid", "canceled"]) await db.update(orders).set({ status }).where(eq(orders.id, id));
    await db.delete(orderRecipients).where(eq(orderRecipients.orderId, id));

    expect(await auditOf(customer)).toEqual(["add", "change"].map((what) => ({ action: `customer.${what}`, target_type: "customer", details: {} })));
    const state = { customer_id: customer, kind: "ship_to_buyer_blank_envelope", currency: "USD", status: "pending_payment", amount_cents: 500 };
    const row = (action: string, details: Row = {}) => ({ action: `order.${action}`, target_type: "order", details });
    expect(await auditOf(id)).toEqual([
      row("add", state),
      row("add_recipient"),
      row("change_recipient"),
      row("change", { ...state, amount_cents: 2300 }),
      row("change", { ...state, amount_cents: 2300, from_status: "pending_payment", status: "paid" }),
      row("change", { ...state, amount_cents: 2300, from_status: "paid", status: "canceled" }),
      row("remove_recipient"),
    ]);
    const line = { order_id: id, line_number: 1, sku, edition_id: editionId, quantity: 1, amount_cents: 900, personalized: false };
    expect(await auditOf(item)).toEqual([
      { action: "order.add_line", target_type: "order_item", details: line },
      { action: "order.change_line", target_type: "order_item", details: { ...line, quantity: 2 } },
    ]);
    const removed = await seedOrder(t.sql, { lines: 1 });
    await app(`delete from order_items where order_id = '${removed}'`);
    expect((await q("select action from audit_log where details ->> 'order_id' = $1 order by id", [removed])).rows.map((r) => r.action)).toEqual(["order.add_line", "order.remove_line"]);
    const { rows: all } = await q("select a::text as line, actor_kind, actor_id, outcome from audit_log a where action ~ '^(order|customer)[.]'");
    for (const { line: text, actor_kind, actor_id, outcome } of all) {
      expect([actor_kind, actor_id, outcome]).toEqual(["system", "database", "allowed"]);
      for (const word of PERSONAL) expect(text).not.toContain(word);
    }
    // The trace and the write are stored together or not at all.
    await q("alter table audit_log add constraint no_orders check (action !~ '^(order|customer)[.]') not valid");
    try {
      const open = await q("select id, customer_id from orders where status = 'pending_payment' and stripe_checkout_session_id is null limit 1");
      await expectRefused(app(`update orders set tax_cents = tax_cents + 1 where id = '${open.rows[0].id}'`), "no_orders");
      await expectRefused(app(`update customers set name = 'x' where id = '${customer}'`), "no_orders");
    } finally {
      await q("alter table audit_log drop constraint no_orders");
    }
  });

  it("refuses the application's writes without repeating personal data", async () => {
    const id = await seedOrder(t.sql);
    const customer = await seedCustomer(t.sql, { email: "jamie@example.test", name: "Jamie Example" });
    const recipient = (country: string, city: string) => `insert into order_recipients (order_id, recipient_name, address_line1, city, postal_code, country_code) values ('${id}', 'Jamie Example', '1 Test St', ${city}, '0', '${country}')`;
    const client = new pg.Client(t.connection());
    await client.connect();
    try {
      await client.query("set role rapt_app");
      const writes: Array<[string, string]> = [
        ["23505", "insert into customers (id, email, name) values ('new', 'jamie@example.test', 'Jamie Example')"],
        ["23514", "insert into customers (id, email, name) values ('new', 'Jamie@example.test', 'Jamie Example')"],
        ["23502", "insert into customers (id, name) values ('new', 'Jamie Example')"],
        ["23514", `update customers set email = 'JAMIE@example.test' where id = '${customer}'`],
        ["23514", `update orders set status = 'jamie@example.test' where id = '${id}'`],
        ["23514", `update orders set stripe_checkout_session_id = 'jamie@example.test' where id = '${id}'`],
        ["23514", recipient("usa", "'Testville'")],
        ["23502", recipient("US", "null")],
        ["23514", recipient("US", "'Testville'").replace(id, "unknown")],
      ];
      for (const [code, text] of writes) {
        const error = await client.query(text).then(() => { throw new Error(`stored: ${text}`); }, (e: pg.DatabaseError) => e);
        expect(error.code).toBe(code);
        const said = [error.message, error.detail, error.hint, error.where].join("\n");
        for (const word of PERSONAL) expect(said.toLowerCase()).not.toContain(word.toLowerCase());
      }
    } finally {
      await client.end();
    }
  });

  it("dates every row by its own clock, and takes usable times and ids only", async () => {
    const far = new Date(Date.UTC(3000, 0, 1));
    const dates = { created_at: far, updated_at: far };
    await q("begin");
    try {
      const customer = await seedCustomer(t.sql, dates);
      const id = await seedOrder(t.sql, dates);
      await insert(t.sql, "order_items", await lineRow(t.sql, id, dates));
      await insert(t.sql, "order_recipients", recipientRow(id, dates));
      for (const [table, key, value] of [["customers", "id", customer], ["orders", "id", id], ["order_items", "order_id", id], ["order_recipients", "order_id", id]]) {
        const { rows } = await q(`select least(created_at, updated_at) > now() and greatest(created_at, updated_at) <= clock_timestamp() as is_now from ${table} where ${key} = $1`, [value]);
        expect(rows, table).toEqual([{ is_now: true }]);
      }
    } finally {
      await q("rollback");
    }
    const id = await seedOrder(t.sql);
    await refuse("orders_times_check", "update orders set photo_expires_at = 'infinity' where id = $1", [id]);
    await app(`update orders set photo_expires_at = now() + interval '30 days' where id = '${id}'`);
    await refuseInsert("customers_id_check", "customers", { id: "a@example.test", email: "x" });
    for (const email of ["", " ", "\t\n"]) await expectRefused(seedCustomer(t.sql, { email }), "customers_email_filled_check");
    await refuseInsert("customers_stripe_customer_check", "customers", { id: "c", email: "x", stripe_customer_id: "a@example.test" });
    await refuseInsert("order_items_id_check", "order_items", await lineRow(t.sql, id, { id: "a b" }));
    await seedCustomer(t.sql, { stripe_customer_id: "cus_1" });
    await expectRefused(seedCustomer(t.sql, { stripe_customer_id: "cus_1" }), "customers_stripe_customer_idx");
  });

  it("lets the application update only what may change", async () => {
    const { rows } = await q(`select relname::text as name, array_agg(attname::text order by attname) as columns from pg_attribute join pg_class c on c.oid = attrelid
      where relname in ('customers', 'orders', 'order_items', 'order_recipients') and relkind = 'r' and attnum > 0 and has_column_privilege('rapt_app', attrelid, attnum, 'update') group by 1 order by 1`);
    expect(rows).toEqual([
      { name: "customers", columns: ["email", "name", "stripe_customer_id"] },
      { name: "order_items", columns: ["personalized", "quantity", "unit_price_cents"] },
      { name: "order_recipients", columns: ["address_line1", "address_line2", "city", "country_code", "gift_from_name", "gift_message", "postal_code", "recipient_email", "recipient_name", "recipient_phone", "state"] },
      { name: "orders", columns: ["discount_cents", "fulfillment_mode", "photo_expires_at", "shipping_cents", "status", "stripe_checkout_session_id", "tax_cents"] },
    ]);
  });
});

describeWithDatabase("an order and its deletion", (t) => {
  const { q, recipients } = helpers(t);
  let harness: Harness;
  beforeAll(async () => void (harness = await openHarness(t, (database, append) => new PostgresDeletionStore(database, append))));
  afterAll(() => harness?.close());

  it("loses its recipient when the store makes it DELETED, and keeps what was sold", async () => {
    const { store, clock } = await harness.open();
    const [orderId, other] = [uid("ord"), await seedOrder(t.sql)];
    await store.createActiveOrder(orderId);
    await insert(t.sql, "orders", { id: orderId, customer_id: await seedCustomer(t.sql) });
    await insert(t.sql, "order_items", await lineRow(t.sql, orderId));
    for (const id of [orderId, other]) await insert(t.sql, "order_recipients", recipientRow(id));
    await q("update orders set status = 'paid' where id = $1", [orderId]);
    await store.beginDeletion({ orderId, horizonMs: 1_000 });
    await store.recordDurableDeleteOrder(orderId, 2);
    await store.markDurableDeleteRecorded(orderId);
    const sweep = async (kind: "first" | "second") => {
      const begun = await store.beginSweep({ orderId, kind });
      if (!begun.ok) throw new Error(begun.reason);
      return store.recordSweep({ orderId, seq: begun.ticket.seq, leftovers: 0 });
    };
    expect(await sweep("first")).toMatchObject({ ok: true });
    await store.closeExternalCopies({ orderId, copies: [] });
    expect(await recipients(orderId)).toBe(1);
    await clock.advance(1_000);
    expect(await sweep("second")).toMatchObject({ ok: true, receipt: { status: "FINAL" } });
    expect([await recipients(orderId), await recipients(other)]).toEqual([0, 1]);
    const { rows: traces } = await q("select details, actor_kind, actor_id from audit_log where target_id = $1 and action = 'order.remove_recipient'", [orderId]);
    expect(traces).toEqual([{ details: {}, actor_kind: "system", actor_id: "database" }]);
    const { rows } = await q("select status, total_cents, deletion_state from orders join order_fences on order_id = id where id = $1", [orderId]);
    expect(rows).toEqual([{ status: "paid", total_cents: 900, deletion_state: "DELETED" }]);
  });
});
