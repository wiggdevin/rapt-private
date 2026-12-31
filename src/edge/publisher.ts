import {
  buildEdgeContent,
  buildEdgeShards,
  carryRestrictions,
  edgeShardsAt,
  mergeShards,
  warn,
  type EdgeShardObject,
  type EdgeWarning,
  type EdgeWarnings,
  type LedgerPosition,
  type LedgerReadPort,
  type LedgerSnapshot,
} from "./content.js";
import { EdgeStoreError, type EdgeObjectStore, type EdgePutCondition, type ObjectInfoPort } from "./r2.js";
import { EdgePublishRefusedError, type EdgePublishRefusal } from "./refusal.js";
import type { EdgeRefDeriver } from "./refs.js";
import { sha256Hex } from "./sigv4.js";
import { buildEdgeJwks, type EdgePublicJwk, type EdgeSigner } from "./signer.js";
import {
  EDGE_HEAD_KEY,
  EDGE_MAX_LIFETIME_S,
  EDGE_MAX_REUSE_S,
  edgeShardKey,
  openEdgeHead,
  verifyEdgeShard,
  type EdgeHeadPayload,
  type EdgePinnedKeys,
  type EdgeShard,
} from "./verifier.js";

/** Why each value: docs/edge/manifest-v2.md, "Cache rules". */
export const EDGE_HEAD_CACHE_CONTROL = "public, max-age=0, s-maxage=30, must-revalidate";
export const EDGE_SHARD_CACHE_CONTROL = "public, max-age=31536000, immutable";
export const EDGE_JWKS_CACHE_CONTROL = "public, max-age=300, must-revalidate";
export const EDGE_JWKS_KEY = "v2/jwks.json";
const JSON_TYPE = "application/json";
/** How far the database clock and this server's clock may differ before a read no longer counts as fresh. */
const MAX_LEDGER_READ_SKEW_MS = 10_000;
/**
 * How long a publication may take, from the start of the run until the head is out. The documented time until a
 * withdrawal arrives counts on it, so a slower one is reported. See "How long a withdrawal takes".
 */
export const EDGE_PUBLICATION_BUDGET_MS = 15_000;
/** Shard requests in flight at once. */
const BATCH = 8;

/** Lost every race or hit storage errors on every attempt. The public head is still valid until it expires. */
export class EdgePublishFailedError extends Error {
  constructor(readonly attempts: number, readonly lastError: string) {
    super(`Edge publish gave up after ${attempts} attempts: ${lastError}`);
    this.name = "EdgePublishFailedError";
  }
}

export interface EdgePublishResult {
  status: "published" | "unchanged";
  generation: number;
  ledgerEpoch: number;
  ledgerSeq: number;
  expiresAt: string;
  shardBits: number;
  shardsUploaded: number;
  /** From the start of this run until the head was out. The check of the shards afterwards is not in it. */
  publicationMs: number;
  /** Counts only. Alert on any of these. */
  warnings: EdgeWarnings;
}

/** Counts only: no edition, copy or order id. */
export interface EdgeAlert {
  code: EdgeWarning | EdgePublishRefusal | "publish_failed";
  count: number;
}

export interface EdgePublisherOptions {
  store: EdgeObjectStore & ObjectInfoPort;
  ledger: LedgerReadPort;
  signer: EdgeSigner;
  refs: EdgeRefDeriver;
  /** During a change of EDGE_MANIFEST_SIGNING_KEY: the old key, until no player holds a ref made with it. */
  previousRefs?: readonly EdgeRefDeriver[];
  /** Called for every warning, refusal and failure. It must reach a person: some of these turn cards off. */
  alert: (alert: EdgeAlert) => void;
  /** Public keys of every kid whose head may currently be in the bucket: this signer's, plus the old one in a rotation. */
  trustedKeys: EdgePinnedKeys;
  ttlSeconds?: number;
  maxStaleSeconds?: number;
  /** An identical head younger than this is left alone. Must be below the heartbeat interval. */
  refreshAfterSeconds?: number;
  maxAttempts?: number;
  now?: () => number;
  /** A timer that clock corrections do not move, for the publication budget. Default `performance.now()`. */
  elapsedMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

interface Landed {
  result: Omit<EdgePublishResult, "publicationMs">;
  shards: readonly EdgeShardObject[];
}

interface CurrentHead {
  etag: string;
  kid: string;
  digest: string;
  head: EdgeHeadPayload;
}

/**
 * Publishes the edge manifest: immutable shards first, then one compare-and-swap on the head object.
 *
 * Call `publishNow()` right after every ledger commit that changes entitlement, and `publish()` on a 60 second
 * heartbeat. Both are safe to call from several places at once: a loser re-reads both the head and the ledger before it
 * tries again. It signs only what it has just read from the ledger's primary. If that fails it publishes nothing, the
 * old head expires, and every card is "temporarily unavailable" until a read succeeds.
 */
export class EdgeManifestPublisher {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxStaleSeconds: number;
  private readonly refreshAfterMs: number;

  constructor(private readonly options: EdgePublisherOptions) {
    const ttl = options.ttlSeconds ?? 600;
    if (!Number.isInteger(ttl) || ttl < 60 || ttl > EDGE_MAX_LIFETIME_S) {
      throw new Error(`ttlSeconds must be an integer from 60 to ${EDGE_MAX_LIFETIME_S}`);
    }
    this.ttlMs = ttl * 1000;
    this.maxStaleSeconds = options.maxStaleSeconds ?? 60;
    if (!Number.isInteger(this.maxStaleSeconds) || this.maxStaleSeconds < 0 || this.maxStaleSeconds > EDGE_MAX_REUSE_S) {
      throw new Error(`maxStaleSeconds must be an integer from 0 to ${EDGE_MAX_REUSE_S}`);
    }
    this.refreshAfterMs = (options.refreshAfterSeconds ?? 30) * 1000;
    this.now = options.now ?? Date.now;
  }

  publish(): Promise<EdgePublishResult> {
    return this.run(null, null);
  }

  /**
   * Publishes a commit without waiting for the heartbeat. `commit` is its ledger position; for a restriction that is
   * blocking but not yet durable, the current position. When this resolves, the public head contains that position. If
   * it rejects, the commit may not be public: try again, and keep the heartbeat running as the backstop.
   */
  publishNow(commit: LedgerPosition): Promise<EdgePublishResult> {
    if (!isPosition(commit)) throw new Error("publishNow needs the ledger position of the commit");
    return this.run(null, commit);
  }

  /**
   * Creates the head when none exists: first launch, or after the object was lost. A deliberate operator action,
   * because players refuse a generation below one they have seen. After a loss, pass a number above any ever published.
   */
  bootstrap(options: { generation: number }): Promise<EdgePublishResult> {
    if (!Number.isSafeInteger(options.generation) || options.generation < 1) {
      throw new Error("Bootstrap generation must be a positive integer");
    }
    return this.run(options.generation, null);
  }

  private async run(bootstrap: number | null, atLeast: LedgerPosition | null): Promise<EdgePublishResult> {
    const elapsed = this.options.elapsedMs ?? (() => performance.now());
    const startedMs = elapsed();
    try {
      const { result, shards } = await this.land(bootstrap, atLeast);
      const publicationMs = elapsed() - startedMs;
      const { warnings } = result;
      if (publicationMs > EDGE_PUBLICATION_BUDGET_MS) warn(warnings, "publish_over_budget");
      await this.checkShards(shards, warnings);
      for (const [code, count] of Object.entries(warnings)) this.alert(code as EdgeWarning, count);
      return { ...result, publicationMs };
    } catch (error) {
      this.alert(error instanceof EdgePublishRefusedError ? error.code : "publish_failed", 1);
      throw error;
    }
  }

  private alert(code: EdgeAlert["code"], count: number): void {
    try {
      this.options.alert({ code, count });
    } catch {
      // A broken alert channel must not stop a withdrawal. The outside monitor covers it.
    }
  }

  private async land(bootstrap: number | null, atLeast: LedgerPosition | null): Promise<Landed> {
    const maxAttempts = this.options.maxAttempts ?? 6;
    const written = new Map<string, Landed>();
    let lastError = "lost the race for the head object";
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const landed = await this.attempt(bootstrap, atLeast, written);
        if (landed) return landed;
      } catch (error) {
        if (!(error instanceof EdgeStoreError && error.transient)) throw error;
        lastError = error.message;
      }
      if (attempt < maxAttempts) await this.backoff(attempt);
    }
    throw new EdgePublishFailedError(maxAttempts, lastError);
  }

  /** Returns null when another publisher moved the head first. */
  private async attempt(
    bootstrap: number | null,
    atLeast: LedgerPosition | null,
    written: Map<string, Landed>,
  ): Promise<Landed | null> {
    // Head before ledger: if another publisher moves the head after this read, the compare-and-swap below fails.
    const current = await this.readHead();
    // By payload digest, never by signature: one payload has many valid ECDSA signatures.
    const landed = current && written.get(current.digest);
    if (landed) return landed; // An earlier PUT succeeded although its reply was lost.
    if (!current && bootstrap === null) throw new EdgePublishRefusedError("pointer_missing");
    if (current && bootstrap !== null) throw new EdgePublishRefusedError("pointer_exists");

    const { snapshot, readAtMs } = await this.readLedger(current);
    if (atLeast && isBehind(snapshot, atLeast)) throw new EdgePublishRefusedError("ledger_behind_commit");

    const warnings: EdgeWarnings = {};
    const { shardBits, shards } = await this.buildShards(snapshot, current, warnings);
    const samePosition =
      current !== null && snapshot.epoch === current.head.ledger_epoch && snapshot.seq === current.head.ledger_seq;
    // A head signed with the previous key is always replaced, so that key can be retired.
    if (current && samePosition && current.kid === this.options.signer.kid && sameShards(shards, current.head)) {
      const age = readAtMs - Date.parse(current.head.issued_at);
      if (age >= 0 && age < this.refreshAfterMs) {
        return { result: { status: "unchanged", ...describe(current.head, 0, warnings) }, shards };
      }
    }

    for (const { sha256, body } of distinct(shards)) {
      // The builder has refused what is too large. Anything else stops only the cards in this shard, so it is reported.
      if (!(await verifyEdgeShard(body, sha256)).ok) warn(warnings, "shard_refused_by_players");
    }
    const shardsUploaded = await this.uploadShards(shards, current?.head, warnings);
    const head: EdgeHeadPayload = {
      v: 2,
      generation: current ? current.head.generation + 1 : (bootstrap ?? 1),
      ledger_epoch: snapshot.epoch,
      ledger_seq: snapshot.seq,
      issued_at: new Date(readAtMs).toISOString(),
      expires_at: new Date(readAtMs + this.ttlMs).toISOString(),
      max_stale_s: this.maxStaleSeconds,
      shard_bits: shardBits,
      shards: shards.map((s) => s.sha256),
    };
    const body = this.options.signer.signHead(head);
    const check = await openEdgeHead(body, this.options.trustedKeys);
    if (!check.ok) throw new EdgePublishRefusedError("signer_untrusted");

    const landing: Landed = { result: { status: "published", ...describe(head, shardsUploaded, warnings) }, shards };
    written.set(check.value.digest, landing);
    const condition: EdgePutCondition = current ? { ifMatch: current.etag } : { ifNoneMatch: "*" };
    const put = await this.options.store.put(EDGE_HEAD_KEY, body, {
      contentType: JSON_TYPE,
      cacheControl: EDGE_HEAD_CACHE_CONTROL,
      condition,
    });
    return put.ok ? landing : null;
  }

  /** `readAtMs` is the earlier of the two clocks, so a head never outlives its data by more than the TTL. */
  private async readLedger(current: CurrentHead | null): Promise<{ snapshot: LedgerSnapshot; readAtMs: number }> {
    const published = current && { epoch: current.head.ledger_epoch, seq: current.head.ledger_seq };
    const startedMs = this.now();
    let snapshot: LedgerSnapshot;
    try {
      snapshot = await this.options.ledger.readSnapshot(published);
    } catch {
      // The cause is dropped: a database error can quote a row. The adapter should log its own errors.
      throw new EdgePublishRefusedError("ledger_unavailable");
    }
    if (!isPosition(snapshot)) throw new EdgePublishRefusedError("ledger_unavailable");
    const fresh =
      snapshot.primary === true &&
      snapshot.readAtMs >= startedMs - MAX_LEDGER_READ_SKEW_MS &&
      snapshot.readAtMs <= this.now() + MAX_LEDGER_READ_SKEW_MS;
    if (!fresh) throw new EdgePublishRefusedError("ledger_not_fresh");
    if (published && isBehind(snapshot, published)) throw new EdgePublishRefusedError("ledger_behind_pointer");
    return { snapshot, readAtMs: Math.min(startedMs, snapshot.readAtMs) };
  }

  /** Ledger content plus every published restriction that the ledger did not lift. */
  private async buildShards(snapshot: LedgerSnapshot, current: CurrentHead | null, warnings: EdgeWarnings) {
    const refs = [this.options.refs, ...(this.options.previousRefs ?? [])];
    const content = buildEdgeContent(snapshot, refs, warnings);
    if (!current) return buildEdgeShards(content, 0, warnings);
    const { head } = current;
    const own = edgeShardsAt(content, head.shard_bits);
    if (sameShards(own, head)) return buildEdgeShards(content, head.shard_bits, warnings);
    // The key is the hash, so an equal hash means equal content: only the shards that differ are read.
    const published = await mapInBatches(own, async ({ sha256, shard }, index) => {
      const publishedSha = head.shards[index] ?? "";
      return sha256 === publishedSha ? shard : this.readPublishedShard(publishedSha);
    });
    const at = { published: { epoch: head.ledger_epoch, seq: head.ledger_seq }, snapshot, refs };
    return buildEdgeShards(
      carryRestrictions(content, mergeShards(published), at, warnings),
      head.shard_bits,
      warnings,
    );
  }

  private async readHead(): Promise<CurrentHead | null> {
    const object = await this.options.store.get(EDGE_HEAD_KEY);
    if (!object) return null;
    const opened = await openEdgeHead(object.body, this.options.trustedKeys);
    if (!opened.ok) throw new EdgePublishRefusedError("pointer_untrusted");
    return { etag: object.etag, ...opened.value };
  }

  /** Without it nobody knows what was restricted there, so nothing may be published over it. */
  private async readPublishedShard(sha256: string): Promise<EdgeShard> {
    const object = await this.options.store.get(edgeShardKey(sha256));
    // No size limit: a shard too big for players still holds restrictions.
    const shard = object && (await verifyEdgeShard(object.body, sha256, Infinity));
    if (!shard?.ok) throw new EdgePublishRefusedError("published_shard_unreadable");
    return shard.value;
  }

  /** When this returns, every shard is in the bucket. If that cannot be made sure, it throws, and the head stays. */
  private async uploadShards(
    shards: readonly EdgeShardObject[],
    current: EdgeHeadPayload | undefined,
    warnings: EdgeWarnings,
  ): Promise<number> {
    const have = new Set(current?.shards);
    let uploaded = 0;
    await mapInBatches(distinct(shards), async (shard) => {
      let restored = false;
      if (have.has(shard.sha256)) restored = await this.restoreShard(shard);
      else if (await this.putShard(shard, { ifNoneMatch: "*" })) uploaded++;
      // Something is there already. It must be these exact bytes before a head may point to it.
      else restored = await this.repairShard(shard);
      if (restored) warn(warnings, "published_shard_restored");
    });
    return uploaded;
  }

  private async putShard(shard: EdgeShardObject, condition: EdgePutCondition): Promise<boolean> {
    const put = await this.options.store.put(edgeShardKey(shard.sha256), shard.body, {
      contentType: JSON_TYPE,
      cacheControl: EDGE_SHARD_CACHE_CONTROL,
      condition,
    });
    return put.ok;
  }

  /** Replaces one shard if it is gone or has another size. It is not read, so altered bytes are left to `checkShards`. */
  private async restoreShard(shard: EdgeShardObject): Promise<boolean> {
    let info: Awaited<ReturnType<ObjectInfoPort["head"]>>;
    try {
      info = await this.options.store.head(edgeShardKey(shard.sha256));
    } catch (error) {
      // The store did not say the size. Reading the object tells it too.
      if (error instanceof EdgeStoreError && error.code === "IncompleteReply") return this.repairShard(shard);
      throw error;
    }
    return info?.size === shard.body.length ? false : this.replaceShard(shard, info);
  }

  /** Reads one shard back and replaces it if it is gone or altered. True if it had to. */
  private async repairShard(shard: EdgeShardObject): Promise<boolean> {
    const object = await this.options.store.get(edgeShardKey(shard.sha256));
    return object && sha256Hex(object.body) === shard.sha256 ? false : this.replaceShard(shard, object);
  }

  private async replaceShard(shard: EdgeShardObject, found: { etag: string } | null): Promise<true> {
    if (await this.putShard(shard, found ? { ifMatch: found.etag } : { ifNoneMatch: "*" })) return true;
    throw new EdgeStoreError("put", 412, "ShardChanged", true);
  }

  /**
   * Reads back every shard of the public head, also those this run wrote: a store that says a write succeeded can still
   * hold a cut object. It runs after the head is out, and a storage error only counts the rest as unverified, because
   * this must never fail or hold up a withdrawal.
   */
  private async checkShards(shards: readonly EdgeShardObject[], warnings: EdgeWarnings): Promise<void> {
    const waiting = distinct(shards);
    let failed = 0;
    while (waiting.length > 0) {
      const results = await Promise.allSettled(waiting.splice(0, BATCH).map((shard) => this.repairShard(shard)));
      const restored = results.filter((r) => r.status === "fulfilled" && r.value).length;
      failed += results.filter((r) => r.status === "rejected").length;
      warn(warnings, "published_shard_restored", restored);
      // One bad shard must not hide the others. This many means that the store is down.
      if (failed >= BATCH) break;
    }
    warn(warnings, "published_shard_unverified", failed + waiting.length);
  }

  private backoff(attempt: number): Promise<void> {
    // R2 takes about one write per second to one key and answers 429 above that, so wait on that scale.
    const ceiling = Math.min(500 * 2 ** (attempt - 1), 5000);
    const ms = Math.round(ceiling / 2 + ((this.options.random ?? Math.random)() * ceiling) / 2);
    return (this.options.sleep ?? ((t: number) => new Promise<void>((r) => setTimeout(r, t))))(ms);
  }
}

/** Publishes the public key set for operators and the player build. Players pin keys; they never fetch this at run time. */
export async function publishEdgeJwks(store: EdgeObjectStore, keys: readonly EdgePublicJwk[]): Promise<boolean> {
  const current = await store.get(EDGE_JWKS_KEY);
  const put = await store.put(EDGE_JWKS_KEY, Buffer.from(JSON.stringify(buildEdgeJwks(keys)), "utf8"), {
    contentType: JSON_TYPE,
    cacheControl: EDGE_JWKS_CACHE_CONTROL,
    condition: current ? { ifMatch: current.etag } : { ifNoneMatch: "*" },
  });
  return put.ok;
}

function describe(
  head: EdgeHeadPayload,
  shardsUploaded: number,
  warnings: EdgeWarnings,
): Omit<EdgePublishResult, "status" | "publicationMs"> {
  return {
    generation: head.generation,
    ledgerEpoch: head.ledger_epoch,
    ledgerSeq: head.ledger_seq,
    expiresAt: head.expires_at,
    shardBits: head.shard_bits,
    shardsUploaded,
    warnings,
  };
}

function isPosition({ epoch, seq }: LedgerPosition): boolean {
  return [epoch, seq].every((n) => Number.isSafeInteger(n) && n >= 0);
}

function isBehind(a: LedgerPosition, b: LedgerPosition): boolean {
  return a.epoch < b.epoch || a.seq < b.seq;
}

function distinct(shards: readonly EdgeShardObject[]): EdgeShardObject[] {
  return [...new Map(shards.map((s) => [s.sha256, s])).values()];
}

function sameShards(shards: readonly EdgeShardObject[], head: EdgeHeadPayload): boolean {
  return shards.length === head.shards.length && shards.every((s, i) => s.sha256 === head.shards[i]);
}

/** After a failure the rest of the batch still finishes, so no request is running when this throws. */
async function mapInBatches<T, R>(items: readonly T[], fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += BATCH) {
    const batch = items.slice(i, i + BATCH).map((item, j) => fn(item, i + j));
    await Promise.allSettled(batch);
    out.push(...(await Promise.all(batch)));
  }
  return out;
}
