import { randomInt } from "node:crypto";
import { expect } from "vitest";
import type {
  DeletionIncident,
  DeletionReceiptRecord,
  ExternalCopiesState,
  ExternalCopyKind,
  SweepResultDecision,
} from "../../src/deletion/ports.js";
import {
  atEveryPoint,
  checksOf,
  cutOff,
  HORIZON_MS,
  LIMITS,
  newOrder,
  newOrderId,
  preparedOrder,
  type DeletionStoreFixture,
  type OrderCalls,
  type Step,
  type StoreCase,
  type StoreCheck,
} from "./store-kit.js";

const NO_COPIES: ExternalCopiesState = {
  ai_vendor: "not_applicable",
  downloaded_print_composite: "not_applicable",
  print_vendor: "not_applicable",
};
const refused = (reason: string) => ({ ok: false, reason });
const byText = (x: unknown, y: unknown) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1);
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

/** Begins a second sweep and gives the number under which `record` knows it. */
async function newTicket(order: OrderCalls): Promise<number> {
  await secondTicket(order);
  return (await order.sweeps()).length;
}

/** A clean result on this ticket, the only open one, is refused and recorded with the reason, and changes nothing else. */
async function refusedAndRecorded({ clock }: DeletionStoreFixture, order: OrderCalls, ticket: number, reason: string) {
  const bySeq = async () => (await order.sweeps()).sort((x, y) => x.seq - y.seq);
  const before = await order.look();
  const sweeps = await bySeq();
  expect(sweeps.filter((sweep) => !sweep.result)).toHaveLength(1);
  expect(await order.record(ticket)).toEqual(refused(reason));
  const after = await order.look();
  expect(after).toEqual({ ...before, sweeps: after["sweeps"] });
  const result = { leftovers: 0, recordedAtMs: clock.nowMs(), refusal: reason };
  expect(await bySeq()).toEqual(sweeps.map((sweep) => (sweep.result ? sweep : { ...sweep, result })));
}

/** The result was accepted, and the receipt in the answer is the stored one. */
async function accepted(order: OrderCalls, pending: Promise<SweepResultDecision>): Promise<void> {
  expect(await pending).toEqual({ ok: true, receipt: await order.receipt() });
}

/** Knows every revision and every incident, and compares all of them after each step. */
async function historyOf({ clock }: DeletionStoreFixture, order: OrderCalls) {
  const revisions = await order.revisions();
  const incidents = await order.incidents();
  expect(revisions.map(({ revision }) => revision)).toEqual(revisions.map((_, index) => index + 1));
  const now = () => iso(clock.nowMs());
  const current = () => revisions.at(-1)!;
  /** The last step added one revision, in which only `facts` are new, or none. It added this incident or none. */
  const grewBy = async (facts: Partial<DeletionReceiptRecord> | null, incident?: DeletionIncident) => {
    if (facts) revisions.push({ ...current(), revision: current().revision + 1, issuedAt: now(), ...facts });
    if (incident) incidents.push(incident);
    expect(await order.revisions()).toEqual(revisions);
    expect(await order.receipt()).toEqual(current());
    expect(order.comparable(await order.incidents())).toEqual(order.comparable(incidents));
  };
  return {
    current,
    grewBy,
    becameFinal: () =>
      grewBy({ status: "FINAL", internalPrefixEmptyVerifiedAt: now(), horizonSatisfied: true, finalizedAt: now() }),
  };
}

/** Every method once. Whatever the order id is, the rest of each request is well formed. */
function everyMethodOf(order: OrderCalls): Record<string, () => Promise<unknown>> {
  const { orderId, id, named, comparable, advance, look, logs, ...methods } = order;
  return {
    ...methods,
    declare: () => order.declare(["c2"]),
    ticket: () => order.ticket("first"),
    record: () => order.record(1),
  };
}

/**
 * Each of the calls would do something in one of the two states, if it found the order `realId`. The error alone does
 * not show that the id was checked first, so the store may not have looked for anything either.
 */
async function throwsInEveryMethod(fixture: DeletionStoreFixture, realId: string, wrongIds: readonly string[]) {
  const tickets: number[] = [];
  const { order } = newOrder(fixture, realId, tickets);
  for (const step of [create, (o: OrderCalls) => o.promote(), (o: OrderCalls) => o.print()]) await step(order);
  for (const steps of [[], [...started.slice(1), (o: OrderCalls) => o.ticket("first")]]) {
    for (const step of steps) await step(order);
    const before = [await order.look(), await order.logs()];
    for (const wrongId of wrongIds) {
      const { order: wrong } = newOrder(fixture, wrongId, tickets.length > 0 ? tickets : [1], realId);
      for (const [name, call] of Object.entries(everyMethodOf(wrong))) {
        const lookups = fixture.lookups();
        await expect(call(), `${name} for ${JSON.stringify(wrongId)}`).rejects.toThrow();
        expect(fixture.lookups() - lookups, `lookups of ${name} for ${JSON.stringify(wrongId)}`).toBe(0);
      }
    }
    expect([await order.look(), await order.logs()]).toEqual(before);
  }
  // This order is created and swept on the way, so `record` names a ticket of its own. A store may refuse a number that
  // cannot belong to the order without looking for it.
  const { order: unknown } = newOrder(fixture);
  for (const [name, call] of Object.entries(everyMethodOf(unknown))) {
    const lookups = fixture.lookups();
    await call().catch(() => undefined);
    const isCounted = fixture.lookups() > lookups;
    if (!isCounted) throw new Error(`Harness: ${name} looked for an order, and that was not counted`);
  }
}

type Name = "c1" | "c2";
const tick: Step = (order) => order.advance(1);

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
      const history = await historyOf(fixture, other);
      await fixture.clock.advance(1_000);
      await order.declare(["c4"], "downloaded_print_composite");
      await history.grewBy({
        externalCopies: { ...history.current().externalCopies, downloaded_print_composite: "outstanding" },
      });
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
      const cuts = { beforeTheLogs: 0, betweenTheLogs: 0, afterTheLogs: 0 };
      let logCount = 0;
      await atEveryPoint(async (point) => {
        const { order } = await preparedOrder(fixture, [create, begin]);
        await fixture.store.recordDurableDeleteOrder(order.orderId, 1);
        await expect(order.mark()).rejects.toThrow();
        const reached = await cutOff(fixture, () => order.log(), point);
        // The fixture may read the logs in another order each time.
        const logs = async () => (await order.logs()).map((generations) => [...generations].sort()).sort(byText);
        const before = await logs();
        const written = before.map((generations) => generations.includes(2));
        logCount = written.length;
        if (reached && !written.includes(true)) cuts.beforeTheLogs++;
        if (reached && written.includes(true) && written.includes(false)) cuts.betweenTheLogs++;
        if (reached && !written.includes(false)) cuts.afterTheLogs++;
        const isMarked = await order.mark().then(
          () => true,
          () => false,
        );
        expect(await order.order()).toMatchObject({ durableDeleteRecorded: isMarked });
        // As the logs were before the mark: it may not add what is missing, which would hide that it was missing.
        if (isMarked) expect(written).not.toContain(false);
        expect(await logs()).toEqual(before);
        await order.log();
        await order.log();
        await order.mark();
        const complete = await logs();
        expect(complete.length).toBeGreaterThan(0);
        for (const generations of complete) expect(generations).toEqual([1, 2]);
        return reached;
      });
      if (!cuts.beforeTheLogs || !cuts.afterTheLogs || (logCount > 1 && !cuts.betweenTheLogs)) {
        const rule = "DELETE_ORDER has to be cut before the first log has it, between two logs and after all have it";
        throw new Error(`Harness: ${rule}: ${JSON.stringify(cuts)}`);
      }
    },
  },
  {
    name: "a number never stands for the order whose id has the same digits, in any method",
    async run(fixture) {
      const digits = randomInt(2 ** 47, 2 ** 48 - 1);
      await throwsInEveryMethod(fixture, String(digits), [digits as never]);
    },
  },
  {
    name: "an order id that is empty, too long or has a slash, a dot or a colon throws in every method",
    async run(fixture) {
      const longest = newOrderId().padEnd(64, "k");
      await throwsInEveryMethod(fixture, longest, ["", `${longest}k`, "a/b", "a.b", "a:b"]);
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
    name: "a second sweep waits until the exact horizon, even after an extension",
    async run(fixture) {
      const { order, other } = await preparedOrder(fixture, ready.slice(0, -1));
      const start = fixture.clock.nowMs();
      const tooSoon = async () => {
        const before = await other.look();
        expect(await order.ticket("second")).toEqual(refused("horizon_not_passed"));
        expect(await other.look()).toEqual(before);
      };
      await order.advance(1);
      await tooSoon();
      await order.advance(HORIZON_MS - 2);
      await tooSoon();
      await order.advance(1);
      expect(await order.ticket("second")).toMatchObject({
        ok: true,
        ticket: { kind: "second", horizonExpiresAtMs: start + HORIZON_MS },
      });
      const horizonExpiresAtMs = start + HORIZON_MS + 1;
      expect(await order.begin(HORIZON_MS + 1)).toMatchObject({ horizonExpiresAtMs });
      await tooSoon();
      await order.advance(1);
      expect(await order.ticket("second")).toMatchObject({ ok: true, ticket: { kind: "second", horizonExpiresAtMs } });
    },
  },
  {
    name: "a second sweep waits for the last grant to settle, even with a shorter requested horizon",
    async run(fixture) {
      for (const several of [false, true]) {
        const { order, other } = await preparedOrder(fixture, [create]);
        expect(await order.grant()).toMatchObject({ ok: true });
        if (several) {
          // The longer transfer settles last, even though another grant allows a longer job.
          const transfer = { ...LIMITS, maxUploadTransferSeconds: LIMITS.maxUploadTransferSeconds + 60 };
          const job = { ...LIMITS, maxJobRuntimeSeconds: LIMITS.maxJobRuntimeSeconds + 30 };
          expect(await order.grant(transfer)).toMatchObject({ ok: true });
          expect(await order.grant(job)).toMatchObject({ ok: true });
        }
        const wait = HORIZON_MS + (several ? 60_000 : 0);
        const horizonExpiresAtMs = fixture.clock.nowMs() + wait;
        expect(await order.begin(3_000)).toMatchObject({ horizonExpiresAtMs });
        await order.log();
        await order.mark();
        await order.ticket("first");
        await accepted(order, order.record(1));
        await order.close();
        await order.advance(wait - 1);
        const before = await other.look();
        expect(await order.ticket("second")).toEqual(refused("horizon_not_passed"));
        expect(await other.look()).toEqual(before);
        await order.advance(1);
        expect(await order.ticket("second")).toMatchObject({ ok: true, ticket: { kind: "second", horizonExpiresAtMs } });
      }
    },
  },
  {
    name: "releasing one promotion twice leaves the other in flight and blocks FINAL",
    async run(fixture) {
      const { order, other } = await preparedOrder(fixture, [create]);
      expect(await order.promote()).toEqual({ ok: true });
      const first = await other.promotions();
      expect(await order.promote("p2", "b.png")).toEqual({ ok: true });
      for (const step of ready.slice(1)) await step(order);
      expect(await other.order()).toMatchObject({ inFlightPromotions: 2 });
      await order.release("p2");
      await other.release("p2");
      expect(await order.promotions()).toEqual(first);
      expect(await order.order()).toMatchObject({ inFlightPromotions: 1 });
      expect(await order.ticket("second")).toEqual(refused("promotions_in_flight"));
      expect(await other.revisions()).toMatchObject([{ status: "PROVISIONAL" }]);
      await order.release();
      await accepted(order, sweep(order));
      expect(await status(other)).toBe("FINAL");
    },
  },
  {
    name: "a repeated or unknown release cannot let a second sweep past an active promotion",
    async run(fixture) {
      const cases = [
        { release: "repeat", state: "ACTIVE" },
        { release: "unknown", state: "ACTIVE" },
        { release: "unknown", state: "DELETING" },
      ];
      for (const { release, state } of cases) {
        const { order, other } = await preparedOrder(fixture, [create]);
        expect(await order.promote()).toEqual({ ok: true });
        const first = await other.promotions();
        if (release === "repeat") {
          expect(await order.promote("p2", "b.png")).toEqual({ ok: true });
          await order.release("p2");
        }
        if (state === "ACTIVE") await other.release("p2");
        for (const step of ready.slice(1)) await step(order);
        if (state === "DELETING") await other.release("p2");
        expect(await order.promotions(), release).toEqual(first);
        expect(await order.order(), release).toMatchObject({ inFlightPromotions: 1 });
        expect(await order.ticket("second"), release).toEqual(refused("promotions_in_flight"));
        expect(await status(other)).toBe("PROVISIONAL");
        await order.release();
        await accepted(order, sweep(order));
        expect(await status(other)).toBe("FINAL");
      }
    },
  },
  {
    name: "first sweep leftovers outdate open sweeps and reopen FINAL",
    async run(fixture) {
      for (const state of ["deleting", "final", "outstanding", "correction"]) {
        const { order, other } = await preparedOrder(fixture, started);
        // Leave two first sweeps running when a third finishes clean.
        for (let i = 0; i < 3; i++) expect(await order.ticket("first")).toMatchObject({ ok: true });
        await accepted(order, order.record(1));
        await order.close(state === "outstanding" ? ["c1"] : []);
        await order.advance(HORIZON_MS);
        if (state !== "deleting") {
          await accepted(order, sweep(order));
          expect(await other.order()).toMatchObject({ deletionState: "DELETED" });
          expect(await other.receipt()).toMatchObject({
            status: state === "outstanding" ? "PROVISIONAL" : "FINAL",
            internalPrefixEmptyVerifiedAt: iso(fixture.clock.nowMs()),
          });
        }
        const revision = (await other.receipt())!.revision;
        const incidents: DeletionIncident[] = [];
        if (state === "correction") {
          await order.declare(["late"]);
          incidents.push({
            contradictsRevision: revision,
            detectedAtMs: fixture.clock.nowMs(),
            externalCopyIds: [order.id("late")],
            leftovers: 0,
          });
          await order.confirm("late");
          expect(await other.receipt()).toMatchObject({ status: "PROVISIONAL", correctsRevision: revision });
        }
        expect(await status(other)).toBe(state === "final" ? "FINAL" : "PROVISIONAL");
        // In a correction this ticket began after the earlier finding. Only the new leftovers can outdate it.
        const open = await newTicket(order);
        await order.advance(1);
        await accepted(order, order.record(2, 3));
        expect(await other.receipt()).toMatchObject({ status: "PROVISIONAL", internalPrefixEmptyVerifiedAt: null });
        if (state === "final" || state === "correction") {
          incidents.push({
            contradictsRevision: revision,
            detectedAtMs: fixture.clock.nowMs(),
            externalCopyIds: [],
            leftovers: 3,
          });
        }
        expect((await other.incidents()).sort((a, b) => a.detectedAtMs - b.detectedAtMs)).toEqual(incidents);
        if (state === "outstanding") await order.confirm();
        expect(await order.record(open)).toEqual(refused("older_than_a_finding"));
        expect(await order.record(3)).toEqual(refused("older_than_a_finding"));
        expect(await status(other)).toBe("PROVISIONAL");
        await accepted(order, sweep(order));
        expect(await status(other)).toBe("FINAL");
      }
    },
  },
  {
    name: "a clean second sweep waits for the clock to catch up to an ACTIVE confirmation",
    async run(fixture) {
      for (const elapsed of [0, 1]) {
        const { order, other } = await preparedOrder(fixture, [create, (o) => o.print()]);
        // Register the copy either at the deletion start or one millisecond earlier.
        await order.advance(elapsed + HORIZON_MS + 1);
        const confirmed = fixture.clock.nowMs();
        expect(await order.confirm()).toMatchObject({ confirmation: { recordedAtMs: confirmed } });
        await order.advance(-HORIZON_MS - 1);
        for (const step of ready.slice(1)) await step(order);
        await refusedAndRecorded(fixture, order, await newTicket(order), "clock_behind_receipt");
        expect(await status(other)).toBe("PROVISIONAL");
        await order.advance(1);
        await accepted(order, sweep(order));
        expect(await other.receipt()).toMatchObject({ status: "FINAL", finalizedAt: iso(confirmed) });
      }
    },
  },
  {
    name: "a clean first sweep cannot survive a finding or a moved horizon",
    async run(fixture) {
      for (const reason of ["older_than_a_finding", "horizon_moved"]) {
        const { order } = await preparedOrder(fixture, started);
        await order.ticket("first");
        if (reason === "horizon_moved") {
          await order.begin(HORIZON_MS + 1);
        } else {
          await order.ticket("first");
          await accepted(order, order.record(2, 1));
        }
        await refusedAndRecorded(fixture, order, 1, reason);
        expect(await order.record(1)).toEqual(refused("ticket_already_used"));
        expect(await order.order()).not.toHaveProperty("firstSweepDoneAtMs");
        expect(await order.ticket("first")).toMatchObject({ ok: true });
      }
    },
  },
  {
    name: "an incident names a new copy only once per batch after FINAL",
    async run(fixture) {
      for (const method of ["declare", "close"] as const) {
        for (const batch of [["late", "late"], ["a", "b", "a"]]) {
          const { order, other } = await preparedOrder(fixture, final);
          const contradictsRevision = (await other.receipt())!.revision;
          await order[method](batch);
          const externalCopyIds = [...new Set(batch)].map(order.id).sort();
          const expected = { contradictsRevision, detectedAtMs: fixture.clock.nowMs(), externalCopyIds, leftovers: 0 };
          const incidents = await other.incidents();
          for (const incident of incidents) incident.externalCopyIds.sort();
          expect(incidents).toEqual([expected]);
          expect((await other.copies()).copies.map(({ copyId }) => copyId).sort()).toEqual(externalCopyIds);
          expect(await status(other)).toBe("PROVISIONAL");
        }
      }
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
      const known = (await order.sweeps()).map((ticket) => ticket.seq);
      let unknown = 1;
      while (known.includes(unknown)) unknown++;
      await expect(fixture.store.recordSweep({ orderId: stranger.orderId, seq, leftovers: 0 })).rejects.toThrow();
      await expect(fixture.store.recordSweep({ orderId: order.orderId, seq: unknown, leftovers: 0 })).rejects.toThrow();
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
        const ticket = await newTicket(order);
        await spoiler(order);
        await refusedAndRecorded(fixture, order, ticket, reason);
        await clock.advance(HORIZON_MS);
        expect(await order.record(ticket)).toEqual(refused("ticket_already_used"));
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

      const { order, other } = await preparedOrder(fixture, [...outstanding, second, second, second]);
      const history = await historyOf(fixture, other);
      await accepted(order, order.record(2));
      await history.grewBy({ internalPrefixEmptyVerifiedAt: iso(fixture.clock.nowMs()), horizonSatisfied: true });
      await fixture.clock.advance(1_000);
      await accepted(order, order.record(3, 1));
      await history.grewBy({ internalPrefixEmptyVerifiedAt: null });
      expect(await order.record(4)).toEqual(refused("older_than_a_finding"));
      await history.grewBy(null);
      // Nothing was verified any more when this finding came, and it outdates all the same.
      const between = await newTicket(order);
      await accepted(order, order.record(await newTicket(order), 1));
      expect(await order.record(between)).toEqual(refused("older_than_a_finding"));
      await history.grewBy(null);
    },
  },
  {
    name: "one outstanding copy keeps the receipt PROVISIONAL through any number of clean sweeps",
    async run(fixture) {
      const { clock } = fixture;
      const [print, ai, download] = ["print_vendor", "ai_vendor", "downloaded_print_composite"] as const;
      const kindPairs = [[print, print], [print, ai], [ai, print], [print, download], [download, print]] as const;
      // How c1 and then c2 become known. Between two times the clock moves on, so that a store can tell them apart.
      const ways: Record<string, (kinds: Record<Name, ExternalCopyKind>) => readonly Step[]> = {
        "both declared at one time": ({ c1, c2 }) => [begin, (o) => o.declare(["c1"], c1), (o) => o.declare(["c2"], c2)],
        "both declared": ({ c1, c2 }) => [begin, tick, (o) => o.declare(["c1"], c1), tick, (o) => o.declare(["c2"], c2)],
        "one allowed before the deletion": ({ c1, c2 }) => [
          (o) => o.print("c1", c1),
          tick,
          begin,
          tick,
          (o) => o.declare(["c2"], c2),
        ],
        // The copy is as old as the deletion itself, to the millisecond.
        "one allowed at the time of the deletion": ({ c1, c2 }) => [
          (o) => o.print("c1", c1),
          begin,
          tick,
          (o) => o.declare(["c2"], c2),
        ],
        "both allowed before the deletion": ({ c1, c2 }) => [
          (o) => o.print("c1", c1),
          tick,
          (o) => o.print("c2", c2),
          tick,
          begin,
        ],
      };
      const runs = Object.values(ways).flatMap((way) =>
        kindPairs.flatMap(([c1, c2]) => {
          const kinds = { c1, c2 };
          return [
            { way, kinds, earlier: "c1", last: "c2" } as const,
            { way, kinds, earlier: "c2", last: "c1" } as const,
          ];
        }),
      );
      for (const { way, kinds, earlier, last } of runs) {
        const { order, other } = await preparedOrder(fixture, [create, ...way(kinds)]);
        for (const step of ready.slice(2)) await step(order);
        const history = await historyOf(fixture, other);
        await accepted(order, sweep(order));
        await history.grewBy({ internalPrefixEmptyVerifiedAt: iso(clock.nowMs()), horizonSatisfied: true });
        await clock.advance(1_000);
        await accepted(order, sweep(order));
        await history.grewBy(null);
        await clock.advance(1_000);
        await order.confirm(earlier);
        const isKindDone = kinds[earlier] !== kinds[last];
        const confirmed = (name: Name) => ({
          externalCopies: { ...history.current().externalCopies, [kinds[name]]: "confirmed" },
        });
        await history.grewBy(isKindDone ? confirmed(earlier) : null);
        await clock.advance(1_000);
        await accepted(order, sweep(order));
        await history.grewBy(null);
        expect(history.current().status).toBe("PROVISIONAL");
        expect(await other.order()).toMatchObject({ deletionState: "DELETED" });
        await order.confirm(last);
        await history.grewBy(confirmed(last));
        await accepted(order, sweep(order));
        await history.becameFinal();
      }
    },
  },
  {
    name: "a confirmation alone never makes FINAL, but a clean result after it does, even of a sweep begun before",
    async run(fixture) {
      const { clock } = fixture;
      const { order, other } = await preparedOrder(fixture, [...outstanding, second, second]);
      const history = await historyOf(fixture, other);
      await clock.advance(1_000);
      await accepted(order, order.record(2));
      await history.grewBy({ internalPrefixEmptyVerifiedAt: iso(clock.nowMs()), horizonSatisfied: true });
      await clock.advance(1_000);
      await order.confirm();
      await history.grewBy({ externalCopies: { ...history.current().externalCopies, print_vendor: "confirmed" } });
      expect(history.current().status).toBe("PROVISIONAL");
      await clock.advance(1_000);
      await accepted(order, order.record(3));
      await history.becameFinal();
    },
  },
  {
    name: "a finding after FINAL adds an incident and a correction, and only a sweep begun later closes it",
    async run(fixture) {
      const { clock } = fixture;
      const ways = ["declare", "close", "leftovers"] as const;
      // Each way comes first once, and each finding also meets a correction that is already open.
      for (const start of ways.keys()) {
        const { order, other } = await preparedOrder(fixture, final);
        const history = await historyOf(fixture, other);
        const deleted = await other.order();
        const names: string[] = [];
        for (const round of [0, 1]) {
          const begun = (await order.sweeps()).length;
          for (let count = 0; count < 5; count++) await secondTicket(order);
          const contradictsRevision = history.current().revision;
          const openedAt = iso(clock.nowMs() + 1_000);
          let opens: Partial<DeletionReceiptRecord> = {
            status: "PROVISIONAL",
            correctsRevision: contradictsRevision,
            correctionOpenedAt: openedAt,
            finalizedAt: undefined as never,
          };
          let isOutstanding = false;
          let between: number | undefined;
          for (const offset of ways.keys()) {
            const way = ways[(start + round + offset) % ways.length]!;
            await clock.advance(1_000);
            const found = { contradictsRevision, detectedAtMs: clock.nowMs() };
            if (way === "leftovers") {
              await accepted(order, order.record(begun + 5, 2));
              const incident = { ...found, externalCopyIds: [], leftovers: 2 };
              await history.grewBy({ ...opens, internalPrefixEmptyVerifiedAt: null }, incident);
            } else {
              const late = [`${way}-${round}-a`, `${way}-${round}-b`];
              // The ones that are already known are no finding.
              names.push(...late);
              await order[way](names);
              const externalCopies = { ...history.current().externalCopies, print_vendor: "outstanding" as const };
              const incident = { ...found, externalCopyIds: late.map(order.id), leftovers: 0 };
              await history.grewBy(isOutstanding ? null : { ...opens, externalCopies }, incident);
              isOutstanding = true;
            }
            opens = {};
            // It began after the finding before this one, and is outdated all the same.
            if (between) expect(await order.record(between)).toEqual(refused("older_than_a_finding"));
            between = await newTicket(order);
            expect(await order.record(begun + 1 + offset)).toEqual(refused("older_than_a_finding"));
            await history.grewBy(null);
          }
          await clock.advance(1_000);
          await accepted(order, sweep(order));
          await history.grewBy({ internalPrefixEmptyVerifiedAt: iso(clock.nowMs()) });
          for (const name of names) await order.confirm(name);
          await history.grewBy({ externalCopies: { ...history.current().externalCopies, print_vendor: "confirmed" } });
          for (const way of ["declare", "close"] as const) await order[way](names);
          expect(await order.record(begun + 4)).toEqual(refused("older_than_a_finding"));
          await history.grewBy(null);
          await clock.advance(1_000);
          await accepted(order, sweep(order));
          await history.becameFinal();
          expect(await other.order()).toEqual(deleted);
        }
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
  {
    name: "no receipt is FINAL from a time before a confirmation, also when no revision tells of that confirmation",
    async run(fixture) {
      const { clock } = fixture;
      // The copies in the order in which they are registered, and the one of them whose confirmation has the latest time.
      // It is never the last to be confirmed, because that adds a revision with the same time.
      const all = ["c1", "c2", "c3"];
      const runs = [all.slice(0, 2), all].flatMap((names) =>
        names.flatMap((latest) => {
          const others = names.filter((name) => name !== latest);
          return others.map((_, index) => ({ names, latest, before: others.slice(0, index), after: others.slice(index) }));
        }),
      );
      for (const { names, latest, before, after } of runs) {
        const copies: Step = (order) => order.declare(names);
        const { order, other } = await preparedOrder(fixture, [create, copies, ...ready.slice(1)]);
        const history = await historyOf(fixture, other);
        for (const name of before) await order.confirm(name);
        await clock.advance(1_000);
        await order.confirm(latest);
        await history.grewBy(null);
        // Another copy is still outstanding, so this sweep could not lead to FINAL. It is refused all the same.
        await clock.advance(-1);
        const whileOutstanding = await newTicket(order);
        await refusedAndRecorded(fixture, order, whileOutstanding, "clock_behind_receipt");
        await clock.advance(-499);
        for (const name of after) await order.confirm(name);
        await history.grewBy({ externalCopies: { ...NO_COPIES, print_vendor: "confirmed" } });
        await clock.advance(499);
        const afterTheLast = await newTicket(order);
        await refusedAndRecorded(fixture, order, afterTheLast, "clock_behind_receipt");
        await clock.advance(1);
        for (const ticket of [whileOutstanding, afterTheLast]) {
          expect(await order.record(ticket)).toEqual(refused("ticket_already_used"));
        }
        await history.grewBy(null);
        await accepted(order, sweep(order));
        await history.becameFinal();
      }
    },
  },
];

/** The durable log, the sweeps, the receipts and the incidents. */
export const SWEEP_CHECKS: readonly StoreCheck[] = [...RULES, ...CASES.flatMap(checksOf)];
