import {
  buildEdgeContent,
  buildEdgeShards,
  clampToRestriction,
  mergeShards,
  warn,
  type EdgeShardObject,
  type EdgeWarnings,
  type LedgerReadPort,
  type LedgerSnapshot,
} from "./content.js";
import { EdgeStoreError, type EdgeObjectStore, type EdgePutCondition } from "./r2.js";
import type { EdgeRefDeriver } from "./refs.js";
import { buildEdgeJwks, type EdgePublicJwk, type EdgeSigner } from "./signer.js";
import {
  EDGE_HEAD_KEY,
  EDGE_MAX_LIFETIME_S,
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
/** Published shards checked after each publish. With 256 shards and a 60 s heartbeat, one round takes 32 minutes. */
const SHARDS_CHECKED_PER_PUBLISH = 8;

export type EdgePublishRefusal =
  /** The ledger read is older than what is already public. Usually a lagging replica or a restored database. */
  | "ledger_behind_pointer"
  /** No head object. Never created implicitly: see `bootstrap`. */
  | "pointer_missing"
  | "pointer_exists"
  /** The head object does not verify with the trusted keys, so its generation cannot be believed. */
  | "pointer_untrusted"
  /** This publisher's own key is not in `trustedKeys`, so no player would accept its heads. */
  | "signer_untrusted";

export class EdgePublishRefusedError extends Error {
  constructor(readonly code: EdgePublishRefusal) {
    super(`Edge publish refused: ${code}`);
    this.name = "EdgePublishRefusedError";
  }
}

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
  /** Counts only. Alert on any of these. */
  warnings: EdgeWarnings;
}

export interface EdgePublisherOptions {
  store: EdgeObjectStore;
  ledger: LedgerReadPort;
  signer: EdgeSigner;
  refs: EdgeRefDeriver;
  /** Public keys of every kid whose head may currently be in the bucket: this signer's, plus the old one in a rotation. */
  trustedKeys: EdgePinnedKeys;
  ttlSeconds?: number;
  maxStaleSeconds?: number;
  /** An identical head younger than this is left alone. Must be below the heartbeat interval. */
  refreshAfterSeconds?: number;
  maxAttempts?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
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
 * Call `publish()` right after every ledger commit that changes entitlement, and on a 60 second heartbeat. It is safe
 * to call from several places at once: a loser re-reads both the head and the ledger before it tries again.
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
    if (!Number.isInteger(this.maxStaleSeconds) || this.maxStaleSeconds < 0 || this.maxStaleSeconds > ttl) {
      throw new Error("maxStaleSeconds must be an integer from 0 to ttlSeconds");
    }
    this.refreshAfterMs = (options.refreshAfterSeconds ?? 30) * 1000;
    this.now = options.now ?? Date.now;
  }

  publish(): Promise<EdgePublishResult> {
    return this.run(null);
  }

  /**
   * Creates the head when none exists: first launch, or after the object was lost. A deliberate operator action,
   * because players refuse a generation below one they have seen. After a loss, pass a number above any ever published.
   */
  bootstrap(options: { generation: number }): Promise<EdgePublishResult> {
    if (!Number.isSafeInteger(options.generation) || options.generation < 1) {
      throw new Error("Bootstrap generation must be a positive integer");
    }
    return this.run(options.generation);
  }

  private async run(bootstrapGeneration: number | null): Promise<EdgePublishResult> {
    const maxAttempts = this.options.maxAttempts ?? 6;
    const written = new Map<string, Omit<EdgePublishResult, "status">>();
    let lastError = "lost the race for the head object";
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const result = await this.attempt(bootstrapGeneration, written);
        if (result) return result;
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
    bootstrapGeneration: number | null,
    written: Map<string, Omit<EdgePublishResult, "status">>,
  ): Promise<EdgePublishResult | null> {
    // Head before ledger: if another publisher moves the head after this read, the compare-and-swap below fails.
    const current = await this.readHead();
    const landed = current && written.get(current.digest);
    if (landed) return { status: "published", ...landed }; // An earlier PUT succeeded although its reply was lost.
    if (!current && bootstrapGeneration === null) throw new EdgePublishRefusedError("pointer_missing");
    if (current && bootstrapGeneration !== null) throw new EdgePublishRefusedError("pointer_exists");

    // Taken before the ledger read, so a head never outlives its data by more than the TTL, however slow this run is.
    const nowMs = this.now();
    const snapshot = await this.options.ledger.readSnapshot();
    if (current && (snapshot.epoch < current.head.ledger_epoch || snapshot.seq < current.head.ledger_seq)) {
      throw new EdgePublishRefusedError("ledger_behind_pointer");
    }

    const warnings: EdgeWarnings = {};
    const { shardBits, shards } = await this.buildShards(snapshot, current, warnings);
    const samePosition =
      current !== null && snapshot.epoch === current.head.ledger_epoch && snapshot.seq === current.head.ledger_seq;
    // A head signed with the previous key is always replaced, so that key can be retired.
    if (current && samePosition && current.kid === this.options.signer.kid && sameShards(shards, current.head)) {
      const age = nowMs - Date.parse(current.head.issued_at);
      if (age >= 0 && age < this.refreshAfterMs) {
        return { status: "unchanged", ...describe(current.head, 0, warnings) };
      }
    }

    for (const { sha256, body } of distinct(shards)) {
      // Its cards show "temporarily unavailable". Stopping here would do that to every card once the head expires.
      if (!(await verifyEdgeShard(body, sha256)).ok) warn(warnings, "shard_refused_by_players");
    }
    const shardsUploaded = await this.uploadShards(shards, current?.head);
    const head: EdgeHeadPayload = {
      v: 2,
      generation: current ? current.head.generation + 1 : (bootstrapGeneration ?? 1),
      ledger_epoch: snapshot.epoch,
      ledger_seq: snapshot.seq,
      issued_at: new Date(nowMs).toISOString(),
      expires_at: new Date(nowMs + this.ttlMs).toISOString(),
      max_stale_s: this.maxStaleSeconds,
      shard_bits: shardBits,
      shards: shards.map((s) => s.sha256),
    };
    const body = this.options.signer.signHead(head);
    const check = await openEdgeHead(body, this.options.trustedKeys);
    if (!check.ok) throw new EdgePublishRefusedError("signer_untrusted");

    const summary = describe(head, shardsUploaded, warnings);
    written.set(check.value.digest, summary);
    const condition: EdgePutCondition = current ? { ifMatch: current.etag } : { ifNoneMatch: "*" };
    const put = await this.options.store.put(EDGE_HEAD_KEY, body, {
      contentType: JSON_TYPE,
      cacheControl: EDGE_HEAD_CACHE_CONTROL,
      condition,
    });
    if (!put.ok) return null;
    if (current) await this.restoreLostShards(shards, current.head, head.generation, warnings);
    return { status: "published", ...summary };
  }

  private async buildShards(snapshot: LedgerSnapshot, current: CurrentHead | null, warnings: EdgeWarnings) {
    const content = buildEdgeContent(snapshot, this.options.refs, warnings);
    const minBits = current?.head.shard_bits ?? 0;
    const samePosition =
      current !== null && snapshot.epoch === current.head.ledger_epoch && snapshot.seq === current.head.ledger_seq;
    if (!current || !samePosition) return buildEdgeShards(content, minBits, warnings);

    const plain = buildEdgeShards(content, minBits);
    if (sameShards(plain.shards, current.head)) return buildEdgeShards(content, minBits, warnings);
    const published = mergeShards(await this.readShards(current.head, warnings));
    return buildEdgeShards(clampToRestriction(content, published, warnings), minBits, warnings);
  }

  private async readHead(): Promise<CurrentHead | null> {
    const object = await this.options.store.get(EDGE_HEAD_KEY);
    if (!object) return null;
    const opened = await openEdgeHead(object.body, this.options.trustedKeys);
    if (!opened.ok) throw new EdgePublishRefusedError("pointer_untrusted");
    return { etag: object.etag, ...opened.value };
  }

  /**
   * A shard that is gone or altered is left out and counted. Its editions then have no published grant to keep, so
   * they stay off until the ledger moves on. Stopping here instead would block a withdrawal in another shard.
   */
  private async readShards(head: EdgeHeadPayload, warnings: EdgeWarnings): Promise<EdgeShard[]> {
    const shards = await mapInBatches([...new Set(head.shards)], async (sha) => {
      const object = await this.options.store.get(edgeShardKey(sha));
      const shard = object && (await verifyEdgeShard(object.body, sha));
      if (shard?.ok) return shard.value;
      warn(warnings, "published_shard_unreadable");
      return null;
    });
    return shards.filter((s) => s !== null);
  }

  private async uploadShards(shards: readonly EdgeShardObject[], current?: EdgeHeadPayload): Promise<number> {
    const have = new Set(current?.shards);
    const missing = distinct(shards).filter((s) => !have.has(s.sha256));
    return (await mapInBatches(missing, (shard) => this.putShard(shard))).filter(Boolean).length;
  }

  /** False if it was there already: a 412 means these exact bytes, because the key is their hash. */
  private async putShard(shard: EdgeShardObject): Promise<boolean> {
    const put = await this.options.store.put(edgeShardKey(shard.sha256), shard.body, {
      contentType: JSON_TYPE,
      cacheControl: EDGE_SHARD_CACHE_CONTROL,
      condition: { ifNoneMatch: "*" },
    });
    return put.ok;
  }

  /**
   * Shards the previous head already named are not uploaded again, so one that was deleted would stay lost. Each
   * publish offers the next few again. It runs after the head is out and ignores storage errors, because it must never
   * delay or fail a withdrawal.
   */
  private async restoreLostShards(
    shards: readonly EdgeShardObject[],
    previous: EdgeHeadPayload,
    generation: number,
    warnings: EdgeWarnings,
  ): Promise<void> {
    const have = new Set(previous.shards);
    const kept = distinct(shards).filter((s) => have.has(s.sha256));
    const groups = Math.ceil(kept.length / SHARDS_CHECKED_PER_PUBLISH);
    const start = (generation % Math.max(groups, 1)) * SHARDS_CHECKED_PER_PUBLISH;
    await Promise.all(
      kept.slice(start, start + SHARDS_CHECKED_PER_PUBLISH).map(async (shard) => {
        try {
          if (await this.putShard(shard)) warn(warnings, "published_shard_restored");
        } catch (error) {
          if (!(error instanceof EdgeStoreError)) throw error;
        }
      }),
    );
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
): Omit<EdgePublishResult, "status"> {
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

function distinct(shards: readonly EdgeShardObject[]): EdgeShardObject[] {
  return [...new Map(shards.map((s) => [s.sha256, s])).values()];
}

function sameShards(shards: readonly EdgeShardObject[], head: EdgeHeadPayload): boolean {
  return shards.length === head.shards.length && shards.every((s, i) => s.sha256 === head.shards[i]);
}

async function mapInBatches<T, R>(items: readonly T[], fn: (item: T) => Promise<R>, size = 8): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}
