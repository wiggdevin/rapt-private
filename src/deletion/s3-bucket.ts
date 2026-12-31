import { createHash } from "node:crypto";
import { assertBucketName } from "../edge/r2.js";
import { amzDate, encodeRfc3986, encodeS3Path, sha256Hex, signHeaders, type SigV4Credentials } from "../edge/sigv4.js";
import type { CopyObjectResult, MediaBucket, StoredMedia } from "./bucket.js";
import { childrenOf, escapeXml, parseXml, textOf, type XmlElement } from "./xml.js";

export interface S3MediaBucketOptions {
  /** `<account>.r2.cloudflarestorage.com`, or the S3 host of another provider. A bare lower-case name. */
  host: string;
  /** `auto` for R2. */
  region: string;
  bucket: string;
  credentials: SigV4Credentials;
  /** Put in front of every key and never shown to the caller, such as `drills/42/`. */
  keyPrefix?: string;
  /** Called exactly once for each request, so a wrapper can count them. */
  fetch?: typeof fetch;
  now?: () => number;
  /** For one request with its reply. A copy that takes longer may still be finished by storage. */
  timeoutMs?: number;
}

type Operation = "list" | "remove" | "abort" | "copy";
type Method = "GET" | "PUT" | "POST" | "DELETE";
type Query = ReadonlyArray<readonly [string, string]>;
interface Reply {
  status: number;
  /** Null when it is not UTF-8. */
  body: string | null;
}

/** One kind of listing: what asks for it, and the names that its reply uses. */
interface Listing {
  root: string;
  query: Query;
  /** The element that repeats the name of the bucket. */
  bucket: string;
  /** Which elements are entries, and what each of them stands for. */
  entries: Readonly<Record<string, StoredMedia["kind"]>>;
  /** The element of an entry that tells it from others with the same key. */
  id: "VersionId" | "UploadId" | null;
  /** For each part of a position: the parameter that sends it, its echo, and the element with the next one. */
  position: ReadonlyArray<readonly [parameter: string, echo: string, next: string]>;
  limit: string;
}
interface Page {
  media: StoredMedia[];
  /** Null on the last page. */
  next: Query | null;
}

const OBJECTS: Listing = {
  root: "ListBucketResult",
  query: [["list-type", "2"]],
  bucket: "Name",
  entries: { Contents: "object" },
  id: null,
  position: [["continuation-token", "ContinuationToken", "NextContinuationToken"]],
  limit: "MaxKeys",
};
const VERSIONS: Listing = {
  root: "ListVersionsResult",
  query: [["versions", ""]],
  bucket: "Name",
  entries: { Version: "version", DeleteMarker: "delete_marker" },
  id: "VersionId",
  position: [
    ["key-marker", "KeyMarker", "NextKeyMarker"],
    ["version-id-marker", "VersionIdMarker", "NextVersionIdMarker"],
  ],
  limit: "MaxKeys",
};
const UPLOADS: Listing = {
  root: "ListMultipartUploadsResult",
  query: [["uploads", ""]],
  bucket: "Bucket",
  entries: { Upload: "multipart_upload" },
  id: "UploadId",
  position: [
    ["key-marker", "KeyMarker", "NextKeyMarker"],
    ["upload-id-marker", "UploadIdMarker", "NextUploadIdMarker"],
  ],
  limit: "MaxUploads",
};
/** What an entry must not contain: another entry, or an error, that nobody would see there. */
const NEVER_INSIDE_AN_ENTRY: ReadonlySet<string> = new Set([
  "Error",
  ...[OBJECTS, VERSIONS, UPLOADS].flatMap(({ entries }) => Object.keys(entries)),
]);

/** The most keys that one DeleteObjects request may name. */
const MAX_BATCH = 1_000;

/** What a reply may add to an error message. Anything else could be a key, and a key names an order. */
const PROVIDER_CODES: ReadonlySet<string> = new Set([
  "AccessDenied",
  "BadDigest",
  "ExpiredRequest",
  "InternalError",
  "InvalidAccessKeyId",
  "InvalidArgument",
  "InvalidDigest",
  "InvalidRequest",
  "MalformedXML",
  "MethodNotAllowed",
  "NoSuchBucket",
  "NoSuchKey",
  "NoSuchUpload",
  "NotImplemented",
  "PreconditionFailed",
  "RequestTimeTooSkewed",
  "ServiceUnavailable",
  "SignatureDoesNotMatch",
  "SlowDown",
  "TooManyRequests",
  "Unauthorized",
]);

/** Names no key. After an error of `copy`, the copy may have been made all the same, or may still be made. */
export class BucketError extends Error {
  constructor(
    readonly operation: Operation,
    readonly status: number | null,
    /** One of ours, or a provider's code from `PROVIDER_CODES`. */
    readonly code: string,
  ) {
    super(`Bucket ${operation} failed: ${status ?? "no response"} ${code}`);
    this.name = "BucketError";
  }
}

/**
 * One bucket behind the S3 API: header-signed, path-style, no retries, because a repeat of the deletion step is one.
 *
 * What is listed depends on the host, and is never found out by asking. R2 keeps no versions and has no request that
 * lists them. Every other host is asked for versions and delete markers: a bucket there that keeps none lists its
 * objects as versions with the id `null`. If such a host refuses that request, the listing fails.
 */
export class S3MediaBucket implements MediaBucket {
  private readonly keepsVersions: boolean;
  private readonly keyPrefix: string;
  /** `#`, not `private`: it holds the credentials and must stay out of `console.log` and `JSON.stringify`. */
  readonly #options: S3MediaBucketOptions;

  /** Copies the options, so a caller that goes on using its object cannot point this bucket at another one. */
  constructor(options: S3MediaBucketOptions) {
    const own = Object.freeze({ ...options, credentials: Object.freeze({ ...options.credentials }) });
    assertBucketName(own.bucket);
    this.keyPrefix = own.keyPrefix ?? "";
    if (!/^(?:[A-Za-z0-9_-]+\/)*$/.test(this.keyPrefix)) throw new Error("The key prefix is not a list of folders");
    this.keepsVersions = !own.host.endsWith(".r2.cloudflarestorage.com");
    this.#options = own;
  }

  async *listMedia(prefix: string): AsyncIterable<StoredMedia> {
    yield* this.list(this.keepsVersions ? VERSIONS : OBJECTS, prefix);
    yield* this.list(UPLOADS, prefix);
  }

  async removeMedia(media: readonly StoredMedia[]): Promise<void> {
    let failure: unknown;
    const stored = media.filter(({ kind }) => kind !== "multipart_upload");
    for (let start = 0; start < stored.length; start += MAX_BATCH) {
      await this.removeBatch(stored.slice(start, start + MAX_BATCH)).catch((error: unknown) => (failure ??= error));
    }
    for (const item of media) {
      if (item.kind !== "multipart_upload") continue;
      await this.abortUpload(item.key, item.id).catch((error: unknown) => (failure ??= error));
    }
    if (failure !== undefined) throw failure;
  }

  async copyObject(
    sourceKey: string,
    targetKey: string,
    { sourceEtag }: { sourceEtag: string },
  ): Promise<CopyObjectResult> {
    const reply = await this.request("copy", "PUT", targetKey, [], {
      "x-amz-copy-source": encodeS3Path(this.pathOf(sourceKey)),
      "x-amz-copy-source-if-match": sourceEtag,
    });
    if (reply.status === 412) return { copied: false, reason: "source_changed" };
    if (reply.status === 404 && codeOf(reply) === "NoSuchKey") return { copied: false, reason: "source_missing" };
    // S3 may send 200 first and the error later, in the body.
    this.read("copy", reply, "CopyObjectResult", (result) => textOf(result, "ETag"));
    return { copied: true };
  }

  /** Every entry of every page, or an error. A page is checked as a whole before anything on it is passed on. */
  private async *list(listing: Listing, prefix: string): AsyncIterable<StoredMedia> {
    const seen = new Set<string>();
    let start: Query | null = [];
    while (start) {
      const position: Query = start;
      const query: Query = [...listing.query, ["prefix", this.keyPrefix + prefix], ...position];
      const reply = await this.request("list", "GET", null, query);
      const page = this.read("list", reply, listing.root, (root) => this.pageOf(listing, root, prefix, position));
      yield* page.media;
      start = page.next;
      const next = JSON.stringify(start);
      if (seen.has(next)) throw new BucketError("list", 200, "RepeatedPage");
      seen.add(next);
    }
  }

  /**
   * Refuses a page that has anything the S3 API does not describe, or that contradicts the request or itself. It may
   * leave out what only repeats the request, because not every provider sends all of that.
   */
  private pageOf(listing: Listing, root: XmlElement, prefix: string, start: Query): Page {
    const entries = root.children.filter(({ name }) => Object.hasOwn(listing.entries, name));
    const isTruncated = textOf(root, "IsTruncated");
    const allowed = new Map<string, (text: string) => boolean>([
      ["IsTruncated", (text) => text === "true" || text === "false"],
      [listing.bucket, (text) => text === this.#options.bucket],
      ["Prefix", (text) => text === this.keyPrefix + prefix],
      [listing.limit, (text) => /^\d+$/.test(text)],
      // Never sent, so they can only be empty.
      ["Delimiter", (text) => text === ""],
      ["StartAfter", (text) => text === "" && listing === OBJECTS],
      ["KeyCount", (text) => text === String(entries.length) && listing === OBJECTS],
    ]);
    for (const [parameter, echo, next] of listing.position) {
      const sent = start.find(([name]) => name === parameter)?.[1] ?? "";
      allowed.set(echo, (text) => text === sent);
      allowed.set(next, () => true);
    }
    const found = new Map<string, string>();
    for (const { name, text, children } of root.children) {
      if (Object.hasOwn(listing.entries, name)) continue;
      if (children.length > 0 || found.has(name) || !allowed.get(name)?.(text)) throw new Error(`Unexpected ${name}`);
      found.set(name, text);
    }
    if (root.text.trim() !== "") throw new Error("Unexpected text");

    const media = entries.map((entry) => this.mediaOf(listing, entry, prefix));
    if (isTruncated === "true") {
      return { media, next: listing.position.map(([parameter, , next]) => [parameter, textOf(root, next)]) };
    }
    const next = listing.position.map((names) => found.get(names[2]) ?? "");
    // S3 names the last upload here, even when nothing follows it.
    const last = listing === UPLOADS ? entries.at(-1) : undefined;
    const isLast = last && next[0] === textOf(last, "Key") && next[1] === textOf(last, "UploadId");
    if (!isLast && next.some((text) => text !== "")) throw new Error("The last page names a next one");
    return { media, next: null };
  }

  /** An entry may have fields that we do not know: providers add their own. */
  private mediaOf(listing: Listing, entry: XmlElement, prefix: string): StoredMedia {
    for (const { name, children } of entry.children) {
      const hidesOne = children.some((child) => child.name === "Key" || child.children.length > 0);
      if (hidesOne || NEVER_INSIDE_AN_ENTRY.has(name)) throw new Error(`Unexpected ${name}`);
    }
    if (entry.text.trim() !== "") throw new Error("Unexpected text");
    const key = this.keyOf(entry, prefix);
    const kind = listing.entries[entry.name]!;
    return kind === "object" ? { kind, key } : { kind, key, id: textOf(entry, listing.id!) };
  }

  private async removeBatch(batch: readonly StoredMedia[]): Promise<void> {
    const objects = batch.map((item) => {
      const version = item.kind === "object" ? "" : `<VersionId>${escapeXml(item.id)}</VersionId>`;
      return `<Object><Key>${escapeXml(this.keyPrefix + item.key)}</Key>${version}</Object>`;
    });
    // Quiet: the reply names only what could not be removed.
    const content = `<Quiet>true</Quiet>${objects.join("")}`;
    const body = `<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${content}</Delete>`;
    const headers = {
      "content-md5": createHash("md5").update(body).digest("base64"),
      "content-type": "application/xml",
    };
    const reply = await this.request("remove", "POST", null, [["delete", ""]], headers, body);
    const [failed] = this.read("remove", reply, "DeleteResult", (result) => {
      const isKnown = result.children.every(({ name }) => name === "Error" || name === "Deleted");
      if (!isKnown || result.text.trim() !== "") throw new Error("Unexpected reply");
      return childrenOf(result, "Error");
    });
    if (failed) throw new BucketError("remove", 200, knownCode(childrenOf(failed, "Code")[0]?.text));
  }

  /** A part that is still being uploaded can outlive this. The next listing shows it, and the horizon outlasts it. */
  private async abortUpload(key: string, uploadId: string): Promise<void> {
    const reply = await this.request("abort", "DELETE", key, [["uploadId", uploadId]]);
    if (reply.status === 204 || (reply.status === 200 && reply.body === "")) return;
    // A 200 can still carry an error. Whatever else it says, it does not say that the upload is gone.
    if (reply.status === 200) this.read("abort", reply, "Error", () => null);
    const code = codeOf(reply);
    if (reply.status !== 404 || code !== "NoSuchUpload") throw new BucketError("abort", reply.status, code);
  }

  /** What is listed is removed, so a key that was not asked for must never get through. */
  private keyOf(entry: XmlElement, prefix: string): string {
    const key = textOf(entry, "Key");
    if (!key.startsWith(this.keyPrefix + prefix)) throw new BucketError("list", 200, "KeyOutsidePrefix");
    return key.slice(this.keyPrefix.length);
  }

  private read<T>(operation: Operation, reply: Reply, root: string, pick: (element: XmlElement) => T): T {
    if (reply.status !== 200) throw new BucketError(operation, reply.status, codeOf(reply));
    try {
      const element = parseXml(reply.body ?? "");
      if (element.name === "Error") throw new BucketError(operation, 200, codeOf(reply));
      if (element.name !== root) throw new Error("Unexpected reply");
      return pick(element);
    } catch (error) {
      throw error instanceof BucketError ? error : new BucketError(operation, 200, "UnusableReply");
    }
  }

  private pathOf(key: string | null): string {
    return `/${this.#options.bucket}${key === null ? "" : `/${this.keyPrefix}${key}`}`;
  }

  private async request(
    operation: Operation,
    method: Method,
    key: string | null,
    query: Query,
    extraHeaders: Record<string, string> = {},
    body = "",
  ): Promise<Reply> {
    const { host, region, credentials, now = Date.now, timeoutMs = 60_000 } = this.#options;
    const timestampMs = now();
    const path = this.pathOf(key);
    const payloadHash = sha256Hex(body);
    const headers = { ...extraHeaders, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate(timestampMs) };
    const authorization = signHeaders(
      { method, path, query, headers: { ...headers, host }, payloadHash },
      { credentials, region, timestampMs },
    );
    const search = query.map(([name, value]) => `${encodeRfc3986(name)}=${encodeRfc3986(value)}`).join("&");
    const url = `https://${host}${encodeS3Path(path)}${search && `?${search}`}`;
    let status: number;
    let bytes: ArrayBuffer;
    try {
      const response = await (this.#options.fetch ?? fetch)(url, {
        method,
        headers: { ...headers, authorization },
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        ...(body === "" ? {} : { body }),
      });
      status = response.status;
      bytes = await response.arrayBuffer();
    } catch {
      // The error of `fetch` can name the URL, and with it the order.
      throw new BucketError(operation, null, "NetworkError");
    }
    return { status, body: decodeUtf8(bytes) };
  }
}

/** Strict: with a replacement character, a key would name another object. */
function decodeUtf8(bytes: ArrayBuffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function codeOf({ body }: Reply): string {
  return knownCode(/<Code>([A-Za-z0-9]{1,64})<\/Code>/.exec(body ?? "")?.[1]);
}

function knownCode(code: string | undefined): string {
  return code !== undefined && PROVIDER_CODES.has(code) ? code : "Unknown";
}
