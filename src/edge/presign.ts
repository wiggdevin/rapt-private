import { finalPrefixFor, stagingKeyFor, type OrderDeletionState } from "../deletion/fence.js";
import { assertBucketName, R2_REGION, r2Host, type R2Location } from "./r2.js";
import { presignUrl } from "./sigv4.js";

/**
 * How long an upload URL may be used to START an upload. The upload may finish later, so a deletion waits longer than
 * this: see `deletionHorizonSeconds`.
 */
export const UPLOAD_GRANT_MAX_SECONDS = 120;
export const MAX_MEDIA_READ_SECONDS = 300;

export interface DeletionHorizonLimits {
  /** The longest job that may still write. */
  maxJobRuntimeSeconds: number;
  /** The longest that one upload may take. */
  maxUploadTransferSeconds: number;
  clockSkewSeconds: number;
}

/**
 * How long a deletion must wait after the order left ACTIVE before its second sweep: the longest life of an upload URL,
 * plus the longest job, plus the longest upload, plus the clock difference between the parties.
 *
 * The store checks a signed URL when the request STARTS. An upload that began one second before expiry may finish long
 * after it, so the life of the URL alone is never enough. The first two limits have no default because this module
 * cannot know them: whoever runs the jobs must also enforce them.
 */
export function deletionHorizonSeconds(limits: DeletionHorizonLimits): number {
  const { maxJobRuntimeSeconds, maxUploadTransferSeconds, clockSkewSeconds } = limits;
  for (const [name, value] of Object.entries({ maxJobRuntimeSeconds, maxUploadTransferSeconds, clockSkewSeconds })) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a whole number of seconds`);
  }
  if (maxUploadTransferSeconds === 0) throw new Error("maxUploadTransferSeconds must be above zero");
  return UPLOAD_GRANT_MAX_SECONDS + maxJobRuntimeSeconds + maxUploadTransferSeconds + clockSkewSeconds;
}

/** What an upload URL relies on: that the deletion fence waits long enough for it. */
export interface UploadDeletionGuard {
  /** The `maxGrantHorizonMs` that the fence really runs with. Its own default is five minutes, which is too short. */
  fenceHorizonMs: number;
  limits: DeletionHorizonLimits;
  /**
   * The longest time between the start time that the fence records and the commit of DELETING. A grant can be minted in
   * between, and the fence's horizon has already begun by then. Above zero.
   */
  transactionDelaySeconds: number;
}

/** The filenames that `mintRead` serves and `promoteStagedUpload` accepts. */
export const isMediaFilename = (name: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name);

/** `DurableDeletionStore` already satisfies this. Read it from the primary, never from a replica or a cache. */
export interface OrderAccessPort {
  getOrder(orderId: string): Promise<{ deletionState: OrderDeletionState; orderGeneration: number } | null>;
}

export type EdgeGrantRefusal =
  | "order_not_found"
  | "order_not_active"
  | "stale_generation"
  | "invalid_order_id"
  | "invalid_generation"
  | "invalid_attempt"
  | "invalid_filename"
  | "invalid_expiry"
  | "content_type_not_allowed"
  | "invalid_content_length"
  /** The fence would call a deletion final while an upload with this URL can still arrive. A configuration error. */
  | "deletion_horizon_too_short";

/** The message carries the code only, so it is safe to log. */
export class EdgeGrantRefusedError extends Error {
  constructor(readonly code: EdgeGrantRefusal) {
    super(`Media grant refused: ${code}`);
    this.name = "EdgeGrantRefusedError";
  }
}

export interface MediaUrlMinterOptions extends R2Location {
  orders: OrderAccessPort;
  /** Largest upload in bytes for each content type. A type that is not listed is refused. */
  maxUploadBytes: Readonly<Record<string, number>>;
  /** No upload URL is minted unless the fence outlasts it. */
  deletion: UploadDeletionGuard;
  now?: () => number;
}

export interface UploadGrant {
  method: "PUT";
  url: string;
  key: string;
  /** The uploader must send exactly these. It must also send a body of exactly `contentLength` bytes. */
  headers: { "content-type": string; "if-none-match": "*" };
  contentLength: number;
  expiresAtMs: number;
}

export interface MediaReadUrl {
  method: "GET";
  url: string;
  expiresAtMs: number;
}

/**
 * Mints short-lived R2 URLs inside Plane C. The URL is the whole credential: anyone who holds it can use it until it
 * expires, so never log one.
 *
 * Callers must first check that the requester owns the order. This class only knows whether the order is ACTIVE.
 */
export class MediaUrlMinter {
  private readonly host: string;
  private readonly bucket: string;
  private readonly fenceOutlastsUploads: boolean;

  /** `#`, not `private`: it holds the credentials and must stay out of `console.log` and `JSON.stringify`. */
  readonly #options: MediaUrlMinterOptions;

  constructor(options: MediaUrlMinterOptions) {
    this.#options = options;
    // NaN would pass every size comparison below.
    if (!Object.values(options.maxUploadBytes).every(isPositiveInt)) {
      throw new Error("maxUploadBytes must hold positive integers");
    }
    const { fenceHorizonMs, limits, transactionDelaySeconds } = options.deletion;
    if (!isPositiveInt(fenceHorizonMs)) throw new Error("fenceHorizonMs must be a positive integer");
    if (!isPositiveInt(transactionDelaySeconds)) throw new Error("transactionDelaySeconds must be a positive integer");
    this.fenceOutlastsUploads = fenceHorizonMs >= 1000 * (deletionHorizonSeconds(limits) + transactionDelaySeconds);
    this.host = r2Host(options.accountId);
    this.bucket = assertBucketName(options.bucket);
  }

  /** One PUT, to exactly `staging/<order>/<generation>/<attempt>`, with this type and this length, once. */
  async mintUpload(request: {
    orderId: string;
    generation: number;
    attempt: number;
    contentType: string;
    contentLength: number;
    expiresInSeconds?: number;
  }): Promise<UploadGrant> {
    if (!this.fenceOutlastsUploads) throw new EdgeGrantRefusedError("deletion_horizon_too_short");
    const { orderId, generation, attempt, contentType, contentLength } = request;
    assertOrderId(orderId);
    if (!isPositiveInt(generation)) throw new EdgeGrantRefusedError("invalid_generation");
    if (!isPositiveInt(attempt)) throw new EdgeGrantRefusedError("invalid_attempt");
    const limits = this.#options.maxUploadBytes;
    const limit = Object.hasOwn(limits, contentType) ? limits[contentType] : undefined;
    if (limit === undefined) throw new EdgeGrantRefusedError("content_type_not_allowed");
    if (!isPositiveInt(contentLength) || contentLength > limit) {
      throw new EdgeGrantRefusedError("invalid_content_length");
    }
    const expiresIn = expiry(request.expiresInSeconds, UPLOAD_GRANT_MAX_SECONDS);

    // Before the order is read: a deletion that starts after the read can then count from its own start.
    const timestampMs = this.now();
    if ((await this.activeGeneration(orderId)) !== generation) throw new EdgeGrantRefusedError("stale_generation");

    const key = stagingKeyFor(orderId, generation, attempt);
    const headers = { "content-type": contentType, "if-none-match": "*" } as const;
    return {
      method: "PUT",
      // R2 has no form uploads, so there is no size range to sign. The exact length is signed instead, and
      // `verifyStagedObject` checks what arrived.
      url: this.sign("PUT", key, { ...headers, "content-length": String(contentLength) }, timestampMs, expiresIn),
      key,
      headers,
      contentLength,
      expiresAtMs: expiresAt(timestampMs, expiresIn),
    };
  }

  /** One finished file of an ACTIVE order: `orders/<order>/<filename>`. Staging objects are never readable. */
  async mintRead(request: { orderId: string; filename: string; expiresInSeconds?: number }): Promise<MediaReadUrl> {
    const { orderId, filename } = request;
    assertOrderId(orderId);
    if (!isMediaFilename(filename)) throw new EdgeGrantRefusedError("invalid_filename");
    const expiresIn = expiry(request.expiresInSeconds, MAX_MEDIA_READ_SECONDS);
    const timestampMs = this.now();
    await this.activeGeneration(orderId);
    return {
      method: "GET",
      url: this.sign("GET", `${finalPrefixFor(orderId)}${filename}`, {}, timestampMs, expiresIn),
      expiresAtMs: expiresAt(timestampMs, expiresIn),
    };
  }

  private now(): number {
    return (this.#options.now ?? Date.now)();
  }

  private async activeGeneration(orderId: string): Promise<number> {
    const order = await this.#options.orders.getOrder(orderId);
    if (!order) throw new EdgeGrantRefusedError("order_not_found");
    if (order.deletionState !== "ACTIVE") throw new EdgeGrantRefusedError("order_not_active");
    return order.orderGeneration;
  }

  private sign(
    method: "GET" | "PUT",
    key: string,
    headers: Record<string, string>,
    timestampMs: number,
    expiresIn: number,
  ): string {
    return presignUrl(
      { method, path: `/${this.bucket}/${key}`, headers: { ...headers, host: this.host } },
      { credentials: this.#options.credentials, region: R2_REGION, timestampMs },
      expiresIn,
    );
  }
}

function assertOrderId(orderId: string): void {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(orderId)) throw new EdgeGrantRefusedError("invalid_order_id");
}

function isPositiveInt(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function expiry(requested: number | undefined, max: number): number {
  const seconds = requested ?? max;
  if (!isPositiveInt(seconds) || seconds > max) throw new EdgeGrantRefusedError("invalid_expiry");
  return seconds;
}

function expiresAt(timestampMs: number, expiresIn: number): number {
  return (Math.floor(timestampMs / 1000) + expiresIn) * 1000;
}
