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
  /** Decoded absolute path, for example `/bucket/some key`. Encoded here, once, as S3 expects. */
  path: string;
  /** Decoded query pairs. */
  query?: ReadonlyArray<readonly [string, string]>;
  /** Every header listed here is signed. Must include `host`. */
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

export function encodeS3Path(path: string): string {
  return path.split("/").map(encodeRfc3986).join("/");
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

function canonicalHeaders(headers: Readonly<Record<string, string>>): { block: string; signed: string } {
  const entries = Object.entries(headers)
    .map(([k, v]) => [k.toLowerCase(), v.trim().replace(/ +/g, " ")] as const)
    .sort((a, b) => compare(a[0], b[0]));
  return {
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
  const host = Object.entries(request.headers).find(([k]) => k.toLowerCase() === "host")?.[1];
  if (!host) throw new Error("presignUrl needs a host header");
  const query: Array<readonly [string, string]> = [
    ...(request.query ?? []),
    ["X-Amz-Algorithm", ALGORITHM],
    ["X-Amz-Credential", `${context.credentials.accessKeyId}/${credentialScope(context)}`],
    ["X-Amz-Date", amzDate(context.timestampMs)],
    ["X-Amz-Expires", String(expiresInSeconds)],
    ["X-Amz-SignedHeaders", canonicalHeaders(request.headers).signed],
  ];
  const canonical = buildCanonicalRequest({ ...request, query, payloadHash: UNSIGNED_PAYLOAD });
  const sig = signature(buildStringToSign(canonical, context), context);
  return `https://${host}${encodeS3Path(request.path)}?${canonicalQuery(query)}&X-Amz-Signature=${sig}`;
}
