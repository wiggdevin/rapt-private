/**
 * Rapt edge manifest verifier, format v2.
 *
 * This file is meant to be COPIED into the public player. It has no imports and uses only WebCrypto, `fetch`
 * and `TextDecoder`, so it runs in browsers and in Node 22+. It holds no secret: it needs only public keys.
 *
 * Rule for every path: if the answer cannot be proven, the verdict is `unavailable`, never `active` or `withdrawn`.
 *
 * Contract, threat cases and rollout steps: docs/edge/manifest-v2.md. Test vectors: tests/edge/vectors/.
 */

export const EDGE_HEAD_KEY = "v2/head.json";
export const EDGE_SHARD_PREFIX = "v2/shards/";
export const EDGE_HEAD_TYP = "rapt-edge-head+jws";
/** A head that claims a longer life than this is refused, whatever its signature says. */
export const EDGE_MAX_LIFETIME_S = 900;
/** How far ahead of the device clock `issued_at` may be. Expiry gets no allowance. */
export const EDGE_MAX_CLOCK_SKEW_S = 120;
export const EDGE_MAX_SHARD_BITS = 8;
const MAX_HEAD_BYTES = 128 * 1024;
const MAX_SHARD_BYTES = 4 * 1024 * 1024;

/** `kid` to base64url raw Ed25519 public key (the `x` of the JWK). Pin these in the player build. */
export type EdgePinnedKeys = Readonly<Record<string, string>>;

export interface EdgeHeadPayload {
  v: 2;
  /** Goes up by at least one on every write of the head object. */
  generation: number;
  ledger_epoch: number;
  ledger_seq: number;
  issued_at: string;
  expires_at: string;
  /** Seconds a client may keep using a head it already verified before it must fetch again. */
  max_stale_s: number;
  /** The shard of an edition is the first `shard_bits` bits of SHA-256(edition_id). */
  shard_bits: number;
  /** Hex SHA-256 of each shard object, by shard index. Length is 2^shard_bits. */
  shards: string[];
}

export interface EdgeEdition {
  design_id: string;
  bundle_sha256: string;
  bundle_url: string;
  min_shell_version: string;
  /** False: this edition also needs the live copy check in Plane C. */
  generic_public: boolean;
  publication_rev: number;
  release_epoch: number;
}

export interface EdgeShard {
  v: 2;
  /** Which key made the refs in `withdrawn_refs`. */
  ref_kid: string;
  editions: Record<string, EdgeEdition>;
  withdrawn_editions: string[];
  /** Edition id to keyed hashes of withdrawn copies and deleted orders. */
  withdrawn_refs: Record<string, string[]>;
}

export type EdgeUnavailableReason =
  | "network"
  | "crypto_unavailable"
  | "malformed"
  | "unsupported_version"
  | "unsigned"
  | "unknown_key"
  | "bad_signature"
  | "not_yet_valid"
  | "lifetime_too_long"
  | "expired"
  | "stale"
  | "rolled_back"
  | "generation_conflict"
  | "shard_mismatch"
  | "unknown_edition";

export type EdgeVerdict =
  | { status: "active"; edition: EdgeEdition }
  | { status: "withdrawn"; scope: "edition" | "copy" }
  /** Not decided here: ask the live Plane C copy check. */
  | { status: "copy_check_required"; edition: EdgeEdition }
  /** Show "temporarily unavailable". */
  | { status: "unavailable"; reason: EdgeUnavailableReason };

/** The newest head this client has accepted. Persist it to detect rollback. */
export interface EdgeSeenHead {
  kid: string;
  generation: number;
  digest: string;
}

export interface EdgeRollbackStore {
  load(): EdgeSeenHead | null | Promise<EdgeSeenHead | null>;
  save(seen: EdgeSeenHead): void | Promise<void>;
}

/** Same contract as `crypto.subtle.verify`, for browsers whose WebCrypto lacks Ed25519. */
export type Ed25519Verify = (
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
) => boolean | Promise<boolean>;

export interface OpenedEdgeHead {
  head: EdgeHeadPayload;
  kid: string;
  /** Hex SHA-256 of the signed payload bytes. */
  digest: string;
}

type Failure = { ok: false; reason: EdgeUnavailableReason };
type Result<T> = { ok: true; value: T } | Failure;

const fail = (reason: EdgeUnavailableReason): Failure => ({ ok: false, reason });
const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/**
 * Checks shape and signature only, NOT freshness or rollback. The publisher uses it to read the current head.
 * Players must use `verifyEdgeHead` or `checkCard`.
 */
export async function openEdgeHead(
  bytes: Uint8Array,
  keys: EdgePinnedKeys,
  ed25519Verify?: Ed25519Verify,
): Promise<Result<OpenedEdgeHead>> {
  if (bytes.length > MAX_HEAD_BYTES) return fail("malformed");
  const envelope = parseJson(bytes);
  if (!isObject(envelope)) return fail("malformed");
  if (envelope["signature"] === undefined || envelope["signature"] === "") return fail("unsigned");
  const { protected: header64, payload: payload64, signature: signature64 } = envelope;
  if (typeof header64 !== "string" || typeof payload64 !== "string" || typeof signature64 !== "string") {
    return fail("malformed");
  }
  const headerBytes = decodeBase64Url(header64);
  const payloadBytes = decodeBase64Url(payload64);
  const signature = decodeBase64Url(signature64);
  if (!headerBytes || !payloadBytes || !signature) return fail("malformed");

  const header = parseJson(headerBytes);
  if (!isObject(header)) return fail("malformed");
  if (header["alg"] === "none") return fail("unsigned");
  // `typ` ties the key to this one use; `crit` is how JWS announces something we must understand.
  if (header["alg"] !== "Ed25519" || header["typ"] !== EDGE_HEAD_TYP || has(header, "crit")) {
    return fail("unsupported_version");
  }
  const kid = header["kid"];
  if (typeof kid !== "string" || !has(keys, kid)) return fail("unknown_key");
  const publicKey = decodeBase64Url(keys[kid] ?? "");
  if (publicKey?.length !== 32) return fail("unknown_key");
  if (signature.length !== 64) return fail("bad_signature");

  const message = new TextEncoder().encode(`${header64}.${payload64}`);
  let valid: boolean;
  let digest: string;
  try {
    valid = await (ed25519Verify ?? webCryptoEd25519Verify)(publicKey, message, signature);
    digest = await sha256Hex(payloadBytes);
  } catch {
    return fail("crypto_unavailable");
  }
  if (valid !== true) return fail("bad_signature");

  // Nothing in the payload is looked at before this point.
  const payload = parseJson(payloadBytes);
  if (!isObject(payload)) return fail("malformed");
  if (payload["v"] !== 2) return fail("unsupported_version");
  if (!isHeadPayload(payload)) return fail("malformed");
  return { ok: true, value: { head: payload, kid, digest } };
}

export interface VerifyEdgeHeadOptions {
  keys: EdgePinnedKeys;
  nowMs: number;
  /** From the rollback store; null on a first visit. */
  seen?: EdgeSeenHead | null;
  ed25519Verify?: Ed25519Verify;
}

export async function verifyEdgeHead(
  bytes: Uint8Array,
  options: VerifyEdgeHeadOptions,
): Promise<Result<OpenedEdgeHead>> {
  const opened = await openEdgeHead(bytes, options.keys, options.ed25519Verify);
  if (!opened.ok) return opened;
  const { head, digest } = opened.value;
  const issued = Date.parse(head.issued_at);
  const expires = Date.parse(head.expires_at);
  if (expires - issued > EDGE_MAX_LIFETIME_S * 1000) return fail("lifetime_too_long");
  if (issued - options.nowMs > EDGE_MAX_CLOCK_SKEW_S * 1000) return fail("not_yet_valid");
  if (!(options.nowMs < expires)) return fail("expired");
  // State signed by a key that is no longer pinned is ignored, so a revoked key cannot lock clients out.
  const seen = options.seen && has(options.keys, options.seen.kid) ? options.seen : null;
  if (seen && head.generation < seen.generation) return fail("rolled_back");
  if (seen && head.generation === seen.generation && digest !== seen.digest) return fail("generation_conflict");
  return opened;
}

/** Shards carry no signature of their own: the signed head pins their exact bytes. */
export async function verifyEdgeShard(bytes: Uint8Array, expectedSha256: string): Promise<Result<EdgeShard>> {
  if (bytes.length > MAX_SHARD_BYTES) return fail("malformed");
  let digest: string;
  try {
    digest = await sha256Hex(bytes);
  } catch {
    return fail("crypto_unavailable");
  }
  if (digest !== expectedSha256) return fail("shard_mismatch");
  const shard = parseJson(bytes);
  if (!isObject(shard)) return fail("malformed");
  if (shard["v"] !== 2) return fail("unsupported_version");
  return isShard(shard) ? { ok: true, value: shard } : fail("malformed");
}

export async function edgeShardIndex(editionId: string, shardBits: number): Promise<number> {
  const digest = await subtle().digest("SHA-256", new TextEncoder().encode(editionId));
  return (new Uint8Array(digest)[0] ?? 0) >> (8 - shardBits);
}

export function edgeShardKey(sha256: string): string {
  return `${EDGE_SHARD_PREFIX}${sha256}.json`;
}

/** A verified head plus the shard of one edition. Reusable without a fetch until `max_stale_s` or expiry. */
export interface VerifiedEdgeCard {
  editionId: string;
  head: EdgeHeadPayload;
  shard: EdgeShard;
  verifiedAtMs: number;
}

export interface DecideOptions {
  nowMs: number;
  /**
   * Refs the live Plane C copy check returned for this physical card (`<ref_kid>.<hash>`). Pass them only after
   * that check succeeded. They let later plays notice a withdrawn copy without asking Plane C again.
   */
  copyRefs?: readonly string[];
}

export function decideCard(card: VerifiedEdgeCard, options: DecideOptions): EdgeVerdict {
  const { head, shard, editionId } = card;
  if (!(options.nowMs < Date.parse(head.expires_at))) return { status: "unavailable", reason: "expired" };
  const age = options.nowMs - card.verifiedAtMs;
  // A negative age means the device clock moved back, so the age is unknown.
  if (!(age >= 0 && age <= head.max_stale_s * 1000)) return { status: "unavailable", reason: "stale" };

  if (shard.withdrawn_editions.includes(editionId)) return { status: "withdrawn", scope: "edition" };
  const refs = options.copyRefs ?? [];
  const withdrawnRefs = has(shard.withdrawn_refs, editionId) ? (shard.withdrawn_refs[editionId] ?? []) : [];
  const prefix = `${shard.ref_kid}.`;
  if (refs.some((r) => r.startsWith(prefix) && withdrawnRefs.includes(r.slice(prefix.length)))) {
    return { status: "withdrawn", scope: "copy" };
  }
  const edition = has(shard.editions, editionId) ? shard.editions[editionId] : undefined;
  if (!edition) return { status: "unavailable", reason: "unknown_edition" };
  if (refs.length === 0) {
    return edition.generic_public ? { status: "active", edition } : { status: "copy_check_required", edition };
  }
  // Refs made with another key cannot be compared, so they prove nothing.
  return refs.every((r) => r.startsWith(prefix))
    ? { status: "active", edition }
    : { status: "copy_check_required", edition };
}

export interface CheckCardOptions {
  /** `EDGE_PUBLIC_BASE_URL`: the CDN hostname in front of the edge bucket. */
  baseUrl: string;
  editionId: string;
  keys: EdgePinnedKeys;
  copyRefs?: readonly string[];
  rollback?: EdgeRollbackStore;
  now?: () => number;
  fetch?: typeof fetch;
  timeoutMs?: number;
  ed25519Verify?: Ed25519Verify;
}

export interface CheckCardResult {
  verdict: EdgeVerdict;
  /** Present when both objects verified. Pass it to `decideCard` for replays. */
  card?: VerifiedEdgeCard;
}

/**
 * One scan: GET the head, GET one shard, decide. Never throws.
 *
 * If the CDN hands back a head that has expired or is older than one already seen, it asks once more under a
 * different cache key, which reaches the bucket. If another check on this device accepts a newer head while this one
 * is waiting, the whole check runs once more. Those are the only cases with more than two GETs.
 */
export async function checkCard(options: CheckCardOptions): Promise<CheckCardResult> {
  let result = await checkOnce(options);
  if (result === "overtaken") result = await checkOnce(options);
  return result === "overtaken" ? { verdict: { status: "unavailable", reason: "rolled_back" } } : result;
}

async function checkOnce(options: CheckCardOptions): Promise<CheckCardResult | "overtaken"> {
  const unavailable = (reason: EdgeUnavailableReason): CheckCardResult => ({
    verdict: { status: "unavailable", reason },
  });
  try {
    const now = options.now ?? Date.now;
    const seen = options.rollback ? await loadSeen(options.rollback) : null;
    const base = options.baseUrl.replace(/\/+$/, "");
    const getHead = async (query: string): Promise<Result<OpenedEdgeHead>> => {
      const bytes = await getBytes(`${base}/${EDGE_HEAD_KEY}${query}`, "no-cache", MAX_HEAD_BYTES, options);
      if (!bytes) return fail("network");
      return verifyEdgeHead(bytes, {
        keys: options.keys,
        nowMs: now(),
        seen,
        ...(options.ed25519Verify ? { ed25519Verify: options.ed25519Verify } : {}),
      });
    };
    let opened = await getHead("");
    if (!opened.ok && opened.reason === "rolled_back") opened = await getHead(`?fresh=g${seen?.generation ?? 0}`);
    else if (!opened.ok && opened.reason === "expired") {
      opened = await getHead(`?fresh=t${Math.floor(now() / 10_000)}`);
    }
    if (!opened.ok) return unavailable(opened.reason);
    const { head, kid, digest } = opened.value;
    const verifiedAtMs = now();
    if (options.rollback) await saveSeen(options.rollback, { kid, generation: head.generation, digest }, options.keys);

    const sha = head.shards[await edgeShardIndex(options.editionId, head.shard_bits)];
    if (sha === undefined) return unavailable("malformed");
    const shardBytes = await getBytes(`${base}/${edgeShardKey(sha)}`, "default", MAX_SHARD_BYTES, options);
    if (!shardBytes) return unavailable("network");
    const shard = await verifyEdgeShard(shardBytes, sha);
    if (!shard.ok) return unavailable(shard.reason);

    // Another check may have accepted a newer head, with a withdrawal in it, while this one was waiting.
    const latest = options.rollback ? await loadSeen(options.rollback) : null;
    if (latest && has(options.keys, latest.kid)) {
      if (latest.generation > head.generation) return "overtaken";
      if (latest.generation === head.generation && latest.digest !== digest) return unavailable("generation_conflict");
    }

    const card: VerifiedEdgeCard = { editionId: options.editionId, head, shard: shard.value, verifiedAtMs };
    const verdict = decideCard(card, {
      nowMs: now(),
      ...(options.copyRefs ? { copyRefs: options.copyRefs } : {}),
    });
    return { verdict, card };
  } catch {
    return unavailable("malformed");
  }
}

/**
 * Keeps the newest accepted head in `localStorage`, and in memory for when storage is blocked, full or damaged. Create
 * it once per page, not once per scan, or the copy in memory is lost.
 */
export function storageRollbackStore(
  storage: Pick<Storage, "getItem" | "setItem">,
  key = "rapt.edge.seen.v2",
): EdgeRollbackStore {
  let memory: EdgeSeenHead | null = null;
  const stored = (): EdgeSeenHead | null => {
    let value: unknown;
    try {
      value = JSON.parse(storage.getItem(key) ?? "null");
    } catch {
      return null;
    }
    return isObject(value) &&
      typeof value["kid"] === "string" &&
      typeof value["digest"] === "string" &&
      isCount(value["generation"])
      ? { kid: value["kid"], generation: value["generation"], digest: value["digest"] }
      : null;
  };
  return {
    load: () => {
      const saved = stored();
      return memory && (!saved || memory.generation > saved.generation) ? memory : saved;
    },
    save: (seen) => {
      memory = seen;
      storage.setItem(key, JSON.stringify(seen));
    },
  };
}

async function loadSeen(store: EdgeRollbackStore): Promise<EdgeSeenHead | null> {
  try {
    return await store.load();
  } catch {
    return null;
  }
}

const saving = new WeakMap<EdgeRollbackStore, Promise<void>>();

/** Load and save are two steps, so saves to one store run one after another. Two tabs can still interleave. */
function saveSeen(store: EdgeRollbackStore, seen: EdgeSeenHead, keys: EdgePinnedKeys): Promise<void> {
  const save = async (): Promise<void> => {
    try {
      const latest = await store.load();
      if (!latest || !has(keys, latest.kid) || latest.generation < seen.generation) await store.save(seen);
    } catch {
      // Storage is blocked: the next visit starts without rollback memory.
    }
  };
  const done = (saving.get(store) ?? Promise.resolve()).then(save);
  saving.set(store, done);
  return done;
}

async function getBytes(
  url: string,
  cache: RequestCache,
  maxBytes: number,
  options: CheckCardOptions,
): Promise<Uint8Array | null> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), options.timeoutMs ?? 4000);
  try {
    const res = await (options.fetch ?? fetch)(url, {
      cache,
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: abort.signal,
    });
    if (res.status !== 200) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    return bytes.length <= maxBytes ? bytes : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error("WebCrypto is unavailable");
  return s;
}

/** The default `Ed25519Verify`. Throws where WebCrypto has no Ed25519 (for example Safari 16). */
export async function webCryptoEd25519Verify(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  const key = await subtle().importKey("raw", publicKey as BufferSource, { name: "Ed25519" }, false, ["verify"]);
  return subtle().verify({ name: "Ed25519" }, key, signature as BufferSource, message as BufferSource);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await subtle().digest("SHA-256", bytes as BufferSource));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

function decodeBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  try {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isIsoTime(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function isHeadPayload(p: Record<string, unknown>): p is Record<string, unknown> & EdgeHeadPayload {
  return (
    isCount(p["generation"]) &&
    isCount(p["ledger_epoch"]) &&
    isCount(p["ledger_seq"]) &&
    isIsoTime(p["issued_at"]) &&
    isIsoTime(p["expires_at"]) &&
    Date.parse(p["expires_at"]) > Date.parse(p["issued_at"]) &&
    isCount(p["max_stale_s"]) &&
    isCount(p["shard_bits"]) &&
    p["shard_bits"] <= EDGE_MAX_SHARD_BITS &&
    Array.isArray(p["shards"]) &&
    p["shards"].length === 2 ** p["shard_bits"] &&
    p["shards"].every(isSha256)
  );
}

function isEdition(value: unknown): value is EdgeEdition {
  return (
    isObject(value) &&
    typeof value["design_id"] === "string" &&
    isSha256(value["bundle_sha256"]) &&
    typeof value["bundle_url"] === "string" &&
    value["bundle_url"].startsWith("https://") &&
    typeof value["min_shell_version"] === "string" &&
    typeof value["generic_public"] === "boolean" &&
    isCount(value["publication_rev"]) &&
    isCount(value["release_epoch"])
  );
}

function isShard(s: Record<string, unknown>): s is Record<string, unknown> & EdgeShard {
  return (
    typeof s["ref_kid"] === "string" &&
    isObject(s["editions"]) &&
    Object.values(s["editions"]).every(isEdition) &&
    isStringArray(s["withdrawn_editions"]) &&
    isObject(s["withdrawn_refs"]) &&
    Object.values(s["withdrawn_refs"]).every(isStringArray)
  );
}
