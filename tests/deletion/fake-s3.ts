import { createHash, createHmac } from "node:crypto";

/** Made up at run time, so there is nothing for a secret scanner or an attacker to find. */
export const credentials = { accessKeyId: sha("test id").slice(0, 20), secretAccessKey: sha("test secret") };
export const NOW_MS = Date.UTC(2027, 0, 10, 12, 0, 0);
const DATE = "20270110T120000Z";
const OWNER = "<Owner><ID>75aa57f0</ID><DisplayName>owner</DisplayName></Owner>";

export interface FakeS3Options {
  host: string;
  region: string;
  bucket: string;
  keepsVersions: boolean;
  pageSize?: number;
}

interface Item {
  key: string;
  id: string;
}
interface Entry extends Item {
  /** Null for a delete marker. */
  bytes: string | null;
}

/**
 * The part of the S3 API that the bucket uses, written from the documentation and not from the client. It checks the
 * signature and the checksum of what was really sent. With `keepsVersions` it behaves like a versioned bucket, without
 * it like R2, which does not know the request that lists versions.
 */
export class FakeS3 {
  entries: Entry[] = [];
  uploads: Item[] = [];
  readonly requests: string[] = [];
  /** Keys whose delete answers with an error inside a 200. */
  readonly locked = new Set<string>();
  /** Answers instead of the server, for the n-th request from now. */
  private readonly replies = new Map<number, () => Response | Promise<Response>>();
  private lastId = 0;

  constructor(private readonly options: FakeS3Options) {}

  put(key: string, bytes: string | null = "x"): string {
    const id = this.nextId();
    if (!this.options.keepsVersions) this.entries = this.entries.filter((entry) => entry.key !== key);
    this.entries.push({ key, id, bytes });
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
    const body = typeof init.body === "string" ? init.body : "";
    const headers = { ...(init.headers as Record<string, string>) };
    if (headers["authorization"] !== this.authorization(url, init.method ?? "", headers, body)) {
      return error(403, "SignatureDoesNotMatch");
    }
    const [, bucket, ...path] = url.pathname.split("/");
    if (url.host !== this.options.host || bucket !== this.options.bucket) return error(404, "NoSuchBucket");
    const key = decodeURIComponent(path.join("/"));
    const query = new Map([...queryOf(url)]);
    if (init.method === "GET" && key === "") return this.list(query);
    if (init.method === "POST" && query.has("delete")) return this.deleteObjects(headers, body);
    if (init.method === "DELETE" && query.has("uploadId")) return this.abort(key, query.get("uploadId")!);
    if (init.method === "PUT" && headers["x-amz-copy-source"]) return this.copy(key, headers);
    return error(400, "InvalidRequest");
  };

  /** In the order of S3: by key, then the newest version first, or the oldest upload. */
  private list(query: Map<string, string>): Response {
    const prefix = query.get("prefix") ?? "";
    const inOrder = <T extends Item>(all: T[]) =>
      all.filter(({ key }) => key.startsWith(prefix)).sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)));
    const { bucket } = this.options;
    if (query.has("uploads")) {
      // Without a key marker, S3 ignores the other one.
      const keyMarker = query.get("key-marker");
      const idMarker = keyMarker === undefined ? undefined : query.get("upload-id-marker");
      const page = this.page(inOrder(this.uploads), keyMarker, idMarker);
      if (!page) return error(400, "InvalidArgument");
      return xml("ListMultipartUploadsResult", [
        tag("Bucket", bucket),
        tag("KeyMarker", keyMarker ?? ""),
        tag("UploadIdMarker", idMarker ?? ""),
        ...(page.next ? [tag("NextKeyMarker", page.next.key), tag("NextUploadIdMarker", page.next.id)] : []),
        tag("Prefix", prefix),
        tag("MaxUploads", "1000"),
        tag("IsTruncated", String(page.next !== undefined)),
        ...page.items.map(({ key, id }) => `<Upload>${tag("Key", key)}${tag("UploadId", id)}${OWNER}</Upload>`),
      ].join(""));
    }
    if (query.has("versions")) {
      if (!this.options.keepsVersions) return error(501, "NotImplemented");
      const keyMarker = query.get("key-marker");
      const idMarker = query.get("version-id-marker");
      const page = this.page(inOrder([...this.entries].reverse()), keyMarker, idMarker);
      if (!page || (idMarker !== undefined && keyMarker === undefined)) return error(400, "InvalidArgument");
      return xml("ListVersionsResult", [
        tag("Name", bucket),
        tag("Prefix", prefix),
        tag("KeyMarker", keyMarker ?? ""),
        tag("VersionIdMarker", idMarker ?? ""),
        ...(page.next ? [tag("NextKeyMarker", page.next.key), tag("NextVersionIdMarker", page.next.id)] : []),
        tag("MaxKeys", "1000"),
        tag("IsTruncated", String(page.next !== undefined)),
        ...page.items.map(({ key, id, bytes }) => {
          const name = bytes === null ? "DeleteMarker" : "Version";
          return `<${name}>${tag("Key", key)}${tag("VersionId", id)}<IsLatest>true</IsLatest>${OWNER}</${name}>`;
        }),
      ].join(""));
    }
    if (query.get("list-type") !== "2") return error(400, "InvalidRequest");
    const token = query.get("continuation-token");
    const after = token === undefined ? undefined : /^after (.*)$/s.exec(token)?.[1];
    const page = this.page(inOrder(this.entries), after, undefined);
    if (!page || (token !== undefined && after === undefined)) return error(400, "InvalidArgument");
    return xml("ListBucketResult", [
      tag("Name", bucket),
      tag("Prefix", prefix),
      ...(token === undefined ? [] : [tag("ContinuationToken", token)]),
      ...(page.next ? [tag("NextContinuationToken", `after ${page.next.key}`)] : []),
      tag("KeyCount", String(page.items.length)),
      tag("MaxKeys", "1000"),
      tag("IsTruncated", String(page.next !== undefined)),
      ...page.items.map(({ key }) => `<Contents>${tag("Key", key)}<Size>1</Size></Contents>`),
    ].join(""));
  }

  /**
   * What follows the markers. The id only counts inside its key: with the key alone, everything else that has that key
   * is skipped. Null for an id that its key does not have.
   */
  private page<T extends Item>(
    all: T[],
    keyMarker = "",
    idMarker: string | undefined,
  ): { items: T[]; next: T | undefined } | null {
    const sameKey = all.filter(({ key }) => key === keyMarker);
    const isAfter = ({ key }: T) => Buffer.compare(Buffer.from(key), Buffer.from(keyMarker)) > 0;
    let rest = all.filter(isAfter);
    if (idMarker !== undefined && sameKey.length > 0) {
      const index = sameKey.findIndex(({ id }) => id === idMarker);
      if (index < 0) return null;
      rest = [...sameKey.slice(index + 1), ...rest];
    }
    const items = rest.slice(0, this.options.pageSize ?? 1_000);
    return { items, next: items.length < rest.length ? items.at(-1) : undefined };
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
    const source = this.entries.filter(({ key }) => key === decodeURIComponent(path.join("/"))).at(-1);
    if (!source || source.bytes === null) return error(404, "NoSuchKey");
    const etag = `"${createHash("md5").update(source.bytes).digest("hex")}"`;
    if (headers["x-amz-copy-source-if-match"] !== etag) return error(412, "PreconditionFailed");
    this.put(target, source.bytes);
    return xml("CopyObjectResult", tag("ETag", etag));
  }

  /** The signature that S3 expects for the request as it was sent. */
  private authorization(url: URL, method: string, sent: Record<string, string>, body: string): string {
    const { authorization: _, "accept-encoding": encoding, ...others } = sent;
    if (encoding !== "identity") return "";
    const headers: Record<string, string> = { ...others, host: url.host };
    if (headers["x-amz-date"] !== DATE || headers["x-amz-content-sha256"] !== sha(body)) return "";
    const names = Object.keys(headers).sort();
    const lines = names.map((name) => `${name}:${headers[name]}\n`).join("");
    const query = queryOf(url).map((pair) => pair.map(encode).join("=")).sort().join("&");
    const path = decodeURIComponent(url.pathname).split("/").map(encode).join("/");
    const canonical = [method, path, query, lines, names.join(";"), sha(body)].join("\n");
    const scope = `${DATE.slice(0, 8)}/${this.options.region}/s3/aws4_request`;
    const toSign = `AWS4-HMAC-SHA256\n${DATE}\n${scope}\n${sha(canonical)}`;
    let key: string | Buffer = `AWS4${credentials.secretAccessKey}`;
    for (const part of [...scope.split("/"), toSign]) key = createHmac("sha256", key).update(part).digest();
    return (
      `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope},` +
      `SignedHeaders=${names.join(";")},Signature=${(key as Buffer).toString("hex")}`
    );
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

function sha(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}
