import { realpathSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AuthConfigError } from "../auth/config.js";
import { PlaneCDatabase } from "../db/client.js";
import { DatabaseConfigError, DatabaseUsageError } from "../db/errors.js";
import { createStripeApi, type DrainReport } from "../stripe/index.js";
import { createStripeProcessor } from "./app.js";
import { ServerConfigError, serverConfigFromEnv } from "./config.js";

export interface DrainLoopDeps {
  drain: () => Promise<DrainReport>;
  intervalMs: number;
  signal: AbortSignal;
  onReport?: (report: DrainReport) => void;
  onError?: (error: unknown) => void;
}

/** Runs `drain()` until `signal` aborts. Never throws unhandled rejections out of the loop. */
export async function runDrainLoop({ drain, intervalMs, signal, onReport, onError }: DrainLoopDeps): Promise<void> {
  while (!signal.aborted) {
    try {
      const report = await drain();
      onReport?.(report);
    } catch (error) {
      onError?.(error);
    }
    if (signal.aborted) break;
    await sleep(intervalMs, undefined, { signal }).catch(() => {});
  }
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
    await runDrainLoop({
      drain: () => processor.drain(),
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
        console.error(JSON.stringify({
          event: "stripe_drain_error",
          error: error instanceof Error ? error.name : "unknown",
        }));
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
