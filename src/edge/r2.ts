import { amzDate, encodeS3Path, sha256Hex, signHeaders, type SigV4Credentials } from "./sigv4.js";

/** `If-None-Match: *` creates only. `If-Match: <etag>` replaces only the version that was read. */
export type EdgePutCondition = { ifNoneMatch: "*" } | { ifMatch: string };

export interface EdgePutOptions {
  contentType: string;
  cacheControl: string;
  condition: EdgePutCondition;
}

export type EdgePutResult = { ok: true; etag: string } | { ok: false; reason: "precondition_failed" };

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
}

export const R2_REGION = "auto";

export function r2Host(accountId: string): string {
  if (!/^[A-Za-z0-9]+$/.test(accountId)) throw new Error("CLOUDFLARE_ACCOUNT_ID is not a bare account id");
  // Clients send the host in lower case, and the signature covers it.
  return `${accountId.toLowerCase()}.r2.cloudflarestorage.com`;
}

export function assertBucketName(bucket: string): string {
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error("R2 bucket name is not valid");
  return bucket;
}

/** S3 API client for one R2 bucket: header-signed, path-style, no retries (the publisher owns those). */
export class R2ObjectStore implements EdgeObjectStore, ObjectInfoPort {
  private readonly host: string;
  private readonly bucket: string;

  /** `#`, not `private`: it holds the credentials and must stay out of `console.log` and `JSON.stringify`. */
  readonly #options: R2ObjectStoreOptions;

  constructor(options: R2ObjectStoreOptions) {
    this.#options = options;
    this.host = r2Host(options.accountId);
    this.bucket = assertBucketName(options.bucket);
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
    const etag = res.headers.get("etag");
    if (!etag) throw new EdgeStoreError("get", 200, "MissingETag", false);
    return { body: await readBody("get", res), etag };
  }

  async put(key: string, body: Uint8Array, options: EdgePutOptions): Promise<EdgePutResult> {
    const res = await this.request("PUT", key, body, {
      "content-type": options.contentType,
      "cache-control": options.cacheControl,
      ...("ifMatch" in options.condition
        ? { "if-match": options.condition.ifMatch }
        : { "if-none-match": options.condition.ifNoneMatch }),
    });
    if (res.status === 412) {
      await res.body?.cancel();
      return { ok: false, reason: "precondition_failed" };
    }
    if (res.status !== 200) throw await toStoreError("put", res);
    await res.body?.cancel();
    return { ok: true, etag: res.headers.get("etag") ?? "" };
  }

  /** Null for 404. A HEAD reply has no body, so a missing bucket looks the same as a missing object. */
  async head(key: string): Promise<StoredObjectInfo | null> {
    const res = await this.request("HEAD", key, new Uint8Array(), {});
    if (res.status === 404) return null;
    if (res.status !== 200) throw await toStoreError("head", res);
    const length = res.headers.get("content-length");
    const etag = res.headers.get("etag");
    const lastModifiedMs = Date.parse(res.headers.get("last-modified") ?? "");
    if (length === null || !/^\d+$/.test(length) || !etag || Number.isNaN(lastModifiedMs)) {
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
        headers: { ...headers, authorization },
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

async function readBody(operation: "get" | "put" | "head", res: Response): Promise<Uint8Array> {
  try {
    return new Uint8Array(await res.arrayBuffer());
  } catch {
    throw new EdgeStoreError(operation, res.status, "BodyReadFailed", true);
  }
}

async function errorCode(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  return /<Code>([A-Za-z0-9]{1,64})<\/Code>/.exec(text)?.[1] ?? "Unknown";
}

async function toStoreError(operation: "get" | "put" | "head", res: Response): Promise<EdgeStoreError> {
  // 409 is S3's "a conflicting conditional write is in progress". R2 has only shown 412, but it is safe to re-read.
  const transient = res.status === 429 || res.status === 409 || res.status >= 500;
  return new EdgeStoreError(operation, res.status, await errorCode(res), transient);
}
