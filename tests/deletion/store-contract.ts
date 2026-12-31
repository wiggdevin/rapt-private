import { describe, expect, it } from "vitest";
import {
  EXTERNAL_COPY_KINDS,
  type DurableDeletionStore,
  type ExternalCopyKind,
  type FencedOrderRecord,
} from "../../src/deletion/fence.js";

/**
 * The guarantees every `DurableDeletionStore` must give: `docs/deletion/store-contract.md`.
 *
 *   describeDeletionStoreContract("Postgres", async () => ({ store, nowMs, advance, dispose }));
 *
 * `nowMs` and `advance` control the STORE's clock. Several checks start many calls at once: give a database store a
 * pool with more than one connection, or they prove nothing.
 */
export interface StoreUnderTest {
  store: DurableDeletionStore;
  nowMs(): number;
  advance(ms: number): void | Promise<void>;
  dispose?(): Promise<void>;
}
export type StoreFactory = () => StoreUnderTest | Promise<StoreUnderTest>;

export interface StoreContractCheck {
  name: string;
  run(context: StoreUnderTest & { orderId: string }): Promise<void>;
}

const HORIZON = 60_000;
const NONE = { ai_vendor: "not_applicable", downloaded_print_composite: "not_applicable", print_vendor: "not_applicable" };
type Context = StoreUnderTest & { orderId: string };

/** ACTIVE -> DELETING with a durable DELETE_ORDER, after sending the given copies out. */
async function deleting({ store, orderId }: Context, copies: readonly ExternalCopyKind[] = []): Promise<FencedOrderRecord> {
  await store.createActiveOrder(orderId);
  for (const copy of copies) await store.authorizeExternalCopy({ orderId, generation: 1, copy });
  await store.beginDeletion({ orderId, horizonMs: HORIZON });
  await store.recordDurableDeleteOrder(orderId, 2);
  await store.markDurableDeleteRecorded(orderId);
  return (await store.getOrder(orderId))!;
}

async function sweep({ store, orderId }: Context, leftovers = 0) {
  const { seq } = await store.beginSweep(orderId);
  return store.recordSweep({ orderId, seq, leftovers });
}

export const DELETION_STORE_CONTRACT: readonly StoreContractCheck[] = [
  {
    name: "creates an ACTIVE order once, and never reopens one",
    async run(context) {
      const { store, orderId } = context;
      expect(await store.getOrder(orderId)).toBeNull();
      expect(await store.getReceipt(orderId)).toBeNull();
      const created = await Promise.all(Array.from({ length: 5 }, () => store.createActiveOrder(orderId)));
      for (const order of created) {
        expect(order).toMatchObject({
          orderId,
          deletionState: "ACTIVE",
          orderGeneration: 1,
          inFlightPromotions: 0,
          durableDeleteRecorded: false,
          externalCopies: NONE,
        });
      }
      await deleting(context);
      expect(await store.createActiveOrder(orderId)).toMatchObject({ deletionState: "DELETING", orderGeneration: 2 });
    },
  },
  {
    name: "refuses every call for an order it does not know",
    async run({ store, orderId }) {
      const unknown = { ok: false, reason: "order_not_found" };
      expect(await store.authorizeStagingGrant({ orderId, lifeMs: 1000 })).toEqual(unknown);
      expect(await store.registerCopy({ orderId, generation: 1, copyId: "c", finalKey: "k" })).toEqual(unknown);
      expect(await store.authorizeExternalCopy({ orderId, generation: 1, copy: "ai_vendor" })).toEqual(unknown);
      await expect(store.beginDeletion({ orderId, horizonMs: HORIZON })).rejects.toThrow();
      await expect(store.beginSweep(orderId)).rejects.toThrow();
      await expect(store.updateExternalCopy(orderId, "ai_vendor", "confirmed")).rejects.toThrow();
      expect(await store.getOrder(orderId)).toBeNull();
    },
  },
  {
    name: "grants a staging upload only while ACTIVE, and dates it with its own clock",
    async run(context) {
      const { store, orderId, nowMs } = context;
      await store.createActiveOrder(orderId);
      expect(await store.authorizeStagingGrant({ orderId, lifeMs: 5000 })).toEqual({
        ok: true,
        generation: 1,
        expiresAtMs: nowMs() + 5000,
      });
      await deleting(context);
      expect(await store.authorizeStagingGrant({ orderId, lifeMs: 5000 })).toEqual({
        ok: false,
        reason: "order_state_DELETING",
      });
    },
  },
  {
    name: "registers a copy only while ACTIVE at the current generation, once per copy id",
    async run(context) {
      const { store, orderId } = context;
      await store.createActiveOrder(orderId);
      const register = (copyId: string, generation = 1) =>
        store.registerCopy({ orderId, generation, copyId, finalKey: `orders/${orderId}/${copyId}` });
      expect(await register("a", 2)).toEqual({ ok: false, reason: "stale_generation" });
      expect(await register("a", 0)).toEqual({ ok: false, reason: "stale_generation" });
      expect(await Promise.all([register("a"), register("a"), register("b")])).toEqual(Array(3).fill({ ok: true }));
      expect((await store.getOrder(orderId))?.inFlightPromotions).toBe(2);
      await deleting(context);
      expect(await register("c", 1)).toMatchObject({ ok: false, reason: "order_state_DELETING" });
      expect(await register("c", 2)).toMatchObject({ ok: false, reason: "order_state_DELETING" });
      expect((await store.listRegisteredCopies(orderId)).map((copy) => copy.copyId).sort()).toEqual(["a", "b"]);
    },
  },
  {
    name: "releases one copy at a time, any number of times, and never touches the state",
    async run(context) {
      const { store, orderId } = context;
      await store.createActiveOrder(orderId);
      for (const copyId of ["a", "b"]) {
        await store.registerCopy({ orderId, generation: 1, copyId, finalKey: `orders/${orderId}/${copyId}` });
      }
      await deleting(context);
      await Promise.all([store.releaseCopy(orderId, "a"), store.releaseCopy(orderId, "a")]);
      await store.releaseCopy(orderId, "never registered");
      expect(await store.getOrder(orderId)).toMatchObject({
        deletionState: "DELETING",
        orderGeneration: 2,
        inFlightPromotions: 1,
      });
      expect((await store.listRegisteredCopies(orderId)).map((copy) => copy.copyId)).toEqual(["b"]);
    },
  },
  {
    name: "authorises an external copy only while ACTIVE at the current generation, and marks it in the same step",
    async run(context) {
      const { store, orderId } = context;
      await store.createActiveOrder(orderId);
      const authorize = (generation: number, copy: ExternalCopyKind = "print_vendor") =>
        store.authorizeExternalCopy({ orderId, generation, copy });
      expect(await authorize(2)).toEqual({ ok: false, reason: "stale_generation" });
      expect((await store.getOrder(orderId))?.externalCopies).toEqual(NONE);
      expect(await authorize(1)).toEqual({ ok: true });
      expect((await store.getOrder(orderId))?.externalCopies).toEqual({ ...NONE, print_vendor: "outstanding" });
      await deleting(context);
      for (const generation of [1, 2]) {
        expect(await authorize(generation, "ai_vendor")).toEqual({ ok: false, reason: "order_state_DELETING" });
      }
      expect((await store.getReceipt(orderId))?.externalCopies).toEqual({ ...NONE, print_vendor: "outstanding" });
    },
  },
  {
    name: "begins a deletion with the state, generation, times and receipt together",
    async run({ store, orderId, nowMs, advance }) {
      await store.createActiveOrder(orderId);
      await store.authorizeExternalCopy({ orderId, generation: 1, copy: "ai_vendor" });
      await advance(5000);
      const startedAtMs = nowMs();
      const order = await store.beginDeletion({ orderId, horizonMs: HORIZON });
      expect(order).toMatchObject({
        deletionState: "DELETING",
        orderGeneration: 2,
        durableDeleteRecorded: false,
        deletionStartedAtMs: startedAtMs,
        horizonExpiresAtMs: startedAtMs + HORIZON,
      });
      expect(await store.getOrder(orderId)).toEqual(order);
      expect(await store.getReceipt(orderId)).toEqual({
        receiptId: `del-${orderId}-g2`,
        orderId,
        orderGeneration: 2,
        status: "PROVISIONAL",
        internalPrefixEmptyVerifiedAt: null,
        horizonSatisfied: false,
        externalCopies: { ...NONE, ai_vendor: "outstanding" },
        issuedAt: new Date(startedAtMs).toISOString(),
      });
    },
  },
  {
    name: "begins a deletion once, however often and however concurrently it is asked",
    async run({ store, orderId, nowMs, advance }) {
      await store.createActiveOrder(orderId);
      const startedAtMs = nowMs();
      const begin = (horizonMs = HORIZON) => store.beginDeletion({ orderId, horizonMs });
      for (const order of await Promise.all(Array.from({ length: 10 }, () => begin()))) {
        expect(order.orderGeneration).toBe(2);
      }
      await advance(10_000);
      const same = { orderGeneration: 2, deletionStartedAtMs: startedAtMs };
      expect(await begin(1)).toMatchObject({ ...same, horizonExpiresAtMs: startedAtMs + HORIZON });
      expect(await begin(HORIZON * 2)).toMatchObject({ ...same, horizonExpiresAtMs: startedAtMs + HORIZON * 2 });
      expect(await begin()).toMatchObject({ ...same, horizonExpiresAtMs: startedAtMs + HORIZON * 2 });
    },
  },
  {
    name: "keeps DELETE_ORDER requested until it is marked durable, and nothing is FINAL before that",
    async run(context) {
      const { store, orderId, advance } = context;
      await store.createActiveOrder(orderId);
      await expect(store.markDurableDeleteRecorded(orderId)).rejects.toThrow();
      await store.beginDeletion({ orderId, horizonMs: HORIZON });
      await store.recordDurableDeleteOrder(orderId, 2);
      await store.recordDurableDeleteOrder(orderId, 2);
      expect((await store.getOrder(orderId))?.durableDeleteRecorded).toBe(false);
      await advance(HORIZON);
      expect((await store.beginSweep(orderId)).qualifying).toBe(false);
      expect((await sweep(context)).status).toBe("PROVISIONAL");
      await store.markDurableDeleteRecorded(orderId);
      await store.markDurableDeleteRecorded(orderId);
      expect((await store.getOrder(orderId))?.durableDeleteRecorded).toBe(true);
      expect((await sweep(context)).status).toBe("FINAL");
    },
  },
  {
    name: "never starts a sweep of an ACTIVE order",
    async run({ store, orderId }) {
      await store.createActiveOrder(orderId);
      await expect(store.beginSweep(orderId)).rejects.toThrow();
    },
  },
  {
    name: "lets only a sweep that began at or after the horizon prove anything",
    async run(context) {
      const { store, orderId, advance } = context;
      const order = await deleting(context);
      await advance(HORIZON - 1);
      const early = await store.beginSweep(orderId);
      expect(early).toMatchObject({
        qualifying: false,
        horizonPassed: false,
        horizonExpiresAtMs: order.horizonExpiresAtMs,
        inFlightPromotions: 0,
      });
      await advance(1);
      const late = await store.beginSweep(orderId);
      expect(late).toMatchObject({ qualifying: true, horizonPassed: true });
      expect(late.seq).toBeGreaterThan(early.seq);
      // Recorded after the horizon, but it looked before.
      expect(await store.recordSweep({ orderId, seq: early.seq, leftovers: 0 })).toMatchObject({
        status: "PROVISIONAL",
        horizonSatisfied: false,
      });
      expect((await store.getOrder(orderId))?.deletionState).toBe("DELETING");
      const final = await store.recordSweep({ orderId, seq: late.seq, leftovers: 0 });
      expect(final).toMatchObject({ status: "FINAL", horizonSatisfied: true });
      expect((await store.getOrder(orderId))?.deletionState).toBe("DELETED");
    },
  },
  {
    name: "does not let a sweep prove anything if a copy was registered when it began",
    async run(context) {
      const { store, orderId, advance } = context;
      await store.createActiveOrder(orderId);
      await store.registerCopy({ orderId, generation: 1, copyId: "a", finalKey: `orders/${orderId}/a` });
      await deleting(context);
      await advance(HORIZON);
      const ticket = await store.beginSweep(orderId);
      expect(ticket).toMatchObject({ qualifying: false, horizonPassed: true, inFlightPromotions: 1 });
      await store.releaseCopy(orderId, "a");
      expect(await store.recordSweep({ orderId, seq: ticket.seq, leftovers: 0 })).toMatchObject({
        status: "PROVISIONAL",
        internalPrefixEmptyVerifiedAt: null,
      });
      expect((await sweep(context)).status).toBe("FINAL");
    },
  },
  {
    name: "takes back the proof after a dirty sweep, until a sweep that began later is clean",
    async run(context) {
      const { store, orderId, advance, nowMs } = context;
      await deleting(context);
      await advance(HORIZON);
      const overtaken = await store.beginSweep(orderId);
      expect(await sweep(context, 3)).toMatchObject({ status: "PROVISIONAL", internalPrefixEmptyVerifiedAt: null });
      expect((await store.getOrder(orderId))?.lastSweep?.leftovers).toBe(3);
      expect((await store.recordSweep({ orderId, seq: overtaken.seq, leftovers: 0 })).status).toBe("PROVISIONAL");
      expect((await store.getOrder(orderId))?.lastSweep?.leftovers).toBe(3);
      await advance(1000);
      const at = new Date(nowMs()).toISOString();
      expect(await sweep(context)).toMatchObject({
        status: "FINAL",
        internalPrefixEmptyVerifiedAt: at,
        issuedAt: at,
        finalizedAt: at,
      });
    },
  },
  {
    name: "stays PROVISIONAL while any one external copy is outstanding, and keeps the date of the proof",
    async run(context) {
      const { store, orderId, advance, nowMs } = context;
      await deleting(context, EXTERNAL_COPY_KINDS);
      await advance(HORIZON);
      const provenAt = new Date(nowMs()).toISOString();
      for (const copy of EXTERNAL_COPY_KINDS) {
        const receipt = await sweep(context);
        expect(receipt).toMatchObject({ status: "PROVISIONAL", horizonSatisfied: true, issuedAt: provenAt });
        expect(receipt.finalizedAt).toBeUndefined();
        await advance(1000);
        const updated = await store.updateExternalCopy(orderId, copy, "confirmed");
        expect(updated.externalCopies[copy]).toBe("confirmed");
      }
      expect(await sweep(context)).toMatchObject({
        status: "FINAL",
        internalPrefixEmptyVerifiedAt: provenAt,
        issuedAt: provenAt,
        finalizedAt: new Date(nowMs()).toISOString(),
      });
    },
  },
  {
    name: "records every one of several concurrent confirmations",
    async run(context) {
      const { store, orderId, advance } = context;
      await deleting(context, EXTERNAL_COPY_KINDS);
      await advance(HORIZON);
      await Promise.all(
        EXTERNAL_COPY_KINDS.map(async (copy) => {
          await store.updateExternalCopy(orderId, copy, "confirmed");
          await sweep(context);
        }),
      );
      expect(await store.getReceipt(orderId)).toMatchObject({
        status: "FINAL",
        externalCopies: { ai_vendor: "confirmed", downloaded_print_composite: "confirmed", print_vendor: "confirmed" },
      });
    },
  },
  {
    name: "never turns a confirmed copy back, and changes no other copy",
    async run(context) {
      const { store, orderId } = context;
      await deleting(context, ["ai_vendor"]);
      await store.updateExternalCopy(orderId, "ai_vendor", "confirmed");
      await store.updateExternalCopy(orderId, "ai_vendor", "outstanding");
      await store.updateExternalCopy(orderId, "print_vendor", "outstanding");
      expect((await store.getReceipt(orderId))?.externalCopies).toEqual({
        ai_vendor: "confirmed",
        downloaded_print_composite: "not_applicable",
        print_vendor: "outstanding",
      });
    },
  },
  {
    name: "never changes a FINAL receipt or a DELETED order",
    async run(context) {
      const { store, orderId, advance } = context;
      await deleting(context);
      await advance(HORIZON);
      const final = await sweep(context);
      expect(final.status).toBe("FINAL");
      const order = await store.getOrder(orderId);
      await advance(1000);
      expect(await store.updateExternalCopy(orderId, "print_vendor", "outstanding")).toEqual(final);
      expect(await sweep(context, 2)).toEqual(final);
      expect(await sweep(context)).toEqual(final);
      expect(await store.beginDeletion({ orderId, horizonMs: HORIZON * 10 })).toEqual(order);
      expect(await store.getReceipt(orderId)).toEqual(final);
    },
  },
  {
    name: "separates everything that races with a deletion into before and after",
    async run({ store, orderId, nowMs }) {
      await store.createActiveOrder(orderId);
      const copies = Array.from({ length: 12 }, (_, i) => `copy-${i}`);
      const [registered, prints, grants] = await Promise.all([
        Promise.all(
          copies.map((copyId) => store.registerCopy({ orderId, generation: 1, copyId, finalKey: `orders/${orderId}/${copyId}` })),
        ),
        Promise.all(
          EXTERNAL_COPY_KINDS.map((copy) => store.authorizeExternalCopy({ orderId, generation: 1, copy })),
        ),
        Promise.all(copies.map(() => store.authorizeStagingGrant({ orderId, lifeMs: 1000 }))),
        store.beginDeletion({ orderId, horizonMs: HORIZON }),
      ]);
      const accepted = copies.filter((_, i) => registered[i]!.ok);
      expect((await store.listRegisteredCopies(orderId)).map((copy) => copy.copyId).sort()).toEqual(accepted.sort());
      const receipt = (await store.getReceipt(orderId))!;
      EXTERNAL_COPY_KINDS.forEach((copy, i) => {
        expect(receipt.externalCopies[copy]).toBe(prints[i]!.ok ? "outstanding" : "not_applicable");
      });
      for (const grant of grants) if (grant.ok) expect(grant.expiresAtMs).toBeLessThanOrEqual(nowMs() + 1000);
    },
  },
];

let orderCounter = 0;

/** Runs one check against a fresh store. Every check uses its own order id, so a shared database is fine. */
export async function runContractCheck(check: StoreContractCheck, factory: StoreFactory): Promise<void> {
  const context = await factory();
  try {
    await check.run({
      store: context.store,
      nowMs: () => context.nowMs(),
      advance: (ms) => context.advance(ms),
      orderId: `contract-${process.pid}-${++orderCounter}`,
    });
  } finally {
    await context.dispose?.();
  }
}

export function describeDeletionStoreContract(name: string, factory: StoreFactory): void {
  describe(`deletion store contract: ${name}`, () => {
    for (const check of DELETION_STORE_CONTRACT) it(check.name, () => runContractCheck(check, factory));
  });
}
