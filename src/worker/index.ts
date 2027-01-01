import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { AuthConfigError } from "../auth/config.js";
import { PlaneCDatabase } from "../db/client.js";
import { DatabaseConfigError, DatabaseUsageError } from "../db/errors.js";
import { ServerConfigError } from "../server/config.js";
import { isDirectEntry } from "../server/entry.js";
import { createCardKeys } from "../cards/keys.js";
import { createStripeApi, createStripeEventsApi } from "../stripe/index.js";
import { workerConfigFromEnv } from "./config.js";
import { createWorkerJobs, describeError } from "./jobs.js";
import { JobRunner, type WorkerLog } from "./runner.js";

/** Longer than a call to Stripe or the database may take. */
const STOP_GRACE_MS = 30_000;

/** `GET /health`: 200 while every job has had a good run lately, otherwise 503. Names jobs and times only. */
export function createHealthServer(runner: Pick<JobRunner, "health">): Server {
  return createServer({ headersTimeout: 5_000, requestTimeout: 5_000 }, (request, reply) => {
    const known = request.method === "GET" && request.url === "/health";
    const health = known ? runner.health() : null;
    reply.writeHead(health ? (health.ok ? 200 : 503) : 404, { "content-type": "application/json", "cache-control": "no-store" });
    reply.end(JSON.stringify(health ?? { error: "not_found" }));
  });
}

const logLine: WorkerLog = (line) => console.log(JSON.stringify({ at: new Date().toISOString(), ...line }));

async function start(): Promise<void> {
  const config = workerConfigFromEnv();
  const { livemode } = config;
  const database = new PlaneCDatabase(config.connection, { ...config.pool, applicationName: "rapt-worker" });
  const restricting = new PlaneCDatabase(config.connection, { ...config.restrictingPool, applicationName: "rapt-worker-restricting" });
  const closePools = async () => (await Promise.all([database.close(), restricting.close()])).every(({ drained }) => drained);
  try {
    const jobs = createWorkerJobs({
      database, restricting, config,
      stripe: createStripeApi({ apiKey: config.apiKey, livemode }),
      events: createStripeEventsApi({ apiKey: config.sweepApiKey, livemode }),
      // The coordinator is not connected yet, so cards stay off. There is no source of card fronts either, so none are printed.
      ...(config.cardMasterKey && { cards: { keys: createCardKeys(config.cardMasterKey) } }),
      ...(config.mail && { mail: config.mail }),
    });
    const runner = new JobRunner(jobs, logLine, describeError);
    const server = createHealthServer(runner);
    server.listen(config.port, config.host);
    await once(server, "listening");

    const stop = async () => {
      process.off("SIGTERM", onSignal);
      process.off("SIGINT", onSignal);
      const finished = await runner.stop(STOP_GRACE_MS);
      server.close();
      server.closeAllConnections();
      const drained = await closePools();
      logLine({ worker: "stopped", clean: finished && drained });
      // A job that hangs would keep the process alive. What it had claimed comes back when its lease ends.
      if (!finished || !drained) process.exit(1);
    };
    const onSignal = () => void stop().catch(() => process.exit(1));
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
    runner.start();
    logLine({ worker: "started", jobs: jobs.map(({ name }) => name) });
  } catch (error) {
    await closePools().catch(() => {});
    throw error;
  }
}

if (isDirectEntry(import.meta.url)) {
  void start().catch((error: unknown) => {
    const named = [ServerConfigError, AuthConfigError, DatabaseConfigError, DatabaseUsageError].some((known) => error instanceof known);
    console.error(named ? `The worker could not start: ${(error as Error).name}: ${(error as Error).message}` : "The worker could not start");
    process.exitCode = 1;
  });
}
