/**
 * The simulated day. The order peak and the scan count are the targets; every
 * other figure is an assumption chosen for the simulation, not a measurement.
 */
import type { WorkQueue, DatabaseFaults } from "./memory.js";
import type { DeliveryFaults } from "./provider.js";

export interface Scenario {
  seed: number;
  ordersPerDay: number;
  peakHourOrders: number;
  peakHour: number;
  scansPerDay: number;
  personalisedShare: number;
  asyncPaymentShare: number;
  refundShare: number;
  faults: DeliveryFaults &
    DatabaseFaults & { providerRequestLost: number; providerReplyLost: number; stalledWorker: number };
  workers: Record<WorkQueue, number>;
  serviceMs: Record<WorkQueue, [min: number, max: number]>;
  leaseMs: Record<WorkQueue, number>;
  /** No item may wait longer than this for a worker to first take it. */
  drainBudgetMs: number;
  /** No item may take longer than this to finish, retries included. */
  doneBudgetMs: number;
}

export const PEAK_DAY: Scenario = {
  seed: 20270214,
  ordersPerDay: 10_000,
  peakHourOrders: 1_500,
  peakHour: 19,
  scansPerDay: 100_000,
  personalisedShare: 0.2,
  asyncPaymentShare: 0.03,
  refundShare: 0.02,
  faults: {
    duplicate: 0.1,
    lateReplay: 0.02,
    lostAck: 0.02,
    forged: 0.01,
    stale: 0.005,
    storeFailure: 0.01,
    completionCrash: 0.005,
    providerRequestLost: 0.005,
    providerReplyLost: 0.005,
    stalledWorker: 0.002,
  },
  workers: { inbox: 4, prepare: 16, review: 2, print: 4, email: 4 },
  serviceMs: {
    inbox: [40, 120],
    prepare: [60_000, 120_000],
    review: [30_000, 90_000],
    print: [500, 2_000],
    email: [200, 800],
  },
  leaseMs: { inbox: 30_000, prepare: 300_000, review: 300_000, print: 60_000, email: 60_000 },
  drainBudgetMs: 15 * 60_000,
  doneBudgetMs: 60 * 60_000,
};

/** A short day with more faults, for the checks that break something on purpose. */
export const SMALL_DAY: Scenario = {
  ...PEAK_DAY,
  ordersPerDay: 600,
  peakHourOrders: 100,
  scansPerDay: 1_500,
  faults: {
    ...PEAK_DAY.faults,
    duplicate: 0.4,
    lostAck: 0.05,
    forged: 0.05,
    stale: 0.05,
    storeFailure: 0.05,
    completionCrash: 0.03,
    providerRequestLost: 0.03,
    providerReplyLost: 0.03,
    stalledWorker: 0.03,
  },
};

/** Share of the day in each hour, before the peak hour is set on its own. */
const HOUR_WEIGHTS = [1, 1, 1, 1, 1, 1, 2, 3, 4, 5, 5, 6, 7, 6, 6, 6, 7, 8, 9, 9, 8, 6, 3, 2];

export function ordersByHour({ ordersPerDay, peakHour, peakHourOrders }: Scenario): number[] {
  const weights = HOUR_WEIGHTS.map((w, hour) => (hour === peakHour ? 0 : w));
  const total = weights.reduce((a, b) => a + b, 0);
  const counts = weights.map((w) => Math.floor(((ordersPerDay - peakHourOrders) * w) / total));
  counts[peakHour] = peakHourOrders;
  const spare = ordersPerDay - counts.reduce((a, b) => a + b, 0);
  counts[peakHour === 12 ? 13 : 12]! += spare;
  if (counts.some((count, hour) => hour !== peakHour && count > peakHourOrders)) {
    throw new Error("peak hour is not the busiest hour of this scenario");
  }
  return counts;
}

export function scansByHour(scenario: Scenario): number[] {
  const orders = ordersByHour(scenario);
  const counts = orders.map((n) => Math.floor((scenario.scansPerDay * n) / scenario.ordersPerDay));
  counts[scenario.peakHour]! += scenario.scansPerDay - counts.reduce((a, b) => a + b, 0);
  return counts;
}
