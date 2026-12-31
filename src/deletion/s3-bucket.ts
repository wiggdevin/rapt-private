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
  body: string;
}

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

  constructor(options: S3MediaBucketOptions) {
    assertBucketName(options.bucket);
    this.keyPrefix = options.keyPrefix ?? "";
    if (!/^(?:[A-Za-z0-9_-]+\/)*$/.test(this.keyPrefix)) throw new Error("The key prefix is not a list of folders");
    this.keepsVersions = !options.host.endsWith(".r2.cloudflarestorage.com");
    this.#options = options;
  }

  async *listMedia(prefix: string): AsyncIterable<StoredMedia> {
    if (this.keepsVersions) yield* this.listVersions(prefix);
    else yield* this.listObjects(prefix);
    yield* this.listUploads(prefix);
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

  private async *listObjects(prefix: string): AsyncIterable<StoredMedia> {
    const pages = this.pages("ListBucketResult", [["list-type", "2"]], prefix, (page) => [
      ["continuation-token", textOf(page, "NextContinuationToken")],
    ]);
    for await (const page of pages) {
      for (const object of childrenOf(page, "Contents")) yield { kind: "object", key: this.keyOf(object) };
    }
  }

  private async *listVersions(prefix: string): AsyncIterable<StoredMedia> {
    const pages = this.pages("ListVersionsResult", [["versions", ""]], prefix, (page) => [
      ["key-marker", textOf(page, "NextKeyMarker")],
      ["version-id-marker", textOf(page, "NextVersionIdMarker")],
    ]);
    for await (const page of pages) {
      for (const [name, kind] of [["Version", "version"], ["DeleteMarker", "delete_marker"]] as const) {
        for (const found of childrenOf(page, name)) {
          yield { kind, key: this.keyOf(found), id: this.checked("list", () => textOf(found, "VersionId")) };
        }
      }
    }
  }

  private async *listUploads(prefix: string): AsyncIterable<StoredMedia> {
    const pages = this.pages("ListMultipartUploadsResult", [["uploads", ""]], prefix, (page) => [
      ["key-marker", textOf(page, "NextKeyMarker")],
      ["upload-id-marker", textOf(page, "NextUploadIdMarker")],
    ]);
    for await (const page of pages) {
      for (const upload of childrenOf(page, "Upload")) {
        const id = this.checked("list", () => textOf(upload, "UploadId"));
        yield { kind: "multipart_upload", key: this.keyOf(upload), id };
      }
    }
  }

  /** Every page, or an error. `next` reads where the next page starts. */
  private async *pages(
    root: string,
    kind: Query,
    prefix: string,
    next: (page: XmlElement) => Query,
  ): AsyncIterable<XmlElement> {
    const seen = new Set<string>();
    let start: Query | null = [];
    while (start) {
      const query: Query = [...kind, ["prefix", this.keyPrefix + prefix], ...start];
      const reply = await this.request("list", "GET", null, query);
      const page: { element: XmlElement; next: Query | null } = this.read("list", reply, root, (element) => {
        const isTruncated = textOf(element, "IsTruncated");
        if (isTruncated !== "true" && isTruncated !== "false") throw new Error("Unknown IsTruncated");
        // Only a request with a delimiter gets these. They would stand for keys that the listing leaves out.
        if (childrenOf(element, "CommonPrefixes").length > 0) throw new Error("Unexpected CommonPrefixes");
        return { element, next: isTruncated === "true" ? next(element) : null };
      });
      yield page.element;
      start = page.next;
      const position = JSON.stringify(start);
      if (seen.has(position)) throw new BucketError("list", 200, "RepeatedPage");
      seen.add(position);
    }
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
    const [failed] = this.read("remove", reply, "DeleteResult", (result) => childrenOf(result, "Error"));
    if (failed) throw new BucketError("remove", 200, knownCode(childrenOf(failed, "Code")[0]?.text));
  }

  /** A part that is still being uploaded can outlive this. The next listing shows it, and the horizon outlasts it. */
  private async abortUpload(key: string, uploadId: string): Promise<void> {
    const reply = await this.request("abort", "DELETE", key, [["uploadId", uploadId]]);
    if (reply.status === 204 || reply.status === 200) return;
    const code = codeOf(reply);
    if (reply.status !== 404 || code !== "NoSuchUpload") throw new BucketError("abort", reply.status, code);
  }

  private keyOf(element: XmlElement): string {
    const key = this.checked("list", () => textOf(element, "Key"));
    if (!key.startsWith(this.keyPrefix)) throw new BucketError("list", 200, "KeyOutsidePrefix");
    return key.slice(this.keyPrefix.length);
  }

  private read<T>(operation: Operation, reply: Reply, root: string, pick: (element: XmlElement) => T): T {
    if (reply.status !== 200) throw new BucketError(operation, reply.status, codeOf(reply));
    return this.checked(operation, () => {
      const element = parseXml(reply.body);
      if (element.name === "Error") throw new BucketError(operation, 200, codeOf(reply));
      if (element.name !== root) throw new Error("Unexpected reply");
      return pick(element);
    });
  }

  private checked<T>(operation: Operation, read: () => T): T {
    try {
      return read();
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
    try {
      const response = await (this.#options.fetch ?? fetch)(url, {
        method,
        headers: { ...headers, authorization },
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        ...(body === "" ? {} : { body }),
      });
      return { status: response.status, body: await response.text() };
    } catch {
      // The error of `fetch` can name the URL, and with it the order.
      throw new BucketError(operation, null, "NetworkError");
    }
  }
}

function codeOf({ body }: Reply): string {
  return knownCode(/<Code>([A-Za-z0-9]{1,64})<\/Code>/.exec(body)?.[1]);
}

function knownCode(code: string | undefined): string {
  return code !== undefined && PROVIDER_CODES.has(code) ? code : "Unknown";
}
