import { describe, expect, it } from "vitest";
import { InMemoryDeletionStore } from "../../src/deletion/memory.js";
import type {
  DeletionReceiptRecord,
  DurableDeletionStore,
  FenceDecision,
  FencedOrderRecord,
} from "../../src/deletion/ports.js";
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
 * where a faulty store waits between two steps. The call waits at all of them but the clock, which answers at once.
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
          const held = points.pause();
          if (held) {
            // The caller may change its request while the call waits here. At every other point the store has to cope.
            const own = structuredClone(args);
            await held;
            args = own;
          }
          const answer = await method.apply(inner, args);
          await points.pause();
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

/**
 * Correct, but not like the in-memory store where `ports.ts` leaves a choice: rows come in any order, tickets have other
 * numbers, the times of a receipt end in `+00:00`, and a call with an old generation for an order that is not
 * ACTIVE gets one refusal or the other, in turn. The kit may not ask for more.
 */
class OtherCorrectStore extends InMemoryDeletionStore {
  private reads = 0;
  private refusals = 0;

  override listStagingGrants = async (orderId: string) => this.inAnyOrder(await super.listStagingGrants(orderId));
  override listPromotions = async (orderId: string) => this.inAnyOrder(await super.listPromotions(orderId));
  override async listIncidents(orderId: string) {
    const incidents = await super.listIncidents(orderId);
    for (const { externalCopyIds } of incidents) this.inAnyOrder(externalCopyIds);
    return this.inAnyOrder(incidents);
  }
  override async listSweeps(orderId: string) {
    const sweeps = await super.listSweeps(orderId);
    return this.inAnyOrder(sweeps.map((sweep) => ({ ...sweep, seq: otherNumber(sweep.seq) })));
  }
  override async beginSweep(request: Parameters<DurableDeletionStore["beginSweep"]>[0]) {
    const decision = await super.beginSweep(request);
    if (!decision.ok) return decision;
    return { ok: true as const, ticket: { ...decision.ticket, seq: otherNumber(decision.ticket.seq) } };
  }
  override async recordSweep(request: Parameters<DurableDeletionStore["recordSweep"]>[0]) {
    const decision = await super.recordSweep({ ...request, seq: otherNumber(request.seq) });
    return decision.ok ? { ok: true as const, receipt: withOffset(decision.receipt) } : decision;
  }
  override async getReceipt(orderId: string) {
    const receipt = await super.getReceipt(orderId);
    return receipt && withOffset(receipt);
  }
  override async listReceiptRevisions(orderId: string) {
    return (await super.listReceiptRevisions(orderId)).map((receipt) => withOffset(receipt));
  }
  override async listExternalCopies(orderId: string) {
    const { copies, closedAtMs } = await super.listExternalCopies(orderId);
    return { copies: this.inAnyOrder(copies), closedAtMs };
  }
  override registerPromotion(request: Parameters<DurableDeletionStore["registerPromotion"]>[0]) {
    return this.eitherRefusal(request, super.registerPromotion(request));
  }
  override authorizeExternalCopy(request: Parameters<DurableDeletionStore["authorizeExternalCopy"]>[0]) {
    return this.eitherRefusal(request, super.authorizeExternalCopy(request));
  }

  /** Not even the same order for two reads. */
  private inAnyOrder<T>(rows: T[]): T[] {
    return ++this.reads % 2 === 0 ? rows : rows.reverse();
  }

  private async eitherRefusal(
    { orderId, generation }: { orderId: string; generation: number },
    pending: Promise<FenceDecision>,
  ): Promise<FenceDecision> {
    const row = this["rows"].get(orderId);
    const isStale = row !== undefined && row.order.orderGeneration !== generation;
    const decision = await pending;
    if (decision.ok || !isStale || ++this.refusals % 2 === 0) return decision;
    return { ok: false, reason: "stale_generation" };
  }
}

/** The first ticket is 999,999. */
const otherNumber = (seq: number) => 1_000_000 - seq;

function withOffset(receipt: DeletionReceiptRecord): DeletionReceiptRecord {
  const fields = Object.entries(receipt).map(([name, value]) => [
    name,
    name.endsWith("At") && typeof value === "string" ? value.replace("Z", "+00:00") : value,
  ]);
  return Object.fromEntries(fields);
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

type RecordSweep = Parameters<DurableDeletionStore["recordSweep"]>[0];
type CloseCopies = Parameters<DurableDeletionStore["closeExternalCopies"]>[0];

const DURABLE_LOG = "DELETE_ORDER counts as durable only when every log has it, and each log has it once";
const FINDING = "a finding after FINAL adds an incident and a correction, and only a sweep begun later closes it";
const TERMINAL_GRANTS =
  "no upload grant is given once the deletion has started, nor after it, and the earlier ones stay as they are";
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
  "gives an upload grant for a deleted order": {
    store: class extends FaultyStore {
      override authorizeStagingGrant(request: Parameters<DurableDeletionStore["authorizeStagingGrant"]>[0]) {
        const row = this["rows"].get(request.orderId);
        if (row?.order.deletionState !== "DELETED") return super.authorizeStagingGrant(request);
        const { order } = row;
        row.order = { ...order, deletionState: "ACTIVE" };
        const pending = super.authorizeStagingGrant(request);
        row.order = order;
        return pending;
      }
    },
    failed: TERMINAL_GRANTS,
  },
  "keeps a grant that it refused": {
    store: class extends FaultyStore {
      override authorizeStagingGrant(request: Parameters<DurableDeletionStore["authorizeStagingGrant"]>[0]) {
        const row = this["rows"].get(request.orderId);
        if (row && row.order.deletionState !== "ACTIVE") row.grants.push(structuredClone(row.grants[0]!));
        return super.authorizeStagingGrant(request);
      }
    },
    failed: TERMINAL_GRANTS,
  },
  "refuses a late grant with a reason that cannot be true": {
    store: class extends FaultyStore {
      override async authorizeStagingGrant(request: Parameters<DurableDeletionStore["authorizeStagingGrant"]>[0]) {
        const decision = await super.authorizeStagingGrant(request);
        return decision.ok ? decision : { ok: false as const, reason: "stale_generation" as const };
      }
    },
    failed: TERMINAL_GRANTS,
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
    failed: DURABLE_LOG,
  },
  "finds nothing for an order id that no order can have": {
    store: class extends FaultyStore {
      override async getOrder(orderId: string) {
        return /^[\w-]{1,64}$/.test(orderId) ? super.getOrder(orderId) : null;
      }
    },
    failed: "an order id that is empty, too long or has a slash throws in every method",
  },
  "makes the receipt FINAL after the first of two confirmations": {
    store: class extends FaultyStore {
      override recordSweep(request: RecordSweep) {
        const row = this["rows"].get(request.orderId);
        if (!row) return super.recordSweep(request);
        const all = row.externalCopies;
        const confirmed = [...all].filter(([, copy]) => copy.confirmation);
        if (confirmed.length > 0) row.externalCopies = new Map(confirmed);
        const pending = super.recordSweep(request);
        row.externalCopies = all;
        return pending;
      }
    },
    failed: "one outstanding copy keeps the receipt PROVISIONAL through any number of clean sweeps",
  },
  "refuses a sweep that began before the last confirmation": {
    store: class extends FaultyStore {
      override async confirmExternalCopy(request: Parameters<DurableDeletionStore["confirmExternalCopy"]>[0]) {
        const row = this["rows"].get(request.orderId);
        const copy = await super.confirmExternalCopy(request);
        if (row) row.outdatedUpToSeq = row.sweeps.length;
        return copy;
      }
    },
    failed: "a confirmation alone never makes FINAL, but a clean result after it does, even of a sweep begun before",
  },
  "writes a new fact into the first revision": {
    store: class extends FaultyStore {
      override async recordSweep(request: RecordSweep) {
        const row = this["rows"].get(request.orderId);
        const decision = await super.recordSweep(request);
        const verifiedAt = row?.receipts.at(-1)?.internalPrefixEmptyVerifiedAt;
        if (row && verifiedAt) row.receipts[0]!.internalPrefixEmptyVerifiedAt = verifiedAt;
        return decision;
      }
    },
    failed: FINDING,
  },
  "shows the last FINAL receipt while a correction is open": {
    store: class extends FaultyStore {
      override async getReceipt(orderId: string) {
        const revisions = await super.listReceiptRevisions(orderId);
        return revisions.filter(({ status }) => status === "FINAL").at(-1) ?? revisions.at(-1) ?? null;
      }
    },
    failed: FINDING,
  },
  "names only one of the copies that were found together": {
    store: class extends FaultyStore {
      override async listIncidents(orderId: string) {
        const incidents = await super.listIncidents(orderId);
        return incidents.map((incident) => ({ ...incident, externalCopyIds: incident.externalCopyIds.slice(0, 1) }));
      }
    },
    failed: FINDING,
  },
  "adds a later finding to the earlier incident": {
    store: class extends FaultyStore {
      override async listIncidents(orderId: string) {
        const [first, ...later] = await super.listIncidents(orderId);
        if (!first) return [];
        const externalCopyIds = [first, ...later].flatMap((incident) => incident.externalCopyIds);
        return [{ ...first, externalCopyIds }, ...later];
      }
    },
    failed: FINDING,
  },
  "ignores what a repeated close brings after FINAL": {
    store: class extends FaultyStore {
      override closeExternalCopies(request: CloseCopies) {
        const isDeleted = this["rows"].get(request.orderId)?.order.deletionState === "DELETED";
        return super.closeExternalCopies(isDeleted ? { ...request, copies: [] } : request);
      }
    },
    failed: FINDING,
  },
  "keeps the old verification time after media was found": {
    store: class extends FaultyStore {
      override async recordSweep(request: RecordSweep) {
        const row = this["rows"].get(request.orderId);
        const verifiedAt = row?.receipts.at(-1)?.internalPrefixEmptyVerifiedAt ?? null;
        const decision = await super.recordSweep(request);
        if (row) row.receipts.at(-1)!.internalPrefixEmptyVerifiedAt ??= verifiedAt;
        return decision;
      }
    },
    failed: FINDING,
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

const SEEN_AS_A_WHOLE = ": is seen by another connection as a whole or not at all";
const OVERLAPS = [
  ": ends as if one call had come after the other",
  SEEN_AS_A_WHOLE,
  ": one gets both, the other none",
];
const CUTS = [": is all or nothing when the connection is lost, and can be repeated", DURABLE_LOG];
type Harness = Pick<DeletionStoreFixture, "overlap" | "cut">;
const NOT_INSIDE = /^Harness: at pause point 1 the second call did not start from inside the first one/;
interface UselessHarness {
  replace(real: Harness): Partial<Harness>;
  checks: readonly string[];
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
    says: NOT_INSIDE,
  },
  "starts the second call beside the first one, without a signal from the store": {
    replace: () => ({
      overlap: async (call, meanwhile, point) => {
        const first = call();
        if (point === 1) await meanwhile();
        await first;
        return point === 1;
      },
    }),
    checks: OVERLAPS,
    says: NOT_INSIDE,
  },
  "gets the signal, and starts the second call when the first one is over": {
    replace: (real) => ({
      overlap: async (call, meanwhile, point) => {
        let started: Promise<void> | undefined;
        const signal = async () => void (started = new Promise(setImmediate).then(meanwhile));
        const reached = await real.overlap(call, signal, point);
        await started;
        return reached;
      },
    }),
    checks: OVERLAPS,
    says: NOT_INSIDE,
  },
  "gets the signal, and lets the first call go on at once": {
    replace: (real) => ({
      overlap: async (call, meanwhile, point) => {
        let started: Promise<void> | undefined;
        const reached = await real.overlap(call, async () => void (started = meanwhile()), point);
        await started;
        return reached;
      },
    }),
    checks: [SEEN_AS_A_WHOLE],
    says: /^Harness: the call never waited at a pause point/,
  },
  "does not wait for the second call": {
    replace: (real) => ({
      overlap: (call, meanwhile, point) => real.overlap(call, async () => void meanwhile(), point),
    }),
    checks: [SEEN_AS_A_WHOLE],
    says: /^Harness: at pause point 1 a call was still running/,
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
    says: /^Harness: (the call|DELETE_ORDER) has to be cut before/,
  },
  "cuts only after DELETE_ORDER is in the logs": {
    replace: (real) => ({ cut: (call, point) => (point === 1 ? real.cut(call, 2) : call().then(() => false)) }),
    checks: [DURABLE_LOG],
    says: /^Harness: DELETE_ORDER has to be cut before the first log has it and after all have it/,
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
