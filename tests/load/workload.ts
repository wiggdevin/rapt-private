/**
 * Runs one simulated day against injectable ports and reports what happened.
 * Every number it returns is simulated.
 */
import { SimulatedClock } from "./clock.js";
import { CallMeter, MemoryDatabase, MemoryMailer, MemoryPrintVendor, WORK_QUEUES } from "./memory.js";
import type { WorkQueue } from "./memory.js";
import type { Claim, Decide, EdgeUnderTest, InboxEvent, Job, LoadDatabase, QueueName, WebhookEndpoint } from "./ports.js";
import { findViolations } from "./proofs.js";
import { WebhookProvider } from "./provider.js";
import { Random } from "./random.js";
import { ordersByHour, scansByHour, type Scenario } from "./scenario.js";
import {
  decideEvent,
  referenceEdge,
  referenceEndpoint,
  referenceJobWork,
  stableIdempotencyKey,
  type EdgeDeps,
  type Secrets,
} from "./system.js";
import { WorkerPool } from "./workers.js";
import type { VisionQaInput } from "../../src/qa/gate.js";

/** Swaps one part of the system under test for another. */
export interface Overrides {
  database?: typeof MemoryDatabase;
  endpoint?: (db: LoadDatabase, clock: SimulatedClock, secrets: Secrets) => WebhookEndpoint;
  edge?: (deps: EdgeDeps) => EdgeUnderTest;
  decide?: (event: InboxEvent) => Decide;
  idempotencyKey?: (claim: Claim<Job>) => string;
  jobWork?: (work: (claim: Claim<Job>) => Promise<void>, db: LoadDatabase) => (claim: Claim<Job>) => Promise<void>;
}

type Figures = Record<`simulated_${string}`, number>;

export interface Report {
  label: "SIMULATED";
  note: string;
  inputs: Figures;
  scans: Figures;
  webhooks: Figures;
  queues: Figures;
  databaseCalls: Figures;
  faultsInjected: Figures;
}

export interface ScanTally {
  served: number;
  allowed: number;
  liveRefused: number;
  withdrawnAllowed: number;
  withdrawnRefused: number;
  unknownAllowed: number;
}

export interface Outcome {
  report: Report;
  violations: string[];
}

const HOUR = 3_600_000;
const START = Date.UTC(2027, 1, 10);
const END = START + 24 * HOUR;
/** Long enough after the day for the last replays and retries to arrive. */
const RUN_END = END + 12 * HOUR;
const PUBLISH_EVERY_MS = 60_000;
const EDGE_CACHE_MS = 30_000;
const WITHDRAW_AT = START + 12 * HOUR;
const EDITIONS = ["edition-1", "edition-2", "edition-3", "edition-4", "edition-5"] as const;
const WITHDRAWN_EDITION = "edition-5";
const SECRETS: Secrets = { stripe: "simulated-stripe-secret", print_vendor: "simulated-vendor-secret" };

export async function runWorkload(scenario: Scenario, overrides: Overrides = {}): Promise<Outcome> {
  const clock = new SimulatedClock(START);
  const root = new Random(scenario.seed);
  const meter = new CallMeter();
  const Database = overrides.database ?? MemoryDatabase;
  const database = new Database(clock, root.fork("database"), scenario.faults, EDITIONS);
  const db = meter.meter<LoadDatabase>(database);
  const { providerRequestLost, providerReplyLost } = scenario.faults;
  const vendor = new MemoryPrintVendor(root.fork("vendor"), providerRequestLost, providerReplyLost);
  const mailer = new MemoryMailer(root.fork("mail"), providerRequestLost, providerReplyLost);

  const endpoint = (overrides.endpoint ?? referenceEndpoint)(db, clock, SECRETS);
  const provider = new WebhookProvider(
    clock,
    root.fork("provider"),
    { deliver: (...request) => meter.runAs("webhook", () => endpoint.deliver(...request)) },
    SECRETS,
    scenario.faults,
  );
  const vendorRandom = root.fork("shipping");
  vendor.onPrint = (orderId) => {
    // One callback in five is back within seconds, sometimes before the submission is recorded.
    const delay = vendorRandom.chance(0.2) ? vendorRandom.int(0, 5_000) : vendorRandom.int(60_000, 1_800_000);
    provider.emit("print_vendor", "print.shipped", orderId, true, delay);
  };

  // Publisher: the only thing that reads the database on behalf of scans, on a timer.
  const edge = (overrides.edge ?? referenceEdge)({ db, clock, cacheMs: EDGE_CACHE_MS });
  const publish = () => meter.runAs("publisher", () => edge.publish());
  const heartbeat = async (): Promise<void> => {
    await publish();
    if (clock.now() + PUBLISH_EVERY_MS <= END) clock.after(PUBLISH_EVERY_MS, heartbeat);
  };
  await publish();
  clock.after(PUBLISH_EVERY_MS, heartbeat);
  clock.at(WITHDRAW_AT, () => meter.runAs("publisher", () => db.withdrawEdition(WITHDRAWN_EDITION)));

  // Workers.
  const qaRandom = root.fork("qa");
  const work = referenceJobWork({
    db,
    vendor,
    mailer,
    qaInput: (orderId) => qaInput(orderId, qaRandom.fork(orderId)),
    reviewerApproves: (orderId) => qaRandom.fork(`review/${orderId}`).chance(0.9),
    idempotencyKey: overrides.idempotencyKey ?? stableIdempotencyKey,
  });
  const jobWork = overrides.jobWork?.(work, db) ?? work;
  const serviceRandom = root.fork("service");
  let stalledWorkers = 0;
  const poolOptions = (queue: WorkQueue) => {
    const times = serviceRandom.fork(queue);
    const leaseMs = scenario.leaseMs[queue];
    return {
      count: scenario.workers[queue],
      leaseMs,
      serviceMs: () => {
        if (!times.chance(scenario.faults.stalledWorker)) return times.int(...scenario.serviceMs[queue]);
        stalledWorkers += 1;
        return leaseMs + 5_000;
      },
    };
  };
  let shippedBeforeRecorded = 0;
  const inboxPool = new WorkerPool<InboxEvent>(clock, {
    ...poolOptions("inbox"),
    claim: (leaseMs) => meter.runAs("worker", () => db.claimEvent(leaseMs)),
    work: (claim) =>
      meter.runAs("worker", async () => {
        const decide = (overrides.decide ?? decideEvent)(claim.item);
        await db.completeEvent(claim, (order) => {
          if (claim.item.type === "print.shipped" && order.status === "paid") shippedBeforeRecorded += 1;
          return decide(order);
        });
      }),
  });
  const jobPool = (queue: QueueName) =>
    new WorkerPool<Job>(clock, {
      ...poolOptions(queue),
      claim: (leaseMs) => meter.runAs("worker", () => db.claimJob(queue, leaseMs)),
      work: (claim) => meter.runAs("worker", () => jobWork(claim)),
    });
  const pools: Record<WorkQueue, { wake(): void }> = {
    inbox: inboxPool,
    prepare: jobPool("prepare"),
    review: jobPool("review"),
    print: jobPool("print"),
    email: jobPool("email"),
  };
  database.onWork = (queue) => pools[queue].wake();

  // Orders: checkout creates the row, then the payment provider starts talking.
  const orderRandom = root.fork("orders");
  const refundEvents = new Set<string>();
  let orderCount = 0;
  let secondRefunds = 0;
  ordersByHour(scenario).forEach((count, hour) => {
    for (let i = 0; i < count; i++) {
      const orderId = `ord_sim_${++orderCount}`;
      const personalised = orderRandom.chance(scenario.personalisedShare);
      const completesAfter = orderRandom.int(2_000, 90_000);
      const settlesAfter = orderRandom.chance(scenario.asyncPaymentShare) ? orderRandom.int(60_000, 600_000) : 0;
      const refunded = orderRandom.chance(scenario.refundShare);
      // One refund in four arrives ahead of the payment it refunds.
      const paidAt = completesAfter + settlesAfter;
      const refundAt = orderRandom.chance(0.25)
        ? paidAt - orderRandom.int(1, 1_000)
        : paidAt + orderRandom.int(1_000, 600_000);
      // One refunded order in five is refunded again: another event, with its own id.
      const refundedAgain = refunded && orderRandom.chance(0.2);
      clock.at(START + hour * HOUR + orderRandom.int(0, HOUR - 1), () =>
        meter.runAs("checkout", async () => {
          await db.insertOrder({ orderId, personalised, status: "awaiting_payment" });
          provider.emit("stripe", "checkout.session.completed", orderId, settlesAfter === 0, completesAfter);
          if (settlesAfter > 0) {
            provider.emit("stripe", "checkout.session.async_payment_succeeded", orderId, true, paidAt);
          }
          if (refunded) {
            refundEvents.add(orderId);
            provider.emit("stripe", "charge.refunded", orderId, true, refundAt);
          }
          if (refundedAgain) {
            secondRefunds += 1;
            provider.emit("stripe", "charge.refunded", orderId, true, refundAt + 60_000);
          }
        }),
      );
    }
  });

  // Scans: the public path of the edge.
  const scans: ScanTally = {
    served: 0,
    allowed: 0,
    liveRefused: 0,
    withdrawnAllowed: 0,
    withdrawnRefused: 0,
    unknownAllowed: 0,
  };
  const scanRandom = root.fork("scans");
  const staleUntil = WITHDRAW_AT + PUBLISH_EVERY_MS + EDGE_CACHE_MS;
  scansByHour(scenario).forEach((count, hour) => {
    for (let i = 0; i < count; i++) {
      const known = !scanRandom.chance(0.01);
      const editionId = known ? scanRandom.pick(EDITIONS) : "edition-unknown";
      clock.at(START + hour * HOUR + scanRandom.int(0, HOUR - 1), () =>
        meter.runAs("scan", async () => {
          const { allowed } = await edge.scan(editionId);
          scans.served += 1;
          if (allowed) scans.allowed += 1;
          const at = clock.now();
          if (!known) {
            if (allowed) scans.unknownAllowed += 1;
          } else if (editionId === WITHDRAWN_EDITION && at >= WITHDRAW_AT) {
            if (!allowed) scans.withdrawnRefused += 1;
            else if (at > staleUntil) scans.withdrawnAllowed += 1;
          } else if (!allowed) {
            scans.liveRefused += 1;
          }
        }),
      );
    }
  });

  await clock.runUntil(RUN_END);
  // Work that a part under test put on a real tick or zero-delay timer runs before the counters are read.
  await new Promise((resolve) => setTimeout(resolve, 5));

  const violations = findViolations({
    scenario,
    database,
    meter,
    provider,
    vendor,
    mailer,
    scans,
    refundedOrders: refundEvents,
    ordersPlaced: orderCount,
    pendingEvents: clock.pendingEvents(),
  });

  const emitted = [...provider.emitted.keys()];
  const report: Report = {
    label: "SIMULATED",
    note: "Every figure comes from a simulation with in-memory ports: no network, no database. It is not a capacity or latency measurement.",
    inputs: {
      simulated_orders_per_day: scenario.ordersPerDay,
      simulated_peak_hour_orders: scenario.peakHourOrders,
      simulated_scans_per_day: scenario.scansPerDay,
      simulated_drain_budget_ms: scenario.drainBudgetMs,
      ...figures("workers", scenario.workers),
      ...figures("service_ms_max", mapValues(scenario.serviceMs, ([, max]) => max)),
    },
    scans: {
      simulated_scans_served: scans.served,
      simulated_scans_allowed: scans.allowed,
      simulated_scans_refused_withdrawn: scans.withdrawnRefused,
      simulated_scans_refused_live: scans.liveRefused,
      simulated_scan_database_calls: meter.calls.scan,
      simulated_edge_origin_reads: edge.originReads(),
    },
    webhooks: {
      simulated_events: emitted.length,
      simulated_deliveries: provider.counts.deliveries,
      simulated_duplicate_sends: provider.counts.duplicates,
      simulated_concurrent_duplicate_sends: provider.counts.concurrentDuplicates,
      simulated_late_replays: provider.counts.lateReplays,
      simulated_lost_acknowledgements: provider.counts.lostAcks,
      simulated_retries: provider.counts.retries,
      simulated_forged_or_stale_refused: provider.counts.badRefused,
      simulated_second_refund_events: secondRefunds,
      simulated_shipped_callbacks_before_submission_recorded: shippedBeforeRecorded,
      simulated_events_dropped: emitted.filter((id) => !database.applied.has(id)).length,
      simulated_events_applied_twice: [...database.applied.values()].filter((n) => n > 1).length,
    },
    queues: {
      ...figures("items", mapValues(database.stats, (s) => s.items)),
      ...figures("peak_depth", mapValues(database.stats, (s) => s.peakDepth)),
      ...figures("max_wait_ms", mapValues(database.stats, (s) => s.maxWaitMs)),
      ...figures("max_done_ms", mapValues(database.stats, (s) => s.maxDoneMs)),
      ...figures("left_at_end", Object.fromEntries(WORK_QUEUES.map((q) => [q, database.backlog(q)]))),
      simulated_stale_completions_refused: database.staleCompletions,
    },
    databaseCalls: figures("database_calls", meter.calls),
    faultsInjected: {
      simulated_store_failures: database.injected.storeFailures,
      simulated_crashes_before_commit: database.injected.completionCrashes,
      simulated_print_requests_lost: vendor.requestsLost,
      simulated_print_replies_lost: vendor.repliesLost,
      simulated_mail_requests_lost: mailer.requestsLost,
      simulated_mail_replies_lost: mailer.repliesLost,
      simulated_stalled_workers: stalledWorkers,
    },
  };
  return { report, violations };
}

/**
 * The same day with and without scans: the database calls that differ. Empty
 * means scans cost the database nothing, including through the publisher.
 */
export async function databaseCallsCausedByScans(
  scenario: Scenario,
  overrides: Overrides = {},
): Promise<Record<string, number>> {
  const busy = (await runWorkload(scenario, overrides)).report.databaseCalls;
  const quiet = (await runWorkload({ ...scenario, scansPerDay: 0 }, overrides)).report.databaseCalls;
  return Object.fromEntries(
    Object.entries(busy)
      .map(([name, calls]) => [name, calls - (quiet[name as keyof Figures] ?? 0)] as const)
      .filter(([, difference]) => difference !== 0),
  );
}

function qaInput(orderId: string, random: Random): VisionQaInput {
  const roll = random.next();
  return {
    orderId,
    faceVisibilityScore: roll < 0.04 ? 0.8 : 0.97,
    cropAlignmentScore: 0.96,
    qrReadabilityScore: 0.99,
    safetyPass: roll < 0.99,
    printDpi: 300,
  };
}

function figures(prefix: string, values: Record<string, number>): Figures {
  return Object.fromEntries(Object.entries(values).map(([k, v]) => [`simulated_${prefix}_${k}`, v])) as Figures;
}

function mapValues<K extends string, V>(record: Record<K, V>, map: (value: V) => number): Record<K, number> {
  return Object.fromEntries(Object.entries<V>(record).map(([k, v]) => [k, map(v)])) as Record<K, number>;
}
