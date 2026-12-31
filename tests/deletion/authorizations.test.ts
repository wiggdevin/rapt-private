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
let clockReads: number;
/** Runs once, while the store reads the clock. */
let duringNextClockRead: (() => void) | undefined;
let store: InMemoryDeletionStore;

beforeEach(async () => {
  nowMs = 0;
  clockReads = 0;
  duringNextClockRead = undefined;
  store = new InMemoryDeletionStore(() => {
    clockReads++;
    const callback = duringNextClockRead;
    duringNextClockRead = undefined;
    callback?.();
    return new Date(nowMs);
  });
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

  it.each([
    ["first", [5_000, 0]],
    ["last", [0, 5_000]],
  ])("waits for the longest job of two grants that expire together, given %s", async (_, jobs) => {
    for (const maxJobRuntimeSeconds of jobs) await grant(resolveHorizonLimits({ maxJobRuntimeSeconds }));
    // 120 + 5,000 + 600 + 30 + 10 seconds.
    expect((await begin(SHORT_HORIZON_MS)).horizonExpiresAtMs).toBe(5_760_000);
    expect(await store.listStagingGrants(ORDER)).toHaveLength(2);
  });

  it("keeps the limits as they were when the grant was given", async () => {
    const limits = { ...LIMITS };
    await grant(limits);
    limits.maxJobRuntimeSeconds = 0;
    expect((await store.listStagingGrants(ORDER))[0]?.limits).toEqual(LIMITS);
    expect((await begin(SHORT_HORIZON_MS)).horizonExpiresAtMs).toBe(HORIZON_MS);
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

  it("never get a released id again, so that a repeated release cannot remove another one", async () => {
    await promote();
    await store.releasePromotion(ORDER, "p1");
    const refused = { ok: false, reason: "id_already_used" };
    expect(await promote("p1", "orders/ord_1/b.png")).toEqual(refused);
    expect(await promote()).toEqual(refused);
    expect(await store.listPromotions(ORDER)).toEqual([]);

    await store.createActiveOrder("ord_2");
    const elsewhere = { orderId: "ord_2", generation: 1, promotionId: "p1", finalKey: "orders/ord_2/a.png" };
    expect(await store.registerPromotion(elsewhere)).toEqual({ ok: true });
  });

  it("never get an id that was released before it was registered, so a release can be repeated", async () => {
    await store.releasePromotion(ORDER, "p1");
    // The answer was lost. Someone registers the id, and then the release is repeated.
    const registered = await promote();
    await store.releasePromotion(ORDER, "p1");
    expect(registered).toEqual({ ok: false, reason: "id_already_used" });
    expect(await store.listPromotions(ORDER)).toEqual([]);

    await store.createActiveOrder("ord_2");
    const elsewhere = { orderId: "ord_2", generation: 1, promotionId: "p1", finalKey: "orders/ord_2/a.png" };
    expect(await store.registerPromotion(elsewhere)).toEqual({ ok: true });
  });

  it("cannot be released under an invalid id", async () => {
    await expect(store.releasePromotion(ORDER, "a b")).rejects.toThrow("Invalid promotion id");
  });

  it("are not touched by a release for an unknown order, which reserves nothing either", async () => {
    await promote();
    const before = await everything();
    await store.releasePromotion("ord_2", "p1");
    expect(await everything()).toEqual(before);
    expect(await store.getOrder("ord_2")).toBeNull();

    await store.createActiveOrder("ord_2");
    const later = { orderId: "ord_2", generation: 1, promotionId: "p1", finalKey: "orders/ord_2/a.png" };
    expect(await store.registerPromotion(later)).toEqual({ ok: true });
  });

  it.each([
    "orders/ord_2/a.png",
    "orders/ord_12/a.png",
    "orders/ord_1/",
    "orders/ord_1/../ord_2/a.png",
    "orders/ord_1/b/a.png",
    "staging/ord_1/1/1",
    "a.png",
    "",
    undefined,
    null,
    ["orders/ord_1/a.png"],
    new String("orders/ord_1/a.png"),
    { toString: () => "orders/ord_1/a.png", startsWith: () => true, slice: () => "a.png" },
  ])("refuse %j as the final key", async (finalKey) => {
    await store.createActiveOrder("ord_2");
    const request = { orderId: ORDER, generation: 1, promotionId: "p1", finalKey: finalKey as string };
    await expect(store.registerPromotion(request)).rejects.toThrow("The final key is not one of this order");
    expect(await store.listPromotions(ORDER)).toEqual([]);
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
    await expect(send("")).rejects.toThrow("Invalid external copy id");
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
    ["an empty id", { copyId: "", kind: "ai_vendor" }],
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

describe("promotions and external copies need the exact generation", () => {
  it.each([undefined, null, 0, 2, NaN, "1", [1]])("%j is refused", async (given) => {
    const generation = given as number;
    const stale = { ok: false, reason: "stale_generation" };
    const promotion = { orderId: ORDER, promotionId: "p1", finalKey: "orders/ord_1/a.png" };
    const copy = { orderId: ORDER, copyId: "c1", kind: "ai_vendor" } as const;
    expect(await store.registerPromotion({ ...promotion, generation })).toEqual(stale);
    expect(await store.authorizeExternalCopy({ ...copy, generation })).toEqual(stale);
    expect(await store.registerPromotion(promotion as typeof promotion & { generation: number })).toEqual(stale);
    expect(await store.authorizeExternalCopy(copy as typeof copy & { generation: number })).toEqual(stale);
    expect(await store.listPromotions(ORDER)).toEqual([]);
    expect(await copyIds()).toEqual([]);
  });
});

/** The clock belongs to the caller too, so it can call the store while a method runs. */
describe("a call made while another one reads the clock comes first", () => {
  const deleting = { ok: false, reason: "order_state_DELETING" };

  it.each([
    ["grant", () => grant()],
    ["promotion", () => promote()],
    ["external copy", () => send("c1")],
  ])("a deletion refuses the %s", async (_, call) => {
    duringNextClockRead = () => void begin(SHORT_HORIZON_MS);
    expect(await call()).toEqual(deleting);
    expect(await everything()).toMatchObject({
      order: { deletionState: "DELETING", inFlightPromotions: 0, horizonExpiresAtMs: SHORT_HORIZON_MS },
      grants: [],
      externalCopies: { copies: [] },
    });
  });

  it("a promotion under the same id", async () => {
    duringNextClockRead = () => void promote("p1", "orders/ord_1/b.png");
    expect(await promote()).toEqual({ ok: false, reason: "id_already_used" });
    expect((await store.listPromotions(ORDER)).map((p) => p.finalKey)).toEqual(["orders/ord_1/b.png"]);
  });

  it("an external copy under the same id", async () => {
    await begin();
    duringNextClockRead = () => void declare([{ copyId: "c1", kind: "ai_vendor" }]);
    await expect(declare([{ copyId: "c1", kind: "print_vendor" }])).rejects.toThrow("already used");
    duringNextClockRead = () => void declare([{ copyId: "c2", kind: "ai_vendor" }]);
    await expect(close([{ copyId: "c2", kind: "print_vendor" }])).rejects.toThrow("already used");
    expect(await store.listExternalCopies(ORDER)).toEqual({
      copies: [
        { copyId: "c1", kind: "ai_vendor", registeredAtMs: 0 },
        { copyId: "c2", kind: "ai_vendor", registeredAtMs: 0 },
      ],
      closedAtMs: null,
    });
  });

  it("a confirmation and a closing time", async () => {
    await send("c1");
    await begin();
    duringNextClockRead = () => {
      void confirm("c1", { confirmedBy: "vendor-2", evidenceRef: "ticket-2" });
      nowMs = 1_000;
    };
    expect((await confirm("c1")).confirmation).toEqual({
      confirmedBy: "vendor-2",
      evidenceRef: "ticket-2",
      recordedAtMs: 0,
    });
    duringNextClockRead = () => {
      void close();
      nowMs = 2_000;
    };
    expect((await close()).closedAtMs).toBe(1_000);
  });

  it("a grant, and a deletion with a longer horizon", async () => {
    duringNextClockRead = () => {
      void grant();
      void begin(HORIZON_MS + 1);
    };
    expect(await begin(SHORT_HORIZON_MS)).toMatchObject({ orderGeneration: 2, horizonExpiresAtMs: HORIZON_MS + 1 });
  });
});

/** `value` with every field and list entry readable once. `onRead` runs at each read. */
function readableOnce<T extends object>(value: T, onRead: (name: string) => void = () => {}): T {
  const once = Array.isArray(value) ? [] : {};
  for (const [name, field] of Object.entries(value)) {
    let reads = 0;
    Object.defineProperty(once, name, {
      enumerable: true,
      get: () => {
        if (++reads > 1) throw new Error(`${name} was read twice`);
        onRead(name);
        return typeof field === "object" ? readableOnce(field, onRead) : field;
      },
    });
  }
  return once as T;
}

describe("what the caller hands in is read once, before the state", () => {
  const copies: ExternalCopyId[] = [
    { copyId: "c1", kind: "ai_vendor" },
    { copyId: "c2", kind: "print_vendor" },
  ];
  type Read = <T extends object>(request: T) => T;
  const active: Record<string, (read: Read) => Promise<unknown>> = {
    authorizeStagingGrant: (read) => store.authorizeStagingGrant(read({ orderId: ORDER, limits: { ...LIMITS } })),
    registerPromotion: (read) =>
      store.registerPromotion(
        read({ orderId: ORDER, generation: 1, promotionId: "p1", finalKey: "orders/ord_1/a.png" }),
      ),
    authorizeExternalCopy: (read) =>
      store.authorizeExternalCopy(read({ orderId: ORDER, generation: 1, copyId: "c1", kind: "ai_vendor" })),
  };
  const others: Record<string, (read: Read) => Promise<unknown>> = {
    declareExternalCopies: (read) => store.declareExternalCopies(read({ orderId: ORDER, copies })),
    closeExternalCopies: (read) => store.closeExternalCopies(read({ orderId: ORDER, copies })),
    confirmExternalCopy: (read) =>
      store.confirmExternalCopy(read({ orderId: ORDER, copyId: "sent", ...CONFIRMATION })),
    beginDeletion: (read) => store.beginDeletion(read({ orderId: ORDER, horizonMs: HORIZON_MS + 1 })),
  };

  it.each(Object.entries({ ...active, ...others }))("%s, and so is the clock, also in a repeat", async (name, call) => {
    await send("sent");
    if (name === "closeExternalCopies") await begin();
    const before = await everything();
    clockReads = 0;
    await call((request) => readableOnce(request));
    expect(await everything()).not.toEqual(before);
    await call((request) => readableOnce(request));
    expect(clockReads).toBe(2);
  });

  it.each(Object.entries(active))("%s is refused if reading any field starts the deletion", async (_, call) => {
    const names: string[] = [];
    await call((request) => readableOnce(request, (name) => names.push(name)));
    expect(names.length).toBeGreaterThan(1);
    for (const [index, name] of names.entries()) {
      store = new InMemoryDeletionStore(() => new Date(nowMs));
      await store.createActiveOrder(ORDER);
      let read = 0;
      const decision = call((request) => readableOnce(request, () => void (read++ === index && begin())));
      expect(await decision, name).toEqual({ ok: false, reason: "order_state_DELETING" });
    }
  });

  it("an id that changes cannot hide a copy behind another one", async () => {
    await send("x");
    let reads = 0;
    const kind: ExternalCopyKind = "ai_vendor";
    const changing = {
      kind,
      get copyId() {
        return reads++ === 0 ? "x" : "y";
      },
    };
    await expect(declare([changing])).rejects.toThrow("already used");
    reads = 0;
    const request = Object.defineProperties({ orderId: ORDER, generation: 1 }, Object.getOwnPropertyDescriptors(changing));
    expect(await store.authorizeExternalCopy(request as typeof request & ExternalCopyId)).toEqual({
      ok: false,
      reason: "id_already_used",
    });
    expect(await copyIds()).toEqual(["x"]);
  });

  it("a list that changes cannot bring in a copy that was not checked", async () => {
    await store.createActiveOrder("ord_2");
    await send("taken", "print_vendor", "ord_2");
    await begin();
    for (const call of ["declareExternalCopies", "closeExternalCopies"] as const) {
      let reads = 0;
      const changing = {
        orderId: ORDER,
        get copies() {
          return reads++ === 0 ? copies : [{ copyId: "taken", kind: "ai_vendor" as const }];
        },
      };
      await store[call](changing);
      expect(await copyIds()).toEqual(["c1", "c2"]);
    }
  });

  it("a list with an entry that cannot be read is refused as a whole", async () => {
    await begin();
    const before = await everything();
    const broken = Object.defineProperty([...copies], 1, {
      get: () => {
        throw new Error("unreadable");
      },
    });
    await expect(declare(broken)).rejects.toThrow("unreadable");
    await expect(close(broken)).rejects.toThrow("unreadable");
    for (const notAList of [{}, { length: 0 }, "", new Set(copies), null]) {
      await expect(declare(notAList as unknown as ExternalCopyId[])).rejects.toThrow("not a list");
      await expect(close(notAList as unknown as ExternalCopyId[])).rejects.toThrow("not a list");
    }
    expect(await everything()).toEqual(before);
  });

  describe.each(["declareExternalCopies", "closeExternalCopies"] as const)("a list given to %s", (call) => {
    beforeEach(async () => {
      await send("old");
      await confirm("old");
      await begin();
    });

    it("may give one object that changes for every entry: each is copied before the next is read", async () => {
      const shared: ExternalCopyId = { copyId: "", kind: "print_vendor" };
      const entry = (copyId: string) => ({ get: () => Object.assign(shared, { copyId }) });
      const list = Object.defineProperties([], { 0: entry("fresh"), 1: entry("old") }) as ExternalCopyId[];
      const { copies: known } = await store[call]({ orderId: ORDER, copies: list });
      expect(known.filter((copy) => !copy.confirmation).map((copy) => copy.copyId)).toEqual(["fresh"]);
    });

    it("has the length it had when that was read, once", async () => {
      let reads = 0;
      const shrinking = new Proxy([...copies], {
        get: (target, name) => (name === "length" ? (reads++ === 0 ? 2 : 1) : Reflect.get(target, name)),
      });
      await store[call]({ orderId: ORDER, copies: shrinking });
      expect(await copyIds()).toEqual(["old", "c1", "c2"]);
      expect(reads).toBe(1);
    });

    it.each([
      ["first", [, copies[1]]],
      ["last", [copies[0], ,]],
      ["null", [copies[0], null]],
    ])("is refused as a whole if an entry is missing: %s", async (_, list) => {
      const before = await everything();
      await expect(store[call]({ orderId: ORDER, copies: list as ExternalCopyId[] })).rejects.toThrow("is missing");
      expect(await everything()).toEqual(before);
    });
  });

  it("a horizon that starts another deletion while it is read cannot shorten that one", async () => {
    const request = {
      orderId: ORDER,
      get horizonMs() {
        void begin(90_000);
        return SHORT_HORIZON_MS;
      },
    };
    expect((await store.beginDeletion(request)).horizonExpiresAtMs).toBe(90_000);
  });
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
    nowMs = MAX_TIMESTAMP_MS - 1_660_000;
    await grant();
    nowMs++;
    const before = await everything();
    await expect(begin(SHORT_HORIZON_MS)).rejects.toThrow("The deadline is not a usable timestamp");
    expect(await everything()).toEqual(before);
  });

  it("no grant is given with bad limits, or with an expiry outside the calendar", async () => {
    await expect(grant({ ...LIMITS, maxJobRuntimeSeconds: NaN })).rejects.toThrow("maxJobRuntimeSeconds");
    nowMs = MAX_TIMESTAMP_MS;
    await expect(grant()).rejects.toThrow("The deadline");
    nowMs = MAX_TIMESTAMP_MS - 1_660_000 + 1;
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
