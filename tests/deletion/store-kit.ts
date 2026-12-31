import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { resolveHorizonLimits, type DeletionHorizonLimits } from "../../src/deletion/horizon.js";
import { finalPrefixFor } from "../../src/deletion/keys.js";
import type { DurableDeletionStore, ExternalCopyKind, SweepKind } from "../../src/deletion/ports.js";

/**
 * What a store has to bring to be checked: docs/deletion/store-contract.md. The kit only calls the methods of
 * `DurableDeletionStore`, and never looks inside a store.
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
   */
  overlap(call: () => Promise<void>, meanwhile: () => Promise<void>, point: number): Promise<boolean>;
  /**
   * Cuts the connection of `call` at that point. The last point is after the commit: only the answer is lost. False
   * means that `call` has fewer points, and ended normally.
   */
  cut(call: () => Promise<void>, point: number): Promise<boolean>;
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

export function describeDeletionStore(
  name: string,
  open: () => Promise<DeletionStoreFixture>,
  checks: readonly StoreCheck[],
): void {
  describe(`${name} keeps the deletion store contract`, () => {
    for (const check of checks) it(check.name, () => runCheck(open, check.run));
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
export function newOrder(fixture: DeletionStoreFixture): { order: OrderCalls; other: OrderCalls } {
  const orderId = `kit-${randomUUID()}`;
  const tickets: number[] = [];
  return {
    order: callsFor(fixture, fixture.store, orderId, tickets),
    other: callsFor(fixture, fixture.other, orderId, tickets),
  };
}

export async function preparedOrder(fixture: DeletionStoreFixture, steps: readonly Step[]) {
  const both = newOrder(fixture);
  for (const step of steps) await step(both.order);
  return both;
}

/** The calls of one order in short form. Ids of promotions and copies get the order id in front. */
function callsFor(fixture: DeletionStoreFixture, store: DurableDeletionStore, orderId: string, tickets: number[]) {
  const startMs = fixture.clock.nowMs();
  const id = (name: string) => `${orderId}-${name}`;
  const copiesOf = (names: readonly string[], kind: ExternalCopyKind) =>
    names.map((name) => ({ copyId: id(name), kind }));
  const reads = {
    order: () => use(store.getOrder(orderId)),
    grants: () => use(store.listStagingGrants(orderId)),
    promotions: () => use(store.listPromotions(orderId)),
    copies: () => use(store.listExternalCopies(orderId)),
    sweeps: () => use(store.listSweeps(orderId)),
    receipt: () => use(store.getReceipt(orderId)),
    revisions: () => use(store.listReceiptRevisions(orderId)),
    incidents: () => use(store.listIncidents(orderId)),
  };
  return {
    ...reads,
    orderId,
    id,
    create: () => use(store.createActiveOrder(orderId)),
    grant: (limits: DeletionHorizonLimits = LIMITS) =>
      send((request) => store.authorizeStagingGrant(request), { orderId, limits: { ...limits } }),
    promote: (name = "p1", file = "a.png", generation = 1) =>
      send((request) => store.registerPromotion(request), {
        orderId,
        generation,
        promotionId: id(name),
        finalKey: finalPrefixFor(orderId) + file,
      }),
    release: (name = "p1") => use(store.releasePromotion(orderId, id(name))),
    print: (name = "c1", kind: ExternalCopyKind = "print_vendor", generation = 1) =>
      send((request) => store.authorizeExternalCopy(request), { orderId, generation, copyId: id(name), kind }),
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
    record: (ticket: number, leftovers = 0) => {
      const seq = tickets[ticket - 1];
      if (seq === undefined) return Promise.reject(new Error("No such ticket"));
      return send((request) => store.recordSweep(request), { orderId, seq, leftovers });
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
    if (typeof value === "number") return value > 1e11 ? `ms ${value - startMs}` : value;
    if (typeof value === "string") {
      return /^\d{4}-.*Z$/.test(value) ? `iso ${Date.parse(value) - startMs}` : value.replaceAll(orderId, "ORDER");
    }
    if (Array.isArray(value)) {
      const entries = value.map((entry) => comparable(entry));
      if (["answers", "sweeps", "revisions"].includes(field)) return entries;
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
  return copy;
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

export function checksOf({ name, prepare, call, meanwhile }: StoreCase): StoreCheck[] {
  return [
    {
      name: `${name}: ends as if one call had come after the other`,
      async run(fixture) {
        const allowed: unknown[] = [];
        for (let position = 0; position <= meanwhile.length; position++) {
          const { order } = await preparedOrder(fixture, prepare);
          const others: unknown[] = [];
          for (const step of meanwhile.slice(0, position)) others.push(await outcome(() => step(order)));
          const own = await outcome(() => call(order));
          for (const step of meanwhile.slice(position)) others.push(await outcome(() => step(order)));
          allowed.push(order.comparable({ own, answers: others, state: await order.look() }));
        }
        await atEveryPoint(async (point) => {
          const { order, other } = await preparedOrder(fixture, prepare);
          const others: unknown[] = [];
          let own: unknown;
          const reached = await fixture.overlap(
            async () => void (own = await outcome(() => call(order))),
            async () => {
              for (const step of meanwhile) others.push(await outcome(() => step(other)));
            },
            point,
          );
          if (!reached) return false;
          expect(allowed).toContainEqual(order.comparable({ own, answers: others, state: await order.look() }));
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
        await atEveryPoint(async (point) => {
          const { order } = await preparedOrder(fixture, prepare);
          let own: unknown;
          const reached = await fixture.cut(async () => void (own = await outcome(() => call(order))), point);
          const after = await order.look();
          const isWritten = own !== "throws" || !isSame(after, before);
          expect(after).toEqual(isWritten ? once : before);
          await outcome(() => call(order));
          expect(await order.look()).toEqual(isWritten ? twice : once);
          return reached;
        });
      },
    },
    {
      name: `${name}: is seen by another connection as a whole or not at all`,
      async run(fixture) {
        await atEveryPoint(async (point) => {
          const { order, other } = await preparedOrder(fixture, prepare);
          const before = await order.look();
          let seen: Record<string, unknown> = {};
          const reached = await fixture.overlap(
            async () => void (await outcome(() => call(order))),
            async () => void (seen = await other.look()),
            point,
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

export async function atEveryPoint(run: (point: number) => Promise<boolean>): Promise<void> {
  for (let point = 1; point <= 100; point++) {
    if (!(await run(point))) return;
  }
  throw new Error("The call has too many pause points");
}
