import { describe, expect, it } from "vitest";
import { InMemoryDeletionStore } from "../../src/deletion/memory.js";
import type { DurableDeletionStore, FencedOrderRecord } from "../../src/deletion/ports.js";
import { COPY_CHECKS } from "./store-kit-copies.js";
import { ORDER_CHECKS } from "./store-kit-orders.js";
import { SWEEP_CHECKS } from "./store-kit-sweeps.js";
import { describeDeletionStore, runCheck, type DeletionStoreFixture } from "./store-kit.js";

/** Counts the pause points of one call and does something at one of them. */
class PausePoints {
  passed = 0;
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
 * One process has no second connection, so both are the same store. Point 1 starts both calls in the same instant. The
 * others are where the store reads the clock, and where a faulty store waits between two steps.
 */
function inMemory(open: OpenStore = (now) => new InMemoryDeletionStore(now)): () => Promise<DeletionStoreFixture> {
  return async () => {
    let nowMs = Date.parse("2027-01-20T16:00:00.000Z");
    const points = new PausePoints();
    const store = open(() => {
      void points.pause();
      return new Date(nowMs);
    }, points);
    return {
      store,
      other: store satisfies DurableDeletionStore,
      clock: {
        nowMs: () => nowMs,
        advance: async (ms) => void (nowMs += ms),
      },
      async overlap(call, meanwhile, point) {
        if (point === 1) {
          await Promise.all([call(), meanwhile()]);
          return true;
        }
        let running: Promise<void> | undefined;
        points.arm(point - 1, () => (running = meanwhile()));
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
        return isCut || points.passed === point - 1;
      },
      deleteOrderLogs: async (orderId) => [
        store.durableDeleteLog.filter((entry) => entry.orderId === orderId).map((entry) => entry.orderGeneration),
      ],
    };
  };
}

const CHECKS = [...ORDER_CHECKS, ...COPY_CHECKS, ...SWEEP_CHECKS];

describeDeletionStore("The in-memory store", inMemory(), CHECKS);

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
