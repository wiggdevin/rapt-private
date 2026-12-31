import { amzDate, encodeS3Path, sha256Hex, signHeaders, type SigV4Credentials } from "./sigv4.js";

/**
 * `If-None-Match: *` creates only. `If-Match: <etag>` replaces only the version that was read, so it takes one strong
 * ETag in quotes. Never both.
 */
export type EdgePutCondition = { ifNoneMatch: "*"; ifMatch?: never } | { ifMatch: string; ifNoneMatch?: never };

export interface EdgePutOptions {
  contentType: string;
  cacheControl: string;
  condition: EdgePutCondition;
}

/** `etag` is null when the object was written but the reply named no usable ETag: read the object to get it. */
export type EdgePutResult = { ok: true; etag: string | null } | { ok: false; reason: "precondition_failed" };

/** The only storage operations the publisher needs. Every write is conditional on purpose. */
export interface EdgeObjectStore {
  get(key: string): Promise<{ body: Uint8Array; etag: string } | null>;
  put(key: string, body: Uint8Array, options: EdgePutOptions): Promise<EdgePutResult>;
}

export interface StoredObjectInfo {
  size: number;
  contentType: string;
  etag: string;
  lastModifiedMs: number;
}

/** What the store says about one object, without its bytes. */
export interface ObjectInfoPort {
  head(key: string): Promise<StoredObjectInfo | null>;
}

/**
 * `transient` means "try again from a fresh read". For a PUT it also covers "the outcome is unknown":
 * the write may still have landed, so callers must re-read before deciding anything.
 */
export class EdgeStoreError extends Error {
  constructor(
    readonly operation: "get" | "put" | "head",
    readonly status: number | null,
    /** One of ours, or a provider's code from `PROVIDER_CODES`. Never other text from a reply. */
    readonly code: string,
    readonly transient: boolean,
  ) {
    super(`R2 ${operation} failed: ${status ?? "no response"} ${code}`);
    this.name = "EdgeStoreError";
  }
}

export interface R2Location {
  accountId: string;
  bucket: string;
  credentials: SigV4Credentials;
}

export interface R2ObjectStoreOptions extends R2Location {
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /** Whole bytes. A larger object is not read. Default 32 MiB: eight times the largest shard that a player accepts. */
  maxObjectBytes?: number;
}

export const R2_REGION = "auto";
const MAX_OBJECT_BYTES = 32 * 1024 * 1024;
/** A longer error reply counts as one without a code. */
const MAX_ERROR_BYTES = 16 * 1024;

/**
 * What a reply may add to our error messages. Anything else could be a piece of the request, such as its signature.
 * From https://developers.cloudflare.com/r2/api/error-codes/ and, after the gap, S3's own list.
 */
const PROVIDER_CODES: ReadonlySet<string> = new Set([
  "AccessDenied",
  "BadDigest",
  "ClientDisconnect",
  "EntityTooLarge",
  "ExpiredRequest",
  "IncompleteBody",
  "InternalError",
  "InvalidBucketName",
  "InvalidObjectName",
  "MissingContentLength",
  "NoSuchBucket",
  "NoSuchKey",
  "NotEntitled",
  "ObjectLockedByBucketPolicy",
  "PreconditionFailed",
  "ServiceUnavailable",
  "SignatureDoesNotMatch",
  "TooManyRequests",
  "Unauthorized",

  "InvalidAccessKeyId",
  "InvalidArgument",
  "InvalidRequest",
  "MethodNotAllowed",
  "NotImplemented",
  "RequestTimeTooSkewed",
  "SlowDown",
]);

/** The host is always `https`, in lower case, without a port or path. An id that would change that is refused. */
export function r2Host(accountId: string): string {
  if (!/^[a-z0-9]{1,63}$/.test(accountId)) throw new Error("CLOUDFLARE_ACCOUNT_ID is not a bare lower-case account id");
  return `${accountId}.r2.cloudflarestorage.com`;
}

export function assertBucketName(bucket: string): string {
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error("R2 bucket name is not valid");
  return bucket;
}

/** S3 API client for one R2 bucket: header-signed, path-style, no retries (the publisher owns those). */
export class R2ObjectStore implements EdgeObjectStore, ObjectInfoPort {
  private readonly host: string;
  private readonly bucket: string;
  private readonly maxObjectBytes: number;

  /** `#`, not `private`: it holds the credentials and must stay out of `console.log` and `JSON.stringify`. */
  readonly #options: R2ObjectStoreOptions;

  constructor(options: R2ObjectStoreOptions) {
    this.#options = options;
    this.host = r2Host(options.accountId);
    this.bucket = assertBucketName(options.bucket);
    this.maxObjectBytes = options.maxObjectBytes ?? MAX_OBJECT_BYTES;
    // No length is above NaN or Infinity, so they would switch the limit off.
    if (!Number.isSafeInteger(this.maxObjectBytes) || this.maxObjectBytes < 0) {
      throw new Error("maxObjectBytes must be a whole number of bytes, zero or more");
    }
  }

  async get(key: string): Promise<{ body: Uint8Array; etag: string } | null> {
    const res = await this.request("GET", key, new Uint8Array(), {});
    if (res.status === 404) {
      const code = await errorCode(res);
      // A missing bucket is a configuration fault, not "no pointer yet".
      if (code === "NoSuchKey") return null;
      throw new EdgeStoreError("get", 404, code, false);
    }
    if (res.status !== 200) throw await toStoreError("get", res);
    const etag = strongEtag(res);
    if (etag === null) {
      drop(res);
      throw new EdgeStoreError("get", 200, "NoUsableETag", false);
    }
    const body = await readAtMost(res, this.maxObjectBytes).catch(() => {
      throw new EdgeStoreError("get", 200, "BodyReadFailed", true);
    });
    if (!body) throw new EdgeStoreError("get", 200, "BodyTooLarge", false);
    return { body, etag };
  }

  async put(key: string, body: Uint8Array, options: EdgePutOptions): Promise<EdgePutResult> {
    const res = await this.request("PUT", key, body, {
      "content-type": options.contentType,
      "cache-control": options.cacheControl,
      ...conditionHeader(options.condition),
    });
    if (res.status === 412) {
      drop(res);
      return { ok: false, reason: "precondition_failed" };
    }
    if (res.status !== 200) throw await toStoreError("put", res);
    drop(res);
    return { ok: true, etag: strongEtag(res) };
  }

  /** Null for 404. A HEAD reply has no body, so a missing bucket looks the same as a missing object. */
  async head(key: string): Promise<StoredObjectInfo | null> {
    const res = await this.request("HEAD", key, new Uint8Array(), {});
    if (res.status === 404) return null;
    if (res.status !== 200) throw await toStoreError("head", res);
    const length = res.headers.get("content-length");
    const etag = strongEtag(res);
    const lastModifiedMs = Date.parse(res.headers.get("last-modified") ?? "");
    if (length === null || !/^\d+$/.test(length) || etag === null || Number.isNaN(lastModifiedMs)) {
      throw new EdgeStoreError("head", 200, "IncompleteReply", false);
    }
    return { size: Number(length), contentType: res.headers.get("content-type") ?? "", etag, lastModifiedMs };
  }

  private async request(
    method: "GET" | "PUT" | "HEAD",
    key: string,
    body: Uint8Array,
    extraHeaders: Record<string, string>,
  ): Promise<Response> {
    const timestampMs = (this.#options.now ?? Date.now)();
    const path = `/${this.bucket}/${key}`;
    const payloadHash = sha256Hex(body);
    const headers: Record<string, string> = {
      ...extraHeaders,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate(timestampMs),
    };
    const authorization = signHeaders(
      { method, path, headers: { ...headers, host: this.host }, payloadHash },
      { credentials: this.#options.credentials, region: R2_REGION, timestampMs },
    );
    try {
      return await (this.#options.fetch ?? fetch)(`https://${this.host}${encodeS3Path(path)}`, {
        method,
        // Compression can weaken the ETag and hide the stored length. Proxies can rewrite
        // Accept-Encoding, so leave it unsigned and still require strong validators on reads.
        headers: { ...headers, authorization, "accept-encoding": "identity" },
        redirect: "error",
        signal: AbortSignal.timeout(this.#options.timeoutMs ?? 10_000),
        ...(method === "PUT" ? { body: body as Uint8Array<ArrayBuffer> } : {}),
      });
    } catch {
      throw new EdgeStoreError(OPERATION[method], null, "NetworkError", true);
    }
  }
}

const OPERATION = { GET: "get", PUT: "put", HEAD: "head" } as const;

/** One strong ETag in quotes. Weak ones, lists and `*` do not name one version. */
const STRONG_ETAG = /^"[\x21\x23-\x7e]+"$/;

function strongEtag(res: Response): string | null {
  const etag = res.headers.get("etag");
  return etag !== null && STRONG_ETAG.test(etag) ? etag : null;
}

/** The type allows only one of the two. This also holds for callers that the compiler does not see. */
function conditionHeader({ ifMatch, ifNoneMatch }: EdgePutCondition): Record<string, string> {
  if (ifMatch === undefined && ifNoneMatch === "*") return { "if-none-match": "*" };
  if (ifNoneMatch === undefined && typeof ifMatch === "string" && STRONG_ETAG.test(ifMatch)) {
    return { "if-match": ifMatch };
  }
  throw new Error('A write needs either ifNoneMatch "*" or ifMatch with one strong quoted ETag');
}

/** Lets go of a body that nobody reads. The status is known by now, so neither an error nor a delay here matters. */
function drop(res: Response): void {
  res.body?.cancel().catch(() => {});
}

/** Null when there is more. It stops reading there. Throws if the body breaks off. */
async function readAtMost(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.length;
  }
  return all;
}

async function errorCode(res: Response): Promise<string> {
  const body = await readAtMost(res, MAX_ERROR_BYTES).catch(() => null);
  const code = /<Code>([A-Za-z0-9]{1,64})<\/Code>/.exec(new TextDecoder().decode(body ?? undefined))?.[1] ?? "";
  return PROVIDER_CODES.has(code) ? code : "Unknown";
}

async function toStoreError(operation: "get" | "put" | "head", res: Response): Promise<EdgeStoreError> {
  // 409 is S3's "a conflicting conditional write is in progress". R2 has only shown 412, but it is safe to re-read.
  const transient = res.status === 429 || res.status === 409 || res.status >= 500;
  return new EdgeStoreError(operation, res.status, await errorCode(res), transient);
}
