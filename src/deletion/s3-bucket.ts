import { createHash } from "node:crypto";
import { assertBucketName, R2_REGION, r2Host, R2ObjectStore, type R2Location } from "../edge/r2.js";
import { amzDate, encodeRfc3986, encodeS3Path, sha256Hex, signHeaders, type SigV4Credentials } from "../edge/sigv4.js";
import type { CopyObjectResult, MediaBucket, StoredMedia } from "./bucket.js";
import type { KnownBucket } from "./bucket-identity.js";
import { isExactEtag } from "./keys.js";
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
const METHODS = { list: "GET", remove: "POST", abort: "DELETE", copy: "PUT" };
type Query = ReadonlyArray<readonly [string, string]>;
type Reply = { status: number; body: string | null };
type Page = { media: StoredMedia[]; next: Query | null };
type Prepare = () => { headers: Record<string, string>; body?: string };

interface Listing {
  root: string;
  query: Query;
  bucket: string;
  entries: Readonly<Record<string, StoredMedia["kind"]>>;
  id: "VersionId" | "UploadId" | null;
  /** For each part of a position: the parameter that sends it, its echo, and the element with the next one. */
  position: ReadonlyArray<readonly [parameter: string, echo: string, next: string]>;
  limit: string;
}

const OBJECTS: Listing = {
  root: "ListBucketResult", query: [["list-type", "2"]], bucket: "Name", limit: "MaxKeys",
  entries: { Contents: "object" }, id: null,
  position: [["continuation-token", "ContinuationToken", "NextContinuationToken"]],
};
const VERSIONS: Listing = {
  root: "ListVersionsResult", query: [["versions", ""]], bucket: "Name", limit: "MaxKeys",
  entries: { Version: "version", DeleteMarker: "delete_marker" }, id: "VersionId",
  position: [
    ["key-marker", "KeyMarker", "NextKeyMarker"],
    ["version-id-marker", "VersionIdMarker", "NextVersionIdMarker"],
  ],
};
const UPLOADS: Listing = {
  root: "ListMultipartUploadsResult", query: [["uploads", ""]], bucket: "Bucket", limit: "MaxUploads",
  entries: { Upload: "multipart_upload" }, id: "UploadId",
  position: [
    ["key-marker", "KeyMarker", "NextKeyMarker"],
    ["upload-id-marker", "UploadIdMarker", "NextUploadIdMarker"],
  ],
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
  "AccessDenied", "BadDigest", "ExpiredRequest", "InternalError", "InvalidAccessKeyId", "InvalidArgument",
  "InvalidDigest", "InvalidRequest", "MalformedXML", "MethodNotAllowed", "NoSuchBucket", "NoSuchKey",
  "NoSuchUpload", "NotImplemented", "PreconditionFailed", "RequestTimeTooSkewed", "ServiceUnavailable",
  "SignatureDoesNotMatch", "SlowDown", "TooManyRequests", "Unauthorized",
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

// These HTTP/1.1 runtimes reject incomplete chunked replies even when the XML is complete.
function supportsStorage(version: unknown) {
  if (typeof version !== "string") return false;
  const match = /^(22|24)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  return match && match.slice(1).every(n => Number.isSafeInteger(Number(n))) &&
    Number(match[2]) >= (match[1] === "22" ? 23 : 17);
}

/** Throws if the account or the name cannot be one. */
export const r2MediaBucket = ({ accountId, bucket, credentials }: R2Location): MediaBucket =>
  new S3MediaBucket({ host: r2Host(accountId), region: R2_REGION, bucket, credentials });

/** One bucket for everything that lists, removes and writes. */
export const knownR2Bucket = (location: R2Location): KnownBucket => ({
  media: r2MediaBucket(location), files: new R2ObjectStore(location), sha256: bucketSha256Of(location),
});

/** What the database keeps of the address of its bucket. */
export const bucketSha256Of = ({ accountId, bucket }: Pick<R2Location, "accountId" | "bucket">): string =>
  createHash("sha256").update(`https://${r2Host(accountId)}/${assertBucketName(bucket)}/`).digest("hex");

export class S3MediaBucket implements MediaBucket {
  readonly #keepsVersions: boolean;
  readonly #keyPrefix: string;
  /** `#`, not `private`: it holds the credentials and must stay out of `console.log` and `JSON.stringify`. */
  readonly #options: S3MediaBucketOptions;

  constructor(options: S3MediaBucketOptions) {
    if (!supportsStorage(globalThis.process?.versions?.node)) throw new Error("Unsupported Node.js version for storage");
    const own = Object.freeze({ ...options, credentials: Object.freeze({ ...options.credentials }) });
    const { host, region, timeoutMs = 60_000 } = own;
    const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
    const url = typeof host === "string" ? "https://" + host + "/" : "";
    if (typeof host !== "string" || host.length > 253 || !host.split(".").every(part => label.test(part)) ||
        !URL.canParse(url) || new URL(url).host !== host || typeof region !== "string" || !/^\S+$/.test(region) ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw new Error("Invalid bucket settings");
    assertBucketName(own.bucket);
    this.#keyPrefix = own.keyPrefix ?? "";
    if (!/^(?:[A-Za-z0-9_-]+\/)*$/.test(this.#keyPrefix)) throw new Error("The key prefix is not a list of folders");
    this.#keepsVersions = !own.host.endsWith(".r2.cloudflarestorage.com");
    this.#options = own;
  }

  async *listMedia(prefix: string): AsyncIterable<StoredMedia> {
    // An upload completed during this pass is visible in the subsequent object or version listing.
    // The deletion horizon rules out new uploads starting during the final sweep.
    yield* this.list(UPLOADS, prefix);
    yield* this.list(this.#keepsVersions ? VERSIONS : OBJECTS, prefix);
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

  async copyObject(sourceKey: string, targetKey: string, { sourceEtag }: { sourceEtag: string }): Promise<CopyObjectResult> {
    if (!isExactEtag(sourceEtag)) throw new BucketError("copy", null, "InvalidEtag");
    const reply = await this.request("copy", targetKey, [], () => ({
      headers: {
        "x-amz-copy-source": encodeS3Path(this.pathOf(sourceKey)),
        "x-amz-copy-source-if-match": sourceEtag,
      },
    }));
    if (reply.status === 412 && codeOf(reply) === "PreconditionFailed") return { copied: false, reason: "source_changed" };
    if (reply.status === 404 && codeOf(reply) === "NoSuchKey") return { copied: false, reason: "source_missing" };
    // S3 may send 200 first and the error later, in the body.
    this.read("copy", reply, "CopyObjectResult", (result) => {
      if (result.text.trim() || result.children.some(c => c.name === "Error" || c.children.length) ||
          !isExactEtag(textOf(result, "ETag"))) throw new Error("Invalid copy result");
    });
    return { copied: true };
  }

  /** Every entry of every page, or an error. A page is checked as a whole before anything on it is passed on. */
  private async *list(listing: Listing, prefix: string): AsyncIterable<StoredMedia> {
    const seen = new Set<string>();
    let start: Query | null = [];
    while (start) {
      if (seen.size >= 10_000) throw new BucketError("list", 200, "TooManyPages");
      const position: Query = start;
      const query: Query = [...listing.query, ["prefix", this.#keyPrefix + prefix], ...position];
      const reply = await this.request("list", null, query);
      const page = this.read("list", reply, listing.root, (root) => this.pageOf(listing, root, prefix, position));
      start = page.next;
      const next = sha256Hex(JSON.stringify(start));
      if (seen.has(next)) throw new BucketError("list", 200, "RepeatedPage");
      seen.add(next);
      yield* page.media;
    }
  }

  // Check echoed fields and page structure. The provider determines which items a marker covers.
  private pageOf(listing: Listing, root: XmlElement, prefix: string, start: Query): Page {
    const entries = root.children.filter(({ name }) => Object.hasOwn(listing.entries, name));
    const isTruncated = textOf(root, "IsTruncated");
    const allowed = new Map<string, (text: string) => boolean>([
      ["IsTruncated", (text) => text === "true" || text === "false"],
      [listing.bucket, (text) => text === this.#options.bucket],
      ["Prefix", (text) => text === this.#keyPrefix + prefix],
      [listing.limit, (text) => /^\d+$/.test(text) && Number(text) >= Math.max(entries.length, 1)],
      // Never sent, so they can only be empty.
      ["Delimiter", (text) => text === ""],
      ["StartAfter", (text) => text === "" && listing === OBJECTS],
      ["KeyCount", (text) => text === String(entries.length) && listing === OBJECTS],
    ]);
    for (const [parameter, echo, next] of listing.position) {
      const sent = start.find(([name]) => name === parameter)?.[1] ?? "";
      allowed.set(echo, (text) => text === sent);
      allowed.set(next, text => next !== "NextKeyMarker" || !text || text.startsWith(this.#keyPrefix + prefix));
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
      const hidesOne = children.some((child) => child.name === "Key" || NEVER_INSIDE_AN_ENTRY.has(child.name) || child.children.length > 0);
      if (hidesOne || NEVER_INSIDE_AN_ENTRY.has(name)) throw new Error(`Unexpected ${name}`);
    }
    if (entry.text.trim() !== "") throw new Error("Unexpected text");
    const fullKey = textOf(entry, "Key");
    if (!fullKey.startsWith(this.#keyPrefix + prefix)) throw new BucketError("list", 200, "KeyOutsidePrefix");
    const key = fullKey.slice(this.#keyPrefix.length);
    const kind = listing.entries[entry.name]!;
    return kind === "object" ? { kind, key } : { kind, key, id: textOf(entry, listing.id!) };
  }

  private async removeBatch(batch: readonly StoredMedia[]): Promise<void> {
    const pending = new Map<string, StoredMedia["kind"]>();
    const reply = await this.request("remove", null, [["delete", ""]], () => {
      const objects = batch.map(item => {
        const key = this.#keyPrefix + item.key;
        const id = item.kind === "object" ? null : item.id;
        pending.set(JSON.stringify([key, id]), item.kind);
        const version = id === null ? "" : `<VersionId>${escapeXml(id)}</VersionId>`;
        return `<Object><Key>${escapeXml(key)}</Key>${version}</Object>`;
      });
      const body = `<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Quiet>true</Quiet>${objects.join("")}</Delete>`;
      const digest = createHash("md5").update(body).digest("base64");
      return { body, headers: { "content-md5": digest, "content-type": "application/xml" } };
    });
    const [failed] = this.read("remove", reply, "DeleteResult", (result) => {
      if (result.text.trim()) throw new Error();
      for (const entry of result.children) {
        if (entry.name === "Error") continue;
        if (entry.name !== "Deleted" || entry.text.trim()) throw new Error();
        const fields = new Map<string, string>();
        for (const { name, children, text } of entry.children) {
          if (!["Key", "VersionId", "DeleteMarker", "DeleteMarkerVersionId"].includes(name) ||
              fields.has(name) || children.length || !text) throw new Error();
          fields.set(name, text);
        }
        const version = fields.get("VersionId") ?? null;
        const pair = JSON.stringify([textOf(entry, "Key"), version]);
        const kind = pending.get(pair);
        if (!kind || (fields.get("DeleteMarkerVersionId") ?? version) !== version) throw new Error();
        if (fields.has("DeleteMarker") && fields.get("DeleteMarker") !== String(kind === "delete_marker")) throw new Error();
        pending.delete(pair);
      }
      return childrenOf(result, "Error");
    });
    if (failed) throw new BucketError("remove", 200, errorCode(failed));
  }

  /** A part that is still being uploaded can outlive this. The next listing shows it, and the horizon outlasts it. */
  private async abortUpload(key: string, uploadId: string): Promise<void> {
    const reply = await this.request("abort", key, [["uploadId", uploadId]]);
    if (reply.status === 204 || (reply.status === 200 && reply.body === "")) return;
    // A 200 can still carry an error. Whatever else it says, it does not say that the upload is gone.
    if (reply.status === 200) this.read("abort", reply, "Error", () => null);
    const code = codeOf(reply);
    if (reply.status !== 404 || code !== "NoSuchUpload") throw new BucketError("abort", reply.status, code);
  }

  private read<T>(operation: Operation, reply: Reply, root: string, pick: (element: XmlElement) => T): T {
    if (reply.status !== 200) throw new BucketError(operation, reply.status, codeOf(reply));
    try {
      const element = parseXml(reply.body ?? "");
      if (element.name === "Error") throw new BucketError(operation, 200, errorCode(element));
      if (element.name !== root) throw new Error("Unexpected reply");
      return pick(element);
    } catch (error) {
      throw error instanceof BucketError ? error : new BucketError(operation, 200, "UnusableReply");
    }
  }

  private pathOf(key: string | null): string {
    return `/${this.#options.bucket}${key === null ? "" : `/${this.#keyPrefix}${key}`}`;
  }

  private async request(operation: Operation, key: string | null, query: Query, prepare?: Prepare): Promise<Reply> {
    let code = "InvalidRequest";
    try {
      const method = METHODS[operation];
      const { headers: extraHeaders, body = "" } = prepare?.() ?? { headers: {} };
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
      code = "NetworkError";
      const signal = AbortSignal.timeout(timeoutMs);
      const response = await (this.#options.fetch ?? fetch)(url, {
        method, signal, redirect: "error",
        headers: { ...headers, authorization, "accept-encoding": "identity" },
        ...(body === "" ? {} : { body }),
      });
      const bytes = await completeBody(response, signal);
      const status = response.status;
      try { return { status, body: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) }; }
      catch { return { status, body: null }; }
    } catch {
      throw new BucketError(operation, null, code);
    }
  }
}

async function completeBody(response: Response, signal: AbortSignal) {
  const limit = 16 * 1024 * 1024;
  const length = response.headers.get("content-length");
  const encoding = response.headers.get("content-encoding");
  if (response.bodyUsed) throw new Error("Body already consumed");
  const reader = response.body?.getReader();
  const cancel = () => { void reader?.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    if ((response.status === 200 && response.headers.has("content-range")) ||
        (encoding !== null && encoding.toLowerCase() !== "identity") ||
        (length !== null && (!/^\d+$/.test(length) || Number(length) > limit))) throw new Error("Invalid headers");
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (reader) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("Response too large");
      chunks.push(value);
    }
    if (length !== null && Number(length) !== size) throw new Error("Incomplete response");
    return Buffer.concat(chunks, size);
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

function codeOf({ body }: Reply): string {
  try { return errorCode(parseXml(body ?? "")); }
  catch { return "Unknown"; }
}

function errorCode(root: XmlElement): string {
  if (root.name !== "Error" || /[^\t\n\r ]/.test(root.text) || root.children.some(c => c.name === "Error" || c.children.length)) return "Unknown";
  const codes = childrenOf(root, "Code");
  const code = codes.length === 1 ? codes[0]?.text : undefined;
  return code !== undefined && PROVIDER_CODES.has(code) ? code : "Unknown";
}
