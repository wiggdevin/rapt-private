import { randomInt } from "node:crypto";
import { expect } from "vitest";
import {
  atEveryPoint,
  checksOf,
  cutOff,
  HORIZON_MS,
  newOrder,
  preparedOrder,
  type OrderCalls,
  type Step,
  type StoreCase,
  type StoreCheck,
} from "./store-kit.js";

const NO_COPIES = {
  ai_vendor: "not_applicable",
  downloaded_print_composite: "not_applicable",
  print_vendor: "not_applicable",
};
const refused = (reason: string) => ({ ok: false, reason });
const iso = (ms: number) => new Date(ms).toISOString();

const create: Step = (order) => order.create();
const begin: Step = (order) => order.begin();
const second: Step = (order) => order.ticket("second");
/** Ticket 1 is the first sweep in all of these. */
const started: readonly Step[] = [create, begin, (order) => order.log(), (order) => order.mark()];
const conditions: Record<string, readonly Step[]> = {
  delete_order_not_durable: [(order) => order.log(), (order) => order.mark()],
  first_sweep_missing: [(order) => order.ticket("first"), (order) => order.record(1)],
  external_copies_not_closed: [(order) => order.close()],
  horizon_not_passed: [(order) => order.advance(HORIZON_MS)],
};
const ready: readonly Step[] = [create, begin, ...Object.values(conditions).flat()];
const final: readonly Step[] = [...ready, second, (order) => order.record(2)];
const outstanding: readonly Step[] = [create, (order) => order.print(), ...ready.slice(1)];

const CASES: readonly StoreCase[] = [
  {
    name: "markDurableDeleteRecorded during another one",
    prepare: started.slice(0, 3),
    call: (order) => order.mark(),
    meanwhile: [(order) => order.mark(), (order) => order.begin(2 * HORIZON_MS)],
  },
  {
    name: "beginSweep, the first, during the end of another first sweep",
    prepare: [...started, (order) => order.ticket("first")],
    call: (order) => order.ticket("first"),
    meanwhile: [(order) => order.record(1)],
  },
  {
    name: "beginSweep, the second, while the horizon moves",
    prepare: ready,
    call: second,
    meanwhile: [(order) => order.begin(9 * HORIZON_MS)],
  },
  {
    name: "beginSweep, the second, during the release of the last promotion",
    prepare: [create, (order) => order.promote(), ...ready.slice(1)],
    call: second,
    meanwhile: [(order) => order.release()],
  },
  {
    name: "recordSweep, clean, during leftovers on the same ticket",
    prepare: [...ready, second],
    call: (order) => order.record(2),
    meanwhile: [(order) => order.record(2, 4)],
  },
  {
    name: "recordSweep, clean, during leftovers on another ticket",
    prepare: [...ready, second, second],
    call: (order) => order.record(2),
    meanwhile: [(order) => order.record(3, 4)],
  },
  {
    name: "recordSweep, clean, while the horizon moves",
    prepare: [...ready, second],
    call: (order) => order.record(2),
    meanwhile: [(order) => order.begin(9 * HORIZON_MS)],
  },
  {
    name: "recordSweep, clean, during the last confirmation",
    prepare: [...outstanding, second],
    call: (order) => order.record(2),
    meanwhile: [(order) => order.confirm()],
  },
  {
    name: "recordSweep, clean, during the discovery of a copy",
    prepare: [...ready, second],
    call: (order) => order.record(2),
    meanwhile: [(order) => order.declare(["late"])],
  },
  {
    name: "recordSweep, with leftovers after FINAL, during the discovery of a copy",
    prepare: [...final, second],
    call: (order) => order.record(3, 4),
    meanwhile: [(order) => order.declare(["late"])],
  },
  {
    name: "declareExternalCopies after FINAL during a clean sweep",
    prepare: [...final, second],
    call: (order) => order.declare(["late", "later"]),
    meanwhile: [(order) => order.record(3)],
  },
  {
    name: "confirmExternalCopy during the last sweep",
    prepare: [...outstanding, second],
    call: (order) => order.confirm(),
    meanwhile: [(order) => order.record(2)],
  },
];

async function secondTicket(order: OrderCalls): Promise<number> {
  const decision = await order.ticket("second");
  if (!decision.ok) throw new Error(decision.reason);
  return decision.ticket.seq;
}
async function sweep(order: OrderCalls, leftovers = 0) {
  const begun = (await order.sweeps()).length;
  await secondTicket(order);
  return order.record(begun + 1, leftovers);
}
const status = async (order: OrderCalls) => (await order.receipt())?.status;

const RULES: readonly StoreCheck[] = [
  {
    name: "the first receipt is PROVISIONAL and states every copy that was allowed",
    async run(fixture) {
      const { order, other } = await preparedOrder(fixture, [create]);
      await order.print();
      await order.print("c2");
      await order.print("c3", "ai_vendor");
      await order.confirm();
      await order.confirm("c3");
      expect(await order.receipt()).toBeNull();
      await order.begin();
      const receipt = await other.receipt();
      expect(receipt).toEqual({
        receiptId: receipt?.receiptId,
        orderId: order.orderId,
        orderGeneration: 2,
        revision: 1,
        status: "PROVISIONAL",
        internalPrefixEmptyVerifiedAt: null,
        horizonSatisfied: false,
        externalCopies: { ...NO_COPIES, ai_vendor: "confirmed", print_vendor: "outstanding" },
        issuedAt: iso(fixture.clock.nowMs()),
      });
      expect(await other.revisions()).toEqual([receipt]);
    },
  },
  {
    name: "DELETE_ORDER counts as durable only when every log has it, and each log has it once",
    async run(fixture) {
      const { order: unknown } = newOrder(fixture);
      await unknown.log();
      const { order: active } = await preparedOrder(fixture, [create]);
      await fixture.store.recordDurableDeleteOrder(active.orderId, 1);
      await expect(active.mark()).rejects.toThrow();
      await atEveryPoint(async (point) => {
        const { order } = await preparedOrder(fixture, [create, begin]);
        await fixture.store.recordDurableDeleteOrder(order.orderId, 1);
        await expect(order.mark()).rejects.toThrow();
        const reached = await cutOff(fixture, () => order.log(), point);
        const isMarked = await order.mark().then(
          () => true,
          () => false,
        );
        expect(await order.order()).toMatchObject({ durableDeleteRecorded: isMarked });
        const logs = await order.logs();
        if (isMarked) expect(logs.every((generations) => generations.includes(2))).toBe(true);
        await order.log();
        await order.log();
        await order.mark();
        const complete = await order.logs();
        expect(complete.length).toBeGreaterThan(0);
        for (const generations of complete) expect(generations.sort()).toEqual([1, 2]);
        return reached;
      });
    },
  },
  {
    name: "a number never stands for the order whose id has the same digits, in any method",
    async run(fixture) {
      const digits = randomInt(2 ** 47, 2 ** 48 - 1);
      const tickets: number[] = [];
      const { order } = newOrder(fixture, String(digits), tickets);
      const { order: byNumber } = newOrder(fixture, digits as never, tickets);
      const { orderId, id, named, comparable, advance, look, logs, ...methods } = byNumber;
      const calls: Record<string, () => Promise<unknown>> = {
        ...methods,
        declare: () => byNumber.declare(["c2"]),
        ticket: () => byNumber.ticket("first"),
        record: () => byNumber.record(1),
      };
      for (const step of [create, (o: OrderCalls) => o.promote(), (o: OrderCalls) => o.print()]) await step(order);
      // Each of the calls would do something in one of the two states, if it found the order.
      for (const steps of [[], [...started.slice(1), (o: OrderCalls) => o.ticket("first")]]) {
        for (const step of steps) await step(order);
        const before = [await order.look(), await order.logs()];
        for (const [name, call] of Object.entries(calls)) {
          await expect(call(), name).rejects.toThrow();
        }
        expect([await order.look(), await order.logs()]).toEqual(before);
      }
    },
  },
  {
    name: "a second sweep begins only when every condition is met, and a refusal leaves nothing behind",
    async run(fixture) {
      const { order: active } = await preparedOrder(fixture, [create]);
      for (const kind of ["first", "second"] as const) await expect(active.ticket(kind)).rejects.toThrow();
      for (const missing of Object.keys(conditions)) {
        const met = Object.entries(conditions).flatMap(([name, steps]) => (name === missing ? [] : steps));
        const { order } = await preparedOrder(fixture, [create, begin, ...met]);
        const before = await order.look();
        expect(await order.ticket("second")).toEqual(refused(missing));
        expect(await order.look()).toEqual(before);
      }
      const { order } = await preparedOrder(fixture, [create, (o) => o.promote(), ...ready.slice(1)]);
      expect(await order.ticket("second")).toEqual(refused("promotions_in_flight"));
      await order.release();
      expect(await order.ticket("second")).toMatchObject({ ok: true, ticket: { kind: "second" } });
      expect(await order.ticket("first")).toEqual(refused("first_sweep_done"));
      await expect(order.ticket("third" as never)).rejects.toThrow();
    },
  },
  {
    name: "a first sweep is repeated until it is clean, and proves nothing for the customer",
    async run(fixture) {
      const { order } = await preparedOrder(fixture, started);
      await fixture.clock.advance(-1_000);
      const recordedAtMs = fixture.clock.nowMs();
      await order.ticket("first");
      expect(await order.record(1, 2)).toMatchObject({ ok: true });
      expect(await order.order()).not.toHaveProperty("firstSweepDoneAtMs");
      await order.ticket("first");
      await order.ticket("first");
      expect(await order.record(2)).toMatchObject({ ok: true, receipt: { revision: 1 } });
      await fixture.clock.advance(1);
      expect(await order.record(3)).toMatchObject({ ok: true });
      expect(await order.order()).toMatchObject({ deletionState: "DELETING", firstSweepDoneAtMs: recordedAtMs });
      expect(await order.revisions()).toHaveLength(1);
    },
  },
  {
    name: "a clean second sweep makes the order DELETED and the receipt FINAL, and later ones change neither",
    async run(fixture) {
      const { order, other } = await preparedOrder(fixture, [...ready, second]);
      const [first] = await order.revisions();
      const finalizedAt = iso(fixture.clock.nowMs());
      const result = await order.record(2);
      const receipt = await other.receipt();
      expect(result).toEqual({ ok: true, receipt });
      expect(receipt).toEqual({
        ...first,
        revision: 2,
        status: "FINAL",
        internalPrefixEmptyVerifiedAt: finalizedAt,
        horizonSatisfied: true,
        issuedAt: finalizedAt,
        finalizedAt,
      });
      const deleted = await other.order();
      expect(deleted).toMatchObject({ deletionState: "DELETED", orderGeneration: 2 });
      await fixture.clock.advance(1_000);
      expect(await sweep(order)).toEqual({ ok: true, receipt });
      expect(await other.order()).toEqual(deleted);
      expect(await other.revisions()).toEqual([first, receipt]);
      const sweeps = (await other.sweeps()).map(({ kind, result: { leftovers } = {} }) => [kind, leftovers]);
      expect(sweeps.sort()).toEqual([
        ["first", 0],
        ["second", 0],
        ["second", 0],
      ]);
    },
  },
  {
    name: "a ticket belongs to one order and counts once, and only with a real number of leftovers",
    async run(fixture) {
      const { order } = await preparedOrder(fixture, ready);
      const { order: stranger } = await preparedOrder(fixture, [create, begin]);
      const seq = await secondTicket(order);
      const before = await order.look();
      await expect(fixture.store.recordSweep({ orderId: stranger.orderId, seq, leftovers: 0 })).rejects.toThrow();
      await expect(fixture.store.recordSweep({ orderId: order.orderId, seq: 999_999, leftovers: 0 })).rejects.toThrow();
      for (const leftovers of [-1, 0.5, Number.NaN]) await expect(order.record(2, leftovers)).rejects.toThrow();
      expect(await order.look()).toEqual(before);
      await order.record(2, 3);
      const after = await order.look();
      for (const leftovers of [0, 3]) expect(await order.record(2, leftovers)).toEqual(refused("ticket_already_used"));
      expect(await order.look()).toEqual(after);
      expect(await status(order)).toBe("PROVISIONAL");
      await sweep(order);
      expect(await status(order)).toBe("FINAL");
      expect(await order.incidents()).toEqual([]);
    },
  },
  {
    name: "a clean result that is refused is recorded with the reason, and uses the ticket up",
    async run(fixture) {
      const { clock } = fixture;
      const spoilers: Record<string, Step> = {
        horizon_moved: (order) => order.begin(HORIZON_MS + 1),
        horizon_not_passed: () => clock.advance(-1),
        older_than_a_finding: async (order) => {
          await order.ticket("second");
          await order.record(3, 1);
        },
        clock_behind_receipt: async (order) => {
          await clock.advance(1_000);
          await order.declare(["late"]);
          await clock.advance(-1);
        },
      };
      for (const [reason, spoiler] of Object.entries(spoilers)) {
        const { order } = await preparedOrder(fixture, ready);
        const seq = await secondTicket(order);
        await spoiler(order);
        const before = await order.look();
        expect(await order.record(2)).toEqual(refused(reason));
        const after = await order.look();
        expect(after).toEqual({ ...before, sweeps: after["sweeps"] });
        const recorded = { leftovers: 0, recordedAtMs: clock.nowMs(), refusal: reason };
        expect((await order.sweeps()).find((known) => known.seq === seq)?.result).toEqual(recorded);
        await clock.advance(HORIZON_MS);
        expect(await order.record(2)).toEqual(refused("ticket_already_used"));
        expect(await order.order()).toMatchObject({ deletionState: "DELETING" });
        await sweep(order);
        expect(await order.order()).toMatchObject({ deletionState: "DELETED" });
      }
    },
  },
  {
    name: "leftovers count on any ticket, and outdate every sweep that had already begun",
    async run(fixture) {
      const { order: moved } = await preparedOrder(fixture, [...ready, second]);
      await moved.begin(9 * HORIZON_MS);
      expect(await moved.record(2, 1)).toMatchObject({ ok: true });

      const { order } = await preparedOrder(fixture, [...outstanding, second, second, second]);
      await order.record(2);
      expect((await order.receipt())?.internalPrefixEmptyVerifiedAt).not.toBeNull();
      const withdrawn = { internalPrefixEmptyVerifiedAt: null, horizonSatisfied: true };
      expect(await order.record(3, 1)).toMatchObject({ ok: true, receipt: withdrawn });
      expect(await order.record(4)).toEqual(refused("older_than_a_finding"));
      expect(await order.receipt()).toMatchObject(withdrawn);
    },
  },
  {
    name: "one outstanding copy keeps the receipt PROVISIONAL through any number of clean sweeps",
    async run(fixture) {
      const { order } = await preparedOrder(fixture, [...outstanding, (o) => o.declare(["c2"])]);
      const verifiedAt = iso(fixture.clock.nowMs());
      for (let count = 0; count < 3; count++) {
        await sweep(order);
        await fixture.clock.advance(1_000);
      }
      await order.confirm("c2");
      expect(await order.revisions()).toHaveLength(2);
      expect(await order.receipt()).toMatchObject({
        status: "PROVISIONAL",
        internalPrefixEmptyVerifiedAt: verifiedAt,
        horizonSatisfied: true,
        externalCopies: { print_vendor: "outstanding" },
      });
      expect(await order.order()).toMatchObject({ deletionState: "DELETED" });
    },
  },
  {
    name: "a confirmation alone never makes FINAL, but a clean result after it does, even of a sweep begun before",
    async run(fixture) {
      const { order } = await preparedOrder(fixture, [...outstanding, second, second]);
      await order.record(2);
      await order.confirm();
      expect(await order.receipt()).toMatchObject({
        status: "PROVISIONAL",
        externalCopies: { print_vendor: "confirmed" },
      });
      await order.record(3);
      expect(await status(order)).toBe("FINAL");
    },
  },
  {
    name: "a finding after FINAL adds an incident and a correction, and only a sweep begun later closes it",
    async run(fixture) {
      const findings: Array<[Step, { externalCopies: number; leftovers: number }]> = [
        [(order) => order.declare(["late"]), { externalCopies: 1, leftovers: 0 }],
        [(order) => order.record(4, 2), { externalCopies: 0, leftovers: 2 }],
      ];
      for (const [find, { externalCopies, leftovers }] of findings) {
        const { order, other } = await preparedOrder(fixture, [...final, second, second]);
        const old = await order.revisions();
        const deleted = await order.order();
        await fixture.clock.advance(1_000);
        const detectedAtMs = fixture.clock.nowMs();
        await find(order);
        const externalCopyIds = externalCopies ? [order.id("late")] : [];
        const incident = { contradictsRevision: 2, detectedAtMs, externalCopyIds, leftovers };
        expect(await other.incidents()).toEqual([incident]);
        const correction = { correctsRevision: 2, correctionOpenedAt: iso(detectedAtMs) };
        const opened = await other.receipt();
        expect(opened).toMatchObject({ revision: 3, status: "PROVISIONAL", ...correction });
        expect(opened).not.toHaveProperty("finalizedAt");
        if (externalCopies) await order.confirm("late");
        else await order.declare(["late"]).then(() => order.confirm("late"));
        const known = await order.look();
        await order.declare(["late"]);
        expect(await order.look()).toEqual(known);
        expect(await order.record(3)).toEqual(refused("older_than_a_finding"));
        await fixture.clock.advance(1_000);
        await sweep(order);
        const finalizedAt = iso(fixture.clock.nowMs());
        const closed = { status: "FINAL", ...correction, internalPrefixEmptyVerifiedAt: finalizedAt, finalizedAt };
        expect(await other.receipt()).toMatchObject(closed);
        const all = await other.revisions();
        expect(all.slice(0, 3)).toEqual([...old, opened]);
        expect(all.map(({ revision }) => revision)).toEqual(all.map((_, index) => index + 1));
        expect(new Set(all.map(({ receiptId }) => receiptId)).size).toBe(1);
        expect(await other.order()).toEqual(deleted);
        await order.declare(["last"]);
        expect(await other.receipt()).toMatchObject({ status: "PROVISIONAL", correctsRevision: all.length });
        const incidents = await other.incidents();
        expect(incidents).toHaveLength(externalCopies ? 2 : 3);
        const last = { contradictsRevision: all.length, externalCopyIds: [order.id("last")], leftovers: 0 };
        expect(incidents).toContainEqual(expect.objectContaining(last));
      }
    },
  },
  {
    name: "issue times never go back, and no correction is closed before it was opened, although the clock goes back",
    async run(fixture) {
      const { order } = await preparedOrder(fixture, final);
      const issuedAt = iso(fixture.clock.nowMs());
      await fixture.clock.advance(-1_000);
      await order.declare(["late"]);
      expect(await order.receipt()).toMatchObject({ revision: 3, issuedAt, correctionOpenedAt: issuedAt });
      expect(await order.incidents()).toMatchObject([{ detectedAtMs: Date.parse(issuedAt) - 1_000 }]);
      await fixture.clock.advance(HORIZON_MS);
      await order.confirm("late");
      await fixture.clock.advance(-1);
      expect(await sweep(order)).toEqual(refused("clock_behind_receipt"));
    },
  },
];

/** The durable log, the sweeps, the receipts and the incidents. */
export const SWEEP_CHECKS: readonly StoreCheck[] = [...RULES, ...CASES.flatMap(checksOf)];
