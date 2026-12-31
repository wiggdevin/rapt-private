import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { resolveHorizonLimits, type DeletionHorizonLimits } from "../../src/deletion/horizon.js";
import type {
  DeletionReceiptRecord,
  DurableDeletionStore,
  ExternalCopyKind,
  FencedOrderRecord,
  SweepKind,
} from "../../src/deletion/ports.js";
import { deletionReceiptSchema, isoTimestamp } from "../../src/emails/schemas.js";

/**
 * What a store has to bring to be checked. The kit only calls the methods of `DurableDeletionStore`, and never looks
 * inside a store.
 *
 * `overlap` and `cut` need pause points inside the calls of a store. On SQL, wrap the function through which `store`
 * sends its statements. There is one point before each statement of the call, BEGIN and COMMIT included, and one more
 * when the last statement has been answered and the method has not returned yet. At its point the wrapper either starts
 * `meanwhile` and waits, or ends the connection and throws. The kit fails if a call was never held or never cut.
 *
 * The WRAPPER has to start `meanwhile`, from inside the method of `store` that reached the point. The kit tells that by
 * its async context, so starting it from anywhere else fails, also while the call is still running.
 */
export interface DeletionStoreFixture {
  store: DurableDeletionStore;
  /** The same data through a connection of its own. */
  other: DurableDeletionStore;
  /** The STORE's clock. It stands still until `advance`, which also takes a negative number. */
  clock: { nowMs(): number; advance(ms: number): Promise<void> };
  /**
   * Holds `call` at its pause point number `point`, counted from 1, and starts `meanwhile`. `call` goes on when
   * `meanwhile` has ended or waits for a lock that `call` holds. Resolves when both have ended. False means that `call`
   * has fewer points, and that `meanwhile` was not started. Neither of the two ever rejects.
   *
   * On Postgres, `pg_blocking_pids` tells whether `meanwhile` waits for a lock.
   */
  overlap(call: () => Promise<void>, meanwhile: () => Promise<void>, point: number): Promise<boolean>;
  /**
   * Cuts the connection of `call` at that point. The last point is after the commit: only the answer is lost. False
   * means that `call` has fewer points, and ended normally.
   */
  cut(call: () => Promise<void>, point: number): Promise<boolean>;
  /**
   * How often `store` has looked for something up to now, in its database or in the logs. On SQL, count the statements in
   * the function that has the pause points, and the calls to the logs.
   */
  lookups(): number;
  /** For each durable log, the generations of the DELETE_ORDER entries it has for this order. Read from the logs. */
  deleteOrderLogs(orderId: string): Promise<number[][]>;
  dispose?(): Promise<void>;
}

export interface StoreCheck {
  name: string;
  run(fixture: DeletionStoreFixture): Promise<void>;
}

export type Step = (order: OrderCalls) => Promise<unknown>;

/** A write, and what other connections do while it runs. Every case gives three checks. */
export interface StoreCase {
  name: string;
  /** Runs before both. The order does not exist before `create`. */
  prepare: readonly Step[];
  call: Step;
  meanwhile: readonly Step[];
}

export const HORIZON_MS = 1_660_000;
export const LIMITS = resolveHorizonLimits();
/** On a real database a check runs a call once for every pause point of it, each time with an order of its own. */
const TIME_LIMIT_MS = 60_000;

/** Every step from ACTIVE to DELETED. */
export const WHOLE_DELETION: readonly Step[] = [
  (order) => order.begin(),
  (order) => order.log(),
  (order) => order.mark(),
  (order) => order.ticket("first"),
  (order) => order.record(1),
  (order) => order.close(),
  (order) => order.advance(HORIZON_MS),
  (order) => order.ticket("second"),
  (order) => order.record(2),
];

export function describeDeletionStore(
  name: string,
  open: () => Promise<DeletionStoreFixture>,
  checks: readonly StoreCheck[],
): void {
  describe(`${name} keeps the deletion store contract`, () => {
    for (const check of checks) it(check.name, () => runCheck(open, check.run), TIME_LIMIT_MS);
  });
}

export async function runCheck(open: () => Promise<DeletionStoreFixture>, run: StoreCheck["run"]): Promise<void> {
  const fixture = await open();
  try {
    await run(fixture);
  } finally {
    await fixture.dispose?.();
  }
}

export type OrderCalls = ReturnType<typeof callsFor>;

/** An order id that no other check uses, also in a database that is not emptied. */
export const newOrderId = () => `kit-${randomUUID()}`;

/** The ids of promotions and copies begin with `prefix`, so they can be well formed also when the order id is not. */
export function newOrder(
  fixture: DeletionStoreFixture,
  orderId = newOrderId(),
  tickets: number[] = [],
  prefix = orderId,
): { order: OrderCalls; other: OrderCalls } {
  return {
    order: callsFor(fixture, fixture.store, orderId, tickets, prefix),
    other: callsFor(fixture, fixture.other, orderId, tickets, prefix),
  };
}

export async function preparedOrder(fixture: DeletionStoreFixture, steps: readonly Step[]) {
  const both = newOrder(fixture);
  for (const step of steps) await step(both.order);
  return both;
}

/** The calls of one order in short form. */
function callsFor(
  fixture: DeletionStoreFixture,
  store: DurableDeletionStore,
  orderId: string,
  tickets: number[],
  prefix: string,
) {
  const startMs = fixture.clock.nowMs();
  /** The generation that the last call of `promote` or `print` named. */
  const named: { generation?: number } = {};
  const id = (name: string) => `${prefix}-${name}`;
  const copiesOf = (names: readonly string[], kind: ExternalCopyKind) =>
    names.map((name) => ({ copyId: id(name), kind }));
  const reads = {
    order: () => use(store.getOrder(orderId)),
    grants: () => use(store.listStagingGrants(orderId)),
    promotions: () => use(store.listPromotions(orderId)),
    copies: () => use(store.listExternalCopies(orderId)),
    sweeps: () => use(store.listSweeps(orderId)),
    receipt: async () => {
      const receipt = await use(store.getReceipt(orderId));
      return receipt && withValidId(receipt);
    },
    revisions: async () => (await use(store.listReceiptRevisions(orderId))).map(withValidId),
    incidents: () => use(store.listIncidents(orderId)),
  };
  return {
    ...reads,
    orderId,
    id,
    named,
    create: () => use(store.createActiveOrder(orderId)),
    grant: (limits: DeletionHorizonLimits = LIMITS) =>
      send((request) => store.authorizeStagingGrant(request), { orderId, limits: { ...limits } }),
    promote: (name = "p1", file = "a.png", generation = 1) => {
      named.generation = generation;
      const finalKey = `orders/${orderId}/${file}`;
      const request = { orderId, generation, promotionId: id(name), finalKey };
      return send((given) => store.registerPromotion(given), request);
    },
    release: (name = "p1") => use(store.releasePromotion(orderId, id(name))),
    print: (name = "c1", kind: ExternalCopyKind = "print_vendor", generation = 1) => {
      named.generation = generation;
      return send((request) => store.authorizeExternalCopy(request), { orderId, generation, copyId: id(name), kind });
    },
    declare: (names: readonly string[], kind: ExternalCopyKind = "print_vendor") =>
      send((request) => store.declareExternalCopies(request), { orderId, copies: copiesOf(names, kind) }),
    close: (names: readonly string[] = [], kind: ExternalCopyKind = "print_vendor") =>
      send((request) => store.closeExternalCopies(request), { orderId, copies: copiesOf(names, kind) }),
    confirm: (name = "c1", evidenceRef = "proof-1", confirmedBy = "vendor-1") =>
      send((request) => store.confirmExternalCopy(request), {
        orderId,
        copyId: id(name),
        confirmedBy,
        evidenceRef,
      }),
    begin: (horizonMs = HORIZON_MS) => send((request) => store.beginDeletion(request), { orderId, horizonMs }),
    log: () => use(store.recordDurableDeleteOrder(orderId, 2)),
    mark: () => use(store.markDurableDeleteRecorded(orderId)),
    /** Begins a sweep. `record` names it by its place among the tickets of this order, from 1. */
    ticket: async (kind: SweepKind) => {
      const decision = await send((request) => store.beginSweep(request), { orderId, kind });
      if (decision.ok) tickets.push(decision.ticket.seq);
      return decision;
    },
    record: async (ticket: number, leftovers = 0) => {
      const seq = tickets[ticket - 1];
      if (seq === undefined) throw new Error("No such ticket");
      const decision = await send((request) => store.recordSweep(request), { orderId, seq, leftovers });
      if (decision.ok) withValidId(decision.receipt);
      return decision;
    },
    advance: (ms: number) => fixture.clock.advance(ms),
    logs: () => fixture.deleteOrderLogs(orderId),
    /** One read after the other, the order first, in a form that can be compared between orders. */
    look: async () => {
      const seen: Record<string, unknown> = {};
      for (const [name, read] of Object.entries(reads)) seen[name] = comparable(await outcome(read), name);
      return seen;
    },
    comparable,
  };

  /** Without what may differ between orders: ids, ticket numbers, the time of day, and the order of plain lists. */
  function comparable(value: unknown, field = ""): unknown {
    if (typeof value === "number") return field.endsWith("AtMs") ? `ms ${value - startMs}` : value;
    if (typeof value === "string") {
      return field.endsWith("At") ? `iso ${Date.parse(value) - startMs}` : value.replaceAll(orderId, "ORDER");
    }
    if (Array.isArray(value)) {
      const entries = value.map((entry) => comparable(entry));
      if (["answers", "revisions"].includes(field)) return entries;
      return entries.sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1));
    }
    if (typeof value !== "object" || value === null) return value;
    const fields = Object.entries(value).filter(([name]) => name !== "seq" && name !== "receiptId");
    return Object.fromEntries(fields.sort().map(([name, entry]) => [name, comparable(entry, name)]));
  }
}

/** Changes the request right after the call and the result right after it was read. Neither may reach the store. */
async function send<Request, Result>(call: (request: Request) => Promise<Result>, request: Request): Promise<Result> {
  const pending = call(request);
  spoil(request);
  return use(pending);
}

async function use<Result>(pending: Promise<Result>): Promise<Result> {
  const result = await pending;
  const copy = structuredClone(result);
  spoil(result);
  return asTheEmailTakesIt(copy);
}

/**
 * The schema of the deletion email decides which times a store may give. Only a time that it takes is then written in one
 * notation, so that the same instant is equal in all of them.
 */
function asTheEmailTakesIt<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") {
      asTheEmailTakesIt(entry);
    } else if (key.endsWith("At")) {
      expect(isoTimestamp.safeParse(entry).success, `the email takes ${key} ${entry}`).toBe(true);
      Reflect.set(value, key, new Date(entry).toISOString());
    }
  }
  return value;
}

/** The same schema decides about `receiptId`, which every receipt has to have. */
function withValidId(receipt: DeletionReceiptRecord): DeletionReceiptRecord {
  const { receiptId } = receipt;
  const issues = deletionReceiptSchema.safeParse({ receiptId }).error?.issues ?? [];
  const refusals = issues.filter(({ path }) => path[0] === "receiptId");
  expect(refusals, `the email refuses the receiptId ${JSON.stringify(receiptId)}`).toEqual([]);
  return receipt;
}

function spoil(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  for (const key of Object.keys(value)) {
    spoil(Reflect.get(value, key));
    Reflect.set(value, key, null);
  }
}

async function outcome(call: () => Promise<unknown>): Promise<unknown> {
  try {
    return (await call()) ?? null;
  } catch {
    return "throws";
  }
}

/**
 * Runs a step with nothing beside it, and gives what a race may answer in its place. That is the same answer, with one
 * exception: if the step is refused while the order is not ACTIVE and the step named an old generation, both refusals are
 * true, and `ports.ts` does not say which one comes first.
 */
async function allowedAnswer(order: OrderCalls, step: Step): Promise<unknown> {
  const before = (await outcome(order.order)) as FencedOrderRecord | null;
  delete order.named.generation;
  const answer = order.comparable(await outcome(() => step(order)));
  const { generation } = order.named;
  if (!before || before.deletionState === "ACTIVE") return answer;
  if (generation === undefined || generation === before.orderGeneration) return answer;
  const either = [`order_state_${before.deletionState}`, "stale_generation"].map((reason) => ({ ok: false, reason }));
  return either.some((refusal) => isSame(refusal, answer)) ? expect.toBeOneOf(either) : answer;
}

export function checksOf({ name, prepare, call, meanwhile }: StoreCase): StoreCheck[] {
  return [
    {
      name: `${name}: ends as if one call had come after the other`,
      async run(fixture) {
        const allowed: unknown[] = [];
        for (let position = 0; position <= meanwhile.length; position++) {
          const { order } = await preparedOrder(fixture, prepare);
          const others: unknown[] = [];
          for (const step of meanwhile.slice(0, position)) others.push(await allowedAnswer(order, step));
          const own = await allowedAnswer(order, call);
          for (const step of meanwhile.slice(position)) others.push(await allowedAnswer(order, step));
          allowed.push([{ own, answers: others }, await order.look()]);
        }
        await overlapAtEveryPoint(fixture, async (overlap) => {
          const { order, other } = await preparedOrder(fixture, prepare);
          const others: unknown[] = [];
          let own: unknown;
          const reached = await overlap(
            async () => void (own = await outcome(() => call(order))),
            async () => {
              for (const step of meanwhile) others.push(await outcome(() => step(other)));
            },
          );
          if (!reached) return false;
          expect(allowed).toContainEqual([order.comparable({ own, answers: others }), await order.look()]);
          return true;
        });
      },
    },
    {
      name: `${name}: is all or nothing when the connection is lost, and can be repeated`,
      async run(fixture) {
        const { order: whole } = await preparedOrder(fixture, prepare);
        const before = await whole.look();
        await call(whole);
        const once = await whole.look();
        await outcome(() => call(whole));
        const twice = await whole.look();
        const cuts = { beforeCommit: 0, afterCommit: 0 };
        await atEveryPoint(async (point) => {
          const { order } = await preparedOrder(fixture, prepare);
          const reached = await cutOff(fixture, () => call(order), point);
          const after = await order.look();
          const isWritten = !reached || !isSame(after, before);
          expect(after).toEqual(isWritten ? once : before);
          await outcome(() => call(order));
          expect(await order.look()).toEqual(isWritten ? twice : once);
          if (reached) cuts[isWritten ? "afterCommit" : "beforeCommit"]++;
          return reached;
        });
        // A call that is refused writes nothing, so nobody can tell the two apart.
        const writes = !isSame(once, before);
        if (!cuts.beforeCommit || (writes && !cuts.afterCommit)) {
          throw new Error(`Harness: the call has to be cut before and after its commit: ${JSON.stringify(cuts)}`);
        }
      },
    },
    {
      name: `${name}: is seen by another connection as a whole or not at all`,
      async run(fixture) {
        await overlapAtEveryPoint(fixture, async (overlap) => {
          const { order, other } = await preparedOrder(fixture, prepare);
          const before = await order.look();
          let seen: Record<string, unknown> = {};
          const reached = await overlap(
            async () => void (await outcome(() => call(order))),
            async () => void (seen = await other.look()),
          );
          if (!reached) return false;
          const after = await order.look();
          // The reads come one after the other. Once one shows the new state, the later ones have to show it too.
          const firstNew = Object.keys(seen).findIndex((name) => !isSame(seen[name], before[name]));
          const expected = Object.keys(seen).map((name, index) => [
            name,
            firstNew >= 0 && index >= firstNew ? after[name] : before[name],
          ]);
          expect(seen).toEqual(Object.fromEntries(expected));
          return true;
        });
      },
    },
  ];
}

/** Both sides come from `comparable`, which sorts fields and lists. */
const isSame = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

type Overlap = (call: () => Promise<void>, meanwhile: () => Promise<void>) => Promise<boolean>;

/** Everything that runs on behalf of a call, up to the statements that the store sends for it. */
const insideCall = new AsyncLocalStorage<object>();

/**
 * `overlap` of the fixture, at every pause point. What it says is not believed. The signal has to come from inside the
 * call: `meanwhile` starts in the async context of `call`, before `call` has ended. And at one point at least, `call` was
 * really held: `meanwhile` started and ended inside it. Before its first statement a call has no lock, so nothing keeps
 * a correct store from that.
 */
export async function overlapAtEveryPoint(
  fixture: DeletionStoreFixture,
  run: (overlap: Overlap) => Promise<boolean>,
): Promise<void> {
  let wasHeld = false;
  await atEveryPoint((point) =>
    run(async (call, meanwhile) => {
      const thisCall = {};
      const seen = { isRunning: false, startedInside: 0, ended: 0 };
      const reached = await fixture.overlap(
        () =>
          insideCall.run(thisCall, async () => {
            seen.isRunning = true;
            await call();
            seen.isRunning = false;
            seen.ended++;
          }),
        async () => {
          const isInside = seen.isRunning && insideCall.getStore() === thisCall;
          if (isInside) seen.startedInside++;
          await insideCall.exit(meanwhile);
          if (isInside && seen.isRunning) wasHeld = true;
          seen.ended++;
        },
        point,
      );
      const started = reached ? 1 : 0;
      if (seen.startedInside !== started) {
        throw new Error(`Harness: at pause point ${point} the second call did not start from inside the first one`);
      }
      if (seen.ended !== 1 + started) throw new Error(`Harness: at pause point ${point} a call was still running`);
      return reached;
    }),
  );
  if (!wasHeld) throw new Error("Harness: the call never waited at a pause point until the other one had ended");
}

/** `cut` of the fixture. A call that was cut must not get its answer, also when it was committed before. */
export async function cutOff(
  fixture: DeletionStoreFixture,
  call: () => Promise<unknown>,
  point: number,
): Promise<boolean> {
  let own: unknown;
  const reached = await fixture.cut(async () => void (own = await outcome(call)), point);
  if (reached && own !== "throws") throw new Error(`Harness: the call got its answer after the cut at point ${point}`);
  if (!reached) expect(own, "the answer of a call that was not cut").not.toBe("throws");
  return reached;
}

/** Runs once for every pause point, until `run` says that there is no such point. */
export async function atEveryPoint(run: (point: number) => Promise<boolean>): Promise<void> {
  for (let point = 1; point <= 100; point++) {
    if (await run(point)) continue;
    if (point === 1) throw new Error("Harness: the call has no pause point, so nothing was checked");
    return;
  }
  throw new Error("Harness: the call has too many pause points");
}
