import { createHash } from "node:crypto";
import jpeg from "jpeg-js";
import { z } from "zod";
import { loadMediaBucket } from "../edge/config.js";
import { signMediaLinkUnchecked } from "../edge/media-links.js";
import { EdgeStoreError, r2Host, R2_REGION, R2ObjectStore } from "../edge/r2.js";
import { sha256Hex } from "../edge/sigv4.js";
import { S3MediaBucket, BucketError } from "./s3-bucket.js";
import type { StoredMedia } from "./bucket.js";
import {
  isSendableDeletionReceipt,
  DeletionNotReadyError,
  finalPrefixFor,
  InMemoryDeletionStore,
  mediaPrefixesFor,
  OrphanedMediaError,
  RaceFreeDeletionFence,
  type DeletionHorizonLimits,
  type DeletionReceiptRecord,
  type DurableDeletionStore,
  type FencedOrderRecord,
  type ExternalCopyList,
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

const ARTWORK_FILENAME = "artwork.jpg";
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
  /** Every request to the media bucket, and every query call to the database. Retries and failures too. */
  requests: { logA: number; postgres: number };
  result: PreparedArtwork | { generation: number } | DeletionProof | Record<string, never>;
}

/** Gives the ledger entry of DELETE_ORDER that the store has to keep, or throws if there is none for this order. */
export type WitnessedDeleteOrder = (
  orderId: string,
  generation: number,
) => Promise<{ ledgerSeq: number; headHash: string }>;

export interface ListingCounts {
  objectPages: number;
  uploadPages: number;
  objects: number;
  uploads: number;
}

export interface DrillStore {
  /** One binding per order. Only prepare can create it, and it survives every sweep. */
  bind(orderId: string, location: string, artworkSha256?: string): Promise<string>;
  recordListing(orderId: string, ticketId: string, counts: ListingCounts): Promise<void>;
  store: DurableDeletionStore;
  /** Calls to pg.query so far, including BEGIN and COMMIT. */
  statements(): number;
  close(): Promise<void>;
}
/** `prepare` is the operation that may still have to create the tables. */
export type OpenDrillStore = (
  env: Env,
  request: { op: "prepare" | "begin" | "delete"; deleteOrder: WitnessedDeleteOrder },
) => Promise<DrillStore>;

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

  const opened = await options.openStore(options.env, { op: request.op, deleteOrder: witnessOf(request) });
  const { store } = opened;
  try {
    // It forgets everything when the process ends, so what `delete` saw would not be what `begin` had written.
    if (store instanceof InMemoryDeletionStore) throw new DeletionDrillError("The store is not a durable one");
    const result = await runWithStore(request, opened, media, { now, sleep });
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
  if (error instanceof BucketError || error instanceof EdgeStoreError) return "Storage request failed";
  return error instanceof DeletionDrillError ? error.message : "Unexpected error";
}

interface Clock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

async function runWithStore(request: DrillRequest, opened: DrillStore, media: DrillMedia, clock: Clock) {
  const { store } = opened;
  const { orderId } = request;
  if (request.op === "prepare") return prepare(orderId, opened, media);
  const digest = await opened.bind(orderId, media.location);
  if (request.op === "begin") return begin(orderId, store, fenceOf(store, media));
  if (request.op === "delete") return deleteOrder(request, opened, media, clock, digest);
  throw new DeletionDrillError("This operation needs no store");
}

function assertActive(order: FencedOrderRecord | null): void {
  assertThat(order?.deletionState === "ACTIVE" && order.orderGeneration === 1, "The order is already being deleted");
}

async function prepare(orderId: string, opened: DrillStore, media: DrillMedia): Promise<PreparedArtwork> {
  const { store } = opened;
  assertActive(await store.createActiveOrder(orderId));
  const artwork = drawArtwork(orderId);
  const artworkSha256 = sha256Hex(artwork);
  await opened.bind(orderId, media.location, artworkSha256);
  const key = finalPrefixFor(orderId) + ARTWORK_FILENAME;
  await media.create(key, artwork);
  // The listing that proves the deletion later has to see the file now, or an empty one would prove nothing.
  const listed = await media.list(orderId);
  assertThat(
    listed.length === 1 && listed[0]?.kind === "object" && listed[0].key === key,
    "The listing does not have exactly the artwork",
  );
  const { url, expiresAtMs } = media.linkToArtwork(orderId);
  // As the vendor will load it. This also covers a file that an earlier run had left at this key.
  assertThat((await media.load(url)) === artworkSha256, "The artwork behind the link is not the one of this order");
  // Signing is unchecked. A begin that committed during the upload, signing or download wins.
  assertActive(await store.getOrder(orderId));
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
  assertThat(
    first?.revision === 1 && first.status === "PROVISIONAL" && !isSendableDeletionReceipt(first),
    "There is no first receipt that is PROVISIONAL",
  );
  return { generation: order.orderGeneration };
}

async function deleteOrder(
  request: DeleteRequest,
  opened: DrillStore,
  media: DrillMedia,
  clock: Clock,
  digest: string,
): Promise<DeletionProof> {
  const { store } = opened;
  const { orderId } = request;
  const order = await store.getOrder(orderId);
  assertThat(order, "The order does not exist");
  assertDeleting(order);
  // A previous attempt can have removed the object and died before recording its result.
  // Even after a sweep ticket was issued, check any artwork that is still there.
  const counts = { objectPages: 0, uploadPages: 0, objects: 0, uploads: 0 };
  const hasSweep = (await store.listSweeps(orderId)).length > 0;
  const listed = await media.list(orderId, counts);
  const key = finalPrefixFor(orderId) + ARTWORK_FILENAME;
  const present = listed.some(item => item.kind === "object" && item.key === key);
  assertThat(present || hasSweep, "There is no artwork to delete");
  if (present) {
    const actual = await media.digest(key);
    assertThat(actual !== null, "The listed artwork is missing");
    assertThat(actual === digest, "The artwork has changed");
  }

  // Also on a repeat, so the store refuses another ledger entry or vendor ticket for this deletion.
  await store.recordDurableDeleteOrder(orderId, order.orderGeneration);
  const ticketId = ticketIdOf(request);
  const { copies: known } = await store.listExternalCopies(orderId);
  assertThat(known.every(({ copyId }) => copyId === ticketId), "The order has another external copy");
  await opened.recordListing(orderId, ticketId, counts);
  const closed = await store.closeExternalCopies({ orderId, copies: [{ copyId: ticketId, kind: "print_vendor" }] });
  assertTicket(closed, ticketId);

  const fence = fenceOf(store, media);
  await fence.initiateDeletion(orderId);
  // The step to FINAL. Everything else that it needs is there by now, so only the copy of the vendor can hold it back.
  const receipt = await finalizeWhenReady(fence, orderId, clock);
  assertHeldBackByVendor(receipt);
  const sweeps = await store.listSweeps(orderId);
  for (const kind of ["first", "second"]) {
    assertThat(sweeps.some(s => s.kind === kind && s.result?.leftovers === 0 && !s.result.refusal),
      "A clean sweep is missing");
  }
  assertThat((await store.getOrder(orderId))?.deletionState === "DELETED", "The order is not DELETED");
  const revisions = await store.listReceiptRevisions(orderId);
  assertThat(revisions.length > 0 && revisions.at(-1)?.revision === receipt.revision,
    "The receipt history is missing");
  assertThat(revisions.every((r, i) => r.orderId === orderId && r.orderGeneration === 2 &&
    r.revision === i + 1 && r.status === "PROVISIONAL"), "Invalid provisional history");
  assertHeldBackByVendor(revisions.at(-1)!);
  assertThat((await media.list(orderId)).length === 0, "Media of the order is still there");
  assertTicket(await store.listExternalCopies(orderId), ticketId);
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

function assertTicket({ closedAtMs, copies }: ExternalCopyList, ticketId: string): void {
  const [copy] = copies;
  assertThat(closedAtMs !== null && copies.length === 1 && copy?.copyId === ticketId &&
    copy.kind === "print_vendor" && !copy.confirmation, "The outstanding vendor ticket does not match");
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

/** The media bucket. Everything here adds the folder of this run, so nothing outside of it is reachable. */
function openMedia(env: Env, io: { fetch: typeof fetch; now: () => number }) {
  assertThat(env["RAPT_ENVIRONMENT"] === "staging", "RAPT_ENVIRONMENT is not staging");
  const keyPrefix = env["RAPT_STORE_PREFIX"] ?? "";
  assertThat(/^drills\/(?:[A-Za-z0-9_-]+\/)+$/.test(keyPrefix), "RAPT_STORE_PREFIX is not a folder below drills/");
  const { client, host, objects } = connect(env, io);
  /** A new client for every use, so that no result can come from an earlier one. */
  const bucket = (send = io.fetch) => new S3MediaBucket({ ...client, host, region: R2_REGION, keyPrefix, fetch: send });
  return {
    bucket,
    location: sha256Hex(JSON.stringify([client.accountId, client.bucket, keyPrefix])),
    async digest(key: string) {
      const object = await objects.get(keyPrefix + key);
      return object && sha256Hex(object.body);
    },
    async list(orderId: string, counts?: ListingCounts): Promise<StoredMedia[]> {
      // Each successful R2 listing consumes one GET per page. Publish counts only after full validation.
      const reader = bucket((url, init) => {
        if (counts) {
          if (new URL(String(url)).searchParams.has("uploads")) counts.uploadPages++;
          else counts.objectPages++;
        }
        return io.fetch(url, init);
      });
      const found: StoredMedia[] = [];
      for (const prefix of mediaPrefixesFor(orderId)) {
        for await (const item of reader.listMedia(prefix)) {
          assertThat(item.key.startsWith(prefix), "The listing is outside the order prefix");
          if (counts) {
            if (item.kind === "multipart_upload") counts.uploads++;
            else counts.objects++;
          }
          found.push(item);
        }
      }
      return found;
    },
    /** Leaves a file alone that is already there. */
    async create(key: string, body: Uint8Array): Promise<void> {
      const condition = { ifNoneMatch: "*" } as const;
      await objects.put(keyPrefix + key, body, { contentType: "image/jpeg", cacheControl: "private", condition });
    },
    linkToArtwork: (orderId: string) =>
      signMediaLinkUnchecked({ ...client, keyPrefix }, { orderId, filename: ARTWORK_FILENAME, use: "print" }, io.now()),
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

/** Sends nothing yet. An error here names a setting without its value. */
function connect(env: Env, io: { fetch: typeof fetch; now: () => number }) {
  try {
    const client = { ...loadMediaBucket(env), ...io, timeoutMs: HTTP_TIMEOUT_MS };
    return { client, host: r2Host(client.accountId), objects: new R2ObjectStore(client) };
  } catch (error) {
    throw new DeletionDrillError((error as Error).message);
  }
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
