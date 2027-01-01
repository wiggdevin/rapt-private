import { realpathSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AuthConfigError } from "../auth/config.js";
import { PlaneCDatabase } from "../db/client.js";
import { DatabaseConfigError, DatabaseUsageError, safeDbError } from "../db/errors.js";
import { createStripeApi, DrainIncompleteError, type DrainReport } from "../stripe/index.js";
import { createStripeProcessor } from "./app.js";
import { ServerConfigError, serverConfigFromEnv } from "./config.js";

export interface DrainLoopDeps {
  drain: (signal: AbortSignal) => Promise<DrainReport>;
  intervalMs: number;
  signal: AbortSignal;
  /** Maximum concurrent overlapping runs on this schedule. Defaults to 2. */
  maxInFlight?: number;
  onReport?: (report: DrainReport) => void;
  onError?: (error: unknown) => void;
}

/**
 * Schedules bounded, overlapping `drain()` ticks on `intervalMs` until `signal` aborts, then waits
 * for in-flight runs to finish cleanly.
 */
export async function runDrainLoop({
  drain,
  intervalMs,
  signal,
  maxInFlight = 2,
  onReport,
  onError,
}: DrainLoopDeps): Promise<void> {
  const active = new Set<Promise<void>>();
  const safeCall = <T>(fn: ((arg: T) => unknown) | undefined, arg: T): Promise<void> =>
    Promise.resolve().then(() => fn?.(arg)).then(() => undefined, () => {
      // Never let sync or async observer hooks produce unhandled rejections inside the worker loop.
    });
  const launch = () => {
    if (signal.aborted || active.size >= maxInFlight) return;
    const run = drain(signal)
      .then((report) => { void safeCall(onReport, report); })
      .catch((error: unknown) => { void safeCall(onError, error); })
      .finally(() => { active.delete(run); });
    active.add(run);
  };
  while (!signal.aborted) {
    launch();
    await sleep(intervalMs, undefined, { signal }).catch(() => {});
  }
  await Promise.allSettled(active);
}

/**
 * Runs independent restricting-lane and full-drain schedules side by side so saturated
 * standard-lane slots can never starve newly arriving refunds or disputes.
 */
export async function runWorkerLoops(deps: DrainLoopDeps & {
  drainRestricting: (signal: AbortSignal) => Promise<DrainReport>;
}): Promise<void> {
  const { drain, drainRestricting, ...rest } = deps;
  await Promise.all([
    runDrainLoop({ ...rest, drain: drainRestricting }),
    runDrainLoop({ ...rest, drain }),
  ]);
}

export function formatDrainError(error: unknown): Record<string, unknown> {
  if (error instanceof DrainIncompleteError) {
    return {
      event: "stripe_drain_incomplete",
      code: error.failure,
      processed: error.report.processed,
      retried: error.report.retried,
      leaseLost: error.report.leaseLost,
      needsReview: error.report.needsReview.length,
      stuck: error.report.stuck.length,
    };
  }
  const { sqlState, constraint } = safeDbError(error);
  return {
    event: "stripe_drain_error",
    error: error instanceof Error ? error.name : "unknown",
    sqlState,
    constraint,
  };
}

async function start(): Promise<void> {
  const config = serverConfigFromEnv();
  const database = new PlaneCDatabase(config.connection, config.pool);
  const restricting = new PlaneCDatabase(config.connection, config.restrictingPool);
  const closePools = () => Promise.all([database.close(), restricting.close()]);
  const controller = new AbortController();
  const stop = () => {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    controller.abort();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    const processor = createStripeProcessor({
      database, restricting, stripe: createStripeApi(config.stripe), config,
    });
    await runWorkerLoops({
      drain: (signal) => processor.drain({ signal }),
      drainRestricting: (signal) => processor.drainRestricting({ signal }),
      intervalMs: config.drainIntervalMs,
      signal: controller.signal,
      onReport: (report) => {
        if (report.processed || report.retried || report.leaseLost || report.needsReview.length || report.stuck.length) {
          console.log(JSON.stringify({
            event: "stripe_drain",
            processed: report.processed,
            retried: report.retried,
            leaseLost: report.leaseLost,
            needsReview: report.needsReview.length,
            stuck: report.stuck.length,
          }));
        }
      },
      onError: (error) => {
        console.error(JSON.stringify(formatDrainError(error)));
      },
    });
  } finally {
    const results = await closePools().catch(() => [{ drained: false }]);
    if (results.some(({ drained }) => !drained)) process.exitCode = 1;
  }
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}

if (isDirectEntry()) {
  void start().catch((error: unknown) => {
    if (
      error instanceof ServerConfigError ||
      error instanceof AuthConfigError ||
      error instanceof DatabaseConfigError ||
      error instanceof DatabaseUsageError
    ) {
      console.error(`Plane C worker could not start: ${error.name}: ${error.message}`);
    } else {
      console.error("Plane C worker could not start");
    }
    process.exitCode = 1;
  });
}
