import { describe, expect, it } from "vitest";
import { InMemoryDeletionStore } from "../../src/deletion/memory.js";
import type { DurableDeletionStore, FenceDecision, FencedOrderRecord } from "../../src/deletion/ports.js";
import { COPY_CHECKS } from "./store-kit-copies.js";
import { ORDER_CHECKS } from "./store-kit-orders.js";
import { SWEEP_CHECKS } from "./store-kit-sweeps.js";
import { describeDeletionStore, runCheck, type DeletionStoreFixture } from "./store-kit.js";

/** Counts the pause points of one call and does something at one of them. */
class PausePoints {
  private passed = 0;
  private at = 0;
  private action: (() => Promise<void> | void) | undefined;

  arm(at: number, action: () => Promise<void> | void): void {
    this.passed = 0;
    this.at = at;
    this.action = action;
  }
  disarm(): void {
    this.action = undefined;
  }
  pause(): Promise<void> | void {
    if (!this.action || ++this.passed !== this.at) return;
    const { action } = this;
    this.disarm();
    return action();
  }
}

type OpenStore = (now: () => Date, points: PausePoints) => InMemoryDeletionStore;

/**
 * One process has no second connection, so both are the same store. The first point is before the store gets the call,
 * the last one after its write and before the answer. Between them are the points where the store reads the clock, and
 * where a faulty store waits between two steps.
 */
function inMemory(
  open: OpenStore = (now) => new InMemoryDeletionStore(now),
  startsAt = "2027-01-20T16:00:00.000Z",
): () => Promise<DeletionStoreFixture> {
  return async () => {
    let nowMs = Date.parse(startsAt);
    const points = new PausePoints();
    const inner = open(() => {
      void points.pause();
      return new Date(nowMs);
    }, points);
    const store: DurableDeletionStore = new Proxy(inner, {
      get(_, property) {
        const method = Reflect.get(inner, property) as (...args: unknown[]) => Promise<unknown>;
        return async (...args: unknown[]) => {
          void points.pause();
          const answer = await method.apply(inner, args);
          void points.pause();
          return answer;
        };
      },
    });
    return {
      store,
      other: store,
      deleteOrderLogs: async (orderId) => [
        inner.durableDeleteLog.filter((entry) => entry.orderId === orderId).map((entry) => entry.orderGeneration),
      ],
      clock: {
        nowMs: () => nowMs,
        advance: async (ms) => void (nowMs += ms),
      },
      async overlap(call, meanwhile, point) {
        let running: Promise<void> | undefined;
        points.arm(point, () => (running = meanwhile()));
        await call();
        points.disarm();
        await running;
        return running !== undefined;
      },
      async cut(call, point) {
        let isCut = false;
        points.arm(point, () => {
          isCut = true;
          throw new Error("The connection was lost");
        });
        await call();
        points.disarm();
        return isCut;
      },
    };
  };
}

const CHECKS = [...ORDER_CHECKS, ...COPY_CHECKS, ...SWEEP_CHECKS];

describeDeletionStore("The in-memory store", inMemory(), CHECKS);
describeDeletionStore("The in-memory store in 1971", inMemory(undefined, "1971-01-20T16:00:00.000Z"), CHECKS);

/** Correct, but not like the in-memory store where `ports.ts` leaves a choice. The kit may not ask for more. */
class OtherCorrectStore extends InMemoryDeletionStore {
  private reads = 0;

  override listStagingGrants = async (orderId: string) => this.inAnyOrder(await super.listStagingGrants(orderId));
  override listPromotions = async (orderId: string) => this.inAnyOrder(await super.listPromotions(orderId));
  override listSweeps = async (orderId: string) => this.inAnyOrder(await super.listSweeps(orderId));
  override listIncidents = async (orderId: string) => this.inAnyOrder(await super.listIncidents(orderId));
  override async listExternalCopies(orderId: string) {
    const { copies, closedAtMs } = await super.listExternalCopies(orderId);
    return { copies: this.inAnyOrder(copies), closedAtMs };
  }
  override registerPromotion(request: Parameters<DurableDeletionStore["registerPromotion"]>[0]) {
    return this.generationFirst(request, super.registerPromotion(request));
  }
  override authorizeExternalCopy(request: Parameters<DurableDeletionStore["authorizeExternalCopy"]>[0]) {
    return this.generationFirst(request, super.authorizeExternalCopy(request));
  }

  /** Not even the same order for two reads. */
  private inAnyOrder<T>(rows: T[]): T[] {
    return ++this.reads % 2 === 0 ? rows : rows.reverse();
  }

  private async generationFirst(
    { orderId, generation }: { orderId: string; generation: number },
    pending: Promise<FenceDecision>,
  ): Promise<FenceDecision> {
    const row = this["rows"].get(orderId);
    const isStale = row !== undefined && row.order.orderGeneration !== generation;
    const decision = await pending;
    return isStale && !decision.ok ? { ok: false, reason: "stale_generation" } : decision;
  }
}

describeDeletionStore("Another correct store", inMemory((now) => new OtherCorrectStore(now)), CHECKS);

/** Stores that do in two steps what has to be one. Between the two they wait, as a second statement would. */
class FaultyStore extends InMemoryDeletionStore {
  constructor(
    now: () => Date,
    private readonly points: PausePoints,
  ) {
    super(now);
  }

  /** Decides with what the order had in `field` before the pause. */
  protected async decideLate<T>(
    orderId: string,
    field: "order" | "externalCopies",
    call: () => Promise<T>,
  ): Promise<T> {
    const row = this["rows"].get(orderId);
    const old = structuredClone(row?.[field]);
    await this.points.pause();
    if (!row || !old) return call();
    const current = row[field];
    Object.assign(row, { [field]: old });
    const pending = call();
    Object.assign(row, { [field]: current });
    return pending;
  }

  protected async addReceiptLate(orderId: string, call: () => Promise<FencedOrderRecord>): Promise<FencedOrderRecord> {
    const result = await call();
    const row = this["rows"].get(orderId)!;
    const receipts = row.receipts.splice(0);
    await this.points.pause();
    row.receipts.unshift(...receipts);
    return result;
  }
}

const FAULTY_STORES: Record<string, { store: typeof FaultyStore; failed: string }> = {
  "gives an upload grant after the deletion started": {
    store: class extends FaultyStore {
      override authorizeStagingGrant(request: Parameters<DurableDeletionStore["authorizeStagingGrant"]>[0]) {
        const own = structuredClone(request);
        return this.decideLate(own.orderId, "order", () => super.authorizeStagingGrant(own));
      }
    },
    failed: "authorizeStagingGrant during the start of a deletion: ends as if one call had come after the other",
  },
  "registers a promotion after the deletion ended": {
    store: class extends FaultyStore {
      override registerPromotion(request: Parameters<DurableDeletionStore["registerPromotion"]>[0]) {
        const own = structuredClone(request);
        return this.decideLate(own.orderId, "order", () => super.registerPromotion(own));
      }
    },
    failed: "registerPromotion during a whole deletion: ends as if one call had come after the other",
  },
  "leaves a print that it allowed out of the first receipt": {
    store: class extends FaultyStore {
      override beginDeletion(request: Parameters<DurableDeletionStore["beginDeletion"]>[0]) {
        const own = structuredClone(request);
        return this.decideLate(own.orderId, "externalCopies", () => super.beginDeletion(own));
      }
    },
    failed: "beginDeletion during the last authorizations: ends as if one call had come after the other",
  },
  "shows DELETING before there is a receipt": {
    store: class extends FaultyStore {
      override beginDeletion(request: Parameters<DurableDeletionStore["beginDeletion"]>[0]) {
        const own = structuredClone(request);
        return this.addReceiptLate(own.orderId, () => super.beginDeletion(own));
      }
    },
    failed: "beginDeletion during the last authorizations: is seen by another connection as a whole or not at all",
  },
  "calls DELETE_ORDER durable although no log has it": {
    store: class extends FaultyStore {
      override async recordDurableDeleteOrder(): Promise<void> {}
      override async markDurableDeleteRecorded(orderId: string): Promise<void> {
        const row = this["rows"].get(orderId);
        if (row) row.order = { ...row.order, durableDeleteRecorded: true };
      }
    },
    failed: "DELETE_ORDER counts as durable only when every log has it, and each log has it once",
  },
};

describe("the kit finds a store that", () => {
  it.each(Object.entries(FAULTY_STORES))("%s", async (_, { store: Store, failed }) => {
    const open = inMemory((now, points) => new Store(now, points));
    const failures = new Map<string, unknown>();
    for (const { name, run } of CHECKS) await runCheck(open, run).catch((error: unknown) => failures.set(name, error));
    // A crash of the harness is not a find.
    expect(failures.get(failed)).toMatchObject({ name: "AssertionError" });
  });
});

const OVERLAPS = [
  ": ends as if one call had come after the other",
  ": is seen by another connection as a whole or not at all",
  ": one gets both, the other none",
];
const CUTS = [": is all or nothing when the connection is lost, and can be repeated"];
type Harness = Pick<DeletionStoreFixture, "overlap" | "cut">;
interface UselessHarness {
  replace(real: Harness): Partial<Harness>;
  checks: string[];
  /** A case whose call is refused. It writes nothing, so a cut after its commit cannot be told from one before. */
  except?: string;
  says: RegExp;
}

/** Each of them would let every store pass, faulty or not. */
const USELESS_HARNESSES: Record<string, UselessHarness> = {
  "never pauses a call": {
    replace: () => ({
      overlap: (call) => call().then(() => false),
      cut: (call) => call().then(() => false),
    }),
    checks: [...OVERLAPS, ...CUTS],
    says: /^Harness: the call has no pause point/,
  },
  "starts the second call after the first one": {
    replace: () => ({ overlap: (call, meanwhile, point) => call().then(meanwhile).then(() => point === 1) }),
    checks: OVERLAPS,
    says: /^Harness: at pause point 1 the two calls did not overlap/,
  },
  "reports a cut and still gives the answer": {
    replace: () => ({ cut: (call, point) => call().then(() => point === 1) }),
    checks: CUTS,
    says: /^Harness: the call got its answer after the cut/,
  },
  "never cuts between the commit and the answer": {
    replace: (real) => ({ cut: (call, point) => (point === 1 ? real.cut(call, 1) : call().then(() => false)) }),
    checks: CUTS,
    except: "beginSweep, the second, during the release of the last promotion",
    says: /^Harness: the call has to be cut before and after its commit/,
  },
};

describe("the kit refuses a harness that", () => {
  it.each(Object.entries(USELESS_HARNESSES))("%s", async (_, { replace, checks, except, says }) => {
    const open = async () => {
      const real = await inMemory()();
      return { ...real, ...replace(real) };
    };
    const affected = CHECKS.filter(
      ({ name }) => checks.some((ending) => name.endsWith(ending)) && !(except && name.startsWith(except)),
    );
    expect(affected.length).toBeGreaterThan(0);
    for (const { run } of affected) await expect(runCheck(open, run)).rejects.toThrow(says);
  });
});
