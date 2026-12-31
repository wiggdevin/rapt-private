import { expect } from "vitest";
import { MAX_DELETION_LIMITS_SUM_SECONDS, MAX_TIMESTAMP_MS, resolveHorizonLimits } from "../../src/deletion/horizon.js";
import {
  checksOf,
  HORIZON_MS,
  LIMITS,
  newOrder,
  preparedOrder,
  type Step,
  type StoreCase,
  type StoreCheck,
  WHOLE_DELETION,
} from "./store-kit.js";

/** Far shorter than any grant needs. */
const SHORT_MS = 3_000;
const refused = (reason: string) => ({ ok: false, reason });

const create: Step = (order) => order.create();
const begin: Step = (order) => order.begin();
const print: Step = (order) => order.print();

const CASES: readonly StoreCase[] = [
  {
    name: "createActiveOrder during another creation and deletion",
    prepare: [],
    call: create,
    meanwhile: [create, begin],
  },
  {
    name: "authorizeStagingGrant during the start of a deletion",
    prepare: [create],
    call: (order) => order.grant(),
    meanwhile: [(order) => order.begin(SHORT_MS)],
  },
  {
    name: "beginDeletion during another one with a longer horizon",
    prepare: [create, print],
    call: begin,
    meanwhile: [(order) => order.begin(2 * HORIZON_MS), (order) => order.advance(5)],
  },
  {
    name: "beginDeletion during the last authorizations",
    prepare: [create],
    call: (order) => order.begin(SHORT_MS),
    meanwhile: [(order) => order.grant(), (order) => order.promote(), print],
  },
];

const RULES: readonly StoreCheck[] = [
  {
    name: "an order starts ACTIVE at generation 1, and creating it again changes nothing, whatever its state",
    async run(fixture) {
      const { order, other } = newOrder(fixture);
      const active = {
        orderId: order.orderId,
        deletionState: "ACTIVE",
        orderGeneration: 1,
        inFlightPromotions: 0,
        durableDeleteRecorded: false,
      };
      expect(await order.create()).toEqual(active);
      await order.promote();
      expect(await other.create()).toEqual({ ...active, inFlightPromotions: 1 });
      await order.release();
      const [start, ...rest] = WHOLE_DELETION;
      for (const [deletionState, steps] of [["DELETING", [start!]], ["DELETED", rest]] as const) {
        for (const step of steps) await step(order);
        const before = await order.look();
        expect(await other.create()).toMatchObject({ deletionState, orderGeneration: 2 });
        expect(await order.look()).toEqual(before);
      }
      await expect(fixture.store.createActiveOrder("a/b")).rejects.toThrow();
    },
  },
  {
    name: "an unknown order is refused, and nothing is kept for it",
    async run(fixture) {
      const { order } = newOrder(fixture);
      expect(await order.order()).toBeNull();
      expect(await order.receipt()).toBeNull();
      for (const list of [order.grants, order.promotions, order.sweeps, order.revisions, order.incidents]) {
        expect(await list()).toEqual([]);
      }
      for (const call of [order.grant, order.promote, order.print]) {
        expect(await call()).toEqual(refused("order_not_found"));
      }
      await order.release();
      const throwing = [
        order.copies,
        () => order.declare([]),
        order.close,
        order.confirm,
        order.begin,
        order.mark,
        () => order.ticket("first"),
        () => fixture.store.recordSweep({ orderId: order.orderId, seq: 1, leftovers: 0 }),
      ];
      for (const call of throwing) await expect(call()).rejects.toThrow();
      expect(await order.order()).toBeNull();
      await order.create();
      expect(await order.promote()).toEqual({ ok: true });
    },
  },
  {
    name: "a grant keeps its expiry and its limits, and every call adds one",
    async run(fixture) {
      const { order, other } = await preparedOrder(fixture, [create]);
      const expiresAtMs = fixture.clock.nowMs() + LIMITS.maxTokenLifeSeconds * 1000;
      expect(await order.grant()).toEqual({ ok: true, generation: 1, expiresAtMs });
      await order.grant();
      expect(await other.grants()).toEqual(Array(2).fill({ generation: 1, expiresAtMs, limits: LIMITS }));
      await expect(order.grant({ ...LIMITS, maxTokenLifeSeconds: 0 })).rejects.toThrow();
      expect(await other.grants()).toHaveLength(2);
    },
  },
  {
    name: "a grant whose limits add up to more than one year is not given, so it cannot block the deletion",
    async run(fixture) {
      const { order } = await preparedOrder(fixture, [create]);
      const longest = MAX_DELETION_LIMITS_SUM_SECONDS - (HORIZON_MS / 1000 - LIMITS.maxJobRuntimeSeconds);
      await expect(order.grant({ ...LIMITS, maxJobRuntimeSeconds: longest + 1 })).rejects.toThrow();
      expect(await order.grants()).toEqual([]);
      expect(await order.grant({ ...LIMITS, maxJobRuntimeSeconds: longest })).toMatchObject({ ok: true });
      const horizonExpiresAtMs = fixture.clock.nowMs() + 31_536_000_000;
      expect(await order.begin()).toMatchObject({ deletionState: "DELETING", horizonExpiresAtMs });
    },
  },
  {
    name: "no upload grant is given once the deletion has started, nor after it, and the earlier ones stay as they are",
    async run(fixture) {
      const { order, other } = await preparedOrder(fixture, [create, (o) => o.grant(), (o) => o.grant()]);
      const grants = await other.grants();
      expect(grants).toHaveLength(2);
      const [start, ...rest] = WHOLE_DELETION;
      for (const [state, steps] of [["DELETING", [start!]], ["DELETED", rest]] as const) {
        for (const step of steps) await step(order);
        expect(await other.order()).toMatchObject({ deletionState: state });
        const before = await order.look();
        expect(await order.grant()).toEqual(refused(`order_state_${state}`));
        expect(await other.grants()).toEqual(grants);
        expect(await order.look()).toEqual(before);
      }
    },
  },
  {
    name: "the horizon waits for every grant under its own limits, however old it is and whatever the clock did",
    async run(fixture) {
      const { order } = await preparedOrder(fixture, [create]);
      await order.grant();
      await order.grant(resolveHorizonLimits({ maxJobRuntimeSeconds: 5_000 }));
      await order.grant();
      const startMs = fixture.clock.nowMs();
      expect((await order.begin(SHORT_MS)).horizonExpiresAtMs).toBe(startMs + 5_760_000);

      const { order: late } = await preparedOrder(fixture, [create]);
      await late.grant();
      await fixture.clock.advance(-60_000);
      expect((await late.begin(SHORT_MS)).horizonExpiresAtMs).toBe(startMs + HORIZON_MS);

      const { order: old } = await preparedOrder(fixture, [create]);
      await old.grant();
      await fixture.clock.advance(HORIZON_MS);
      expect((await old.begin(SHORT_MS)).horizonExpiresAtMs).toBe(fixture.clock.nowMs() + HORIZON_MS);
    },
  },
  {
    name: "each grant limit extends the settlement time independently",
    async run(fixture) {
      for (const key of Object.keys(LIMITS) as (keyof typeof LIMITS)[]) {
        const { order, other } = await preparedOrder(fixture, [create]);
        const limits = { ...LIMITS, [key]: LIMITS[key] + 60 };
        const expiresAtMs = fixture.clock.nowMs() + limits.maxTokenLifeSeconds * 1000;
        expect(await order.grant(limits), key).toEqual({ ok: true, generation: 1, expiresAtMs });
        expect(await other.grants(), key).toEqual([{ generation: 1, expiresAtMs, limits }]);
        // An old expiry cannot hide a store that ignores the token lifetime at the start of deletion.
        await order.advance(HORIZON_MS);
        const horizonExpiresAtMs = fixture.clock.nowMs() + HORIZON_MS + 60_000;
        expect(await order.begin(SHORT_MS), key).toMatchObject({ horizonExpiresAtMs });
        expect(await other.order(), key).toMatchObject({ horizonExpiresAtMs });
      }
    },
  },
  {
    name: "an invalid horizon throws without starting or changing a deletion",
    async run(fixture) {
      const { order, other } = await preparedOrder(fixture, [create]);
      const overflow = MAX_TIMESTAMP_MS - fixture.clock.nowMs() + 1;
      for (const state of ["ACTIVE", "DELETING"]) {
        if (state === "DELETING") await order.begin();
        const before = await other.look();
        const logs = other.comparable(await other.logs());
        for (const ms of [NaN, -1, 0.5, Infinity, Number.MAX_SAFE_INTEGER, overflow, null, "3000"] as number[]) {
          await expect(order.begin(ms), `${state}, ${ms} ms`).rejects.toThrow();
          expect(await other.look()).toEqual(before);
          expect(other.comparable(await other.logs())).toEqual(logs);
        }
      }
    },
  },
  {
    name: "a deletion starts once, and only a later end of its horizon has an effect",
    async run(fixture) {
      const { order, other } = await preparedOrder(fixture, [create]);
      const startMs = fixture.clock.nowMs();
      const deleting = {
        orderId: order.orderId,
        deletionState: "DELETING",
        orderGeneration: 2,
        inFlightPromotions: 0,
        durableDeleteRecorded: false,
        deletionStartedAtMs: startMs,
        horizonExpiresAtMs: startMs + HORIZON_MS,
      };
      expect(await order.begin()).toEqual(deleting);
      await fixture.clock.advance(1_000);
      expect(await order.begin()).toEqual(deleting);
      expect(await order.begin(1)).toEqual(deleting);
      const longer = { ...deleting, horizonExpiresAtMs: startMs + HORIZON_MS + 1 };
      expect(await order.begin(HORIZON_MS + 1)).toEqual(longer);
      expect(await other.order()).toEqual(longer);
      expect(await order.revisions()).toMatchObject([{ revision: 1, status: "PROVISIONAL" }]);
    },
  },
];

/** The order, its upload grants and the start of its deletion. */
export const ORDER_CHECKS: readonly StoreCheck[] = [...RULES, ...CASES.flatMap(checksOf)];
