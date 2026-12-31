import { expect } from "vitest";
import { finalPrefixFor } from "../../src/deletion/keys.js";
import { EXTERNAL_COPY_KINDS } from "../../src/deletion/ports.js";
import {
  atEveryPoint,
  checksOf,
  HORIZON_MS,
  newOrder,
  overlapped,
  preparedOrder,
  type OrderCalls,
  type Step,
  type StoreCase,
  type StoreCheck,
  WHOLE_DELETION,
} from "./store-kit.js";

const ok = { ok: true };
const refused = (reason: string) => ({ ok: false, reason });

const create: Step = (order) => order.create();
const begin: Step = (order) => order.begin();
const print: Step = (order) => order.print();

const CASES: readonly StoreCase[] = [
  {
    name: "registerPromotion during a whole deletion",
    prepare: [create],
    call: (order) => order.promote(),
    meanwhile: WHOLE_DELETION,
  },
  {
    name: "registerPromotion during its own release",
    prepare: [create],
    call: (order) => order.promote(),
    meanwhile: [(order) => order.release()],
  },
  {
    name: "registerPromotion during another one with the same id",
    prepare: [create],
    call: (order) => order.promote(),
    meanwhile: [(order) => order.promote("p1", "b.png")],
  },
  {
    name: "releasePromotion during a repeated registration",
    prepare: [create, (order) => order.promote()],
    call: (order) => order.release(),
    meanwhile: [(order) => order.promote()],
  },
  { name: "authorizeExternalCopy during a whole deletion", prepare: [create], call: print, meanwhile: WHOLE_DELETION },
  {
    name: "authorizeExternalCopy during another one with the same id",
    prepare: [create],
    call: print,
    meanwhile: [(order) => order.print("c1", "ai_vendor")],
  },
  {
    name: "declareExternalCopies during a declaration of the same ids",
    prepare: [create, begin],
    call: (order) => order.declare(["c1", "c2"]),
    meanwhile: [(order) => order.declare(["c2", "c3"], "ai_vendor"), (order) => order.declare(["c2", "c1"])],
  },
  {
    name: "closeExternalCopies during another one",
    prepare: [create, begin],
    call: (order) => order.close(["c1", "c2"]),
    meanwhile: [(order) => order.close(["c3"]), (order) => order.advance(5)],
  },
  {
    name: "confirmExternalCopy during another confirmation",
    prepare: [create, print, begin],
    call: (order) => order.confirm(),
    meanwhile: [(order) => order.confirm("c1", "proof-2")],
  },
];

/**
 * What an order that is being deleted, or is deleted, answers to the three calls that need an ACTIVE one. With the old
 * generation both refusals are true, and `ports.ts` does not say which one comes first.
 */
async function expectAllRefused(order: OrderCalls, reason: string): Promise<void> {
  const before = await order.look();
  expect(await order.promote("late", "late.png", 2)).toEqual(refused(reason));
  expect(await order.print("late", "ai_vendor", 2)).toEqual(refused(reason));
  const either = [refused(reason), refused("stale_generation")];
  expect(either).toContainEqual(await order.promote("late", "late.png", 1));
  expect(either).toContainEqual(await order.print("late", "ai_vendor", 1));
  expect(await order.grant()).toEqual(refused(reason));
  expect(await order.look()).toEqual(before);
}

const RULES: readonly StoreCheck[] = [
  {
    name: "nothing is allowed any more once the deletion has started, nor after it",
    async run(fixture) {
      const { order } = await preparedOrder(fixture, [create]);
      const [start, ...rest] = WHOLE_DELETION;
      await start!(order);
      await expectAllRefused(order, "order_state_DELETING");
      for (const step of rest) await step(order);
      await expectAllRefused(order, "order_state_DELETED");
      const deleted = await order.order();
      expect(await order.begin(9 * HORIZON_MS)).toEqual(deleted);
    },
  },
  {
    name: "a promotion and an external copy need exactly the current generation",
    async run(fixture) {
      const { order } = await preparedOrder(fixture, [create]);
      const before = await order.look();
      for (const generation of [0, 2, null, "1"] as number[]) {
        expect(await order.promote("p1", "a.png", generation)).toEqual(refused("stale_generation"));
        expect(await order.print("c1", "ai_vendor", generation)).toEqual(refused("stale_generation"));
      }
      expect(await order.look()).toEqual(before);
    },
  },
  {
    name: "a promotion is registered once, and its id is used up by the release, also by an early one",
    async run(fixture) {
      const { order, other } = await preparedOrder(fixture, [create]);
      expect(await order.promote()).toEqual(ok);
      const registered = {
        promotionId: order.id("p1"),
        finalKey: `orders/${order.orderId}/a.png`,
        registeredAtMs: fixture.clock.nowMs(),
      };
      await fixture.clock.advance(1);
      expect(await order.promote()).toEqual(ok);
      expect(await order.promote("p1", "b.png")).toEqual(refused("id_already_used"));
      expect(await other.promotions()).toEqual([registered]);
      expect(await order.promote("p2", "a.png")).toEqual(ok);
      expect(await other.order()).toMatchObject({ inFlightPromotions: 2 });
      await expect(order.promote("p3", "../b.png")).rejects.toThrow();
      await expect(order.promote("not an id")).rejects.toThrow();
      await expect(order.release("not an id")).rejects.toThrow();
      const strangersKey = finalPrefixFor(newOrder(fixture).order.orderId) + "a.png";
      const request = { orderId: order.orderId, generation: 1, promotionId: order.id("p3"), finalKey: strangersKey };
      await expect(fixture.store.registerPromotion(request)).rejects.toThrow();

      await order.release("p2");
      await order.release("p3");
      expect(await order.promote("p2")).toEqual(refused("id_already_used"));
      expect(await order.promote("p3")).toEqual(refused("id_already_used"));
      await order.begin();
      expect(await order.order()).toMatchObject({ inFlightPromotions: 1 });
      await order.release();
      expect(await other.promotions()).toEqual([]);
      const released = { deletionState: "DELETING", orderGeneration: 2, inFlightPromotions: 0 };
      expect(await other.order()).toMatchObject(released);
    },
  },
  {
    name: "a promotion id belongs to one order, so its release leaves the same id of another order alone",
    async run(fixture) {
      const { order: a } = await preparedOrder(fixture, [create]);
      const { order: b } = await preparedOrder(fixture, [create]);
      const promotionId = a.id("shared");
      const register = ({ orderId }: OrderCalls) =>
        fixture.store.registerPromotion({
          orderId,
          generation: 1,
          promotionId,
          finalKey: `${finalPrefixFor(orderId)}a.png`,
        });
      expect(await register(a)).toEqual(ok);
      expect(await register(b)).toEqual(ok);
      const before = await b.look();
      await fixture.store.releasePromotion(a.orderId, promotionId);
      expect(await a.promotions()).toEqual([]);
      expect(await b.look()).toEqual(before);
      expect(await register(a)).toEqual(refused("id_already_used"));
      expect(await register(b)).toEqual(ok);
    },
  },
  {
    name: "an external copy keeps its first time and its first confirmation, and then its id is used up",
    async run(fixture) {
      const { order, other } = await preparedOrder(fixture, [create]);
      const registeredAtMs = fixture.clock.nowMs();
      expect(await order.print()).toEqual(ok);
      await fixture.clock.advance(1);
      expect(await order.print()).toEqual(ok);
      expect(await order.print("c1", "ai_vendor")).toEqual(refused("id_already_used"));
      expect(await order.print("c2")).toEqual(ok);
      const confirmed = {
        copyId: order.id("c1"),
        kind: "print_vendor",
        registeredAtMs,
        confirmation: { confirmedBy: "vendor-1", evidenceRef: "proof-1", recordedAtMs: registeredAtMs + 1 },
      };
      expect(await order.confirm()).toEqual(confirmed);
      await fixture.clock.advance(1);
      expect(await order.confirm("c1", "proof-2")).toEqual(confirmed);
      expect(await order.print()).toEqual(refused("id_already_used"));
      await order.declare(["c1"]);
      const { copies, closedAtMs } = await other.copies();
      expect(copies.find((copy) => copy.copyId === order.id("c1"))).toEqual(confirmed);
      expect(copies.find((copy) => copy.copyId === order.id("c2"))).not.toHaveProperty("confirmation");
      expect([copies.length, closedAtMs]).toEqual([2, null]);
      await expect(order.confirm("c3")).rejects.toThrow();
      await expect(order.confirm("c2", "free text")).rejects.toThrow();
      await expect(order.confirm("c2", "proof-1", "Free Text")).rejects.toThrow();
      await expect(order.print("c4", "somewhere" as never)).rejects.toThrow();
    },
  },
  {
    name: "an external copy belongs to one order, and no other order can allow or confirm it",
    async run(fixture) {
      const { order } = await preparedOrder(fixture, [create, print]);
      const { order: stranger } = await preparedOrder(fixture, [create]);
      const before = [await order.look(), await stranger.look()];
      const copyId = order.id("c1");
      const copy = { orderId: stranger.orderId, copyId };
      const again = { ...copy, generation: 1, kind: "print_vendor" as const };
      expect(await fixture.store.authorizeExternalCopy(again)).toEqual(refused("id_already_used"));
      const proof = { confirmedBy: "vendor-1", evidenceRef: "proof-1" };
      await expect(fixture.store.confirmExternalCopy({ ...copy, ...proof })).rejects.toThrow();
      expect([await order.look(), await stranger.look()]).toEqual(before);
    },
  },
  {
    name: "every kind of external copy can be allowed and declared, and the receipt states it until all are confirmed",
    async run(fixture) {
      const none = Object.fromEntries(EXTERNAL_COPY_KINDS.map((kind) => [kind, "not_applicable"]));
      for (const kind of EXTERNAL_COPY_KINDS) {
        const { order, other } = await preparedOrder(fixture, [create]);
        expect(await order.print("c1", kind)).toEqual(ok);
        await order.begin();
        await order.declare(["c2"], kind);
        expect((await other.copies()).copies.map((copy) => copy.kind)).toEqual([kind, kind]);
        const [first] = await other.revisions();
        expect(first?.externalCopies).toEqual({ ...none, [kind]: "outstanding" });
        await order.confirm("c1");
        expect((await other.receipt())?.externalCopies).toEqual({ ...none, [kind]: "outstanding" });
        await order.confirm("c2");
        expect((await other.receipt())?.externalCopies).toEqual({ ...none, [kind]: "confirmed" });
      }
    },
  },
  {
    name: "a copy declared after FINAL opens a correction, and a new sweep after its confirmation closes it",
    async run(fixture) {
      const { order, other } = await preparedOrder(fixture, [create, ...WHOLE_DELETION]);
      const old = await other.revisions();
      expect(old.map(({ status }) => status)).toEqual(["PROVISIONAL", "FINAL"]);
      await fixture.clock.advance(1_000);
      await order.declare(["late"]);
      expect((await other.copies()).copies).toMatchObject([{ copyId: order.id("late") }]);
      const correction = { correctsRevision: 2, correctionOpenedAt: new Date(fixture.clock.nowMs()).toISOString() };
      const opened = await other.receipt();
      const outstanding = { print_vendor: "outstanding" };
      expect(opened).toMatchObject({ revision: 3, status: "PROVISIONAL", externalCopies: outstanding, ...correction });
      expect(opened).not.toHaveProperty("finalizedAt");
      await order.confirm("late");
      expect(await other.receipt()).toMatchObject({ status: "PROVISIONAL", ...correction });
      await order.ticket("second");
      expect(await order.record(3)).toMatchObject({ ok: true, receipt: { status: "FINAL", ...correction } });
      const all = await other.revisions();
      expect(all.slice(0, 3)).toEqual([...old, opened]);
      const confirmed = { print_vendor: "confirmed" };
      expect(all.at(-1)).toMatchObject({ status: "FINAL", externalCopies: confirmed, ...correction });
      expect(await other.order()).toMatchObject({ deletionState: "DELETED", orderGeneration: 2 });
    },
  },
  {
    name: "a batch of declared copies is added as a whole or not at all",
    async run(fixture) {
      const { order, other } = await preparedOrder(fixture, [create, print]);
      const { order: stranger } = await preparedOrder(fixture, [create]);
      const copy = (copyId: string, kind = "print_vendor") => ({ copyId, kind }) as never;
      const taken = order.id("c1");
      const batches = [
        [copy(stranger.id("n1")), copy(taken)],
        [copy(stranger.id("n1")), copy(stranger.id("n1"), "ai_vendor")],
        [copy(stranger.id("n1")), copy("free text")],
        [copy(stranger.id("n1")), copy("")],
        [copy(stranger.id("n1")), copy(stranger.id("n2"), "somewhere")],
      ];
      await stranger.begin();
      const before = await stranger.look();
      for (const copies of batches) {
        const request = { orderId: stranger.orderId, copies };
        await expect(fixture.store.declareExternalCopies(request)).rejects.toThrow();
        await expect(fixture.store.closeExternalCopies(request)).rejects.toThrow();
      }
      expect(await stranger.look()).toEqual(before);
      expect((await order.declare(["c1", "c2", "c2"], "print_vendor")).copies).toHaveLength(2);
      expect((await other.copies()).copies).toHaveLength(2);
    },
  },
  {
    name: "the list of external copies is closed once, only during a deletion, and still takes a late copy",
    async run(fixture) {
      const { order, other } = await preparedOrder(fixture, [create]);
      await expect(order.close(["c1"])).rejects.toThrow();
      expect(await order.copies()).toEqual({ copies: [], closedAtMs: null });
      await order.begin();
      const closedAtMs = fixture.clock.nowMs();
      expect(await order.close(["c1"])).toMatchObject({ copies: [{ copyId: order.id("c1") }], closedAtMs });
      await fixture.clock.advance(1);
      await order.close(["c2"]);
      await order.declare(["c3"]);
      expect(await other.copies()).toMatchObject({ copies: { length: 3 }, closedAtMs });
    },
  },
  {
    name: "two orders declare the same two copy ids at the same time: one gets both, the other none",
    async run(fixture) {
      await atEveryPoint(async (point) => {
        const { order: a } = await preparedOrder(fixture, [create]);
        const { order: b } = await preparedOrder(fixture, [create]);
        const ids = [a.id("x"), a.id("y")];
        const declare = async (orderId: string, copyIds: string[]) => {
          const copies = copyIds.map((copyId) => ({ copyId, kind: "ai_vendor" as const }));
          await fixture[orderId === a.orderId ? "store" : "other"]
            .declareExternalCopies({ orderId, copies })
            .catch(() => undefined);
        };
        // In opposite order, so that a store that locks the ids one by one can meet a deadlock.
        const reached = await overlapped(
          fixture,
          () => declare(a.orderId, ids),
          () => declare(b.orderId, [...ids].reverse()),
          point,
        );
        if (!reached) return false;
        const counts = [(await a.copies()).copies.length, (await b.copies()).copies.length];
        expect(counts.sort()).toEqual([0, 2]);
        return true;
      });
    },
  },
];

/** Promotions and copies outside our storage. */
export const COPY_CHECKS: readonly StoreCheck[] = [...RULES, ...CASES.flatMap(checksOf)];
