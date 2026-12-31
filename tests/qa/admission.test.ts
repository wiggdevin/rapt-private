import { expect, it } from "vitest";
import { QaAdmission, QaBusyError, configureSharedQaAdmission, qaImageMemoryMb, qaProcessMemoryMb, sharedQaAdmission } from "../../src/qa/admission.js";
import { withQaDeadline } from "../../src/qa/deadline.js";

const soon = () => new Promise((resolve) => setTimeout(resolve, 5));

it("hands out the budget first come, first served", async () => {
  const admission = new QaAdmission({ budgetMb: 100, maxQueued: 5 });
  const order: string[] = [];
  const first = await admission.acquire(60, 1000);
  const large = admission.acquire(80, 1000).then((lease) => (order.push("large"), lease));
  const small = admission.acquire(10, 1000).then((lease) => (order.push("small"), lease));
  await soon();
  expect([order, admission.reservedMb]).toEqual([[], 60]); // the small one fits but does not overtake
  first.shrinkTo(20);
  await soon();
  expect([order, admission.reservedMb]).toEqual([["large"], 100]);
  first.shrinkTo(90); // never grows
  expect(admission.reservedMb).toBe(100);
  (await large).release();
  (await large).release();
  (await small).release();
  first.release();
  expect([order, admission.reservedMb]).toEqual([["large", "small"], 0]);
});

it("refuses when the queue is full, the wait is over or the request can never fit", async () => {
  const admission = new QaAdmission({ budgetMb: 100, maxQueued: 1 });
  await expect(admission.acquire(101, 1000)).rejects.toBeInstanceOf(QaBusyError);
  await expect(admission.acquire(Number.NaN, 1000)).rejects.toBeInstanceOf(QaBusyError);
  const lease = await admission.acquire(100, 1000);
  const waiting = admission.acquire(1, 10);
  // Refused at once: with a wait this long, queueing would time the test out.
  await expect(admission.acquire(1, 60_000)).rejects.toBeInstanceOf(QaBusyError);
  await expect(waiting).rejects.toBeInstanceOf(QaBusyError);
  lease.release();
  expect(admission.reservedMb).toBe(0);
  expect(() => new QaAdmission({ budgetMb: 0, maxQueued: 1 })).toThrow(RangeError);
});

it("lets the next one in when the one in front gives up", async () => {
  const admission = new QaAdmission({ budgetMb: 100, maxQueued: 5 });
  await admission.acquire(50, 1000);
  const large = admission.acquire(80, 10);
  const small = admission.acquire(50, 1000);
  await expect(large).rejects.toBeInstanceOf(QaBusyError);
  await small;
  expect(admission.reservedMb).toBe(100);
});

it("has one shared budget per process, set at most once", () => {
  const configured = configureSharedQaAdmission({ budgetMb: 5000, maxQueued: 3 });
  expect(sharedQaAdmission()).toBe(configured);
  expect(sharedQaAdmission()).toBe(sharedQaAdmission());
  expect(() => configureSharedQaAdmission({ budgetMb: 1, maxQueued: 1 })).toThrow(/already in use/);
  expect(qaProcessMemoryMb()).toBeGreaterThan(100);
  expect(qaImageMemoryMb({ byteLength: 25_000_000, pixels: 25_000_000 })).toBe(1139);
});

it("refuses a result that comes after the deadline, however it was late", async () => {
  await expect(withQaDeadline(10, () => new Promise(() => {}))).rejects.toThrow();
  let seen: AbortSignal | undefined;
  const blocking = async (signal: AbortSignal) => {
    seen = signal;
    const end = performance.now() + 30;
    while (performance.now() < end);
    return "late";
  };
  await expect(withQaDeadline(10, blocking)).rejects.toThrow();
  expect(seen!.aborted).toBe(true);
  expect(await withQaDeadline(1000, async () => "in time")).toBe("in time");
});
