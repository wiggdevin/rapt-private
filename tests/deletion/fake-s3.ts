import { createHash, createHmac } from "node:crypto";

/** Made up at run time, so there is nothing for a secret scanner or an attacker to find. */
export const credentials = { accessKeyId: sha("test id").slice(0, 20), secretAccessKey: sha("test secret") };
export const NOW_MS = Date.UTC(2027, 0, 10, 12, 0, 0);

export interface FakeS3Options {
  host: string;
  region: string;
  bucket: string;
  keepsVersions: boolean;
  pageSize?: number;
  /** The clock of the server. It refuses a request that was signed at another second. */
  now?: () => number;
}

interface Entry {
  key: string;
  id: string;
  /** Null for a delete marker. */
  bytes: string | Uint8Array | null;
  contentType?: string;
}

/**
 * The part of the S3 API that the bucket uses, written from the documentation and not from the client. It checks the
 * signature and the checksum of what was really sent. With `keepsVersions` it behaves like a versioned bucket, without
 * it like R2, which does not know the request that lists versions.
 */
export class FakeS3 {
  entries: Entry[] = [];
  uploads: Array<{ key: string; id: string }> = [];
  readonly requests: string[] = [];
  /** Keys whose delete answers with an error inside a 200. */
  readonly locked = new Set<string>();
  /** Answers instead of the server, for the n-th request from now. */
  private readonly replies = new Map<number, () => Response | Promise<Response>>();
  private lastId = 0;

  constructor(private readonly options: FakeS3Options) {}

  put(key: string, bytes: Entry["bytes"] = "x", contentType?: string): string {
    const id = this.nextId();
    if (!this.options.keepsVersions) this.entries = this.entries.filter((entry) => entry.key !== key);
    this.entries.push({ key, id, bytes, ...(contentType ? { contentType } : {}) });
    return `"${createHash("md5").update(bytes ?? "").digest("hex")}"`;
  }

  startUpload(key: string): void {
    this.uploads.push({ key, id: this.nextId() });
  }

  answerNext(reply: () => Response | Promise<Response>, skip = 0): void {
    this.replies.set(this.requests.length + skip, reply);
  }

  fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const number = this.requests.length;
    this.requests.push(`${init.method} ${url.search}`);
    const reply = this.replies.get(number);
    if (reply) return reply();
    const body = typeof init.body === "string" || init.body instanceof Uint8Array ? init.body : "";
    const headers = { ...(init.headers as Record<string, string>) };
    const isLink = url.searchParams.has("X-Amz-Signature");
    if (isLink ? !this.isGoodLink(url, init.method ?? "GET") : !this.isSigned(url, init.method ?? "", headers, body)) {
      return error(403, "SignatureDoesNotMatch");
    }
    const [, bucket, ...path] = url.pathname.split("/");
    if (url.host !== this.options.host || bucket !== this.options.bucket) return error(404, "NoSuchBucket");
    const key = decodeURIComponent(path.join("/"));
    const query = new Map([...queryOf(url)]);
    if (isLink) return this.read(key);
    if (init.method === "GET" && key === "") return this.list(query);
    if (init.method === "POST" && query.has("delete")) return this.deleteObjects(headers, String(body));
    if (init.method === "DELETE" && query.has("uploadId")) return this.abort(key, query.get("uploadId")!);
    if (init.method === "PUT" && headers["x-amz-copy-source"]) return this.copy(key, headers);
    if (init.method === "PUT" && key !== "" && query.size === 0) return this.create(key, headers, body);
    return error(400, "InvalidRequest");
  };

  private current(key: string): Entry | undefined {
    const entry = this.entries.filter((candidate) => candidate.key === key).at(-1);
    return entry?.bytes === null ? undefined : entry;
  }

  private create(key: string, headers: Record<string, string>, body: string | Uint8Array): Response {
    if (headers["if-none-match"] === "*" && this.current(key)) return error(412, "PreconditionFailed");
    const etag = this.put(key, typeof body === "string" ? body : body.slice(), headers["content-type"]);
    return new Response(null, { headers: { etag } });
  }

  private read(key: string): Response {
    const entry = this.current(key);
    if (!entry) return error(404, "NoSuchKey");
    const headers = { "content-type": entry.contentType ?? "application/octet-stream" };
    return new Response(entry.bytes as Uint8Array<ArrayBuffer> | string, { headers });
  }

  private list(query: Map<string, string>): Response {
    const prefix = query.get("prefix") ?? "";
    const under = <T extends { key: string }>(all: T[]) => all.filter(({ key }) => key.startsWith(prefix));
    if (query.has("uploads")) {
      return this.page("ListMultipartUploadsResult", under(this.uploads), query.get("upload-id-marker"), (last) => [
        ["NextKeyMarker", last.key],
        ["NextUploadIdMarker", last.id],
      ], ({ key, id }) => `<Upload>${tag("Key", key)}${tag("UploadId", id)}</Upload>`);
    }
    if (query.has("versions")) {
      if (!this.options.keepsVersions) return error(501, "NotImplemented");
      return this.page("ListVersionsResult", under(this.entries), query.get("version-id-marker"), (last) => [
        ["NextKeyMarker", last.key],
        ["NextVersionIdMarker", last.id],
      ], ({ key, id, bytes }) => {
        const name = bytes === null ? "DeleteMarker" : "Version";
        return `<${name}>${tag("Key", key)}${tag("VersionId", id)}<IsLatest>true</IsLatest></${name}>`;
      });
    }
    if (query.get("list-type") !== "2") return error(400, "InvalidRequest");
    return this.page("ListBucketResult", under(this.entries), query.get("continuation-token"), (last) => [
      ["NextContinuationToken", last.id],
    ], ({ key }) => `<Contents>${tag("Key", key)}<Size>1</Size></Contents>`);
  }

  private page<T extends { id: string }>(
    root: string,
    all: T[],
    after: string | undefined,
    next: (last: T) => Array<[string, string]>,
    show: (item: T) => string,
  ): Response {
    const start = after === undefined ? 0 : all.findIndex(({ id }) => id === after) + 1;
    if (after !== undefined && start === 0) return error(400, "InvalidArgument");
    const items = all.slice(start, start + (this.options.pageSize ?? 1_000));
    const isTruncated = start + items.length < all.length;
    const markers = isTruncated ? next(items.at(-1)!).map(([name, value]) => tag(name, value)) : [];
    const parts = ["<Prefix/>", tag("IsTruncated", String(isTruncated)), ...markers, ...items.map(show)];
    return xml(root, parts.join(""));
  }

  private deleteObjects(headers: Record<string, string>, body: string): Response {
    if (headers["content-md5"] !== createHash("md5").update(body).digest("base64")) return error(400, "BadDigest");
    const objects = [...body.matchAll(/<Object><Key>(.*?)<\/Key>(?:<VersionId>(.*?)<\/VersionId>)?<\/Object>/gs)];
    if (objects.length === 0 || objects.length > 1_000) return error(400, "MalformedXML");
    let errors = "";
    if (objects.some((object) => /<|&(?!#\d+;)/.test(object.slice(1).join("")))) return error(400, "MalformedXML");
    // As an XML parser does it: a bare carriage return becomes a line feed, an escaped one stays.
    const read = (text: string) =>
      text.replaceAll("\r", "\n").replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)));
    for (const [, escapedKey = "", escapedId] of objects) {
      const key = read(escapedKey);
      const id = escapedId === undefined ? undefined : read(escapedId);
      if (this.locked.has(key)) errors += `<Error>${tag("Key", key)}<Code>AccessDenied</Code></Error>`;
      else if (id !== undefined) this.entries = this.entries.filter((entry) => entry.key !== key || entry.id !== id);
      else if (this.options.keepsVersions) this.put(key, null);
      else this.entries = this.entries.filter((entry) => entry.key !== key);
    }
    return xml("DeleteResult", errors);
  }

  private abort(key: string, uploadId: string): Response {
    const left = this.uploads.filter((upload) => upload.key !== key || upload.id !== uploadId);
    if (left.length === this.uploads.length) return error(404, "NoSuchUpload");
    this.uploads = left;
    return new Response(null, { status: 204 });
  }

  private copy(target: string, headers: Record<string, string>): Response {
    const [, bucket, ...path] = headers["x-amz-copy-source"]!.split("/");
    if (bucket !== this.options.bucket) return error(404, "NoSuchBucket");
    const source = this.current(decodeURIComponent(path.join("/")));
    if (!source) return error(404, "NoSuchKey");
    const etag = `"${createHash("md5").update(source.bytes!).digest("hex")}"`;
    if (headers["x-amz-copy-source-if-match"] !== etag) return error(412, "PreconditionFailed");
    this.put(target, source.bytes);
    return xml("CopyObjectResult", tag("ETag", etag));
  }

  private isSigned(url: URL, method: string, sent: Record<string, string>, body: string | Uint8Array): boolean {
    const { authorization, ...others } = sent;
    const headers: Record<string, string> = { ...others, host: url.host };
    const date = dateOf(this.now());
    if (headers["x-amz-date"] !== date || headers["x-amz-content-sha256"] !== sha(body)) return false;
    const { signature, scope, names } = this.sign(url, method, headers, queryOf(url), sha(body), date);
    const credential = `${credentials.accessKeyId}/${scope}`;
    return authorization === `AWS4-HMAC-SHA256 Credential=${credential},SignedHeaders=${names},Signature=${signature}`;
  }

  /** A link has its signature in the query. It ends after `X-Amz-Expires` seconds. */
  private isGoodLink(url: URL, method: string): boolean {
    const query = queryOf(url).filter(([name]) => name !== "X-Amz-Signature");
    const values = new Map(query);
    const date = values.get("X-Amz-Date") ?? "";
    const { signature, scope, names } = this.sign(url, method, { host: url.host }, query, "UNSIGNED-PAYLOAD", date);
    const startsAtMs = Date.parse(date.replace(/^(....)(..)(..T..)(..)(..Z)$/, "$1-$2-$3:$4:$5"));
    const ageMs = this.now() - startsAtMs;
    return (
      url.searchParams.get("X-Amz-Signature") === signature &&
      values.get("X-Amz-Algorithm") === "AWS4-HMAC-SHA256" &&
      values.get("X-Amz-Credential") === `${credentials.accessKeyId}/${scope}` &&
      values.get("X-Amz-SignedHeaders") === names &&
      ageMs >= 0 &&
      ageMs < Number(values.get("X-Amz-Expires")) * 1000
    );
  }

  /** The signature that S3 expects for the request as it was sent. */
  private sign(
    url: URL,
    method: string,
    headers: Record<string, string>,
    pairs: Array<[string, string]>,
    payload: string,
    date: string,
  ): { signature: string; scope: string; names: string } {
    const names = Object.keys(headers).sort();
    const lines = names.map((name) => `${name}:${headers[name]}\n`).join("");
    const query = pairs.map((pair) => pair.map(encode).join("=")).sort().join("&");
    const path = decodeURIComponent(url.pathname).split("/").map(encode).join("/");
    const canonical = [method, path, query, lines, names.join(";"), payload].join("\n");
    const scope = `${date.slice(0, 8)}/${this.options.region}/s3/aws4_request`;
    const toSign = `AWS4-HMAC-SHA256\n${date}\n${scope}\n${sha(canonical)}`;
    let key: string | Buffer = `AWS4${credentials.secretAccessKey}`;
    for (const part of [...scope.split("/"), toSign]) key = createHmac("sha256", key).update(part).digest();
    return { signature: (key as Buffer).toString("hex"), scope, names: names.join(";") };
  }

  private now(): number {
    return (this.options.now ?? (() => NOW_MS))();
  }

  /** With every character that an encoding can get wrong. */
  private nextId(): string {
    return `id+/=& ${++this.lastId}`;
  }
}

export function error(status: number, code: string): Response {
  return xml("Error", `<Code>${code}</Code><Message>secret detail</Message>`, status);
}

export function xml(root: string, content: string, status = 200): Response {
  const element = `<${root} xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${content}</${root}>`;
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n${element}`, { status });
}

export function tag(name: string, text: string): string {
  const escaped = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<${name}>${escaped.replaceAll("\r", "&#13;")}</${name}>`;
}

/** Not `searchParams`: it would read a `+` as a space, which S3 does not. */
function queryOf(url: URL): Array<[string, string]> {
  return url.search
    .slice(1)
    .split("&")
    .filter(Boolean)
    .map((pair) => {
      const [name = "", value = ""] = pair.split("=").map(decodeURIComponent);
      return [name, value];
    });
}

/** What S3 signs, however the request wrote it: everything encoded except letters, digits and `-._~`. */
function encode(text: string): string {
  return encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** As in `x-amz-date`. */
function dateOf(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]|\.\d+/g, "");
}

function sha(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}
