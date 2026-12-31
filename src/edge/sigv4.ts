import { createHash, createHmac } from "node:crypto";

/**
 * AWS Signature Version 4 for the S3 API, as R2 accepts it. Pure functions: no clock, no network.
 * Checked against the examples AWS publishes (tests/edge/vectors/sigv4.json).
 */

export interface SigV4Credentials {
  accessKeyId: string;
  secretAccessKey: string;
}

export interface SigV4Request {
  method: string;
  /** Decoded absolute path without `.` or `..`, for example `/bucket/some key`. Encoded here, once, as S3 expects. */
  path: string;
  /** Decoded query pairs. */
  query?: ReadonlyArray<readonly [string, string]>;
  /** Every header listed here is signed. Must include `host`: a bare lower-case name, without a port. */
  headers: Readonly<Record<string, string>>;
  /** Hex SHA-256 of the body, or `UNSIGNED-PAYLOAD`. */
  payloadHash: string;
}

export interface SigV4Context {
  credentials: SigV4Credentials;
  region: string;
  /** Always `s3` in production. */
  service?: string;
  /** Whole seconds are used; milliseconds are dropped. */
  timestampMs: number;
}

export const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";
const ALGORITHM = "AWS4-HMAC-SHA256";
/** Seven days, the longest S3 allows. */
const MAX_EXPIRY_SECONDS = 604_800;

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** RFC 3986 encoding. `encodeURIComponent` leaves `!'()*` alone; SigV4 does not. */
export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Refuses `.` and `..`: HTTP clients resolve them, so the request would go to another path than the signed one. */
export function encodeS3Path(path: string): string {
  const segments = path.split("/");
  if (segments.some((s) => s === "." || s === "..")) throw new Error("A path to sign cannot have a . or .. segment");
  return segments.map(encodeRfc3986).join("/");
}

/**
 * A URL parser rewrites a host in capitals, drops `:443` and reads `127.1` as an address. The signature covers the host
 * as it is sent, so only a host that stays as it is may be signed.
 */
function signedHost(headers: ReadonlyArray<readonly [string, string]>): string {
  const host = headers.find(([k]) => k === "host")?.[1] ?? "";
  const url = `https://${host}/`;
  if (!/^[a-z0-9.-]+$/.test(host) || !URL.canParse(url) || new URL(url).host !== host) {
    throw new Error("The host to sign must be a lower-case name without a port or path");
  }
  return host;
}

/** `20130524T000000Z` */
export function amzDate(timestampMs: number): string {
  return new Date(timestampMs).toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");
}

function canonicalQuery(pairs: ReadonlyArray<readonly [string, string]>): string {
  return pairs
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? compare(a[1], b[1]) : compare(a[0], b[0])))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalHeaders(headers: Readonly<Record<string, string>>): { block: string; signed: string; host: string } {
  const entries = Object.entries(headers)
    .map(([k, v]) => [k.toLowerCase(), v.trim().replace(/ +/g, " ")] as const)
    .sort((a, b) => compare(a[0], b[0]));
  // They would be sent as one header with both values.
  if (new Set(entries.map(([k]) => k)).size < entries.length) throw new Error("A header to sign is named twice");
  return {
    host: signedHost(entries),
    block: entries.map(([k, v]) => `${k}:${v}\n`).join(""),
    signed: entries.map(([k]) => k).join(";"),
  };
}

export function buildCanonicalRequest(request: SigV4Request): string {
  const { block, signed } = canonicalHeaders(request.headers);
  return [
    request.method,
    encodeS3Path(request.path),
    canonicalQuery(request.query ?? []),
    block,
    signed,
    request.payloadHash,
  ].join("\n");
}

function credentialScope(context: SigV4Context): string {
  return `${amzDate(context.timestampMs).slice(0, 8)}/${context.region}/${context.service ?? "s3"}/aws4_request`;
}

export function buildStringToSign(canonicalRequest: string, context: SigV4Context): string {
  return [ALGORITHM, amzDate(context.timestampMs), credentialScope(context), sha256Hex(canonicalRequest)].join("\n");
}

function signature(stringToSign: string, context: SigV4Context): string {
  const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data, "utf8").digest();
  const scope = credentialScope(context).split("/");
  let key: Buffer = hmac(`AWS4${context.credentials.secretAccessKey}`, scope[0] ?? "");
  for (const part of scope.slice(1)) key = hmac(key, part);
  return createHmac("sha256", key).update(stringToSign, "utf8").digest("hex");
}

/** The `Authorization` header value for a request whose headers already include `x-amz-date`. */
export function signHeaders(request: SigV4Request, context: SigV4Context): string {
  const sig = signature(buildStringToSign(buildCanonicalRequest(request), context), context);
  return `${ALGORITHM} Credential=${context.credentials.accessKeyId}/${credentialScope(context)},SignedHeaders=${
    canonicalHeaders(request.headers).signed
  },Signature=${sig}`;
}

/** Presigns a request into its query string. The body is `UNSIGNED-PAYLOAD`, as S3 requires for this form. */
export function presignUrl(
  request: Omit<SigV4Request, "payloadHash">,
  context: SigV4Context,
  expiresInSeconds: number,
): string {
  if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > MAX_EXPIRY_SECONDS) {
    throw new Error("A presigned URL lives for 1 to 604800 whole seconds");
  }
  const { host, signed } = canonicalHeaders(request.headers);
  const query: Array<readonly [string, string]> = [
    ...(request.query ?? []),
    ["X-Amz-Algorithm", ALGORITHM],
    ["X-Amz-Credential", `${context.credentials.accessKeyId}/${credentialScope(context)}`],
    ["X-Amz-Date", amzDate(context.timestampMs)],
    ["X-Amz-Expires", String(expiresInSeconds)],
    ["X-Amz-SignedHeaders", signed],
  ];
  const canonical = buildCanonicalRequest({ ...request, query, payloadHash: UNSIGNED_PAYLOAD });
  const sig = signature(buildStringToSign(canonical, context), context);
  return `https://${host}${encodeS3Path(request.path)}?${canonicalQuery(query)}&X-Amz-Signature=${sig}`;
}
