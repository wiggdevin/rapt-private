import { finalPrefixFor, stagingKeyFor, type OrderDeletionState } from "../deletion/fence.js";
import { assertBucketName, R2_REGION, r2Host, type R2Location } from "./r2.js";
import { presignUrl } from "./sigv4.js";

/**
 * How long an upload URL may be used to START an upload. The upload may finish later, so a deletion waits longer than
 * this: see `deletionHorizonSeconds`.
 */
export const UPLOAD_GRANT_MAX_SECONDS = 120;
export const MAX_MEDIA_READ_SECONDS = 300;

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
  | "invalid_content_length";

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

  /** `#`, not `private`: it holds the credentials and must stay out of `console.log` and `JSON.stringify`. */
  readonly #options: MediaUrlMinterOptions;

  constructor(options: MediaUrlMinterOptions) {
    this.#options = options;
    // NaN would pass every size comparison below.
    if (!Object.values(options.maxUploadBytes).every(isPositiveInt)) {
      throw new Error("maxUploadBytes must hold positive integers");
    }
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
