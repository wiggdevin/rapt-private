/**
 * Rapt edge manifest verifier, format v2.
 *
 * This file is meant to be COPIED into the public player. It has no imports and uses only WebCrypto, `fetch`
 * and `TextDecoder`, so it runs in browsers and in Node 22+. It holds no secret: it needs only public keys.
 * The one browser feature, IndexedDB, is passed in by the caller.
 *
 * Rule for every path: if the answer cannot be proven, the verdict is `unavailable`, never `active` or `withdrawn`.
 *
 * Contract, threat cases and rollout steps: docs/edge/manifest-v2.md. Test vectors: tests/edge/vectors/.
 */

export const EDGE_HEAD_KEY = "v2/head.json";
export const EDGE_SHARD_PREFIX = "v2/shards/";
export const EDGE_HEAD_TYP = "rapt-edge-head+jws";
/** A head that claims a longer life than this is refused, whatever its signature says. */
export const EDGE_MAX_LIFETIME_S = 600;
/** A verified card is never reused for longer than this, whatever the head says. */
export const EDGE_MAX_REUSE_S = 60;
/** How far ahead of the clock `issued_at` may be. Expiry gets no allowance. */
export const EDGE_MAX_CLOCK_SKEW_S = 120;
export const EDGE_MAX_SHARD_BITS = 8;
/** A longer shard is refused, whatever its digest. The publisher builds none. */
export const EDGE_MAX_SHARD_BYTES = 4 * 1024 * 1024;
const ENVELOPE_MEMBERS: readonly string[] = ["protected", "payload", "signature"];
const MAX_HEAD_BYTES = 128 * 1024;

/** An ES256 public key: the base64url `x` and `y` of its P-256 JWK. */
export interface EdgePublicKey {
  x: string;
  y: string;
}

/** Public keys by `kid`. Pin these in the player build. */
export type EdgePinnedKeys = Readonly<Record<string, EdgePublicKey>>;

export interface EdgeHeadPayload {
  v: 2;
  /** Goes up by at least one on every write of the head object. */
  generation: number;
  ledger_epoch: number;
  ledger_seq: number;
  issued_at: string;
  expires_at: string;
  /** Seconds a client may keep using a head it already verified. Values above `EDGE_MAX_REUSE_S` count as that. */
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
  /** False: personalised media. It plays only with a live entitlement. */
  generic_public: boolean;
  publication_rev: number;
  release_epoch: number;
}

export interface EdgeShard {
  v: 2;
  editions: Record<string, EdgeEdition>;
  withdrawn_editions: string[];
  /** Something about these could not be proven, so they do not play. Not the same as withdrawn. */
  unavailable_editions: string[];
  /**
   * Ref key id, then edition id, to keyed hashes of withdrawn copies and deleted orders. A key id is listed even when
   * it has no hashes: that is what tells a player its ref can be checked here.
   */
  withdrawn_refs: Record<string, Record<string, string[]>>;
  /**
   * For the publisher only: restrictions with no name under a newer ref key. Their editions are in
   * `unavailable_editions` too, so a player has nothing to do here. Left out when there are none.
   */
  unresolved_refs?: Record<string, Record<string, string[]>>;
  /** For the publisher only, as above: editions with a copy or order row that nobody could read. */
  unreadable_rows?: string[];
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
  | "unknown_edition"
  /** The publisher could not prove this edition's restrictions. */
  | "edition_unavailable"
  /** No identity, an incomplete one, or one that is too weak for this edition. */
  | "identity_required"
  /** The ref was made with a key this manifest does not cover. */
  | "identity_outdated"
  /** The live entitlement check gave no usable answer. */
  | "entitlement_unavailable"
  | "entitlement_refused"
  /** The rollback store failed, so rollback cannot be ruled out. */
  | "storage";

export type EdgeVerdict =
  | { status: "active"; edition: EdgeEdition }
  | { status: "withdrawn"; scope: "edition" | "copy" }
  /** Show "temporarily unavailable". */
  | { status: "unavailable"; reason: EdgeUnavailableReason };

/** The newest head of one signing key that this client has read: its high-water mark. The signature is not part of it. */
export interface EdgeSeenHead {
  kid: string;
  generation: number;
  ledgerEpoch: number;
  ledgerSeq: number;
  /** Hex SHA-256 of the signed payload bytes. */
  digest: string;
}

/** If either method throws, the verdict is `unavailable`. */
export interface EdgeRollbackStore {
  /** One mark for each signing key. Empty on a first visit. */
  load(): readonly EdgeSeenHead[] | Promise<readonly EdgeSeenHead[]>;
  /**
   * A save never lowers or drops a stored mark: other tabs write to the same place, their saves can arrive in any order,
   * and an older player may pin other keys. So read what is stored, take `mergeSeen(stored, marks)` and write that, as
   * one step that nothing can come between.
   */
  save(marks: readonly EdgeSeenHead[]): void | Promise<void>;
}

/** The answer of the live entitlement check for one personalised card, read from the ledger's primary. */
export type EdgeEntitlement =
  | {
      status: "entitled";
      editionId: string;
      /** Both are needed, so that a withdrawal in the manifest is noticed even if the live check missed it. */
      copyRef: string;
      orderRef: string;
      /** The ledger position the check read. Older than the manifest's is refused. */
      ledgerEpoch: number;
      ledgerSeq: number;
    }
  | { status: "withdrawn" }
  | { status: "not_entitled" };

export interface EdgeEntitlementPort {
  check(request: { editionId: string; signal: AbortSignal }): Promise<EdgeEntitlement>;
}

/** What the person is holding. Never fall back to `public_preview` because a copy could not be identified. */
export type EdgeIdentity =
  /** A preview that is not tied to a card. */
  | { kind: "public_preview" }
  /** One printed card of a generic edition. `copyRef` is `<ref key id>.<hash>`. */
  | { kind: "physical_copy"; copyRef: string }
  | { kind: "personalized"; entitlement: EdgeEntitlementPort };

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
): Promise<Result<OpenedEdgeHead>> {
  if (bytes.length > MAX_HEAD_BYTES) return fail("malformed");
  const envelope = parseJson(bytes);
  if (!isObject(envelope)) return fail("malformed");
  // JWS also has an unsigned `header` and a list of `signatures`. Nothing here reads them, so nobody may add them.
  if (Object.keys(envelope).some((member) => !ENVELOPE_MEMBERS.includes(member))) return fail("malformed");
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
  if (header["alg"] !== "ES256" || header["typ"] !== EDGE_HEAD_TYP || has(header, "crit")) {
    return fail("unsupported_version");
  }
  const kid = header["kid"];
  if (typeof kid !== "string" || !has(keys, kid)) return fail("unknown_key");
  const publicKey = keys[kid];
  if (!isPublicKey(publicKey)) return fail("unknown_key");
  // Always r then s, 32 bytes each (RFC 7518, 3.4). A DER signature is refused.
  if (signature.length !== 64) return fail("bad_signature");

  const message = new TextEncoder().encode(`${header64}.${payload64}`);
  let valid: boolean;
  let digest: string;
  try {
    valid = await webCryptoEs256Verify(publicKey, message, signature);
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
  /** The later of the device clock and the response's `Date`. */
  nowMs: number;
  /** From the rollback store; null on a first visit. */
  seen: EdgeSeenHead | null;
}

export async function verifyEdgeHead(
  bytes: Uint8Array,
  options: VerifyEdgeHeadOptions,
): Promise<Result<OpenedEdgeHead>> {
  // Before the first wait: the caller may change its object during it.
  const own = { ...options, seen: options.seen && { ...options.seen } };
  const opened = await openEdgeHead(bytes, own.keys);
  return opened.ok ? checkHead(opened.value, own) : opened;
}

function checkHead(opened: OpenedEdgeHead, options: VerifyEdgeHeadOptions): Result<OpenedEdgeHead> {
  const { head, digest } = opened;
  const issued = Date.parse(head.issued_at);
  const expires = Date.parse(head.expires_at);
  if (expires - issued > EDGE_MAX_LIFETIME_S * 1000) return fail("lifetime_too_long");
  if (issued - options.nowMs > EDGE_MAX_CLOCK_SKEW_S * 1000) return fail("not_yet_valid");
  if (!(options.nowMs < expires)) return fail("expired");
  const order = compareToSeen(head, digest, options.seen, options.keys);
  return order === "ok" ? { ok: true, value: opened } : fail(order);
}

function compareToSeen(
  head: EdgeHeadPayload,
  digest: string,
  seen: EdgeSeenHead | null,
  keys: EdgePinnedKeys,
): "ok" | "rolled_back" | "generation_conflict" {
  // State signed by a key that is no longer pinned is ignored, so a revoked key cannot lock clients out.
  if (!seen || !has(keys, seen.kid)) return "ok";
  // Each number on its own: a new generation must not carry an older view of the ledger.
  if (
    head.generation < seen.generation ||
    head.ledger_epoch < seen.ledgerEpoch ||
    head.ledger_seq < seen.ledgerSeq
  ) {
    return "rolled_back";
  }
  return head.generation === seen.generation && digest !== seen.digest ? "generation_conflict" : "ok";
}

/** Shards carry no signature of their own: the signed head pins their exact bytes. */
export async function verifyEdgeShard(
  bytes: Uint8Array,
  expectedSha256: string,
  maxBytes = EDGE_MAX_SHARD_BYTES,
): Promise<Result<EdgeShard>> {
  if (bytes.length > maxBytes) return fail("malformed");
  // The caller can change its buffer during the wait. Not `slice()`: some byte types share memory with it.
  const own = new Uint8Array(bytes);
  let digest: string;
  try {
    digest = await sha256Hex(own);
  } catch {
    return fail("crypto_unavailable");
  }
  if (digest !== expectedSha256) return fail("shard_mismatch");
  const shard = parseJson(own);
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

/** A verified head plus the shard of one edition. Pass it to `replayCard` to play again without a fetch. */
export interface VerifiedEdgeCard {
  editionId: string;
  head: EdgeHeadPayload;
  /** Hex SHA-256 of the signed payload. With the generation and the ledger sequence, this names the head. */
  digest: string;
  shard: EdgeShard;
  /** Device clock when the head's response arrived. */
  verifiedAtMs: number;
  /** The same moment on `elapsedMs`. */
  verifiedAtElapsedMs: number;
  /** How far the device clock was behind at that moment, as far as any response has shown. Never negative. */
  clockOffsetMs: number;
}

export interface ReplayCardOptions {
  identity: EdgeIdentity;
  keys: EdgePinnedKeys;
  /** The same store as for `checkCard`: it knows whether a newer head was seen since. */
  rollback: EdgeRollbackStore;
  now?: () => number;
  /** A timer that clock corrections do not move. Default `performance.now()`. */
  elapsedMs?: () => number;
  /** For each request and for the entitlement check. Default 4000. */
  timeoutMs?: number;
}

export interface CheckCardOptions extends ReplayCardOptions {
  /** `EDGE_PUBLIC_BASE_URL`: the CDN hostname in front of the edge bucket. */
  baseUrl: string;
  editionId: string;
  fetch?: typeof fetch;
}

export interface CheckCardResult {
  verdict: EdgeVerdict;
  /** Present when both objects verified. */
  card?: VerifiedEdgeCard;
}

/**
 * One scan: GET the head, GET one shard, decide. Never throws. Only `personalized` asks a live service.
 *
 * If the CDN hands back a head that has expired or is older than one already seen, or a shard with the wrong bytes, it
 * asks once more under a different cache key. That asks for a fresh copy, but it does not prove that the bucket answered.
 * If another check on this device accepts a newer head while this one is waiting, the whole check runs once more. Those
 * are the only cases with more than two GETs.
 */
export async function checkCard(options: CheckCardOptions): Promise<CheckCardResult> {
  try {
    const own = ownOptions(options);
    const result = (await checkOnce(own)) ?? (await checkOnce(own));
    return result ?? { verdict: unavailable("rolled_back") };
  } catch (error) {
    return { verdict: unavailable(error === STORAGE_FAILED ? "storage" : "malformed") };
  }
}

/**
 * Decides again from a card that `checkCard` returned, without a GET. It answers `unavailable` once the card is 60 s old,
 * has expired, or a newer head was seen on this device; then call `checkCard`. Never throws. The signature is not checked
 * again, so pass the card on as it came.
 */
export async function replayCard(card: VerifiedEdgeCard, options: ReplayCardOptions): Promise<EdgeVerdict> {
  try {
    return (await decide(card, ownOptions(options))) ?? unavailable("rolled_back");
  } catch (error) {
    return unavailable(error === STORAGE_FAILED ? "storage" : "malformed");
  }
}

/** A player may reuse one options object for its next scan while this one is still waiting. */
const ownOptions = <T extends ReplayCardOptions>(options: T): T => ({
  ...options,
  identity: options.identity && { ...options.identity },
});

const unavailable = (reason: EdgeUnavailableReason): EdgeVerdict => ({ status: "unavailable", reason });

/** With a copy: whatever the caller does to it, the card still replays what was signed. */
const active = (edition: EdgeEdition): EdgeVerdict => ({ status: "active", edition: { ...edition } });

/** When a response arrived. The three are read in one step, so that a clock change cannot come between them. */
interface Arrival {
  /** Device clock. */
  clockMs: number;
  timerMs: number;
  /** The latest time it can be: the device clock, the response's `Date`, or an earlier arrival plus the time since. */
  latestMs: number;
}

/** The clock can be set back and the timer can stop while the device sleeps, so the larger one counts. */
const sinceMs = (at: Pick<Arrival, "clockMs" | "timerMs">, clockMs: number, timerMs: number): number =>
  Math.max(clockMs - at.clockMs, timerMs - at.timerMs);

/** Null when a newer head was accepted while this one was in use. */
async function checkOnce(options: CheckCardOptions): Promise<CheckCardResult | null> {
  const now = options.now ?? Date.now;
  const seen = await loadSeen(options.rollback, options.keys);
  const base = options.baseUrl.replace(/\/+$/, "");
  const latest = (at: Arrival): number => at.latestMs + sinceMs(at, now(), elapsed(options));
  let last: Arrival | null = null;
  const get = async (path: string, cache: RequestCache, maxBytes: number) => {
    const got = await getBytes(`${base}/${path}`, cache, maxBytes, options, last);
    if (got) last = got.at;
    return got;
  };
  const freshTime = () => `?fresh=t${Math.floor(now() / 10_000)}`;

  const getHead = async (query: string): Promise<Result<OpenedEdgeHead & { at: Arrival }>> => {
    const got = await get(`${EDGE_HEAD_KEY}${query}`, "no-cache", MAX_HEAD_BYTES);
    if (!got) return fail("network");
    const read = await openEdgeHead(got.bytes, options.keys);
    if (!read.ok) return read;
    const checked = checkHead(read.value, { keys: options.keys, nowMs: latest(got.at), seen });
    // A head that this clock refuses still proves that older ones are out of date.
    if (checked.ok || checked.reason === "not_yet_valid" || checked.reason === "expired") {
      await saveSeen(options.rollback, seenHead(read.value));
    }
    return checked.ok ? { ok: true, value: { ...checked.value, at: got.at } } : checked;
  };
  let opened = await getHead("");
  if (!opened.ok && opened.reason === "rolled_back") opened = await getHead(`?fresh=g${seen?.generation ?? 0}`);
  else if (!opened.ok && opened.reason === "expired") opened = await getHead(freshTime());
  if (!opened.ok) return { verdict: unavailable(opened.reason) };
  const { head, digest, at } = opened.value;

  const sha = head.shards[await edgeShardIndex(options.editionId, head.shard_bits)];
  if (sha === undefined) return { verdict: unavailable("malformed") };
  let clockOffsetMs = at.latestMs - at.clockMs;
  const getShard = async (query: string): Promise<Result<EdgeShard>> => {
    const got = await get(`${edgeShardKey(sha)}${query}`, "default", EDGE_MAX_SHARD_BYTES);
    if (!got) return fail("network");
    // Its `Date` can show that the clock was further behind than the head's response did.
    const behindMs = got.at.latestMs - (at.clockMs + sinceMs(at, got.at.clockMs, got.at.timerMs));
    clockOffsetMs = Math.max(clockOffsetMs, behindMs);
    return verifyEdgeShard(got.bytes, sha);
  };
  let shard = await getShard("");
  // Shards are cached for a year, so a damaged copy would outlive its repair in the bucket.
  if (!shard.ok && shard.reason === "shard_mismatch") shard = await getShard(freshTime());
  if (!shard.ok) return { verdict: unavailable(shard.reason) };

  const card: VerifiedEdgeCard = {
    editionId: options.editionId,
    head,
    digest,
    shard: shard.value,
    verifiedAtMs: at.clockMs,
    verifiedAtElapsedMs: at.timerMs,
    clockOffsetMs,
  };
  const verdict = await decide(card, options);
  return verdict && { verdict, card };
}

/** Null when a newer head was accepted since the card was verified. */
async function decide(card: VerifiedEdgeCard, options: ReplayCardOptions): Promise<EdgeVerdict | null> {
  const before = await standing(card, options);
  if (before !== "current") return before === "overtaken" ? null : unavailable(before);
  const verdict = decideFromManifest(card, options.identity);
  if (verdict.status !== "ask") return verdict;
  const answer = await askEntitlement(verdict.entitlement, card.editionId, options.timeoutMs);
  const entitled = decideEntitlement(card, answer);
  // The live check took time: the card may have expired, or a withdrawal may have arrived.
  const after = await standing(card, options);
  if (after !== "current") return after === "overtaken" ? null : unavailable(after);
  return entitled;
}

async function standing(
  card: VerifiedEdgeCard,
  options: ReplayCardOptions,
): Promise<"current" | "overtaken" | EdgeUnavailableReason> {
  const seen = await loadSeen(options.rollback, options.keys);
  // After the wait for the store, not before it.
  const clockMs = (options.now ?? Date.now)();
  const clockAge = clockMs - card.verifiedAtMs;
  const age = sinceMs({ clockMs: card.verifiedAtMs, timerMs: card.verifiedAtElapsedMs }, clockMs, elapsed(options));
  if (!(card.verifiedAtMs + age + card.clockOffsetMs < Date.parse(card.head.expires_at))) return "expired";
  // A negative clock age means the clock was set back since, so nothing it says is certain.
  if (!(clockAge >= 0 && age <= Math.min(card.head.max_stale_s, EDGE_MAX_REUSE_S) * 1000)) return "stale";
  const order = compareToSeen(card.head, card.digest, seen, options.keys);
  if (order === "rolled_back") return "overtaken";
  return order === "ok" ? "current" : order;
}

function elapsed(options: ReplayCardOptions): number {
  return options.elapsedMs ? options.elapsedMs() : (globalThis.performance?.now() ?? 0);
}

function decideFromManifest(
  card: VerifiedEdgeCard,
  identity: EdgeIdentity | undefined,
): EdgeVerdict | { status: "ask"; entitlement: EdgeEntitlementPort } {
  const { shard, editionId } = card;
  if (shard.withdrawn_editions.includes(editionId)) return { status: "withdrawn", scope: "edition" };
  if (shard.unavailable_editions.includes(editionId)) return unavailable("edition_unavailable");
  const edition = has(shard.editions, editionId) ? shard.editions[editionId] : undefined;
  if (!edition) return unavailable("unknown_edition");
  // This file is copied into plain JavaScript, so nothing below trusts the types. Each `active` names its case.
  switch (identity?.kind) {
    case "public_preview":
      return edition.generic_public ? active(edition) : unavailable("identity_required");
    case "physical_copy": {
      const ref = refStatus(shard, editionId, identity.copyRef);
      if (ref === "withdrawn") return { status: "withdrawn", scope: "copy" };
      if (ref !== "clear") return unavailable(ref);
      return edition.generic_public ? active(edition) : unavailable("identity_required");
    }
    case "personalized":
      return { status: "ask", entitlement: identity.entitlement };
    default:
      return unavailable("identity_required");
  }
}

function decideEntitlement(card: VerifiedEdgeCard, answer: EdgeEntitlement | null): EdgeVerdict {
  if (answer?.status === "withdrawn") return { status: "withdrawn", scope: "copy" };
  if (answer?.status === "not_entitled") return unavailable("entitlement_refused");
  const { shard, editionId, head } = card;
  if (
    answer?.status !== "entitled" ||
    answer.editionId !== editionId ||
    !isCount(answer.ledgerEpoch) ||
    !isCount(answer.ledgerSeq) ||
    // The live check saw an older ledger than the manifest did, so it proves nothing.
    answer.ledgerEpoch < head.ledger_epoch ||
    answer.ledgerSeq < head.ledger_seq
  ) {
    return unavailable("entitlement_unavailable");
  }
  const refs = [refStatus(shard, editionId, answer.copyRef), refStatus(shard, editionId, answer.orderRef)];
  if (refs.includes("withdrawn")) return { status: "withdrawn", scope: "copy" };
  const problem = refs.find((r) => r !== "clear" && r !== "withdrawn");
  if (problem === "identity_required" || problem === "identity_outdated") return unavailable(problem);
  const edition = has(shard.editions, editionId) ? shard.editions[editionId] : undefined;
  return edition ? active(edition) : unavailable("unknown_edition");
}

function refStatus(
  shard: EdgeShard,
  editionId: string,
  ref: unknown,
): "clear" | "withdrawn" | "identity_required" | "identity_outdated" {
  const parts = typeof ref === "string" ? /^([0-9a-f]{8})\.([A-Za-z0-9_-]{16})$/.exec(ref) : null;
  const [, refKid, hash] = parts ?? [];
  if (refKid === undefined || hash === undefined) return "identity_required";
  const byEdition = has(shard.withdrawn_refs, refKid) ? shard.withdrawn_refs[refKid] : undefined;
  // Refs made with another key cannot be compared, so they prove nothing.
  if (!byEdition) return "identity_outdated";
  return has(byEdition, editionId) && byEdition[editionId]?.includes(hash) ? "withdrawn" : "clear";
}

/** Null for an error, a timeout or no answer. */
async function askEntitlement(
  port: EdgeEntitlementPort,
  editionId: string,
  timeoutMs = 4000,
): Promise<EdgeEntitlement | null> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      abort.abort();
      resolve(null);
    }, timeoutMs);
  });
  try {
    return await Promise.race([port.check({ editionId, signal: abort.signal }), timeout]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Keeps the mark for the life of the page only. Use it where there is no storage at all. */
export function memoryRollbackStore(): EdgeRollbackStore {
  let memory: readonly EdgeSeenHead[] = [];
  return {
    load: () => mergeSeen(memory, []),
    save: (marks) => {
      memory = mergeSeen(memory, marks);
    },
  };
}

/** Its own database, so that no other build writes to it. A new format needs a new name, not a new version number. */
const MARKS_DB = "rapt.edge.marks.v3";
const MARKS = "marks";
/** Where builds before this one kept their marks, in `localStorage`. Only read. */
const OLDER_MARKS_KEY = "rapt.edge.seen.v2";

/**
 * Keeps the marks in IndexedDB: `indexedDbRollbackStore(() => indexedDB, () => localStorage)`. Create it once per
 * page, not once per scan. It takes functions, because reading either name can throw.
 *
 * - Every load and save reads, merges and writes in one `readwrite` transaction. The browser runs those one at a
 *   time for all tabs, so no mark goes down.
 * - Marks that an older build left in `localStorage` are taken over if they are higher, on every load. That key is never
 *   written, and older builds do not know this database.
 * - The highest marks that it has read or was given stay in the memory of the page, and every answer includes them.
 * - Where there is no IndexedDB, or it does not open, a first visitor must still get an answer: only that memory protects
 *   the page then. The same goes for a write that fails.
 * - A database that opens but cannot be read may hold a higher mark. Nothing is written, and the call throws.
 */
export function indexedDbRollbackStore(
  factory: () => Pick<IDBFactory, "open">,
  older: () => Pick<Storage, "getItem">,
  timeoutMs = 1000,
): EdgeRollbackStore {
  let opening: Promise<IDBDatabase | null> | null = null;
  /** Zero after an `open` that took too long, so that not every call waits for it again. */
  let patienceMs = timeoutMs;
  /** The database was there, and its marks are not known. */
  let unread = false;
  let memory: readonly EdgeSeenHead[] = [];

  const open = (): Promise<IDBDatabase | null> => {
    const attempt = new Promise<IDBDatabase | null>((resolve) => {
      const request = factory().open(MARKS_DB, 1);
      request.onupgradeneeded = () => void request.result.createObjectStore(MARKS);
      request.onerror = () => resolve(null);
      request.onsuccess = () => {
        const db = request.result;
        const close = () => {
          db.close();
          if (opening === attempt) opening = null;
        };
        db.onclose = close;
        db.onversionchange = close;
        resolve(db);
      };
    }).catch(() => null);
    void attempt.then((db) => {
      patienceMs = timeoutMs;
      if (!db && opening === attempt) opening = null;
    });
    return attempt;
  };

  const connect = async (): Promise<IDBDatabase | null> => {
    opening ??= open();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLate = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        patienceMs = 0;
        resolve(null);
      }, patienceMs);
    });
    try {
      return await Promise.race([opening, tooLate]);
    } finally {
      clearTimeout(timer);
    }
  };

  const olderMarks = (): EdgeSeenHead[] => {
    try {
      // First one mark, later a list. Marks without a ledger position are from Ed25519 keys, which no build pins now.
      const value: unknown = JSON.parse(older().getItem(OLDER_MARKS_KEY) ?? "[]");
      return seenHeads(Array.isArray(value) ? value : [value]);
    } catch {
      return [];
    }
  };

  const raise = async (marks: readonly EdgeSeenHead[]): Promise<readonly EdgeSeenHead[]> => {
    memory = mergeSeen(memory, [...olderMarks(), ...marks]);
    // A phone can drop the connection of a page in the background, so the second try has a new one.
    for (let retry = false; ; retry = true) {
      const db = await connect();
      if (!db) {
        if (unread) throw STORAGE_FAILED;
        return mergeSeen(memory, []);
      }
      try {
        // Another tab may have written a higher mark since the last load.
        const all = await raiseStored(db, memory, timeoutMs);
        unread = false;
        memory = mergeSeen(memory, all);
        return mergeSeen(memory, []);
      } catch (error) {
        unread = true;
        opening = null;
        db.close();
        if (retry) throw error;
      }
    }
  };
  return { load: () => raise([]), save: async (marks) => void (await raise(marks)) };
}

/** Raises the stored marks in one transaction and returns them. Throws, and writes nothing, if they cannot be read. */
function raiseStored(
  db: IDBDatabase,
  marks: readonly EdgeSeenHead[],
  timeoutMs: number,
): Promise<readonly EdgeSeenHead[]> {
  return new Promise((resolve, reject) => {
    let all: EdgeSeenHead[] | null = null;
    const transaction = db.transaction(MARKS, "readwrite");
    const end = () => {
      clearTimeout(timer);
      // Once they were read, a failed write loses nothing that this page does not know.
      if (all) resolve(all);
      else reject(STORAGE_FAILED);
    };
    const timer = setTimeout(() => {
      end();
      try {
        // It would keep every other tab waiting.
        transaction.abort();
      } catch {
        // It has just ended.
      }
    }, timeoutMs);
    transaction.oncomplete = end;
    transaction.onabort = end;
    const store = transaction.objectStore(MARKS);
    const read = store.get(MARKS);
    // No `await` from here to `put`: it would let the transaction end. After an error it aborts by itself.
    read.onsuccess = () => {
      const stored = seenHeads(read.result);
      const merged = mergeSeen(stored, marks);
      all = merged;
      if (merged.some((mark, i) => !sameSeen(stored[i], mark))) store.put(merged, MARKS);
    };
  });
}

const STORAGE_FAILED = new Error("The rollback store failed");

/** The marks of each store as this page knows them. They hold even when the store cannot save. */
const known = new WeakMap<EdgeRollbackStore, readonly EdgeSeenHead[]>();

const seenHead = ({ head, kid, digest }: OpenedEdgeHead): EdgeSeenHead => ({
  kid,
  generation: head.generation,
  ledgerEpoch: head.ledger_epoch,
  ledgerSeq: head.ledger_seq,
  digest,
});

/** The higher of each number. Key and digest are those of the higher generation, or of `a` when both are equal. */
const higher = (a: EdgeSeenHead, b: EdgeSeenHead): EdgeSeenHead => ({
  ...(b.generation > a.generation ? b : a),
  ledgerEpoch: Math.max(a.ledgerEpoch, b.ledgerEpoch),
  ledgerSeq: Math.max(a.ledgerSeq, b.ledgerSeq),
});

/**
 * Joins two lists of marks. The marks of different keys never mix: whoever has a leaked key can sign any number, and
 * that must stop counting when the key is no longer pinned. The result holds copies only.
 */
export function mergeSeen(a: readonly EdgeSeenHead[], b: readonly EdgeSeenHead[]): EdgeSeenHead[] {
  const byKid = new Map<string, EdgeSeenHead>();
  for (const mark of [...a, ...b]) {
    const before = byKid.get(mark.kid);
    byKid.set(mark.kid, before ? higher(before, mark) : { ...mark });
  }
  return [...byKid.values()];
}

const sameSeen = (a: EdgeSeenHead | undefined, b: EdgeSeenHead): boolean =>
  a?.kid === b.kid &&
  a.digest === b.digest &&
  a.generation === b.generation &&
  a.ledgerEpoch === b.ledgerEpoch &&
  a.ledgerSeq === b.ledgerSeq;

/** Copies of the marks in a stored value. Damaged ones are left out. */
const seenHeads = (value: unknown): EdgeSeenHead[] =>
  Array.isArray(value) ? value.filter(isSeenHead).map((mark) => ({ ...mark })) : [];

async function loadStored(store: EdgeRollbackStore): Promise<EdgeSeenHead[]> {
  try {
    return seenHeads(await store.load());
  } catch {
    throw STORAGE_FAILED;
  }
}

/** Raises this page's marks. They never go down, whatever the store says later. */
function remember(store: EdgeRollbackStore, marks: readonly EdgeSeenHead[]): readonly EdgeSeenHead[] {
  const all = mergeSeen(known.get(store) ?? [], marks);
  known.set(store, all);
  return all;
}

/** The highest mark over all pinned keys, from this page and every other one that shares the store. */
async function loadSeen(store: EdgeRollbackStore, keys: EdgePinnedKeys): Promise<EdgeSeenHead | null> {
  const [first, ...rest] = remember(store, await loadStored(store)).filter((mark) => has(keys, mark.kid));
  return first ? rest.reduce(higher, first) : null;
}

const saving = new WeakMap<EdgeRollbackStore, Promise<void>>();

/** Load and save are two steps, so saves to one store object run one after another. The store covers other tabs. */
function saveSeen(store: EdgeRollbackStore, seen: EdgeSeenHead): Promise<void> {
  remember(store, [seen]);
  const save = async (): Promise<void> => {
    const stored = await loadStored(store);
    const marks = mergeSeen(stored, remember(store, stored));
    if (marks.length === stored.length && marks.every((mark, i) => sameSeen(stored[i], mark))) return;
    try {
      // These are copies, so a store that changes what it holds does not change what this page knows.
      await store.save(marks);
    } catch {
      throw STORAGE_FAILED;
    }
  };
  const done = (saving.get(store) ?? Promise.resolve()).then(save);
  saving.set(store, done.catch(() => {}));
  return done;
}

/** Cross-origin, a response has a readable `Date` only if the server exposes that header. */
async function getBytes(
  url: string,
  cache: RequestCache,
  maxBytes: number,
  options: CheckCardOptions,
  earlier: Arrival | null,
): Promise<{ bytes: Uint8Array; at: Arrival } | null> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), options.timeoutMs ?? 4000);
  try {
    const res = await (options.fetch ?? fetch)(url, {
      cache,
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: abort.signal,
    });
    // Before the next `await`: whatever happens to the clock from here on, this moment is known.
    const clockMs = (options.now ?? Date.now)();
    const timerMs = elapsed(options);
    const latestMs = Math.max(
      clockMs,
      Date.parse(res.headers.get("date") ?? "") || clockMs,
      earlier ? earlier.latestMs + sinceMs(earlier, clockMs, timerMs) : clockMs,
    );
    if (res.status !== 200) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    return bytes.length <= maxBytes ? { bytes, at: { clockMs, timerMs, latestMs } } : null;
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

/** ECDSA on P-256 with SHA-256, over a raw 64-byte r and s. Throws where WebCrypto is missing. */
export async function webCryptoEs256Verify(
  publicKey: EdgePublicKey,
  message: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  const jwk = { kty: "EC", crv: "P-256", x: publicKey.x, y: publicKey.y };
  const key = await subtle().importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const algorithm = { name: "ECDSA", hash: "SHA-256" };
  return subtle().verify(algorithm, key, signature as BufferSource, message as BufferSource);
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

function isPublicKey(value: unknown): value is EdgePublicKey {
  const is32Bytes = (v: unknown) => typeof v === "string" && decodeBase64Url(v)?.length === 32;
  return isObject(value) && is32Bytes(value["x"]) && is32Bytes(value["y"]);
}

function isSeenHead(value: unknown): value is EdgeSeenHead {
  return (
    isObject(value) &&
    typeof value["kid"] === "string" &&
    typeof value["digest"] === "string" &&
    isCount(value["generation"]) &&
    isCount(value["ledgerEpoch"]) &&
    isCount(value["ledgerSeq"])
  );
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
    isObject(s["editions"]) &&
    Object.values(s["editions"]).every(isEdition) &&
    isStringArray(s["withdrawn_editions"]) &&
    isStringArray(s["unavailable_editions"]) &&
    isRefHashes(s["withdrawn_refs"]) &&
    (s["unresolved_refs"] === undefined || isRefHashes(s["unresolved_refs"])) &&
    (s["unreadable_rows"] === undefined || isStringArray(s["unreadable_rows"]))
  );
}

function isRefHashes(value: unknown): value is Record<string, Record<string, string[]>> {
  return isObject(value) && Object.values(value).every((e) => isObject(e) && Object.values(e).every(isStringArray));
}
