import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { AuthConfigError } from "../auth/config.js";
import { PlaneCDatabase } from "../db/client.js";
import { DatabaseConfigError, DatabaseUsageError } from "../db/errors.js";
import { ServerConfigError } from "../server/config.js";
import { isDirectEntry } from "../server/entry.js";
import { createCardKeys } from "../cards/keys.js";
import type { AppendWithdrawCopy, CardLedgerPort } from "../cards/ledger.js";
import type { CardWork } from "./cards.js";
import type { AppendDeleteOrder } from "../db/deletion-store.js";
import { knownR2Bucket } from "../deletion/s3-bucket.js";
import type { DeletionWork } from "./deletions.js";
import { createStripeApi, createStripeEventsApi } from "../stripe/index.js";
import { workerConfigFromEnv, type WorkerConfig } from "./config.js";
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

/** What this package cannot build itself. Whoever has it starts the worker with `runWorker`. */
export interface Connections {
  ledger?: CardLedgerPort;
  /** WITHDRAW_COPY in both durable logs of the ledger. */
  withdrawals?: AppendWithdrawCopy;
  /** DELETE_ORDER in both durable logs of the ledger. */
  deletions?: AppendDeleteOrder;
}

/** Cards stay off without the ledger. There is no source of card fronts yet, so none are printed either. */
export function cardWorkOf({ cardMasterKey }: Pick<WorkerConfig, "cardMasterKey">, { ledger, withdrawals }: Connections): CardWork | undefined {
  // A card that the ledger knows as on would come back with a rebuilt database, whatever happened to its payment.
  if (!ledger !== !withdrawals) throw new ServerConfigError("The ledger and the withdrawals come together");
  if (cardMasterKey) return { keys: createCardKeys(cardMasterKey), ledger, withdrawals };
  if (ledger) throw new ServerConfigError("CARD_MASTER_KEY is required with the ledger");
  return undefined;
}

/** Media is deleted only with the bucket and the ledger. Either one alone is fine: nothing is deleted then. */
export function deletionWorkOf({ media }: Pick<WorkerConfig, "media">, { deletions: append }: Connections): DeletionWork | undefined {
  return media && append ? { bucket: knownR2Bucket(media), append } : undefined;
}

async function start(connections: Connections): Promise<void> {
  const config = workerConfigFromEnv();
  const cards = cardWorkOf(config, connections);
  const deletions = deletionWorkOf(config, connections);
  const { livemode } = config;
  const database = new PlaneCDatabase(config.connection, { ...config.pool, applicationName: "rapt-worker" });
  const restricting = new PlaneCDatabase(config.connection, { ...config.restrictingPool, applicationName: "rapt-worker-restricting" });
  const closePools = async () => (await Promise.all([database.close(), restricting.close()])).every(({ drained }) => drained);
  try {
    const jobs = createWorkerJobs({
      database, restricting, config,
      stripe: createStripeApi({ apiKey: config.apiKey, livemode }),
      events: createStripeEventsApi({ apiKey: config.sweepApiKey, livemode }),
      ...(cards && { cards }),
      ...(deletions && { deletions }),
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

/** Runs until a signal to stop. A failure to start is printed without details that could hold a secret, and sets the exit code. */
export async function runWorker(connections: Connections = {}): Promise<void> {
  try {
    await start(connections);
  } catch (error) {
    const named = [ServerConfigError, AuthConfigError, DatabaseConfigError, DatabaseUsageError].some((known) => error instanceof known);
    console.error(named ? `The worker could not start: ${(error as Error).name}: ${(error as Error).message}` : "The worker could not start");
    process.exitCode = 1;
  }
}

if (isDirectEntry(import.meta.url)) void runWorker();
