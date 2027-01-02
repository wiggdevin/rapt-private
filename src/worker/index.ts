import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { AuthConfigError } from "../auth/config.js";
import type { CardArtworkPort } from "../cards/artwork.js";
import { CatalogArtworkPort } from "../cards/catalog-artwork.js";
import { createCardKeys } from "../cards/keys.js";
import type { AppendWithdrawCopy, CardLedgerPort } from "../cards/ledger.js";
import { PlaneCDatabase } from "../db/client.js";
import { PostgresDeletionStore, type AppendDeleteOrder } from "../db/deletion-store.js";
import { DatabaseConfigError, DatabaseUsageError } from "../db/errors.js";
import { knownR2Bucket } from "../deletion/s3-bucket.js";
import { mediaLinkScope, MediaLinkSigner } from "../edge/media-links.js";
import { PrintRejectedError, type PrintVendorPort } from "../print/vendor.js";
import type { QaConfig } from "../qa/config.js";
import { ServerConfigError } from "../server/config.js";
import { isDirectEntry } from "../server/entry.js";
import { createStripeApi, createStripeEventsApi } from "../stripe/index.js";
import type { CardWork } from "./cards.js";
import { workerConfigFromEnv, type WorkerConfig } from "./config.js";
import type { DeletionWork } from "./deletions.js";
import { createWorkerJobs, describeError, type WorkerDeps } from "./jobs.js";
import type { PrintWork } from "./print.js";
import { JobRunner, type Job, type WorkerLog } from "./runner.js";

export { PrintRejectedError };

/** Longer than a call to Stripe or the database may take. */
const STOP_GRACE_MS = 30_000;

/**
 * Mandatory fulfillment jobs enforced when `WORKER_REQUIRE_FULFILLMENT=true`.
 * Outbound buyer mail (`mail-send`) stays explicitly owner-gated via `RESEND_API_KEY`.
 */
export const REQUIRED_FULFILLMENT_JOBS = [
  "cards-make",
  "cards-switch-on",
  "cards-withdraw",
  "cards-print",
  "print-submit",
  "print-withdraw",
  "print-follow",
  "order-deletions",
  "deletion-orphans",
] as const;

export interface FulfillmentHealth {
  ledger: boolean;
  cards: boolean;
  print: boolean;
  printer: boolean;
  deletions: boolean;
  mail: boolean;
}

/** `GET /health`: 200 while every job has had a good run lately, otherwise 503. Names jobs, times, and lane booleans only. */
export function createHealthServer(runner: Pick<JobRunner, "health">, fulfillment?: FulfillmentHealth): Server {
  return createServer({ headersTimeout: 5_000, requestTimeout: 5_000 }, (request, reply) => {
    const known = request.method === "GET" && request.url === "/health";
    const health = known ? runner.health() : null;
    const body = health ? (fulfillment ? { ...health, fulfillment } : health) : { error: "not_found" };
    reply.writeHead(health ? (health.ok ? 200 : 503) : 404, { "content-type": "application/json", "cache-control": "no-store" });
    reply.end(JSON.stringify(body));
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
  /** External print vendor (ProdigiPrinter from rapt-coordinator). */
  printer?: PrintVendorPort;
  /** Optional card-front source; overrides CARD_ARTWORK_DIR when supplied. */
  artwork?: CardArtworkPort;
  /** Optional QA geometry/threshold override for card printing. */
  qaConfig?: QaConfig;
}

/** Cards stay off without the ledger. Printing connects when artwork, linkBase, media and deletions are wired. */
export function cardWorkOf(
  { cardMasterKey }: Pick<WorkerConfig, "cardMasterKey">,
  { ledger, withdrawals }: Pick<Connections, "ledger" | "withdrawals">,
): Omit<CardWork, "print"> | undefined {
  // A card that the ledger knows as on would come back with a rebuilt database, whatever happened to its payment.
  if (!ledger !== !withdrawals) throw new ServerConfigError("The ledger and the withdrawals come together");
  if (cardMasterKey) return { keys: createCardKeys(cardMasterKey), ledger, withdrawals };
  if (ledger) throw new ServerConfigError("CARD_MASTER_KEY is required with the ledger");
  return undefined;
}

/** Media is deleted only with the bucket and the ledger. Either one alone is fine: nothing is deleted then. */
export function deletionWorkOf({ media }: Pick<WorkerConfig, "media">, { deletions: append }: Pick<Connections, "deletions">): DeletionWork | undefined {
  return media && append ? { bucket: knownR2Bucket(media), append } : undefined;
}

/** Connects card artwork rendering, QA gate, and optional vendor printer when configured. Fails closed on partial wiring. */
export function printWorkOf(
  config: Pick<WorkerConfig, "cardMasterKey" | "linkBase" | "artworkDir" | "media" | "printAssetAllowedHosts">,
  connections: Connections,
  database: PlaneCDatabase,
  deletions: DeletionWork | undefined,
): Omit<PrintWork, "files"> | undefined {
  const catalog = !connections.artwork && config.artworkDir
    ? new CatalogArtworkPort(config.artworkDir, connections.qaConfig)
    : undefined;
  const artwork = connections.artwork ?? catalog;
  const { linkBase } = config;
  const hasPrintIntent = Boolean(artwork || linkBase || connections.printer);
  if (!hasPrintIntent) return undefined;
  if (!linkBase) throw new ServerConfigError("CARD_LINK_BASE is required for card printing");
  if (!artwork) throw new ServerConfigError("CARD_ARTWORK_DIR or an artwork source is required for card printing");
  if (!config.cardMasterKey || !connections.ledger || !connections.withdrawals) {
    throw new ServerConfigError("Card printing requires CARD_MASTER_KEY, the ledger, and withdrawals");
  }
  if (!deletions || !config.media) {
    throw new ServerConfigError("Printing needs the deletions: the media bucket, and the ledger's DELETE_ORDER");
  }
  // Verify every declared catalog front on startup so broken artwork fails closed before accepting traffic.
  if (artwork instanceof CatalogArtworkPort) {
    artwork.verifyAll();
  }
  const qaConfig = artwork instanceof CatalogArtworkPort ? artwork.qaConfig : connections.qaConfig;
  let printer: PrintWork["printer"];
  if (connections.printer) {
    const allowedHosts = config.printAssetAllowedHosts;
    if (!allowedHosts || !allowedHosts.includes(mediaLinkScope(config.media))) {
      throw new ServerConfigError("PRINT_ASSET_ALLOWED_HOSTS with the media scope is required when connecting a printer");
    }
    printer = {
      vendor: connections.printer,
      links: new MediaLinkSigner({
        ...config.media,
        allowedHosts,
        orders: new PostgresDeletionStore(database, () => Promise.reject(new Error("Only reads"))),
      }),
    };
  }
  return {
    artwork,
    linkBase,
    ...(qaConfig && { qa: { config: qaConfig } }),
    ...(printer && { printer }),
  };
}

/** Refuses startup when WORKER_REQUIRE_FULFILLMENT=true and any mandatory fulfillment job is absent. */
export function assertFulfillmentReady(jobs: readonly Job[], requireFulfillment: boolean): void {
  if (!requireFulfillment) return;
  const names = new Set(jobs.map(({ name }) => name));
  const missing = REQUIRED_FULFILLMENT_JOBS.filter((name) => !names.has(name));
  if (missing.length > 0) {
    throw new ServerConfigError(`WORKER_REQUIRE_FULFILLMENT is true, missing jobs: ${missing.join(", ")}`);
  }
}

async function start(connections: Connections): Promise<void> {
  const config = workerConfigFromEnv();
  const baseCards = cardWorkOf(config, connections);
  const deletions = deletionWorkOf(config, connections);
  const { livemode } = config;
  const database = new PlaneCDatabase(config.connection, { ...config.pool, applicationName: "rapt-worker" });
  const restricting = new PlaneCDatabase(config.connection, { ...config.restrictingPool, applicationName: "rapt-worker-restricting" });
  const closePools = async () => (await Promise.all([database.close(), restricting.close()])).every(({ drained }) => drained);
  try {
    const print = printWorkOf(config, connections, database, deletions);
    const cards: WorkerDeps["cards"] = baseCards ? { ...baseCards, ...(print && { print }) } : undefined;
    const jobs = createWorkerJobs({
      database, restricting, config,
      stripe: createStripeApi({ apiKey: config.apiKey, livemode }),
      events: createStripeEventsApi({ apiKey: config.sweepApiKey, livemode }),
      ...(cards && { cards }),
      ...(deletions && { deletions }),
      ...(config.mail && { mail: config.mail }),
    });
    assertFulfillmentReady(jobs, config.requireFulfillment);
    const fulfillment: FulfillmentHealth = {
      ledger: Boolean(connections.ledger && connections.withdrawals),
      cards: Boolean(cards),
      print: Boolean(print),
      printer: Boolean(print?.printer),
      deletions: Boolean(deletions),
      mail: Boolean(config.mail),
    };
    const runner = new JobRunner(jobs, logLine, describeError);
    const server = createHealthServer(runner, fulfillment);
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
    logLine({ worker: "started", jobs: jobs.map(({ name }) => name), fulfillment });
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
