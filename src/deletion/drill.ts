import { createHash } from "node:crypto";
import jpeg from "jpeg-js";
import { z } from "zod";
import { EdgeStoreError, r2Host, R2_REGION, R2ObjectStore, type R2Location } from "../edge/r2.js";
import { presignUrl, sha256Hex } from "../edge/sigv4.js";
import type { StoredMedia } from "./bucket.js";
import {
  BucketError,
  DeletionNotReadyError,
  finalPrefixFor,
  InMemoryDeletionStore,
  mediaPrefixesFor,
  OrphanedMediaError,
  RaceFreeDeletionFence,
  S3MediaBucket,
  type DeletionHorizonLimits,
  type DeletionReceiptRecord,
  type DurableDeletionStore,
  type FencedOrderRecord,
} from "./fence.js";

/**
 * One order of its own, from its artwork in the bucket to the receipt that has to stay PROVISIONAL while the print
 * vendor still has a copy. One operation per process: docs/deletion/drill.md.
 */

/**
 * Shortened for the drill, no upload link was issued. NOT production values: those are
 * `DEFAULT_DELETION_HORIZON_LIMITS`. `begin` and `delete` run in two processes and have to agree on them.
 */
export const DRILL_LIMITS: Readonly<DeletionHorizonLimits> = Object.freeze({
  maxTokenLifeSeconds: 1,
  maxJobRuntimeSeconds: 0,
  maxUploadTransferSeconds: 1,
  clockSkewSeconds: 0,
  transactionDelaySeconds: 1,
});

const ARTWORK_LIFE_SECONDS = 48 * 60 * 60;
const EXPECTED_COMPLETION_DAYS = 30;
const HTTP_TIMEOUT_MS = 10_000;
/** For the horizon and for a clock of the store that is behind. The caller stops the process after 60 seconds. */
const MAX_WAIT_MS = 20_000;

const base = {
  orderId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  /** Of the order before its deletion, for every operation. `begin` counts it up. */
  generation: z.literal(1),
};
const requestSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("prepare"), ...base }),
  z.strictObject({ op: z.literal("begin"), ...base }),
  z.strictObject({
    op: z.literal("delete"),
    ...base,
    vendor: z.literal("prodigi"),
    vendorOrderId: z.string().regex(/^[A-Za-z0-9_-]{1,120}$/),
    /** The entry of DELETE_ORDER that the caller has written for the generation that `begin` returned. */
    ledger: z.strictObject({ seq: z.number().int().positive(), headHash: z.string().regex(/^[0-9a-f]{64}$/) }),
  }),
  z.strictObject({ op: z.literal("cleanup"), ...base }),
]);
type DrillRequest = z.infer<typeof requestSchema>;
type DeleteRequest = Extract<DrillRequest, { op: "delete" }>;

export interface PreparedArtwork {
  artworkUrl: string;
  artworkSha256: string;
  artworkExpiresAt: string;
}

export interface DeletionProof {
  /** Of our own record of what the vendor still has to delete. The vendor was not asked. */
  ticketId: string;
  expectedCompletionDays: number;
  objects_and_versions_absent: true;
  receipt_provisional_while_vendor_outstanding: true;
}

export interface DeletionDrillAnswer {
  /** Every request to the media bucket, and every statement to the database. Retries and failures too. */
  requests: { logA: number; postgres: number };
  result: PreparedArtwork | { generation: number } | DeletionProof | Record<string, never>;
}

/** Gives the ledger entry of DELETE_ORDER that the store has to keep, or throws if there is none for this order. */
export type WitnessedDeleteOrder = (
  orderId: string,
  generation: number,
) => Promise<{ ledgerSeq: number; headHash: string }>;

export interface DrillStore {
  store: DurableDeletionStore;
  /** How many statements were sent up to now, BEGIN and COMMIT included. */
  statements(): number;
  close(): Promise<void>;
}
export type OpenDrillStore = (env: Env, deleteOrder: WitnessedDeleteOrder) => Promise<DrillStore>;

type Env = Readonly<Record<string, string | undefined>>;

export interface DeletionDrillOptions {
  env: Env;
  openStore: OpenDrillStore;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** The message may be shown: it has field and setting names and fixed codes in it, never a value. */
export class DeletionDrillError extends Error {}

export async function runDeletionDrill(input: string, options: DeletionDrillOptions): Promise<DeletionDrillAnswer> {
  const request = parseRequest(input);
  const { now = Date.now, sleep = wait, fetch: send = fetch } = options;
  const requests = { logA: 0, postgres: 0 };
  const counted: typeof fetch = (url, init) => {
    requests.logA++;
    return send(url, init);
  };
  const media = openMedia(options.env, { fetch: counted, now });

  // Needs no store, so it also works after a run that broke off.
  if (request.op === "cleanup") return { requests, result: await cleanup(request.orderId, media) };

  const opened = await options.openStore(options.env, witnessOf(request));
  const { store } = opened;
  try {
    // It forgets everything when the process ends, so what `delete` saw would not be what `begin` had written.
    if (store instanceof InMemoryDeletionStore) throw new DeletionDrillError("The store is not a durable one");
    const result = await runWithStore(request, store, media, { now, sleep });
    requests.postgres = opened.statements();
    if (requests.postgres < 1) throw new DeletionDrillError("The store sent no statement to a database");
    return { requests, result };
  } finally {
    // What was committed is committed. An error here must not hide the one that ended the run.
    await opened.close().catch(() => {});
  }
}

/** One line for a log. The messages of the fence name the order, and any other error can quote anything. */
export function describeDrillError(error: unknown): string {
  if (error instanceof DeletionNotReadyError) return `The deletion cannot go on: ${error.code}`;
  if (error instanceof OrphanedMediaError) return "Media was there again after the deletion";
  const ours = [DeletionDrillError, BucketError, EdgeStoreError];
  return ours.some((type) => error instanceof type) ? (error as Error).message : "Unexpected error";
}

interface Clock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

function runWithStore(request: DrillRequest, store: DurableDeletionStore, media: DrillMedia, clock: Clock) {
  if (request.op === "prepare") return prepare(request.orderId, store, media);
  if (request.op === "begin") return begin(request.orderId, store, fenceOf(store, media));
  if (request.op === "delete") return deleteOrder(request, store, media, clock);
  throw new DeletionDrillError("This operation needs no store");
}

async function prepare(orderId: string, store: DurableDeletionStore, media: DrillMedia): Promise<PreparedArtwork> {
  const order = await store.createActiveOrder(orderId);
  assertThat(order.deletionState === "ACTIVE" && order.orderGeneration === 1, "The order is already being deleted");
  const artwork = drawArtwork(orderId);
  const key = `${finalPrefixFor(orderId)}artwork.jpg`;
  await media.create(key, artwork);
  // The listing that proves the deletion later has to see the file now, or an empty one would prove nothing.
  const listed = await media.list(orderId);
  assertThat(listed.length === 1 && listed[0]?.key === key, "The listing does not have exactly the artwork");
  const { url, expiresAtMs } = media.link(key);
  const artworkSha256 = sha256Hex(artwork);
  // As the vendor will load it. This also covers a file that an earlier run had left at this key.
  assertThat((await media.load(url)) === artworkSha256, "The artwork behind the link is not the one of this order");
  return { artworkUrl: url, artworkSha256, artworkExpiresAt: new Date(expiresAtMs).toISOString() };
}

async function begin(
  orderId: string,
  store: DurableDeletionStore,
  { deletionHorizonMs: horizonMs }: RaceFreeDeletionFence,
): Promise<{ generation: number }> {
  assertThat(await store.getOrder(orderId), "The order does not exist");
  const order = await store.beginDeletion({ orderId, horizonMs });
  assertDeleting(order);
  const [first] = await store.listReceiptRevisions(orderId);
  assertThat(first?.revision === 1 && first.status === "PROVISIONAL", "There is no first receipt that is PROVISIONAL");
  return { generation: order.orderGeneration };
}

async function deleteOrder(
  request: DeleteRequest,
  store: DurableDeletionStore,
  media: DrillMedia,
  clock: Clock,
): Promise<DeletionProof> {
  const { orderId } = request;
  const order = await store.getOrder(orderId);
  assertThat(order, "The order does not exist");
  assertDeleting(order);
  // Before the first sweep of all, the file must be there. A sweep of the wrong folder would find nothing either.
  if ((await store.listSweeps(orderId)).length === 0) {
    assertThat((await media.list(orderId)).length > 0, "There is no artwork to delete");
  }

  // Also on a repeat, so that the store can refuse another ledger entry for the same deletion.
  await store.recordDurableDeleteOrder(orderId, order.orderGeneration);
  const ticketId = ticketIdOf(request);
  const { copies: known } = await store.listExternalCopies(orderId);
  assertThat(known.every(({ copyId }) => copyId === ticketId), "The order has another external copy");
  await store.closeExternalCopies({ orderId, copies: [{ copyId: ticketId, kind: "print_vendor" }] });

  const fence = fenceOf(store, media);
  await fence.initiateDeletion(orderId);
  // The step to FINAL. Everything else that it needs is there by now, so only the copy of the vendor can hold it back.
  assertHeldBackByVendor(await finalizeWhenReady(fence, orderId, clock));
  const revisions = await store.listReceiptRevisions(orderId);
  assertThat(revisions.every(({ status }) => status === "PROVISIONAL"), "A receipt was FINAL");
  assertThat((await store.getOrder(orderId))?.deletionState === "DELETED", "The order is not DELETED");

  assertThat((await media.list(orderId)).length === 0, "Media of the order is still there");
  return {
    ticketId,
    expectedCompletionDays: EXPECTED_COMPLETION_DAYS,
    objects_and_versions_absent: true,
    receipt_provisional_while_vendor_outstanding: true,
  };
}

async function cleanup(orderId: string, media: DrillMedia): Promise<Record<string, never>> {
  const left = await media.list(orderId);
  if (left.length > 0) await media.bucket().removeMedia(left);
  assertThat((await media.list(orderId)).length === 0, "Media of the order is still there");
  return {};
}

async function finalizeWhenReady(
  fence: RaceFreeDeletionFence,
  orderId: string,
  { now, sleep }: Clock,
): Promise<DeletionReceiptRecord> {
  const deadlineMs = now() + MAX_WAIT_MS;
  for (;;) {
    try {
      return await fence.finalizeSweepAndIssueReceipt({ orderId });
    } catch (error) {
      const isEarly =
        error instanceof DeletionNotReadyError && ["horizon_not_passed", "clock_behind_receipt"].includes(error.code);
      if (!isEarly || now() >= deadlineMs) throw error;
      // The store's clock decides. This one only guesses when to ask again.
      await sleep(Math.min(Math.max((error.retryAtMs ?? 0) - now(), 100), 1_000));
    }
  }
}

function assertDeleting({ deletionState, orderGeneration }: FencedOrderRecord): void {
  assertThat(deletionState !== "ACTIVE", "The deletion of the order has not begun");
  assertThat(orderGeneration === 2, "The order is not at generation 2");
}

function assertHeldBackByVendor(receipt: DeletionReceiptRecord): void {
  const { status, horizonSatisfied, internalPrefixEmptyVerifiedAt, externalCopies } = receipt;
  assertThat(status === "PROVISIONAL", "The receipt is FINAL although the vendor has a copy");
  assertThat(horizonSatisfied && internalPrefixEmptyVerifiedAt !== null, "The second sweep is not in the receipt");
  assertThat(externalCopies.print_vendor === "outstanding", "The receipt does not name the copy of the vendor");
  assertThat(
    externalCopies.ai_vendor === "not_applicable" && externalCopies.downloaded_print_composite === "not_applicable",
    "Another copy holds the receipt back",
  );
}

function assertThat(condition: unknown, message: string): asserts condition {
  if (!condition) throw new DeletionDrillError(message);
}

function fenceOf(store: DurableDeletionStore, media: DrillMedia): RaceFreeDeletionFence {
  return new RaceFreeDeletionFence({ media: media.bucket(), others: [] }, store, { limits: DRILL_LIMITS });
}

/** The same for every repeat, and different for another order of the vendor. */
function ticketIdOf({ vendor, orderId, vendorOrderId }: DeleteRequest): string {
  return `${vendor}-deletion-${sha256Hex(JSON.stringify([orderId, vendorOrderId])).slice(0, 32)}`;
}

function witnessOf(request: DrillRequest): WitnessedDeleteOrder {
  return async (orderId, generation) => {
    if (request.op !== "delete" || orderId !== request.orderId || generation !== request.generation + 1) {
      throw new DeletionDrillError("The request has no ledger entry for this deletion");
    }
    return { ledgerSeq: request.ledger.seq, headHash: request.ledger.headHash };
  };
}

function parseRequest(input: string): DrillRequest {
  let json: unknown;
  try {
    json = JSON.parse(input);
  } catch {
    throw new DeletionDrillError("The request is not JSON");
  }
  const parsed = requestSchema.safeParse(json);
  if (parsed.success) return parsed.data;
  const fields = parsed.error.issues.map(({ path }) => path.join(".") || "request");
  throw new DeletionDrillError(`The request is not valid at: ${[...new Set(fields)].join(", ")}`);
}

type DrillMedia = ReturnType<typeof openMedia>;

const SETTINGS = [
  "RAPT_ENVIRONMENT",
  "RAPT_STORE_PREFIX",
  "CLOUDFLARE_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_BUCKET_MEDIA",
] as const;

/** The media bucket. Everything here adds the folder of this run, so nothing outside of it is reachable. */
function openMedia(env: Env, io: { fetch: typeof fetch; now: () => number }) {
  const missing = SETTINGS.filter((name) => !env[name]?.trim());
  if (missing.length > 0) throw new DeletionDrillError(`Missing environment: ${missing.join(", ")}`);
  const setting = (name: (typeof SETTINGS)[number]) => env[name]!.trim();
  assertThat(setting("RAPT_ENVIRONMENT") === "staging", "RAPT_ENVIRONMENT is not staging");
  const keyPrefix = setting("RAPT_STORE_PREFIX");
  assertThat(/^drills\/(?:[A-Za-z0-9_-]+\/)+$/.test(keyPrefix), "RAPT_STORE_PREFIX is not a folder below drills/");
  const location: R2Location = {
    accountId: setting("CLOUDFLARE_ACCOUNT_ID"),
    bucket: setting("R2_BUCKET_MEDIA"),
    credentials: { accessKeyId: setting("R2_ACCESS_KEY_ID"), secretAccessKey: setting("R2_SECRET_ACCESS_KEY") },
  };
  const client = { ...location, ...io, timeoutMs: HTTP_TIMEOUT_MS };
  let host: string;
  let objects: R2ObjectStore;
  try {
    host = r2Host(location.accountId);
    objects = new R2ObjectStore(client);
  } catch (error) {
    // Nothing was sent yet, and these two name a setting without its value.
    throw new DeletionDrillError((error as Error).message);
  }
  /** A new client for every use, so that no result can come from an earlier one. */
  const bucket = () => new S3MediaBucket({ ...client, host, region: R2_REGION, keyPrefix });
  return {
    bucket,
    async list(orderId: string): Promise<StoredMedia[]> {
      const found: StoredMedia[] = [];
      for (const prefix of mediaPrefixesFor(orderId)) {
        for await (const item of bucket().listMedia(prefix)) found.push(item);
      }
      return found;
    },
    /** Leaves a file alone that is already there. */
    async create(key: string, body: Uint8Array): Promise<void> {
      const condition = { ifNoneMatch: "*" } as const;
      await objects.put(keyPrefix + key, body, { contentType: "image/jpeg", cacheControl: "private", condition });
    },
    link(key: string): { url: string; expiresAtMs: number } {
      // A signature has whole seconds, and the life of the link counts from there.
      const timestampMs = Math.floor(io.now() / 1000) * 1000;
      const path = `/${location.bucket}/${keyPrefix}${key}`;
      const context = { credentials: location.credentials, region: R2_REGION, timestampMs };
      const url = presignUrl({ method: "GET", path, headers: { host } }, context, ARTWORK_LIFE_SECONDS);
      return { url, expiresAtMs: timestampMs + ARTWORK_LIFE_SECONDS * 1000 };
    },
    /** The digest of what a stranger gets who has only the link. */
    async load(url: string): Promise<string> {
      try {
        const response = await io.fetch(url, { redirect: "error", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
        const body = new Uint8Array(await response.arrayBuffer());
        if (response.status === 200 && response.headers.get("content-type") === "image/jpeg") return sha256Hex(body);
      } catch {
        // The error of `fetch` can name the URL, and whoever has the URL has the file.
      }
      throw new DeletionDrillError("The link to the artwork does not work");
    },
  };
}

/** 5 x 7 inches at 300 dpi: a soft pattern in colours of its own for each order. Made up, no photo, and repeatable. */
function drawArtwork(orderId: string): Uint8Array {
  const [width, height] = [1_500, 2_100];
  const seed = createHash("sha256").update(`artwork ${orderId}`).digest();
  const data = Buffer.alloc(width * height * 4, 255);
  for (let y = 0, at = 0; y < height; y++) {
    for (let x = 0; x < width; x++, at += 4) {
      for (let channel = 0; channel < 3; channel++) {
        const wave = Math.sin((x * seed[channel]!) / 20_000 + (y * seed[channel + 3]!) / 20_000 + seed[channel + 6]!);
        data[at + channel] = 128 + Math.round(wave * 100);
      }
    }
  }
  return new Uint8Array(jpeg.encode({ data, width, height }, 80).data);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
