import { createHash, createHmac, generateKeyPairSync } from "node:crypto";
import type { LedgerSnapshot } from "../../src/edge/content.js";
import { EdgeManifestPublisher, type EdgeAlert, type EdgePublisherOptions } from "../../src/edge/publisher.js";
import { R2ObjectStore } from "../../src/edge/r2.js";
import { createEdgeRefDeriver } from "../../src/edge/refs.js";
import { createEdgeSigner, type EdgeSigner } from "../../src/edge/signer.js";
import {
  checkCard,
  memoryRollbackStore,
  type CheckCardOptions,
  type EdgeEntitlement,
  type EdgeIdentity,
  type EdgeVerdict,
} from "../../src/edge/verifier.js";

export const T0 = Date.UTC(2027, 0, 10, 12, 0, 0);
export const ACCOUNT = "testaccount";
export const EDGE_BUCKET = "edge-test";
/** Made up at run time, so there is nothing for a secret scanner or an attacker to find. */
export const CREDENTIALS = {
  accessKeyId: createHash("sha256").update("test id").digest("hex").slice(0, 20),
  secretAccessKey: createHash("sha256").update("test secret").digest("hex"),
};

export class Clock {
  constructor(public ms = T0) {}
  now = () => this.ms;
  sleep = async (ms: number) => {
    this.ms += ms;
  };
}

const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const mac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();

export interface StoredObject {
  body: Uint8Array;
  etag: string;
  headers: Record<string, string>;
  modifiedMs?: number;
}

/**
 * R2's S3 endpoint as an HTTP server would see it. The signature check is written separately from src/edge/sigv4.ts
 * and works from the raw URL and the received headers, so the two cannot share a mistake in what gets signed.
 */
export class FakeR2 {
  readonly objects = new Map<string, StoredObject>();
  readonly requests: Array<{ method: string; path: string; status: number }> = [];
  /** R2 answers 429 above one write per second to one key. */
  rateLimit = false;
  /** Runs before a request is applied. Return a response to replace it. */
  before: (method: string, path: string) => Promise<Response | void> | Response | void = () => {};
  /** Runs after a request was applied. Throw to lose the reply. */
  after: (method: string, path: string) => void = () => {};
  private readonly lastWrite = new Map<string, number>();

  constructor(private readonly clock: Clock) {}

  fetch = async (input: unknown, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const res = (await this.before(method, url.pathname)) ?? this.handle(url, method, init);
    this.requests.push({ method, path: url.pathname, status: res.status });
    this.after(method, url.pathname);
    return res;
  };

  text(path: string): string {
    return new TextDecoder().decode(this.objects.get(path)?.body);
  }

  private handle(url: URL, method: string, init: RequestInit): Response {
    const body = (init.body as Uint8Array | undefined) ?? new Uint8Array();
    const headers: Record<string, string> = { host: url.host };
    new Headers(init.headers).forEach((v, k) => (headers[k] = v));
    if (method === "PUT") headers["content-length"] = String(body.length);

    const denied = this.authorize(url, method, headers, body);
    if (denied) return xml(403, denied);

    const existing = this.objects.get(url.pathname);
    if (method === "GET") {
      if (!existing) return xml(404, "NoSuchKey");
      return new Response(existing.body as Uint8Array<ArrayBuffer>, { headers: { etag: existing.etag } });
    }
    if (method === "HEAD") {
      if (!existing) return new Response(null, { status: 404 });
      return new Response(null, {
        headers: {
          etag: existing.etag,
          "content-length": String(existing.body.length),
          "content-type": existing.headers["content-type"] ?? "",
          "last-modified": new Date(existing.modifiedMs ?? 0).toUTCString(),
        },
      });
    }
    if (method !== "PUT") return xml(405, "MethodNotAllowed");
    const last = this.lastWrite.get(url.pathname);
    if (this.rateLimit && last !== undefined && this.clock.ms - last < 1000) return xml(429, "TooManyRequests");
    if (headers["if-none-match"] === "*" && existing) return xml(412, "PreconditionFailed");
    const ifMatch = headers["if-match"];
    if (ifMatch !== undefined && ifMatch !== existing?.etag) return xml(412, "PreconditionFailed");
    const etag = `"${createHash("md5").update(body).digest("hex")}"`;
    this.objects.set(url.pathname, { body, etag, headers, modifiedMs: this.clock.ms });
    this.lastWrite.set(url.pathname, this.clock.ms);
    return new Response(null, { headers: { etag } });
  }

  private authorize(url: URL, method: string, headers: Record<string, string>, body: Uint8Array): string | null {
    const raw = url.search.slice(1).split("&").filter(Boolean);
    const params = new URLSearchParams(url.search);
    const presigned = params.has("X-Amz-Signature");
    const auth = headers["authorization"] ?? "";
    const field = (name: string) => new RegExp(`${name}=([^,]+)`).exec(auth)?.[1] ?? "";
    const credential = presigned ? (params.get("X-Amz-Credential") ?? "") : field("Credential");
    const signed = presigned ? (params.get("X-Amz-SignedHeaders") ?? "") : field("SignedHeaders");
    const given = presigned ? params.get("X-Amz-Signature") : field("Signature");
    const date = (presigned ? params.get("X-Amz-Date") : headers["x-amz-date"]) ?? "";
    const issued = Date.parse(date.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"));
    if (presigned) {
      if (this.clock.ms >= issued + Number(params.get("X-Amz-Expires")) * 1000) return "ExpiredRequest";
    } else {
      if (Math.abs(this.clock.ms - issued) > 15 * 60_000) return "RequestTimeTooSkewed";
      if (headers["x-amz-content-sha256"] !== sha(body)) return "XAmzContentSHA256Mismatch";
    }
    const names = signed.split(";");
    if (!names.includes("host")) return "SignatureDoesNotMatch";
    const request = [
      method,
      url.pathname,
      raw.filter((p) => !p.startsWith("X-Amz-Signature=")).sort().join("&"),
      ...names.map((n) => `${n}:${headers[n] ?? ""}`),
      "",
      signed,
      presigned ? "UNSIGNED-PAYLOAD" : sha(body),
    ].join("\n");
    const [id, day, region, service, end] = credential.split("/");
    if (id !== CREDENTIALS.accessKeyId || region !== "auto" || service !== "s3" || end !== "aws4_request") {
      return "InvalidAccessKeyId";
    }
    const key = mac(mac(mac(mac(`AWS4${CREDENTIALS.secretAccessKey}`, day ?? ""), region), service), end);
    const toSign = `AWS4-HMAC-SHA256\n${date}\n${day}/${region}/${service}/${end}\n${sha(request)}`;
    return mac(key, toSign).toString("hex") === given ? null : "SignatureDoesNotMatch";
  }
}

function xml(status: number, code: string): Response {
  return new Response(`<?xml version="1.0"?><Error><Code>${code}</Code></Error>`, { status });
}

export function newSigner(kid = "edge-test-1") {
  return createEdgeSigner({ privateKey: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey, kid });
}

/** What a player build pins for these signers. */
export const pin = (...signers: EdgeSigner[]) =>
  Object.fromEntries(signers.map(({ kid, publicJwk: { x, y } }) => [kid, { x, y }]));

export const refs = createEdgeRefDeriver("t".repeat(32));

export function edition(editionId: string, over: Record<string, unknown> = {}) {
  const hash = sha(editionId);
  return {
    editionId,
    designId: `design-${editionId}`,
    bundleSha256: hash,
    bundleUrl: `https://cdn.example.com/r/${hash}/`,
    minShellVersion: "1.0.0",
    genericPublic: true,
    publicationRev: 1,
    releaseEpoch: 1,
    ...over,
  };
}

/** Without `readAtMs`, the ledger in `setup` uses the time of the read. */
export type TestSnapshot = Omit<LedgerSnapshot, "readAtMs"> & { readAtMs?: number };

export function snapshot(over: Partial<LedgerSnapshot> = {}): TestSnapshot {
  return {
    epoch: 1,
    seq: 10,
    activeEditions: [edition("alpha"), edition("beta"), edition("gift", { genericPublic: false })],
    withdrawnEditionIds: [],
    withdrawnCopies: [],
    deletedOrders: [],
    primary: true,
    reinstatements: [],
    ...over,
  };
}

/** For minters: a fence that waits exactly as long as uploads need. */
export const DELETION = {
  fenceHorizonMs: 1_660_000,
  limits: { maxJobRuntimeSeconds: 900, maxUploadTransferSeconds: 600, clockSkewSeconds: 30 },
  transactionDelaySeconds: 10,
};

/** One bucket, one ledger that tests can change, and as many publishers as needed. */
export function setup() {
  const clock = new Clock();
  const r2 = new FakeR2(clock);
  const signer = newSigner();
  const keys = pin(signer);
  const alerts: EdgeAlert[] = [];
  const ledger = {
    current: snapshot(),
    readSnapshot: async (): Promise<LedgerSnapshot> => ({ readAtMs: clock.ms, ...ledger.current }),
  };
  const store = new R2ObjectStore({
    accountId: ACCOUNT,
    bucket: EDGE_BUCKET,
    credentials: CREDENTIALS,
    fetch: r2.fetch as typeof fetch,
    now: clock.now,
  });
  const publisher = (over: Partial<EdgePublisherOptions> = {}) =>
    new EdgeManifestPublisher({
      store,
      ledger,
      signer,
      refs,
      alert: (alert) => alerts.push(alert),
      trustedKeys: keys,
      now: clock.now,
      elapsedMs: clock.now,
      sleep: clock.sleep,
      random: () => 0.5,
      ...over,
    });
  /** The bucket behind a CDN hostname, without a cache. */
  const cdn = (async (input: unknown) => {
    const object = r2.objects.get(`/${EDGE_BUCKET}${new URL(String(input)).pathname}`);
    return object ? new Response(object.body as Uint8Array<ArrayBuffer>) : new Response("", { status: 404 });
  }) as typeof fetch;
  return { clock, r2, signer, keys, ledger, store, publisher, cdn, alerts };
}

export const HEAD_PATH = `/${EDGE_BUCKET}/v2/head.json`;

export type World = ReturnType<typeof setup>;

export const PREVIEW: EdgeIdentity = { kind: "public_preview" };
export const copy = (copyId: string, by = refs): EdgeIdentity => ({ kind: "physical_copy", copyRef: by.copyRef(copyId) });
export const personalized = (over: Partial<Extract<EdgeEntitlement, { status: "entitled" }>> = {}): EdgeIdentity => ({
  kind: "personalized",
  entitlement: {
    check: async ({ editionId }) => ({
      status: "entitled",
      editionId,
      copyRef: refs.copyRef("copy-1"),
      orderRef: refs.orderRef("ord-1"),
      ledgerEpoch: 1,
      ledgerSeq: 1000,
      ...over,
    }),
  },
});

/** One scan by a phone that has never scanned before, unless `over` brings its rollback store. */
export async function scan(
  w: World,
  editionId: string,
  identity: EdgeIdentity = PREVIEW,
  over: Partial<CheckCardOptions> = {},
): Promise<EdgeVerdict> {
  const { verdict } = await checkCard({
    baseUrl: "https://edge.example.com",
    editionId,
    identity,
    keys: w.keys,
    rollback: memoryRollbackStore(),
    now: w.clock.now,
    elapsedMs: () => 0,
    fetch: w.cdn,
    ...over,
  });
  return verdict;
}

export const shardPaths = (w: World) => [...w.r2.objects.keys()].filter((k) => k.includes("/shards/"));
