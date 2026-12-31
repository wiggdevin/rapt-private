import { beforeEach, describe, expect, it } from "vitest";
import { MAX_TIMESTAMP_MS } from "../../src/deletion/horizon.js";
import { InMemoryDeletionStore } from "../../src/deletion/memory.js";
import type { ExternalCopyId, ExternalCopyKind, SweepKind } from "../../src/deletion/ports.js";
import { isSendableDeletionReceipt, summarizeExternalCopies } from "../../src/deletion/receipts.js";
import { toDeletionReceiptInput } from "../../src/emails/render.js";

const ORDER = "ord_1";
const START_MS = Date.parse("2027-01-20T16:00:00.000Z");
const HORIZON_MS = 1_660_000;
const print = (copyId: string): ExternalCopyId => ({ copyId, kind: "print_vendor" });
const NO_COPIES = {
  ai_vendor: "not_applicable",
  downloaded_print_composite: "not_applicable",
  print_vendor: "not_applicable",
};

let nowMs: number;
/** Runs once, while the store reads the clock. */
let duringNextClockRead: (() => void) | undefined;
let store: InMemoryDeletionStore;

beforeEach(async () => {
  nowMs = START_MS;
  duringNextClockRead = undefined;
  store = new InMemoryDeletionStore(() => {
    const callback = duringNextClockRead;
    duringNextClockRead = undefined;
    callback?.();
    return new Date(nowMs);
  });
  await store.createActiveOrder(ORDER);
});

const iso = (ms: number) => new Date(ms).toISOString();
const send = (copyId: string, kind: ExternalCopyKind = "print_vendor") =>
  store.authorizeExternalCopy({ orderId: ORDER, generation: 1, copyId, kind });
const confirm = (copyId: string) =>
  store.confirmExternalCopy({ orderId: ORDER, copyId, confirmedBy: "vendor-1", evidenceRef: "ticket-1" });
const declare = (...copies: ExternalCopyId[]) => store.declareExternalCopies({ orderId: ORDER, copies });
const close = (...copies: ExternalCopyId[]) => store.closeExternalCopies({ orderId: ORDER, copies });
const begin = (horizonMs = HORIZON_MS) => store.beginDeletion({ orderId: ORDER, horizonMs });
const tryTicket = (kind: SweepKind) => store.beginSweep({ orderId: ORDER, kind });
async function ticket(kind: SweepKind): Promise<number> {
  const decision = await tryTicket(kind);
  if (!decision.ok) throw new Error(decision.reason);
  return decision.ticket.seq;
}
const record = (seq: number, leftovers = 0) => store.recordSweep({ orderId: ORDER, seq, leftovers });
const sweep = async (kind: SweepKind, leftovers = 0) => record(await ticket(kind), leftovers);
async function makeDurable(): Promise<void> {
  await store.recordDurableDeleteOrder(ORDER, 2);
  await store.markDurableDeleteRecorded(ORDER);
}
/** Everything up to the moment at which a second sweep may begin. */
async function readyForSecondSweep(...copies: ExternalCopyId[]): Promise<void> {
  await begin();
  await makeDurable();
  await sweep("first");
  await close(...copies);
  nowMs += HORIZON_MS;
}
async function finalReceipt(): Promise<void> {
  await readyForSecondSweep();
  await sweep("second");
  expect(await status()).toBe("FINAL");
}
const receipt = async () => (await store.getReceipt(ORDER))!;
const status = async () => (await receipt()).status;
const revisions = () => store.listReceiptRevisions(ORDER);
const order = async () => (await store.getOrder(ORDER))!;
const everything = async () => ({
  order: await order(),
  copies: await store.listExternalCopies(ORDER),
  sweeps: await store.listSweeps(ORDER),
  receipts: await revisions(),
  incidents: await store.listIncidents(ORDER),
});

describe("receipt revision 1", () => {
  it("is PROVISIONAL and appears in the same step as DELETING", async () => {
    await send("p1");
    expect(await store.getReceipt(ORDER)).toBeNull();
    const deleting = begin();
    const seenMeanwhile = Promise.all([store.getOrder(ORDER), store.getReceipt(ORDER)]);
    await deleting;
    const [seenOrder, seenReceipt] = await seenMeanwhile;
    expect(seenOrder?.deletionState).toBe("DELETING");
    expect(seenReceipt).toEqual({
      receiptId: "del-ord_1-g2",
      orderId: ORDER,
      orderGeneration: 2,
      revision: 1,
      status: "PROVISIONAL",
      internalPrefixEmptyVerifiedAt: null,
      horizonSatisfied: false,
      externalCopies: { ...NO_COPIES, print_vendor: "outstanding" },
      issuedAt: iso(START_MS),
    });
    await begin(HORIZON_MS + 1);
    expect(await revisions()).toHaveLength(1);
  });

  it("does not exist, and neither does DELETING, when the clock is unusable", async () => {
    nowMs = NaN;
    await expect(begin()).rejects.toThrow("The store clock");
    expect(await order()).toMatchObject({ deletionState: "ACTIVE", orderGeneration: 1 });
    expect(await store.getReceipt(ORDER)).toBeNull();
    nowMs = START_MS;
    await begin();
    expect(await revisions()).toHaveLength(1);
  });
});

describe("the summary per kind", () => {
  it("is confirmed only when every copy of that kind is", () => {
    const registeredAtMs = 0;
    const confirmation = { confirmedBy: "v", evidenceRef: "t", recordedAtMs: 0 };
    expect(
      summarizeExternalCopies([
        { copyId: "a", kind: "print_vendor", registeredAtMs, confirmation },
        { copyId: "b", kind: "print_vendor", registeredAtMs },
        { copyId: "c", kind: "print_vendor", registeredAtMs, confirmation },
        { copyId: "d", kind: "ai_vendor", registeredAtMs, confirmation },
      ]),
    ).toEqual({ ai_vendor: "confirmed", downloaded_print_composite: "not_applicable", print_vendor: "outstanding" });
    expect(summarizeExternalCopies([])).toEqual(NO_COPIES);
  });
});

describe("when a sweep may begin", () => {
  it("never on an ACTIVE or unknown order", async () => {
    await expect(tryTicket("first")).rejects.toThrow("is ACTIVE");
    await expect(tryTicket("second")).rejects.toThrow("is ACTIVE");
    await expect(store.beginSweep({ orderId: "ord_x", kind: "first" })).rejects.toThrow("Unknown order");
  });

  it("the second one needs every condition, and a refusal leaves no ticket behind", async () => {
    await store.registerPromotion({ orderId: ORDER, generation: 1, promotionId: "p", finalKey: "orders/ord_1/a" });
    await begin();
    const refusedWith = async (reason: string) => {
      const before = await store.listSweeps(ORDER);
      expect(await tryTicket("second")).toEqual({ ok: false, reason });
      expect(await store.listSweeps(ORDER)).toEqual(before);
    };
    await refusedWith("first_sweep_missing");
    await sweep("first");
    await refusedWith("delete_order_not_durable");
    await makeDurable();
    await refusedWith("external_copies_not_closed");
    await close();
    nowMs += HORIZON_MS - 1;
    for (let i = 0; i < 100; i++) await refusedWith("horizon_not_passed");
    nowMs += 1;
    await refusedWith("promotions_in_flight");
    await store.releasePromotion(ORDER, "p");
    expect(await tryTicket("second")).toEqual({
      ok: true,
      ticket: { seq: 2, kind: "second", horizonExpiresAtMs: START_MS + HORIZON_MS },
    });
  });

  it("the first one is over once it was clean, and is repeated after leftovers", async () => {
    await begin();
    await sweep("first", 3);
    expect((await order()).firstSweepDoneAtMs).toBeUndefined();
    expect(await tryTicket("second")).toEqual({ ok: false, reason: "first_sweep_missing" });
    nowMs += 1_000;
    await sweep("first");
    expect((await order()).firstSweepDoneAtMs).toBe(START_MS + 1_000);
    expect(await tryTicket("first")).toEqual({ ok: false, reason: "first_sweep_done" });
  });
});

describe("DELETE_ORDER", () => {
  it("counts as durable only when this deletion is in the log, and is logged once", async () => {
    await store.recordDurableDeleteOrder(ORDER, 1);
    await expect(store.markDurableDeleteRecorded(ORDER)).rejects.toThrow("is not being deleted");
    await begin();
    // The log hands out copies: changing one makes nothing durable.
    for (const entry of store.durableDeleteLog) entry.orderGeneration = 2;
    store.durableDeleteLog.push({ orderId: ORDER, orderGeneration: 2 });
    await expect(store.markDurableDeleteRecorded(ORDER)).rejects.toThrow("not in the durable log");
    expect((await order()).durableDeleteRecorded).toBe(false);
    await makeDurable();
    await makeDurable();
    expect((await order()).durableDeleteRecorded).toBe(true);
    expect(store.durableDeleteLog.filter((entry) => entry.orderGeneration === 2)).toEqual([
      { orderId: ORDER, orderGeneration: 2 },
    ]);
  });
});

describe("the two sweeps", () => {
  it("lead to DELETED and FINAL when nothing is left anywhere", async () => {
    await readyForSecondSweep();
    expect(await order()).toMatchObject({ deletionState: "DELETING" });
    const result = await sweep("second");
    expect(await order()).toMatchObject({ deletionState: "DELETED", orderGeneration: 2 });
    const finalizedAt = iso(START_MS + HORIZON_MS);
    expect(result).toEqual({ ok: true, receipt: await receipt() });
    expect(await receipt()).toMatchObject({
      revision: 2,
      status: "FINAL",
      internalPrefixEmptyVerifiedAt: finalizedAt,
      horizonSatisfied: true,
      externalCopies: NO_COPIES,
      issuedAt: finalizedAt,
      finalizedAt,
    });
  });

  it("are two, even if the first one could only run after the horizon", async () => {
    await begin();
    await close();
    nowMs += 10 * HORIZON_MS;
    await makeDurable();
    const first = await ticket("first");
    expect(await tryTicket("second")).toEqual({ ok: false, reason: "first_sweep_missing" });
    await record(first);
    expect((await order()).deletionState).toBe("DELETING");
    expect(await status()).toBe("PROVISIONAL");
    expect((await receipt()).horizonSatisfied).toBe(false);
    await sweep("second");
    expect(await status()).toBe("FINAL");
  });

  it("start over with the second one when it finds something", async () => {
    await readyForSecondSweep();
    await sweep("second", 1);
    expect((await order()).deletionState).toBe("DELETING");
    expect(await receipt()).toMatchObject({ status: "PROVISIONAL", internalPrefixEmptyVerifiedAt: null });
    await sweep("second");
    expect(await status()).toBe("FINAL");
    expect(await store.listIncidents(ORDER)).toEqual([]);
  });
});

describe("a sweep ticket", () => {
  it.each([
    [0, 0],
    [0, 5],
    [5, 0],
    [5, 5],
  ])("is used once: after %i leftovers, a second result of %i changes nothing", async (first, second) => {
    await readyForSecondSweep(print("p1"));
    const seq = await ticket("second");
    await record(seq, first);
    await confirm("p1");
    const before = await everything();
    expect(await record(seq, second)).toEqual({ ok: false, reason: "ticket_already_used" });
    expect(await everything()).toEqual(before);
    expect(await status()).toBe("PROVISIONAL");
  });

  it("proves nothing once the horizon has moved", async () => {
    await readyForSecondSweep();
    const seq = await ticket("second");
    await begin(2 * HORIZON_MS);
    expect(await record(seq)).toEqual({ ok: false, reason: "horizon_moved" });
    expect((await order()).deletionState).toBe("DELETING");
    expect(await status()).toBe("PROVISIONAL");
    expect(await tryTicket("second")).toEqual({ ok: false, reason: "horizon_not_passed" });
    nowMs = START_MS + 2 * HORIZON_MS;
    expect(await record(seq)).toEqual({ ok: false, reason: "ticket_already_used" });
    await sweep("second");
    expect(await status()).toBe("FINAL");
  });

  it("keeps its value when the same horizon is asked for again", async () => {
    await readyForSecondSweep();
    const seq = await ticket("second");
    await begin();
    expect(await record(seq)).toMatchObject({ ok: true });
  });

  it("proves nothing if the clock has gone back before the horizon since", async () => {
    await readyForSecondSweep();
    const seq = await ticket("second");
    nowMs -= 1;
    expect(await record(seq)).toEqual({ ok: false, reason: "horizon_not_passed" });
    expect(await status()).toBe("PROVISIONAL");
  });

  it("must be one that was given out for this order, with a real count", async () => {
    await readyForSecondSweep();
    const seq = await ticket("second");
    await store.createActiveOrder("ord_2");
    await store.beginDeletion({ orderId: "ord_2", horizonMs: HORIZON_MS });
    const before = await everything();
    for (const unknown of [0, seq + 1, -1, NaN]) await expect(record(unknown)).rejects.toThrow("Unknown sweep");
    await expect(store.recordSweep({ orderId: "ord_2", seq, leftovers: 0 })).rejects.toThrow("Unknown sweep");
    for (const count of [-1, NaN, 0.5, Infinity]) await expect(record(seq, count)).rejects.toThrow("Invalid leftovers");
    nowMs = MAX_TIMESTAMP_MS + 1;
    await expect(record(seq)).rejects.toThrow("The store clock");
    expect(await everything()).toEqual(before);
    nowMs = START_MS + HORIZON_MS;
    expect(await record(seq)).toMatchObject({ ok: true });
  });
});

describe("a clean and a dirty sweep at the same time", () => {
  it("dirty first: the clean result, which may have looked earlier, proves nothing", async () => {
    await readyForSecondSweep();
    const [clean, dirty] = [await ticket("second"), await ticket("second")];
    await record(dirty, 1);
    expect(await record(clean)).toEqual({ ok: false, reason: "older_than_a_finding" });
    expect(await status()).toBe("PROVISIONAL");
    expect((await order()).deletionState).toBe("DELETING");
  });

  it.each(["clean ticket first", "dirty ticket first"])("clean first (%s): FINAL is corrected", async (which) => {
    await readyForSecondSweep();
    const tickets = [await ticket("second"), await ticket("second")];
    const [clean, dirty] = which === "clean ticket first" ? tickets : tickets.reverse();
    await record(clean!);
    expect(await status()).toBe("FINAL");
    nowMs += 1_000;
    const result = await record(dirty!, 2);
    expect(result).toEqual({ ok: true, receipt: await receipt() });
    expect(await receipt()).toMatchObject({
      revision: 3,
      status: "PROVISIONAL",
      correctsRevision: 2,
      correctionOpenedAt: iso(nowMs),
      internalPrefixEmptyVerifiedAt: null,
    });
    expect(await store.listIncidents(ORDER)).toEqual([
      { contradictsRevision: 2, detectedAtMs: nowMs, externalCopyIds: [], leftovers: 2 },
    ]);
    await sweep("second");
    expect(await receipt()).toMatchObject({ revision: 4, status: "FINAL", correctsRevision: 2 });
  });

  it("leftovers count even on a ticket whose horizon has moved", async () => {
    await readyForSecondSweep();
    const old = await ticket("second");
    await begin(HORIZON_MS + 1);
    nowMs += 1;
    const newer = await ticket("second");
    await record(old, 1);
    expect(await record(newer)).toEqual({ ok: false, reason: "older_than_a_finding" });
  });
});

describe("a call made while a sweep call reads the clock or its input comes first", () => {
  it("a result for the same ticket", async () => {
    await readyForSecondSweep();
    const seq = await ticket("second");
    duringNextClockRead = () => void record(seq, 2);
    expect(await record(seq)).toEqual({ ok: false, reason: "ticket_already_used" });
    expect((await store.listSweeps(ORDER)).at(-1)?.result?.leftovers).toBe(2);
    expect(await status()).toBe("PROVISIONAL");
  });

  it("a longer horizon", async () => {
    await readyForSecondSweep();
    const before = await store.listSweeps(ORDER);
    duringNextClockRead = () => void begin(HORIZON_MS + 1);
    expect(await tryTicket("second")).toEqual({ ok: false, reason: "horizon_not_passed" });
    expect(await store.listSweeps(ORDER)).toEqual(before);
  });

  it("a finding reported while the number of leftovers is read", async () => {
    await readyForSecondSweep();
    const [clean, dirty] = [await ticket("second"), await ticket("second")];
    let reads = 0;
    const request = {
      orderId: ORDER,
      seq: clean,
      get leftovers() {
        if (reads++ === 0) void record(dirty, 1);
        return 0;
      },
    };
    expect(await store.recordSweep(request)).toEqual({ ok: false, reason: "older_than_a_finding" });
    expect(reads).toBe(1);
  });

  it("a kind that changes or does not exist gives no wrong ticket", async () => {
    await begin();
    let reads = 0;
    const changing = {
      orderId: ORDER,
      get kind(): SweepKind {
        return reads++ === 0 ? "first" : "second";
      },
    };
    expect(await store.beginSweep(changing)).toMatchObject({ ok: true, ticket: { kind: "first" } });
    await expect(tryTicket("third" as SweepKind)).rejects.toThrow("Unknown kind of sweep");
    expect(await store.listSweeps(ORDER)).toHaveLength(1);
  });
});

describe("a clean second sweep while the clock is behind the receipt", () => {
  it("is refused and recorded, so that the verification time is always the real one", async () => {
    await begin();
    await makeDurable();
    await sweep("first");
    nowMs += HORIZON_MS + 600_000;
    await close(print("p1"));
    nowMs -= 300_000;
    const before = await everything();
    const early = await ticket("second");
    const refused = { ok: false, reason: "clock_behind_receipt" };
    expect(await record(early)).toEqual(refused);
    const after = await everything();
    expect(after).toEqual({ ...before, sweeps: after.sweeps });
    expect(after.sweeps.at(-1)?.result).toEqual({ leftovers: 0, recordedAtMs: nowMs, refusal: refused.reason });

    nowMs += 300_000 - 1;
    expect(await sweep("second")).toEqual(refused);
    nowMs += 1;
    // The clock is right again, but the refused result stays refused.
    expect(await record(early)).toEqual({ ok: false, reason: "ticket_already_used" });
    await sweep("second");
    expect(await receipt()).toMatchObject({ status: "PROVISIONAL", internalPrefixEmptyVerifiedAt: iso(nowMs) });
    expect(await order()).toMatchObject({ deletionState: "DELETED" });
  });

  it("cannot close a correction before the time at which that was opened", async () => {
    await finalReceipt();
    nowMs += 600_000;
    await declare(print("p1"));
    const { correctionOpenedAt } = await receipt();
    nowMs -= 300_000;
    await confirm("p1");
    expect(await sweep("second")).toEqual({ ok: false, reason: "clock_behind_receipt" });
    nowMs += 300_000;
    await sweep("second");
    expect(await receipt()).toMatchObject({
      status: "FINAL",
      internalPrefixEmptyVerifiedAt: correctionOpenedAt,
      finalizedAt: correctionOpenedAt,
    });
  });

  it("still counts if it found something, and does not hold up a first sweep", async () => {
    await readyForSecondSweep();
    nowMs += 600_000;
    await declare(print("p1"));
    nowMs -= 300_000;
    expect(await sweep("second", 1)).toMatchObject({ ok: true });

    store = new InMemoryDeletionStore(() => new Date(nowMs));
    await store.createActiveOrder(ORDER);
    await begin();
    nowMs -= 1_000;
    expect(await sweep("first")).toMatchObject({ ok: true });
  });
});

describe("external copies and the receipt", () => {
  it("may be more than a function call has room for", async () => {
    const copies = Array.from({ length: 200_000 }, (_, index) => print(`p${index}`));
    await store.declareExternalCopies({ orderId: ORDER, copies });
    await readyForSecondSweep();
    expect(await sweep("second")).toMatchObject({ ok: true });
    expect(await receipt()).toMatchObject({ status: "PROVISIONAL", internalPrefixEmptyVerifiedAt: iso(nowMs) });
  });

  it("a sweep that began before the last confirmation makes it FINAL, if its clean result is recorded after it", async () => {
    // On purpose: the sweep speaks for our own storage, the confirmation for a copy elsewhere. Neither affects the other.
    await readyForSecondSweep(print("p1"));
    const begunBefore = await ticket("second");
    await confirm("p1");
    expect(await status()).toBe("PROVISIONAL");
    await record(begunBefore);
    expect(await status()).toBe("FINAL");
  });

  it.each(["ai_vendor", "downloaded_print_composite", "print_vendor"] as const)(
    "one outstanding copy at %s prevents FINAL, and its confirmation alone does not give it",
    async (kind) => {
      await readyForSecondSweep({ copyId: "c1", kind });
      await sweep("second");
      expect(await order()).toMatchObject({ deletionState: "DELETED" });
      expect(await receipt()).toMatchObject({ status: "PROVISIONAL", externalCopies: { [kind]: "outstanding" } });
      await confirm("c1");
      expect(await receipt()).toMatchObject({ status: "PROVISIONAL", externalCopies: { [kind]: "confirmed" } });
      await sweep("second");
      expect(await status()).toBe("FINAL");
    },
  );

  it("a confirmation of the first print does not cover the second one", async () => {
    await send("p1");
    await send("p2");
    await readyForSecondSweep();
    await confirm("p1");
    await confirm("p1");
    await sweep("second");
    expect(await receipt()).toMatchObject({ status: "PROVISIONAL", externalCopies: { print_vendor: "outstanding" } });
    await confirm("p2");
    await sweep("second");
    expect(await status()).toBe("FINAL");
  });

  it("add a revision only when the receipt says something new", async () => {
    await readyForSecondSweep(print("p1"), print("p2"));
    await sweep("second");
    const verified = (await receipt()).internalPrefixEmptyVerifiedAt;
    const count = (await revisions()).length;
    nowMs += 1_000;
    await confirm("p1");
    await sweep("second");
    expect(await revisions()).toHaveLength(count);
    expect((await receipt()).internalPrefixEmptyVerifiedAt).toBe(verified);
    await confirm("p2");
    expect(await revisions()).toHaveLength(count + 1);
  });

  it("are all declared before a competing sweep can make the receipt FINAL", async () => {
    await begin();
    await makeDurable();
    await sweep("first");
    nowMs += HORIZON_MS;
    // The caller that knows the copies dies before it closes the list. Nobody else can finish without closing it.
    await declare({ copyId: "a1", kind: "ai_vendor" });
    expect(await tryTicket("second")).toEqual({ ok: false, reason: "external_copies_not_closed" });
    await close({ copyId: "a1", kind: "ai_vendor" }, print("p1"));
    await confirm("a1");
    await sweep("second");
    expect(await receipt()).toMatchObject({
      status: "PROVISIONAL",
      externalCopies: { ai_vendor: "confirmed", print_vendor: "outstanding" },
    });
  });
});

describe("after FINAL", () => {
  it("a copy found later adds an incident, a PROVISIONAL that names the FINAL, then a corrected FINAL", async () => {
    await finalReceipt();
    const [first, final] = await revisions();
    const deleted = await order();
    nowMs += 86_400_000;
    const openedAt = iso(nowMs);
    await declare(print("p1"), print("p2"));
    const { finalizedAt: _, ...rest } = final!;
    const provisional = {
      ...rest,
      revision: 3,
      status: "PROVISIONAL",
      externalCopies: { ...NO_COPIES, print_vendor: "outstanding" },
      issuedAt: openedAt,
      correctsRevision: 2,
      correctionOpenedAt: openedAt,
    };
    expect(await revisions()).toEqual([first, final, provisional]);
    expect(await store.listIncidents(ORDER)).toEqual([
      { contradictsRevision: 2, detectedAtMs: nowMs, externalCopyIds: ["p1", "p2"], leftovers: 0 },
    ]);

    nowMs += 1_000;
    await confirm("p1");
    await confirm("p2");
    await sweep("second");
    const closedAt = iso(nowMs);
    expect((await revisions()).slice(0, 3)).toEqual([first, final, provisional]);
    expect(await receipt()).toEqual({
      ...provisional,
      revision: 5,
      status: "FINAL",
      externalCopies: { ...NO_COPIES, print_vendor: "confirmed" },
      internalPrefixEmptyVerifiedAt: closedAt,
      issuedAt: closedAt,
      finalizedAt: closedAt,
    });
    expect(await order()).toEqual(deleted);

    await declare(print("p3"));
    expect(await receipt()).toMatchObject({ revision: 6, status: "PROVISIONAL", correctsRevision: 5 });
    expect((await store.listIncidents(ORDER)).at(-1)).toMatchObject({ contradictsRevision: 5 });
  });

  it("another finding during an open correction is another incident of the same correction", async () => {
    await finalReceipt();
    await declare(print("p1"));
    const { correctionOpenedAt } = await receipt();
    nowMs += 1_000;
    await declare({ copyId: "a1", kind: "ai_vendor" });
    expect(await receipt()).toMatchObject({ revision: 4, correctsRevision: 2, correctionOpenedAt });
    expect(await store.listIncidents(ORDER)).toHaveLength(2);
  });

  it("a sweep that began before the finding cannot close the correction", async () => {
    await finalReceipt();
    const early = await ticket("second");
    await declare(print("p1"));
    await confirm("p1");
    expect(await record(early)).toEqual({ ok: false, reason: "older_than_a_finding" });
    expect(await status()).toBe("PROVISIONAL");
  });

  it("what is already known, and clean sweeps, change nothing on the receipt", async () => {
    await readyForSecondSweep(print("p1"));
    await confirm("p1");
    await sweep("second");
    const before = await revisions();
    nowMs += 1_000;
    await declare(print("p1"));
    await confirm("p1");
    await sweep("second");
    await begin(10 * HORIZON_MS);
    expect(await revisions()).toEqual(before);
    expect(await store.listIncidents(ORDER)).toEqual([]);
  });
});

it("media found while a DELETED order waits for a confirmation withdraws the verification until the next clean sweep", async () => {
  await readyForSecondSweep(print("p1"));
  await sweep("second");
  const sendable = await receipt();
  expect(isSendableDeletionReceipt(sendable)).toBe(true);
  expect(isSendableDeletionReceipt({ ...sendable, horizonSatisfied: false })).toBe(false);
  nowMs += 1_000;
  await sweep("second", 1);
  const disputed = await receipt();
  expect(disputed).toMatchObject({ revision: sendable.revision + 1, internalPrefixEmptyVerifiedAt: null });
  expect(isSendableDeletionReceipt(disputed)).toBe(false);
  nowMs += 1_000;
  await sweep("second");
  expect(await receipt()).toEqual({
    ...sendable,
    revision: sendable.revision + 2,
    internalPrefixEmptyVerifiedAt: iso(nowMs),
    issuedAt: iso(nowMs),
  });
});

it("a first sweep that is recorded very late does not change a DELETED order", async () => {
  await begin();
  await makeDurable();
  const late = await ticket("first");
  await sweep("first");
  await close();
  nowMs += HORIZON_MS;
  await sweep("second");
  const before = { order: await order(), receipts: await revisions() };
  await record(late);
  expect({ order: await order(), receipts: await revisions() }).toEqual(before);
});

it("a DELETED order never changes; later sweeps are in their own history", async () => {
  await readyForSecondSweep(print("p1"));
  await sweep("second");
  const deleted = await order();
  const history = await store.listSweeps(ORDER);
  nowMs += 1_000;
  await begin(10 * HORIZON_MS);
  await makeDurable();
  await store.createActiveOrder(ORDER);
  await confirm("p1");
  await sweep("second", 2);
  await sweep("second");
  await declare(print("p2"));
  await close(print("p3"));
  expect(await tryTicket("first")).toEqual({ ok: false, reason: "first_sweep_done" });
  expect(await order()).toEqual(deleted);
  const sweeps = await store.listSweeps(ORDER);
  expect(sweeps.slice(0, history.length)).toEqual(history);
  expect(sweeps.slice(history.length).map((s) => s.result?.leftovers)).toEqual([2, 0]);
  for (const call of [
    store.authorizeStagingGrant({
      orderId: ORDER,
      limits: {
        maxTokenLifeSeconds: 1,
        maxJobRuntimeSeconds: 0,
        maxUploadTransferSeconds: 1,
        clockSkewSeconds: 0,
        transactionDelaySeconds: 1,
      },
    }),
    store.registerPromotion({ orderId: ORDER, generation: 2, promotionId: "p", finalKey: "orders/ord_1/a" }),
    store.authorizeExternalCopy({ orderId: ORDER, generation: 2, ...print("p4") }),
  ]) {
    expect(await call).toEqual({ ok: false, reason: "order_state_DELETED" });
  }
});

describe("the real email conversion", () => {
  const sendable = async () => {
    const all = (await revisions()).filter(isSendableDeletionReceipt);
    return all.map((r) => toDeletionReceiptInput(r));
  };

  it("accepts every sendable revision of a deletion with a correction", async () => {
    await readyForSecondSweep(print("p1"), { copyId: "a1", kind: "ai_vendor" });
    await sweep("second");
    nowMs += 1_000;
    await confirm("a1");
    nowMs += 1_000;
    await confirm("p1");
    await sweep("second");
    nowMs += 1_000;
    await declare(print("p2"));
    nowMs += 1_000;
    await confirm("p2");
    await sweep("second");
    expect((await sendable()).map((r) => [r.revision, r.status, r.correctsRevision])).toEqual([
      [3, "PROVISIONAL", undefined],
      [4, "PROVISIONAL", undefined],
      [6, "FINAL", undefined],
      [7, "PROVISIONAL", 6],
      [9, "FINAL", 6],
    ]);
  });

  it("accepts a corrected FINAL after media was found in our own storage", async () => {
    await finalReceipt();
    nowMs += 1_000;
    await sweep("second", 1);
    expect(isSendableDeletionReceipt(await receipt())).toBe(false);
    nowMs += 1_000;
    await sweep("second");
    expect((await sendable()).map((r) => [r.revision, r.status])).toEqual([
      [2, "FINAL"],
      [4, "FINAL"],
    ]);
  });

  it("accepts them when the clock went back: no revision is dated before the one it follows", async () => {
    await readyForSecondSweep(print("p1"));
    nowMs += 60_000;
    await sweep("second");
    nowMs -= 30_000;
    await confirm("p1");
    expect(await receipt()).toMatchObject({ status: "PROVISIONAL", issuedAt: iso(nowMs + 30_000) });
    nowMs += 40_000;
    await sweep("second");
    nowMs -= 10_000;
    await declare(print("p2"));
    await confirm("p2");
    nowMs += 10_000;
    await sweep("second");
    expect(await status()).toBe("FINAL");
    expect(await sendable()).toHaveLength(4);
    const issued = (await revisions()).map((r) => r.issuedAt);
    expect(issued).toEqual([...issued].sort());
  });

  it("never sees a revision from before the second sweep", async () => {
    await send("p1");
    await begin();
    await sweep("first");
    expect(await sendable()).toEqual([]);
  });
});

it("hands out copies: changing a result does not change the store", async () => {
  await readyForSecondSweep(print("p1"));
  const result = await sweep("second");
  const before = structuredClone(await everything());
  if (result.ok) result.receipt.status = "FINAL";
  const seen = await everything();
  seen.receipts[0]!.status = "FINAL";
  seen.sweeps[0]!.result!.leftovers = 9;
  (await receipt()).externalCopies.print_vendor = "confirmed";
  expect(await everything()).toEqual(before);
});
