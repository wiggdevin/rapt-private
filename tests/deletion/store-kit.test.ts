import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { InMemoryDeletionStore } from "../../src/deletion/memory.js";
import type {
  DeletionReceiptRecord,
  DurableDeletionStore,
  FenceDecision,
  ExternalCopyRecord,
  FencedOrderRecord,
  SweepResultDecision,
} from "../../src/deletion/ports.js";
import { COPY_CHECKS } from "./store-kit-copies.js";
import { ORDER_CHECKS } from "./store-kit-orders.js";
import { SWEEP_CHECKS } from "./store-kit-sweeps.js";
import { describeDeletionStore, LIMITS, runCheck, type DeletionStoreFixture } from "./store-kit.js";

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

/** The ledger has two logs. Each write can fail alone, and a repeat adds only what is missing. */
class TwoLogStore extends InMemoryDeletionStore {
  protected readonly witness = new Map<string, number[]>();

  constructor(
    now: () => Date,
    protected readonly points: PausePoints,
  ) {
    super(now);
  }

  deleteOrderLogs(orderId: string): number[][] {
    const primary = this.durableDeleteLog.filter((entry) => entry.orderId === orderId);
    return [primary.map((entry) => entry.orderGeneration), [...(this.witness.get(orderId) ?? [])]];
  }
  override async recordDurableDeleteOrder(orderId: string, generation: number): Promise<void> {
    await super.recordDurableDeleteOrder(orderId, generation);
    await this.points.pause();
    this.addToWitness(orderId, generation);
  }
  override async markDurableDeleteRecorded(orderId: string): Promise<void> {
    const order = await this.getOrder(orderId);
    if (order && !this.witness.get(orderId)?.includes(order.orderGeneration)) throw new Error("The witness has no entry");
    return super.markDurableDeleteRecorded(orderId);
  }
  protected addToWitness(orderId: string, generation: number): void {
    const known = this.witness.get(orderId) ?? [];
    if (!known.includes(generation)) this.witness.set(orderId, [...known, generation]);
  }
}

/** Counts how often the store in memory looks for an order or for an entry of its log. */
function countLookups(inner: InMemoryDeletionStore): () => number {
  let lookups = 0;
  class CountedMap<K, V> extends Map<K, V> {
    override get(key: K) {
      lookups++;
      return super.get(key);
    }
    override has(key: K) {
      lookups++;
      return super.has(key);
    }
  }
  const deleteOrders = inner["deleteOrders"];
  const some = (...args: Parameters<typeof deleteOrders.some>) => {
    lookups++;
    return Array.prototype.some.apply(deleteOrders, args);
  };
  Object.assign(inner, { rows: new CountedMap() });
  // Not enumerable, so that the store can still copy the log.
  Object.defineProperty(deleteOrders, "some", { value: some });
  return () => lookups;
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
    const lookups = countLookups(inner);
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
      lookups,
      deleteOrderLogs: async (orderId) =>
        inner instanceof TwoLogStore
          ? inner.deleteOrderLogs(orderId)
          : [inner.durableDeleteLog.filter((entry) => entry.orderId === orderId).map((entry) => entry.orderGeneration)],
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
 * numbers, the times of a receipt come in every notation that the email takes, its id has another form, DELETE_ORDER goes
 * into two logs that are not always read in the same order, and a call with an old generation for an order that is not
 * ACTIVE gets one refusal or the other, in turn. The kit may not ask for more.
 */
class OtherCorrectStore extends TwoLogStore {
  private reads = 0;
  private refusals = 0;

  /** The first ticket is 999,999, and every later one has a lower number. */
  protected otherNumber(seq: number, _orderId: string): number {
    return 1_000_000 - seq;
  }
  protected ownNumber(seq: number, _orderId: string): number {
    return 1_000_000 - seq;
  }

  override deleteOrderLogs = (orderId: string) => this.inAnyOrder(super.deleteOrderLogs(orderId));
  override listStagingGrants = async (orderId: string) => this.inAnyOrder(await super.listStagingGrants(orderId));
  override listPromotions = async (orderId: string) => this.inAnyOrder(await super.listPromotions(orderId));
  override async listIncidents(orderId: string) {
    const incidents = await super.listIncidents(orderId);
    for (const { externalCopyIds } of incidents) this.inAnyOrder(externalCopyIds);
    return this.inAnyOrder(incidents);
  }
  override async listSweeps(orderId: string) {
    const sweeps = await super.listSweeps(orderId);
    return this.inAnyOrder(sweeps.map((sweep) => ({ ...sweep, seq: this.otherNumber(sweep.seq, orderId) })));
  }
  override async beginSweep(request: Parameters<DurableDeletionStore["beginSweep"]>[0]) {
    const { orderId } = request;
    const decision = await super.beginSweep(request);
    if (!decision.ok) return decision;
    return { ok: true as const, ticket: { ...decision.ticket, seq: this.otherNumber(decision.ticket.seq, orderId) } };
  }
  override async recordSweep(request: Parameters<DurableDeletionStore["recordSweep"]>[0]) {
    const decision = await super.recordSweep({ ...request, seq: this.ownNumber(request.seq, request.orderId) });
    return decision.ok ? { ok: true as const, receipt: asWrittenElsewhere(decision.receipt) } : decision;
  }
  override async getReceipt(orderId: string) {
    const receipt = await super.getReceipt(orderId);
    return receipt && asWrittenElsewhere(receipt);
  }
  override async listReceiptRevisions(orderId: string) {
    return (await super.listReceiptRevisions(orderId)).map((receipt) => asWrittenElsewhere(receipt));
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
    const decision = await pending;
    if (decision.ok) return decision;
    const row = this["rows"].get(orderId);
    const isStale = row !== undefined && row.order.orderGeneration !== generation;
    if (!isStale || ++this.refusals % 2 === 0) return decision;
    return { ok: false, reason: "stale_generation" };
  }
}

/** The same instant: in UTC, and in two zones. */
const NOTATIONS: ReadonlyArray<(ms: number) => string> = [
  (ms) => new Date(ms).toISOString().replace("Z", "+00:00"),
  (ms) => new Date(ms).toISOString().replace("Z", "+0000"),
  (ms) => new Date(ms).toISOString().replace(".000Z", "Z"),
  (ms) => new Date(ms + 5.5 * 3_600_000).toISOString().replace("Z", "+05:30"),
  (ms) => new Date(ms - 8 * 3_600_000).toISOString().replace("Z", "-0800"),
];
let written = 0;

function asWrittenElsewhere(receipt: DeletionReceiptRecord): DeletionReceiptRecord {
  const write = (time: string) => NOTATIONS[++written % NOTATIONS.length]!(Date.parse(time));
  const fields = Object.entries(receipt).map(([name, value]) => [
    name,
    name.endsWith("At") && typeof value === "string" ? write(value) : value,
  ]);
  return { ...Object.fromEntries(fields), receiptId: `receipt:${receipt.orderId}.${receipt.orderGeneration}` };
}

/** Correct as well. Its tickets begin at 1001, and it refuses a lower number before it looks for anything. */
class HighNumbersStore extends OtherCorrectStore {
  protected override otherNumber = (seq: number) => seq + 1_000;
  protected override ownNumber = (seq: number) => seq - 1_000;

  override async recordSweep(request: RecordSweep) {
    if (request.seq <= 1_000) throw new Error("No ticket has this number");
    return super.recordSweep(request);
  }
}

/** Correct as well. Every ticket number names the partition of its order, and a wrong one is refused without a look. */
class PartitionedStore extends OtherCorrectStore {
  protected override otherNumber = (seq: number, orderId: string) => seq * PARTITIONS + partitionOf(orderId);
  protected override ownNumber = (seq: number, orderId: string) => (seq - partitionOf(orderId)) / PARTITIONS;

  override async recordSweep(request: RecordSweep) {
    const seq = this.ownNumber(request.seq, request.orderId);
    if (seq <= 0 || !Number.isSafeInteger(seq)) throw new Error("This ticket is not one of this order");
    return super.recordSweep(request);
  }
}
// Keep the partition in the low 16 bits so the sequence can grow past 999.
const PARTITIONS = 2 ** 16;
const partitionOf = (orderId: string) => createHash("sha256").update(orderId).digest().readUInt16BE();

it("the partitioned store accepts its thousandth ticket and the next one", async () => {
  const store = new PartitionedStore(() => new Date(0), new PausePoints());
  const orderId = "many-tickets";
  await store.createActiveOrder(orderId);
  await store.beginDeletion({ orderId, horizonMs: 1 });
  for (let i = 1; i <= 1_001; i++) {
    const decision = await store.beginSweep({ orderId, kind: "first" });
    if (!decision.ok) throw new Error(decision.reason);
    if (i >= 1_000) {
      expect(await store.recordSweep({ orderId, seq: decision.ticket.seq, leftovers: 1 })).toMatchObject({ ok: true });
    }
  }
});

describeDeletionStore("Another correct store", inMemory((now, points) => new OtherCorrectStore(now, points)), CHECKS);
describeDeletionStore("A store with high numbers", inMemory((now, points) => new HighNumbersStore(now, points)), CHECKS);
describeDeletionStore("A store with partitions", inMemory((now, points) => new PartitionedStore(now, points)), CHECKS);

/** Stores that do in two steps what has to be one. Between the two they wait, as a second statement would. */
class FaultyStore extends TwoLogStore {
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

  /** From now on every revision after the first states only some of the copies. */
  protected stateOnly(choose: (copies: ExternalCopyRecord[], row: Row) => ExternalCopyRecord[]): void {
    const revise = Reflect.get(this, "reviseReceipt") as (row: Row, ...rest: unknown[]) => void;
    const reviseReceipt = (row: Row, ...rest: unknown[]) => {
      const all = row.externalCopies;
      row.externalCopies = new Map(choose([...all.values()], row).map((copy) => [copy.copyId, copy]));
      revise.call(this, row, ...rest);
      row.externalCopies = all;
    };
    Object.assign(this, { reviseReceipt });
  }

  /** Records a sweep as if some of the confirmations had come long ago. */
  protected recordIgnoring(
    request: RecordSweep,
    choose: (confirmations: Confirmation[]) => Confirmation[],
  ): Promise<SweepResultDecision> {
    const copies = [...(this["rows"].get(request.orderId)?.externalCopies.values() ?? [])];
    const ignored = choose(copies.flatMap(({ confirmation }) => confirmation ?? []));
    const times = ignored.map(({ recordedAtMs }) => recordedAtMs);
    for (const confirmation of ignored) confirmation.recordedAtMs = 0;
    const pending = super.recordSweep(request);
    ignored.forEach((confirmation, index) => (confirmation.recordedAtMs = times[index]!));
    return pending;
  }

  /** Runs a call after which a finding outdates the sweeps only if no correction was open. */
  protected async outdatingOnce<T>(orderId: string, call: () => Promise<T>): Promise<T> {
    const row = this["rows"].get(orderId);
    const [isOpen, outdated] = [row?.receipts.at(-1)?.correctsRevision !== undefined, row?.outdatedUpToSeq];
    const wasFinal = row?.receipts.at(-1)?.status === "FINAL";
    const result = await call();
    if (row && isOpen && !wasFinal) row.outdatedUpToSeq = outdated!;
    return result;
  }
}
type Confirmation = NonNullable<ExternalCopyRecord["confirmation"]>;
type Row = NonNullable<ReturnType<InMemoryDeletionStore["rows"]["get"]>>;

type RecordSweep = Parameters<DurableDeletionStore["recordSweep"]>[0];
type CloseCopies = Parameters<DurableDeletionStore["closeExternalCopies"]>[0];
type ConfirmCopy = Parameters<DurableDeletionStore["confirmExternalCopy"]>[0];

const DURABLE_LOG = "DELETE_ORDER counts as durable only when every log has it, and each log has it once";
const FINDING = "a finding after FINAL adds an incident and a correction, and only a sweep begun later closes it";
const OUTSTANDING = "one outstanding copy keeps the receipt PROVISIONAL through any number of clean sweeps";
const BEFORE_CONFIRMATION =
  "no receipt is FINAL from a time before a confirmation, also when no revision tells of that confirmation";
const REFUSED = "a clean result that is refused is recorded with the reason, and uses the ticket up";
const FIRST_RECEIPT = "the first receipt is PROVISIONAL and states every copy that was allowed";
const WRONG_ID = "an order id that is empty, too long or has a slash, a dot or a colon throws in every method";
const TERMINAL_GRANTS =
  "no upload grant is given once the deletion has started, nor after it, and the earlier ones stay as they are";
interface Fault {
  store: typeof FaultyStore;
  failed: string;
}

/** Every receipt that this store gives was changed first. */
function withReceiptId(change: (receipt: DeletionReceiptRecord) => object): Fault {
  const changed = (receipt: DeletionReceiptRecord) => change(receipt) as DeletionReceiptRecord;
  const store = class extends FaultyStore {
    override async getReceipt(orderId: string) {
      const receipt = await super.getReceipt(orderId);
      return receipt && changed(receipt);
    }
    override async listReceiptRevisions(orderId: string) {
      return (await super.listReceiptRevisions(orderId)).map(changed);
    }
    override async recordSweep(request: RecordSweep) {
      const decision = await super.recordSweep(request);
      return decision.ok ? { ...decision, receipt: changed(decision.receipt) } : decision;
    }
  };
  return { store, failed: FIRST_RECEIPT };
}

function ignoringConfirmations(choose: (confirmations: Confirmation[]) => Confirmation[]): Fault {
  const store = class extends FaultyStore {
    override recordSweep(request: RecordSweep) {
      return this.recordIgnoring(request, choose);
    }
  };
  return { store, failed: BEFORE_CONFIRMATION };
}

/** From the second revision on, a receipt states only these copies. */
function statingOnly(choose: (copies: ExternalCopyRecord[], row: Row) => ExternalCopyRecord[]): Fault {
  const store = class extends FaultyStore {
    constructor(now: () => Date, points: PausePoints) {
      super(now, points);
      this.stateOnly(choose);
    }
  };
  return { store, failed: OUTSTANDING };
}

const HORIZON = "a second sweep waits until the exact horizon, even after an extension";
const GRANT_WAIT = "a second sweep waits for the last grant to settle, even with a shorter requested horizon";
const GUARD = "a repeated or unknown release cannot let a second sweep past an active promotion";
const RELEASE = "releasing one promotion twice leaves the other in flight and blocks FINAL";
const GRANT_LIMITS = "each grant limit extends the settlement time independently";
const INVALID_HORIZON = "an invalid horizon throws without starting or changing a deletion";
const LATE_FIRST = "first sweep leftovers outdate open sweeps and reopen FINAL";
const ACTIVE_CONFIRMATION = "a clean second sweep waits for the clock to catch up to an ACTIVE confirmation";
const STALE_FIRST = "a clean first sweep cannot survive a finding or a moved horizon";
const DUPLICATES = "an incident names a new copy only once per batch after FINAL";

/** A store that substitutes a shorter wait when the horizon is the only obstacle. */
function earlySweep(deadline: (order: Row["order"], requestedMs: number) => number, failed = HORIZON): Fault {
  const store = class extends FaultyStore {
    private readonly requested = new Map<string, number>();
    override async beginDeletion(request: Parameters<DurableDeletionStore["beginDeletion"]>[0]) {
      const { orderId, horizonMs } = request;
      const order = await super.beginDeletion(request);
      this.requested.set(orderId, Math.max(this.requested.get(orderId) ?? 0, horizonMs));
      return order;
    }
    override async beginSweep(request: Parameters<DurableDeletionStore["beginSweep"]>[0]) {
      const { orderId, kind } = request;
      const decision = await super.beginSweep(request);
      if (decision.ok || decision.reason !== "horizon_not_passed") return decision;
      const row = this["mustFind"](orderId);
      const beganAtMs = this["nowMs"]();
      if (beganAtMs < deadline(row.order, this.requested.get(orderId)!) || row.promotions.size) return decision;
      const ticket = { seq: row.sweeps.length + 1, kind, horizonExpiresAtMs: row.order.horizonExpiresAtMs! };
      row.sweeps.push({ ...ticket, beganAtMs });
      return { ok: true as const, ticket };
    }
  };
  return { store, failed };
}

function acceptsStaleFirst(ignore: "finding" | "horizon"): Fault {
  const store = class extends FaultyStore {
    override async recordSweep(request: RecordSweep) {
      const row = this["mustFind"](request.orderId);
      const sweep = row.sweeps.find(({ seq }) => seq === request.seq);
      if (sweep?.kind !== "first" || request.leftovers) return super.recordSweep(request);
      const { outdatedUpToSeq, order } = row;
      if (ignore === "finding") row.outdatedUpToSeq = 0;
      else row.order = { ...order, horizonExpiresAtMs: sweep.horizonExpiresAtMs };
      const pending = super.recordSweep(request);
      row.outdatedUpToSeq = outdatedUpToSeq;
      row.order = { ...row.order, horizonExpiresAtMs: order.horizonExpiresAtMs };
      return pending;
    }
  };
  return { store, failed: STALE_FIRST };
}

/** The sweep guard keeps its own count, separate from the promotion list and getOrder. */
function undercountsPromotions(on: "repeat" | "unknown"): Fault {
  const store = class extends FaultyStore {
    private readonly missed = new Set<string>();
    override async releasePromotion(orderId: string, promotionId: string) {
      const row = this["find"](orderId);
      if (row && row.promotions.size && !row.promotions.has(promotionId)) {
        const repeated = row.releasedPromotionIds.has(promotionId);
        if (on === "repeat" ? repeated && row.order.deletionState === "ACTIVE" : !repeated) this.missed.add(orderId);
      }
      return super.releasePromotion(orderId, promotionId);
    }
    override async beginSweep(request: Parameters<DurableDeletionStore["beginSweep"]>[0]) {
      const row = this["mustFind"](request.orderId);
      if (!this.missed.has(request.orderId) || row.promotions.size !== 1) return super.beginSweep(request);
      const { promotions } = row;
      row.promotions = new Map();
      const pending = super.beginSweep(request);
      row.promotions = promotions;
      return pending;
    }
  };
  return { store, failed: GUARD };
}

function coercesHorizon(input: "null" | "text"): Fault {
  const store = class extends FaultyStore {
    override beginDeletion(request: Parameters<DurableDeletionStore["beginDeletion"]>[0]) {
      const { horizonMs } = request;
      const convert = input === "null" ? horizonMs === null : typeof horizonMs === "string";
      return super.beginDeletion(convert ? { ...request, horizonMs: Number(horizonMs) } : request);
    }
  };
  return { store, failed: INVALID_HORIZON };
}

function ignoresFirstLeftovers(when: (row: Row) => boolean): Fault {
  const store = class extends FaultyStore {
    override async recordSweep(request: RecordSweep) {
      const row = this["mustFind"](request.orderId);
      const sweep = row.sweeps.find(({ seq }) => seq === request.seq);
      if (sweep?.kind === "first" && !sweep.result && request.leftovers > 0 && when(row)) {
        sweep.result = { leftovers: request.leftovers, recordedAtMs: this["nowMs"]() };
        return { ok: true as const, receipt: structuredClone(row.receipts.at(-1)!) };
      }
      return super.recordSweep(request);
    }
  };
  return { store, failed: LATE_FIRST };
}

function incidentFromBatch(choose: (ids: string[]) => string[]): Fault {
  const store = class extends FaultyStore {
    override async declareExternalCopies(request: CloseCopies) {
      const row = this["mustFind"](request.orderId);
      const count = row.incidents.length;
      const pending = super.declareExternalCopies(request);
      const incident = row.incidents[count];
      if (incident) {
        const ids = request.copies.map(({ copyId }) => copyId);
        incident.externalCopyIds = choose(ids.filter((id) => incident.externalCopyIds.includes(id)));
      }
      return pending;
    }
  };
  return { store, failed: DUPLICATES };
}

const FAULTY_STORES: Record<string, Fault> = {
  "reports the grant horizon but waits only for the requested duration": earlySweep(
    (order, requestedMs) => order.deletionStartedAtMs! + requestedMs,
    GRANT_WAIT,
  ),
  "ignores confirmations of copies registered before deletion started": {
    store: class extends FaultyStore {
      override async recordSweep(request: RecordSweep) {
        const row = this["mustFind"](request.orderId);
        const copies = [...row.externalCopies.values()];
        const earlier = copies.filter((copy) => copy.registeredAtMs < row.order.deletionStartedAtMs!);
        return this.recordIgnoring(request, () => earlier.flatMap(({ confirmation }) => confirmation ?? []));
      }
    },
    failed: ACTIVE_CONFIRMATION,
  },
  "ignores first sweep leftovers while verified but still waiting for a copy": ignoresFirstLeftovers(
    ({ order, receipts }) =>
      order.deletionState === "DELETED" && receipts.at(-1)?.status === "PROVISIONAL" && !receipts.at(-1)?.correctsRevision,
  ),
  "settles only the grant with the longest job": {
    store: class extends FaultyStore {
      override async beginDeletion(request: Parameters<DurableDeletionStore["beginDeletion"]>[0]) {
        const row = this["mustFind"](request.orderId);
        const { grants } = row;
        if (grants.length < 2) return super.beginDeletion(request);
        row.grants = [grants.reduce((a, b) => a.limits.maxJobRuntimeSeconds > b.limits.maxJobRuntimeSeconds ? a : b)];
        const pending = super.beginDeletion(request);
        row.grants = grants;
        return pending;
      }
    },
    failed: GRANT_WAIT,
  },
  "counts a repeated release while ACTIVE against the sweep guard": undercountsPromotions("repeat"),
  "counts the release of an unknown promotion against the sweep guard": undercountsPromotions("unknown"),
  "keeps tickets current on first sweep leftovers during a correction": {
    store: class extends FaultyStore {
      override async recordSweep(request: RecordSweep) {
        const row = this["mustFind"](request.orderId);
        const sweep = row.sweeps.find(({ seq }) => seq === request.seq);
        if (sweep?.kind !== "first" || !request.leftovers) return super.recordSweep(request);
        return this.outdatingOnce(request.orderId, () => super.recordSweep(request));
      }
    },
    failed: LATE_FIRST,
  },
  "converts a null horizon to zero": coercesHorizon("null"),
  "converts a text horizon to a number": coercesHorizon("text"),
  "removes only adjacent duplicates from an incident": incidentFromBatch((ids) =>
    ids.filter((id, index) => id !== ids[index - 1]),
  ),
  "marks the first sweep done even when its clean result was refused": {
    store: class extends FaultyStore {
      override async recordSweep(request: RecordSweep) {
        const row = this["mustFind"](request.orderId);
        const sweep = row.sweeps.find(({ seq }) => seq === request.seq);
        const decision = await super.recordSweep(request);
        if (sweep?.kind === "first" && sweep.result?.refusal) row.order.firstSweepDoneAtMs ??= sweep.result.recordedAtMs;
        return decision;
      }
    },
    failed: STALE_FIRST,
  },
  "waits just one millisecond for the second sweep": earlySweep((order) => order.deletionStartedAtMs! + 1),
  "compares the horizon in whole seconds": earlySweep((order) => Math.floor(order.horizonExpiresAtMs! / 1000) * 1000),
  "decrements the promotion count again on a repeated release": {
    store: class extends FaultyStore {
      override async releasePromotion(orderId: string, promotionId: string) {
        const row = this["find"](orderId);
        if (row?.releasedPromotionIds.has(promotionId) && row.promotions.size) {
          Object.defineProperty(row.promotions, "size", { value: row.promotions.size - 1, configurable: true });
        }
        return super.releasePromotion(orderId, promotionId);
      }
    },
    failed: RELEASE,
  },
  "uses default grant limits except for the job runtime": {
    store: class extends FaultyStore {
      override async beginDeletion(request: Parameters<DurableDeletionStore["beginDeletion"]>[0]) {
        const row = this["mustFind"](request.orderId);
        const { grants } = row;
        if (!grants.length) return super.beginDeletion(request);
        row.grants = grants.map((grant) => ({
          ...grant,
          limits: { ...LIMITS, maxJobRuntimeSeconds: grant.limits.maxJobRuntimeSeconds },
        }));
        const pending = super.beginDeletion(request);
        row.grants = grants;
        return pending;
      }
    },
    failed: GRANT_LIMITS,
  },
  "adds the horizon to the start without checking either the duration or the sum": {
    store: class extends FaultyStore {
      override async beginDeletion({ orderId, horizonMs }: Parameters<DurableDeletionStore["beginDeletion"]>[0]) {
        const row = this["mustFind"](orderId);
        const pending = super.beginDeletion({ orderId, horizonMs: 0 });
        if (row.order.deletionState !== "DELETING") return pending;
        const end = Math.max(row.order.horizonExpiresAtMs!, row.order.deletionStartedAtMs! + horizonMs);
        row.order.horizonExpiresAtMs = end;
        return { ...(await pending), horizonExpiresAtMs: end };
      }
    },
    failed: INVALID_HORIZON,
  },
  "ignores leftovers on a first sweep after FINAL": ignoresFirstLeftovers(({ order }) => order.deletionState === "DELETED"),
  "leaves open tickets current after a first sweep finds leftovers": {
    store: class extends FaultyStore {
      override async recordSweep(request: RecordSweep) {
        const row = this["mustFind"](request.orderId);
        const sweep = row.sweeps.find(({ seq }) => seq === request.seq);
        const { outdatedUpToSeq } = row;
        const pending = super.recordSweep(request);
        if (sweep?.kind === "first" && request.leftovers > 0) row.outdatedUpToSeq = outdatedUpToSeq;
        return pending;
      }
    },
    failed: LATE_FIRST,
  },
  "ignores the times of confirmations made while ACTIVE": {
    store: class extends FaultyStore {
      private readonly early = new Set<Confirmation>();
      override async confirmExternalCopy(request: ConfirmCopy) {
        const { orderId, copyId } = request;
        const row = this["mustFind"](orderId);
        const pending = super.confirmExternalCopy(request);
        const confirmation = row.externalCopies.get(copyId)?.confirmation;
        if (row.order.deletionState === "ACTIVE" && confirmation) this.early.add(confirmation);
        return pending;
      }
      override async recordSweep(request: RecordSweep) {
        this["mustFind"](request.orderId);
        return this.recordIgnoring(request, (all) => all.filter((confirmation) => this.early.has(confirmation)));
      }
    },
    failed: ACTIVE_CONFIRMATION,
  },
  "accepts a clean first sweep older than a finding": acceptsStaleFirst("finding"),
  "accepts a clean first sweep whose horizon moved": acceptsStaleFirst("horizon"),
  "lists a new copy twice in an incident if the batch named it twice": incidentFromBatch((ids) => ids),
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
    failed: WRONG_ID,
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
    failed: OUTSTANDING,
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
  "states only the last copy of each kind": statingOnly((copies) => [
    ...new Map(copies.map((copy) => [copy.kind, copy])).values(),
  ]),
  "forgets a copy that was allowed before the deletion once another one of its kind is declared": statingOnly(
    (copies, { order }) => {
      const isDeclared = (copy: ExternalCopyRecord) => copy.registeredAtMs > order.deletionStartedAtMs!;
      return copies.filter((copy) => isDeclared(copy) || !copies.some((o) => o.kind === copy.kind && isDeclared(o)));
    },
  ),
  "forgets the copies that were allowed before the deletion": statingOnly((copies, { order }) =>
    copies.filter((copy) => copy.registeredAtMs >= order.deletionStartedAtMs!),
  ),
  "forgets a print that was registered after a copy of another kind": statingOnly((copies) =>
    copies.filter(({ kind }, index) => kind !== "print_vendor" || copies.slice(0, index).every((o) => o.kind === kind)),
  ),
  "writes a confirmation into the first revision": {
    store: class extends FaultyStore {
      override confirmExternalCopy(request: ConfirmCopy) {
        const row = this["rows"].get(request.orderId);
        const pending = super.confirmExternalCopy(request);
        const receipts = row?.receipts ?? [];
        if (receipts.length === 2 && receipts[1]!.internalPrefixEmptyVerifiedAt === null) {
          receipts[0]!.externalCopies = receipts.pop()!.externalCopies;
        }
        return pending;
      }
    },
    failed: BEFORE_CONFIRMATION,
  },
  "outdates the sweeps only when a correction opens": {
    store: class extends FaultyStore {
      override recordSweep(request: RecordSweep) {
        return this.outdatingOnce(request.orderId, () => super.recordSweep(request));
      }
      override declareExternalCopies(request: CloseCopies) {
        return this.outdatingOnce(request.orderId, () => super.declareExternalCopies(request));
      }
      override closeExternalCopies(request: CloseCopies) {
        return this.outdatingOnce(request.orderId, () => super.closeExternalCopies(request));
      }
    },
    failed: FINDING,
  },
  "accepts a dot and a colon in an order id": {
    store: class extends FaultyStore {
      override async getOrder(orderId: string) {
        return /^[\w.:-]{1,64}$/.test(orderId) && !/^[\w-]*$/.test(orderId) ? null : super.getOrder(orderId);
      }
    },
    failed: WRONG_ID,
  },
  "looks for the order before it checks the id": {
    store: class extends FaultyStore {
      override async getOrder(orderId: string) {
        this["rows"].get(orderId);
        return super.getOrder(orderId);
      }
    },
    failed: WRONG_ID,
  },
  "gives times with microseconds": {
    store: class extends FaultyStore {
      override async getReceipt(orderId: string) {
        const receipt = await super.getReceipt(orderId);
        return receipt && { ...receipt, issuedAt: receipt.issuedAt.replace("Z", "000Z") };
      }
    },
    failed: FIRST_RECEIPT,
  },
  "gives a receipt an id that the email refuses": withReceiptId((receipt) => ({ ...receipt, receiptId: "bad/key" })),
  "gives a receipt no id": withReceiptId(({ receiptId, ...receipt }) => receipt),
  "gives a receipt null as its id": withReceiptId((receipt) => ({ ...receipt, receiptId: null })),
  "gives a receipt a number as its id": withReceiptId((receipt) => ({ ...receipt, receiptId: 42 })),
  "calls DELETE_ORDER durable when only the first log has it": {
    store: class extends FaultyStore {
      override markDurableDeleteRecorded(orderId: string) {
        return InMemoryDeletionStore.prototype.markDurableDeleteRecorded.call(this, orderId);
      }
    },
    failed: DURABLE_LOG,
  },
  "adds the missing entry of the second log when it is asked to mark": {
    store: class extends FaultyStore {
      override async markDurableDeleteRecorded(orderId: string) {
        const order = await this.getOrder(orderId);
        const [primary] = this.deleteOrderLogs(orderId);
        if (order && primary!.includes(order.orderGeneration)) this.addToWitness(orderId, order.orderGeneration);
        return super.markDurableDeleteRecorded(orderId);
      }
    },
    failed: DURABLE_LOG,
  },
  "forgets the time of a confirmation while another copy is outstanding": {
    store: class extends FaultyStore {
      override recordSweep(request: RecordSweep) {
        const copies = [...(this["rows"].get(request.orderId)?.externalCopies.values() ?? [])];
        const isOutstanding = copies.some((copy) => !copy.confirmation);
        return this.recordIgnoring(request, (confirmations) => (isOutstanding ? confirmations : []));
      }
    },
    failed: BEFORE_CONFIRMATION,
  },
  "compares a clean sweep with the confirmation of the first copy only": ignoringConfirmations((all) => all.slice(1)),
  "compares a clean sweep with two confirmations only, of the first copies": ignoringConfirmations((all) => all.slice(2)),
  "compares a clean sweep with two confirmations only, of the last copies": ignoringConfirmations((all) => all.slice(0, -2)),
  "compares a clean sweep with two confirmations only, of the first and the last copy": ignoringConfirmations((all) =>
    all.slice(1, -1),
  ),
  "forgets a copy as old as the deletion once a later one is known": statingOnly((copies, { order }) => {
    const isLater = copies.some(({ registeredAtMs }) => registeredAtMs > order.deletionStartedAtMs!);
    return isLater ? copies.filter(({ registeredAtMs }) => registeredAtMs !== order.deletionStartedAtMs) : copies;
  }),
  "also records that it accepted a sweep that it refused": {
    store: class extends FaultyStore {
      override async recordSweep(request: RecordSweep) {
        const sweeps = this["rows"].get(request.orderId)?.sweeps ?? [];
        const decision = await super.recordSweep(request);
        for (const { result } of sweeps) if (result?.refusal) Object.assign(result, { accepted: true });
        return decision;
      }
    },
    failed: REFUSED,
  },
  "does not record that a sweep was refused because of a confirmation": {
    store: class extends FaultyStore {
      override async recordSweep(request: RecordSweep) {
        const row = this["rows"].get(request.orderId);
        const sweep = row?.sweeps.find(({ seq }) => seq === request.seq);
        const decision = await super.recordSweep(request);
        const isAfterReceipt = sweep?.result && sweep.result.recordedAtMs >= Date.parse(row!.receipts.at(-1)!.issuedAt);
        if (!decision.ok && decision.reason === "clock_behind_receipt" && isAfterReceipt) delete sweep.result;
        return decision;
      }
    },
    failed: BEFORE_CONFIRMATION,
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
const WRONG_IDS = [WRONG_ID, "a number never stands for the order whose id has the same digits, in any method"];
type Harness = Pick<DeletionStoreFixture, "overlap" | "cut" | "lookups">;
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
    replace: (real) => ({ cut: (call, point) => (point === 1 ? real.cut(call, 3) : call().then(() => false)) }),
    checks: [DURABLE_LOG],
    says: /^Harness: DELETE_ORDER .* \{"beforeTheLogs":0,"betweenTheLogs":0,"afterTheLogs":1\}/,
  },
  "never cuts between the two logs": {
    replace: (real) => ({
      cut: (call, point) => (point <= 2 ? real.cut(call, point === 1 ? 1 : 3) : call().then(() => false)),
    }),
    checks: [DURABLE_LOG],
    says: /^Harness: DELETE_ORDER .* \{"beforeTheLogs":1,"betweenTheLogs":0,"afterTheLogs":1\}/,
  },
  "does not count what the store looks for": {
    replace: () => ({ lookups: () => 0 }),
    checks: WRONG_IDS,
    says: /^Harness: .* looked for an order, and that was not counted/,
  },
};

describe("the kit refuses a harness that", () => {
  it.each(Object.entries(USELESS_HARNESSES))("%s", async (_, { replace, checks, except, says }) => {
    const open = async () => {
      const real = await inMemory((now, points) => new TwoLogStore(now, points))();
      return { ...real, ...replace(real) };
    };
    const affected = CHECKS.filter(
      ({ name }) => checks.some((ending) => name.endsWith(ending)) && !(except && name.startsWith(except)),
    );
    expect(affected.length).toBeGreaterThan(0);
    for (const { run } of affected) await expect(runCheck(open, run)).rejects.toThrow(says);
  });
});
