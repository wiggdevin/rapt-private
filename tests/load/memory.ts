/**
 * In-memory stand-ins for the database, the edge, the print vendor and the mail
 * provider, plus the meter that counts database calls by who made them.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { SimulatedClock } from "./clock.js";
import type {
  Change,
  Claim,
  Decide,
  EmailKind,
  InboxEvent,
  Job,
  LoadDatabase,
  Mailer,
  Origin,
  OrderRow,
  PrintVendor,
  QueueName,
} from "./ports.js";
import type { Random } from "./random.js";

export type WorkQueue = "inbox" | QueueName;
export const WORK_QUEUES: readonly WorkQueue[] = ["inbox", "prepare", "review", "print", "email"];

/** A fault the workload injected on purpose. Anything else thrown is a real bug. */
export class SimulatedFault extends Error {
  override name = "SimulatedFault";
}

/**
 * One store for every meter. On Node 22 each AsyncLocalStorage that has run stays
 * registered until it is disabled, so one per run makes every later run slower.
 */
const caller = new AsyncLocalStorage<Origin>();

export class CallMeter {
  readonly calls: Record<Origin | "unattributed", number> = {
    checkout: 0,
    webhook: 0,
    worker: 0,
    publisher: 0,
    scan: 0,
    unattributed: 0,
  };

  runAs<T>(origin: Origin, work: () => T): T {
    return caller.run(origin, work);
  }

  /** Counts every method call on a port, including calls that go on to fail. */
  meter<T extends object>(port: T): T {
    return new Proxy(port, {
      get: (target, property) => {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          this.calls[caller.getStore() ?? "unattributed"] += 1;
          return Reflect.apply(value, target, args) as unknown;
        };
      },
    });
  }
}

interface Row<T> {
  rowId: string;
  item: T;
  attempt: number;
  leasedUntil: number;
  enqueuedAt: number;
}

export interface QueueStats {
  items: number;
  peakDepth: number;
  /** Longest time from queued to first taken by a worker. Too few workers show here. */
  maxWaitMs: number;
  /** Longest time from queued to committed, retries included. */
  maxDoneMs: number;
}

export interface DatabaseFaults {
  /** The inbox insert fails, so the provider has to send the event again. */
  storeFailure: number;
  /** The process dies after doing the work and before its transaction commits. */
  completionCrash: number;
}

export class MemoryDatabase implements LoadDatabase {
  readonly orders = new Map<string, OrderRow>();
  /** Event id to the number of times a transaction applied it. */
  readonly applied = new Map<string, number>();
  /** "queue/order/kind" to the number of jobs ever created for it. */
  readonly jobsCreated = new Map<string, number>();
  readonly injected = { storeFailures: 0, completionCrashes: 0 };
  /** Completions turned away because another worker had taken the row over. */
  staleCompletions = 0;
  readonly stats: Record<WorkQueue, QueueStats>;
  /** Stands in for the workers noticing new rows. */
  onWork: (queue: WorkQueue) => void = () => {};

  protected readonly storedEventIds = new Set<string>();
  private readonly events = new Map<string, Row<InboxEvent>>();
  private readonly jobs: Record<QueueName, Map<string, Row<Job>>> = {
    prepare: new Map(),
    review: new Map(),
    print: new Map(),
    email: new Map(),
  };
  private readonly withdrawn = new Set<string>();
  private catalogueSeq = 1;
  private nextRow = 0;

  constructor(
    protected readonly clock: SimulatedClock,
    private readonly random: Random,
    private readonly faults: DatabaseFaults,
    private readonly editionIds: readonly string[],
  ) {
    this.stats = Object.fromEntries(
      WORK_QUEUES.map((q) => [q, { items: 0, peakDepth: 0, maxWaitMs: 0, maxDoneMs: 0 }]),
    ) as Record<WorkQueue, QueueStats>;
  }

  /** Rows not yet finished. For the proofs; the system under test has no such call. */
  backlog(queue: WorkQueue): number {
    return queue === "inbox" ? this.events.size : this.jobs[queue].size;
  }

  async insertOrder(order: OrderRow): Promise<void> {
    await this.turn();
    this.orders.set(order.orderId, { ...order });
  }

  async getOrder(orderId: string): Promise<OrderRow | null> {
    await this.turn();
    const order = this.orders.get(orderId);
    return order ? { ...order } : null;
  }

  async storeEvent(event: InboxEvent): Promise<"stored" | "duplicate"> {
    await this.turn();
    if (this.random.chance(this.faults.storeFailure)) {
      this.injected.storeFailures += 1;
      throw new SimulatedFault("inbox insert failed");
    }
    if (this.storedEventIds.has(event.eventId)) return "duplicate";
    this.storedEventIds.add(event.eventId);
    this.insertEvent(event);
    return "stored";
  }

  protected insertEvent(event: InboxEvent): void {
    this.enqueue("inbox", this.events, { ...event });
  }

  async claimEvent(leaseMs: number): Promise<Claim<InboxEvent> | null> {
    await this.turn();
    return this.claim("inbox", this.events, leaseMs);
  }

  async completeEvent(claim: Claim<InboxEvent>, decide: Decide): Promise<boolean> {
    await this.turn();
    if (!this.complete("inbox", this.events, claim, decide, claim.item.orderId)) return false;
    this.applied.set(claim.item.eventId, (this.applied.get(claim.item.eventId) ?? 0) + 1);
    return true;
  }

  async claimJob(queue: QueueName, leaseMs: number): Promise<Claim<Job> | null> {
    await this.turn();
    return this.claim(queue, this.jobs[queue], leaseMs);
  }

  async completeJob(claim: Claim<Job>, decide: Decide): Promise<boolean> {
    await this.turn();
    const queue = claim.item.queue;
    return this.complete(queue, this.jobs[queue], claim, decide, claim.item.orderId);
  }

  async readCatalogue(): Promise<{ seq: number; editions: { editionId: string; withdrawn: boolean }[] }> {
    await this.turn();
    return {
      seq: this.catalogueSeq,
      editions: this.editionIds.map((editionId) => ({ editionId, withdrawn: this.withdrawn.has(editionId) })),
    };
  }

  async withdrawEdition(editionId: string): Promise<void> {
    await this.turn();
    this.withdrawn.add(editionId);
    this.catalogueSeq += 1;
  }

  /** Lets other work run first, so concurrent callers really do interleave. */
  private async turn(): Promise<void> {
    for (let i = this.random.int(0, 3); i > 0; i--) await undefined;
  }

  private enqueue<T>(queue: WorkQueue, rows: Map<string, Row<T>>, item: T): void {
    const rowId = `${queue}-${++this.nextRow}`;
    rows.set(rowId, { rowId, item, attempt: 0, leasedUntil: 0, enqueuedAt: this.clock.now() });
    const stats = this.stats[queue];
    stats.items += 1;
    stats.peakDepth = Math.max(stats.peakDepth, rows.size);
    this.onWork(queue);
  }

  /** Oldest free row first. Runs without yielding, like SELECT ... FOR UPDATE SKIP LOCKED. */
  private claim<T>(queue: WorkQueue, rows: Map<string, Row<T>>, leaseMs: number): Claim<T> | null {
    const now = this.clock.now();
    for (const row of rows.values()) {
      if (row.leasedUntil > now) continue;
      if (row.attempt === 0) {
        const stats = this.stats[queue];
        stats.maxWaitMs = Math.max(stats.maxWaitMs, now - row.enqueuedAt);
      }
      row.leasedUntil = now + leaseMs;
      row.attempt += 1;
      return { rowId: row.rowId, item: { ...row.item }, attempt: row.attempt };
    }
    return null;
  }

  private complete<T>(
    queue: WorkQueue,
    rows: Map<string, Row<T>>,
    claim: Claim<T>,
    decide: Decide,
    orderId: string,
  ): boolean {
    const row = rows.get(claim.rowId);
    if (!row || row.attempt !== claim.attempt) {
      this.staleCompletions += 1;
      return false;
    }
    if (this.random.chance(this.faults.completionCrash)) {
      this.injected.completionCrashes += 1;
      throw new SimulatedFault("process died before commit");
    }
    const order = this.orders.get(orderId);
    if (!order) throw new Error(`no order ${orderId}`);
    this.apply(order, decide({ ...order }));
    rows.delete(row.rowId);
    const stats = this.stats[queue];
    stats.maxDoneMs = Math.max(stats.maxDoneMs, this.clock.now() - row.enqueuedAt);
    return true;
  }

  private apply(order: OrderRow, change: Change): void {
    if (change.status) order.status = change.status;
    for (const job of change.jobs ?? []) {
      const key = `${job.queue}/${job.orderId}/${job.kind ?? ""}`;
      this.jobsCreated.set(key, (this.jobsCreated.get(key) ?? 0) + 1);
      this.enqueue(job.queue, this.jobs[job.queue], { ...job });
    }
  }
}

/**
 * A provider call can fail on the way in, so nothing happens, or on the way back,
 * after the work was accepted. The caller sees an error both times.
 */
abstract class FlakyProvider {
  calls = 0;
  requestsLost = 0;
  repliesLost = 0;

  constructor(
    private readonly name: string,
    private readonly random: Random,
    private readonly requestLossRate: number,
    private readonly replyLossRate: number,
  ) {}

  protected call(accept: () => void): void {
    this.calls += 1;
    if (this.random.chance(this.requestLossRate)) {
      this.requestsLost += 1;
      throw new SimulatedFault(`${this.name} request never arrived`);
    }
    accept();
    if (this.random.chance(this.replyLossRate)) {
      this.repliesLost += 1;
      throw new SimulatedFault(`${this.name} reply lost`);
    }
  }
}

/** Makes one print per idempotency key, as a vendor that honours the key would. */
export class MemoryPrintVendor extends FlakyProvider implements PrintVendor {
  private readonly prints = new Map<string, string>();
  onPrint: (orderId: string) => void = () => {};

  constructor(random: Random, requestLossRate: number, replyLossRate: number) {
    super("print vendor", random, requestLossRate, replyLossRate);
  }

  async submit(idempotencyKey: string, orderId: string): Promise<void> {
    this.call(() => {
      if (this.prints.has(idempotencyKey)) return;
      this.prints.set(idempotencyKey, orderId);
      this.onPrint(orderId);
    });
  }

  printsPerOrder(): Map<string, number> {
    return countBy(this.prints.values());
  }
}

export class MemoryMailer extends FlakyProvider implements Mailer {
  private readonly mails = new Map<string, string>();

  constructor(random: Random, requestLossRate: number, replyLossRate: number) {
    super("mail provider", random, requestLossRate, replyLossRate);
  }

  async send(idempotencyKey: string, orderId: string, kind: EmailKind): Promise<void> {
    this.call(() => this.mails.set(idempotencyKey, `${kind}/${orderId}`));
  }

  /** "kind/order" to the number of separate emails sent for it. */
  mailsPerOrderAndKind(): Map<string, number> {
    return countBy(this.mails.values());
  }
}

function countBy(values: Iterable<string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}
