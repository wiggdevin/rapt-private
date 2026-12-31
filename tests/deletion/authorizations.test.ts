import { beforeEach, describe, expect, it } from "vitest";
import { grantSettledAtMs, MAX_TIMESTAMP_MS, resolveHorizonLimits } from "../../src/deletion/horizon.js";
import { InMemoryDeletionStore } from "../../src/deletion/memory.js";
import { EXTERNAL_COPY_KINDS, type ExternalCopyId, type ExternalCopyKind } from "../../src/deletion/ports.js";

const ORDER = "ord_1";
const LIMITS = resolveHorizonLimits();
const HORIZON_MS = 1_660_000;
/** The shortest horizon a fence can be configured with, far below that of the grants. */
const SHORT_HORIZON_MS = 3_000;
const CONFIRMATION = { confirmedBy: "vendor-1", evidenceRef: "ticket-1" };

let nowMs: number;
let store: InMemoryDeletionStore;

beforeEach(async () => {
  nowMs = 0;
  store = new InMemoryDeletionStore(() => new Date(nowMs));
  await store.createActiveOrder(ORDER);
});

const grant = (limits = LIMITS) => store.authorizeStagingGrant({ orderId: ORDER, limits });
const promote = (promotionId = "p1", finalKey = "orders/ord_1/a.png", generation = 1) =>
  store.registerPromotion({ orderId: ORDER, generation, promotionId, finalKey });
const send = (copyId: string, kind: ExternalCopyKind = "print_vendor", orderId = ORDER, generation = 1) =>
  store.authorizeExternalCopy({ orderId, generation, copyId, kind });
const declare = (copies: ExternalCopyId[], orderId = ORDER) => store.declareExternalCopies({ orderId, copies });
const close = (copies: ExternalCopyId[] = []) => store.closeExternalCopies({ orderId: ORDER, copies });
const confirm = (copyId: string, confirmation = CONFIRMATION) =>
  store.confirmExternalCopy({ orderId: ORDER, copyId, ...confirmation });
const begin = (horizonMs = HORIZON_MS) => store.beginDeletion({ orderId: ORDER, horizonMs });
const copyIds = async () => (await store.listExternalCopies(ORDER)).copies.map((copy) => copy.copyId);

/** Everything the store knows about the order. */
const everything = async () => ({
  order: await store.getOrder(ORDER),
  grants: await store.listStagingGrants(ORDER),
  promotions: await store.listPromotions(ORDER),
  externalCopies: await store.listExternalCopies(ORDER),
});

describe("the order", () => {
  it("starts ACTIVE at generation 1, and creating it again changes nothing", async () => {
    await begin();
    const deleting = await store.getOrder(ORDER);
    expect(await store.createActiveOrder(ORDER)).toEqual(deleting);
    expect(await store.createActiveOrder("ord_2")).toEqual({
      orderId: "ord_2",
      deletionState: "ACTIVE",
      orderGeneration: 1,
      inFlightPromotions: 0,
      durableDeleteRecorded: false,
    });
    await expect(store.createActiveOrder("a/b")).rejects.toThrow("Invalid order id");
  });

  it("goes to DELETING once, with one new generation and one start time", async () => {
    nowMs = 5_000;
    const first = await begin();
    expect(first).toEqual({
      orderId: ORDER,
      deletionState: "DELETING",
      orderGeneration: 2,
      inFlightPromotions: 0,
      durableDeleteRecorded: false,
      deletionStartedAtMs: 5_000,
      horizonExpiresAtMs: 5_000 + HORIZON_MS,
    });
    nowMs = 60_000;
    expect(await begin()).toEqual(first);
  });

  it("can have its horizon lengthened, counted from the first start, and never shortened", async () => {
    await begin();
    nowMs = 60_000;
    expect((await begin(HORIZON_MS + 1)).horizonExpiresAtMs).toBe(HORIZON_MS + 1);
    expect((await begin(1)).horizonExpiresAtMs).toBe(HORIZON_MS + 1);
  });

  it("is not known unless it was created", async () => {
    const unknown = "ord_x";
    expect(await store.getOrder(unknown)).toBeNull();
    expect(await store.listStagingGrants(unknown)).toEqual([]);
    expect(await store.listPromotions(unknown)).toEqual([]);
    expect(await store.authorizeStagingGrant({ orderId: unknown, limits: LIMITS })).toEqual({
      ok: false,
      reason: "order_not_found",
    });
    expect(await send("c1", "ai_vendor", unknown)).toEqual({ ok: false, reason: "order_not_found" });
    await expect(store.beginDeletion({ orderId: unknown, horizonMs: 1 })).rejects.toThrow("Unknown order");
    await expect(declare([], unknown)).rejects.toThrow("Unknown order");
    await expect(store.listExternalCopies(unknown)).rejects.toThrow("Unknown order");
  });
});

describe("upload grants and the horizon", () => {
  it("keeps the expiry and the limits of every grant", async () => {
    const other = resolveHorizonLimits({ maxTokenLifeSeconds: 60, maxJobRuntimeSeconds: 0 });
    expect(await grant()).toEqual({ ok: true, generation: 1, expiresAtMs: 120_000 });
    nowMs = 10_000;
    expect(await grant(other)).toEqual({ ok: true, generation: 1, expiresAtMs: 70_000 });
    expect(await store.listStagingGrants(ORDER)).toEqual([
      { generation: 1, expiresAtMs: 120_000, limits: LIMITS },
      { generation: 1, expiresAtMs: 70_000, limits: other },
    ]);
  });

  it("waits for a grant with longer limits than the fence that starts the deletion", async () => {
    await grant();
    expect((await begin(SHORT_HORIZON_MS)).horizonExpiresAtMs).toBe(HORIZON_MS);
  });

  it("looks at all grants, not only at the last one or the one that expires last", async () => {
    const longJob = resolveHorizonLimits({ maxTokenLifeSeconds: 1, maxJobRuntimeSeconds: 5_000 });
    const short = resolveHorizonLimits({ maxTokenLifeSeconds: 100, maxJobRuntimeSeconds: 0 });
    await grant();
    await grant(longJob);
    await grant(short);
    // 1 + 5,000 + 600 + 30 + 10 seconds.
    expect((await begin(SHORT_HORIZON_MS)).horizonExpiresAtMs).toBe(5_641_000);
  });

  it("still waits for the job of a grant that expired long ago", async () => {
    await grant();
    nowMs = 10_000_000;
    expect((await begin(SHORT_HORIZON_MS)).horizonExpiresAtMs).toBe(10_000_000 + HORIZON_MS);
  });

  it("waits for a grant that expires late because the clock went back after it", async () => {
    nowMs = 2_000_000;
    await grant();
    nowMs = 0;
    // Expires at 2,120 s, then 900 + 600 + 30 + 10 seconds.
    expect((await begin()).horizonExpiresAtMs).toBe(3_660_000);
  });

  it("reads the limits of a grant once and by name, and refuses an unknown one", () => {
    const { maxTokenLifeSeconds: _, ...others } = LIMITS;
    let reads = 0;
    const counted = Object.defineProperty({ ...others }, "maxTokenLifeSeconds", {
      get: () => (++reads === 1 ? 3_600 : 1),
    }) as typeof LIMITS;
    expect(grantSettledAtMs(0, { expiresAtMs: 0, limits: counted })).toBe(5_140_000);
    expect(reads).toBe(1);
    const misspelled = { ...LIMITS, maxJobRuntimeSecond: 1 };
    expect(() => grantSettledAtMs(0, { expiresAtMs: 0, limits: misspelled })).toThrow("Unknown deletion limit");
  });

  it("uses the horizon of the fence when that is the longer one", async () => {
    await grant();
    expect((await begin(HORIZON_MS + 1)).horizonExpiresAtMs).toBe(HORIZON_MS + 1);
  });
});

describe("promotions", () => {
  it("are registered once and released once", async () => {
    nowMs = 1_000;
    expect(await promote()).toEqual({ ok: true });
    nowMs = 2_000;
    expect(await promote()).toEqual({ ok: true });
    expect(await store.listPromotions(ORDER)).toEqual([
      { promotionId: "p1", finalKey: "orders/ord_1/a.png", registeredAtMs: 1_000 },
    ]);
    await promote("p2");
    expect((await store.getOrder(ORDER))?.inFlightPromotions).toBe(2);

    await store.createActiveOrder("ord_2");
    await store.releasePromotion("ord_2", "p1");
    expect((await store.getOrder(ORDER))?.inFlightPromotions).toBe(2);
    await store.releasePromotion(ORDER, "p1");
    await store.releasePromotion(ORDER, "p1");
    expect((await store.listPromotions(ORDER)).map((p) => p.promotionId)).toEqual(["p2"]);
  });

  it("refuse an id that is in use for another file, and an old generation", async () => {
    await promote();
    expect(await promote("p1", "orders/ord_1/b.png")).toEqual({ ok: false, reason: "id_already_used" });
    expect(await promote("p2", undefined, 2)).toEqual({ ok: false, reason: "stale_generation" });
    await expect(promote("a b")).rejects.toThrow("Invalid promotion id");
  });

  it("stay registered through the start of a deletion, and can then be released", async () => {
    await promote();
    expect((await begin()).inFlightPromotions).toBe(1);
    await store.releasePromotion(ORDER, "p1");
    expect((await store.getOrder(ORDER))?.inFlightPromotions).toBe(0);
  });
});

describe("external copies", () => {
  it("are one record for each submission, and one confirmation clears one of them", async () => {
    await send("print-1");
    await send("print-2");
    nowMs = 1_000;
    await confirm("print-1");
    await confirm("print-1");
    expect((await store.listExternalCopies(ORDER)).copies).toEqual([
      {
        copyId: "print-1",
        kind: "print_vendor",
        registeredAtMs: 0,
        confirmation: { ...CONFIRMATION, recordedAtMs: 1_000 },
      },
      { copyId: "print-2", kind: "print_vendor", registeredAtMs: 0 },
    ]);
  });

  it("keep their first confirmation when another one arrives", async () => {
    await send("print-1");
    const first = await confirm("print-1");
    nowMs = 1_000;
    expect(await confirm("print-1", { confirmedBy: "vendor-2", evidenceRef: "ticket-2" })).toEqual(first);
    expect((await store.listExternalCopies(ORDER)).copies).toEqual([first]);
  });

  it("are registered once when the call is repeated, and keep their first time", async () => {
    await send("print-1");
    nowMs = 1_000;
    expect(await send("print-1")).toEqual({ ok: true });
    expect((await store.listExternalCopies(ORDER)).copies).toEqual([
      { copyId: "print-1", kind: "print_vendor", registeredAtMs: 0 },
    ]);
  });

  it("need a new id for another kind, for another order and after a confirmation", async () => {
    await store.createActiveOrder("ord_2");
    await send("c1");
    const refused = { ok: false, reason: "id_already_used" };
    expect(await send("c1", "ai_vendor")).toEqual(refused);
    expect(await send("c1", "print_vendor", "ord_2")).toEqual(refused);
    await confirm("c1");
    expect(await send("c1")).toEqual(refused);
    expect((await store.listExternalCopies("ord_2")).copies).toEqual([]);
  });

  it("cannot be confirmed for another order or before they are known", async () => {
    await store.createActiveOrder("ord_2");
    await send("c1");
    await expect(store.confirmExternalCopy({ orderId: "ord_2", copyId: "c1", ...CONFIRMATION })).rejects.toThrow(
      "Unknown external copy",
    );
    await expect(confirm("c2")).rejects.toThrow("Unknown external copy");
    await declare([{ copyId: "c2", kind: "ai_vendor" }]);
    expect((await store.listExternalCopies(ORDER)).copies.some((copy) => copy.confirmation)).toBe(false);
  });

  it("have a fixed list of kinds", () => {
    expect(() => (EXTERNAL_COPY_KINDS as unknown as string[]).push("other")).toThrow(TypeError);
  });

  it("refuse an old generation, an unknown kind and free text as a reference", async () => {
    expect(await send("c1", "print_vendor", ORDER, 2)).toEqual({ ok: false, reason: "stale_generation" });
    await expect(send("c1", "elsewhere" as ExternalCopyKind)).rejects.toThrow("Unknown kind");
    await expect(send("a copy")).rejects.toThrow("Invalid external copy id");
    await send("c1");
    await expect(confirm("c1", { ...CONFIRMATION, confirmedBy: "Some One" })).rejects.toThrow("Invalid confirmer");
    await expect(confirm("c1", { ...CONFIRMATION, evidenceRef: "" })).rejects.toThrow("Invalid evidence reference");
    expect((await store.listExternalCopies(ORDER)).copies[0]?.confirmation).toBeUndefined();
  });
});

describe("copies that are declared later", () => {
  const print = { copyId: "print-1", kind: "print_vendor" } as const;
  const ai = { copyId: "ai-1", kind: "ai_vendor" } as const;

  it("arrive as one batch: another caller sees all of them or none", async () => {
    await begin();
    const declaring = declare([ai, print]);
    const seenMeanwhile = copyIds();
    await declaring;
    expect(await seenMeanwhile).toEqual(["ai-1", "print-1"]);
  });

  it.each([
    ["an id of another order", { copyId: "taken", kind: "ai_vendor" }],
    ["an id of another kind", { copyId: "own", kind: "ai_vendor" }],
    ["an id twice with two kinds", { copyId: "print-1", kind: "ai_vendor" }],
    ["an invalid id", { copyId: "a b", kind: "ai_vendor" }],
    ["an unknown kind", { copyId: "c9", kind: "elsewhere" as ExternalCopyKind }],
  ] satisfies Array<[string, ExternalCopyId]>)("change nothing if one of them has %s", async (_, bad) => {
    await store.createActiveOrder("ord_2");
    await send("taken", "print_vendor", "ord_2");
    await send("own");
    await begin();
    const before = await everything();
    await expect(declare([print, bad])).rejects.toThrow();
    await expect(close([print, bad])).rejects.toThrow();
    expect(await everything()).toEqual(before);
  });

  it("do not take back a confirmation, and may be repeated", async () => {
    await send("print-1");
    const confirmed = await confirm("print-1");
    expect((await declare([print, print, ai])).copies).toEqual([
      confirmed,
      { ...ai, registeredAtMs: 0 },
    ]);
  });

  it("are added in the same step that closes the list", async () => {
    await begin();
    nowMs = 1_000;
    const closing = close([ai, print]);
    const seenMeanwhile = store.listExternalCopies(ORDER);
    await closing;
    expect(await seenMeanwhile).toEqual({
      copies: [
        { ...ai, registeredAtMs: 1_000 },
        { ...print, registeredAtMs: 1_000 },
      ],
      closedAtMs: 1_000,
    });
  });

  it("are still added after the list was closed, as outstanding", async () => {
    await begin();
    nowMs = 1_000;
    await close();
    nowMs = 2_000;
    expect(await declare([print])).toEqual({ copies: [{ ...print, registeredAtMs: 2_000 }], closedAtMs: 1_000 });
    expect(await close([ai])).toEqual({
      copies: [
        { ...print, registeredAtMs: 2_000 },
        { ...ai, registeredAtMs: 2_000 },
      ],
      closedAtMs: 1_000,
    });
  });

  it("cannot be closed while the order can still allow copies", async () => {
    await expect(close([print])).rejects.toThrow("is not being deleted");
    expect(await store.listExternalCopies(ORDER)).toEqual({ copies: [], closedAtMs: null });
  });
});

/** Each of these reads the state and then writes something that is only allowed in that state. */
describe("a call that races the start of a deletion", () => {
  const races = {
    grant: { call: () => grant(), accepted: async () => (await store.listStagingGrants(ORDER)).length },
    promotion: { call: () => promote(), accepted: async () => (await store.listPromotions(ORDER)).length },
    "external copy": { call: () => send("c1"), accepted: async () => (await copyIds()).length },
  };

  it.each(Object.entries(races))("%s: is refused when the deletion was first", async (_, { call, accepted }) => {
    const deleting = begin();
    const late = call();
    await deleting;
    expect(await late).toEqual({ ok: false, reason: "order_state_DELETING" });
    expect(await accepted()).toBe(0);
  });

  it.each(Object.entries(races))(
    "%s: is seen by the deletion when the call was first",
    async (_, { call, accepted }) => {
      const early = call();
      const deleting = begin(SHORT_HORIZON_MS);
      // What the deletion can see at this point is all it will ever wait for.
      const seenByDeletion = accepted();
      // A call that reads the state now and writes later would date its write here, after the horizon.
      nowMs = 100_000_000;
      const decision = await early;
      const { horizonExpiresAtMs } = await deleting;
      expect(decision.ok ? 1 : 0).toBe(await seenByDeletion);
      expect(await accepted()).toBe(await seenByDeletion);
      for (const { expiresAtMs } of await store.listStagingGrants(ORDER)) {
        expect(expiresAtMs + HORIZON_MS - 120_000).toBeLessThanOrEqual(horizonExpiresAtMs!);
      }
    },
  );
});

describe("bad times and limits", () => {
  const badClocks = [NaN, Infinity, -1, MAX_TIMESTAMP_MS + 1];
  const calls: Record<string, () => Promise<unknown>> = {
    authorizeStagingGrant: () => grant(),
    registerPromotion: () => promote(),
    authorizeExternalCopy: () => send("c1"),
    declareExternalCopies: () => declare([{ copyId: "c1", kind: "ai_vendor" }]),
    beginDeletion: () => begin(),
  };

  for (const [name, call] of Object.entries(calls)) {
    it.each(badClocks)(`${name} changes nothing when the clock reads %s`, async (reading) => {
      const before = await everything();
      nowMs = reading;
      await expect(call()).rejects.toThrow("The store clock is not a usable timestamp");
      expect(await everything()).toEqual(before);
      nowMs = 1_000;
      await call();
      expect(await everything()).not.toEqual(before);
    });
  }

  it("closing and confirming change nothing either", async () => {
    await send("c1");
    await begin();
    const before = await everything();
    nowMs = NaN;
    await expect(close([{ copyId: "c2", kind: "ai_vendor" }])).rejects.toThrow("The store clock");
    await expect(confirm("c1")).rejects.toThrow("The store clock");
    expect(await everything()).toEqual(before);
  });

  it.each([NaN, Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER, MAX_TIMESTAMP_MS])(
    "beginDeletion refuses a horizon of %s and leaves the order ACTIVE",
    async (horizonMs) => {
      nowMs = 1_000;
      const before = await everything();
      await expect(begin(horizonMs)).rejects.toThrow("not a usable");
      expect(await everything()).toEqual(before);
    },
  );

  it("beginDeletion changes nothing if a grant cannot settle within the calendar", async () => {
    nowMs = MAX_TIMESTAMP_MS - 200_000;
    await grant();
    const before = await everything();
    await expect(begin(SHORT_HORIZON_MS)).rejects.toThrow("The deadline is not a usable timestamp");
    expect(await everything()).toEqual(before);
  });

  it("no grant is given with bad limits, or with an expiry outside the calendar", async () => {
    await expect(grant({ ...LIMITS, maxJobRuntimeSeconds: NaN })).rejects.toThrow("maxJobRuntimeSeconds");
    nowMs = MAX_TIMESTAMP_MS;
    await expect(grant()).rejects.toThrow("The deadline");
    expect(await store.listStagingGrants(ORDER)).toEqual([]);
  });
});

it("hands out copies: changing a result does not change the store", async () => {
  await grant();
  await promote();
  await send("c1");
  await confirm("c1");
  const before = structuredClone(await everything());
  const seen = await everything();
  seen.order!.orderGeneration = 9;
  seen.grants[0]!.expiresAtMs = 9;
  seen.promotions[0]!.finalKey = "9";
  seen.externalCopies.copies[0]!.confirmation!.evidenceRef = "9";
  (await confirm("c1")).confirmation!.evidenceRef = "9";
  expect(await everything()).toEqual(before);
});
