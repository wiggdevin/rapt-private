import type { EdgeObjectStore } from "./r2.js";
import {
  EDGE_HEAD_KEY,
  EDGE_MAX_CLOCK_SKEW_S,
  edgeShardKey,
  openEdgeHead,
  verifyEdgeShard,
  type EdgePinnedKeys,
} from "./verifier.js";

/** Three missed heartbeats. The head itself lasts 600 s, so this leaves about seven minutes before cards stop. */
export const EDGE_HEAD_ALERT_AGE_S = 180;

/** Shard reads in flight at once, so that a store that does not answer cannot hold the check up for long. */
const BATCH = 32;

export type EdgeHealthProblem =
  /** The head or at least one shard could not be read. The other shards were still checked. */
  | "store_unreachable"
  | "head_missing"
  | "head_untrusted"
  | "head_too_old"
  /** This clock or the publisher's is wrong. */
  | "head_from_future"
  /** Its cards are "temporarily unavailable". The next publish restores it. */
  | "shard_missing_or_altered";

export interface EdgeHealth {
  status: "ok" | "alert";
  problems: EdgeHealthProblem[];
  /** The head's own numbers, or null when it could not be read. */
  head: { ageSeconds: number; generation: number; ledgerEpoch: number; ledgerSeq: number; expiresAt: string } | null;
}

/**
 * Looks at what is public, not at what the publisher believes. Run it every 60 s on a DIFFERENT scheduler than the
 * publisher's, so that one outage cannot stop both. Never throws. Recipe: docs/edge/manifest-v2.md, "Monitoring".
 */
export async function checkEdgeHealth(options: {
  store: Pick<EdgeObjectStore, "get">;
  trustedKeys: EdgePinnedKeys;
  now?: () => number;
}): Promise<EdgeHealth> {
  const problems = new Set<EdgeHealthProblem>();
  let head: EdgeHealth["head"] = null;
  try {
    const object = await options.store.get(EDGE_HEAD_KEY);
    const opened = object && (await openEdgeHead(object.body, options.trustedKeys));
    if (!opened) problems.add("head_missing");
    else if (!opened.ok) problems.add("head_untrusted");
    else {
      const payload = opened.value.head;
      const nowMs = (options.now ?? Date.now)();
      const ageSeconds = (nowMs - Date.parse(payload.issued_at)) / 1000;
      head = {
        ageSeconds,
        generation: payload.generation,
        ledgerEpoch: payload.ledger_epoch,
        ledgerSeq: payload.ledger_seq,
        expiresAt: payload.expires_at,
      };
      if (ageSeconds > EDGE_HEAD_ALERT_AGE_S || !(nowMs < Date.parse(payload.expires_at))) problems.add("head_too_old");
      if (ageSeconds < -EDGE_MAX_CLOCK_SKEW_S) problems.add("head_from_future");
      const waiting = [...new Set(payload.shards)];
      while (waiting.length > 0) {
        const found = await Promise.all(waiting.splice(0, BATCH).map((sha256) => checkShard(options.store, sha256)));
        for (const problem of found) if (problem) problems.add(problem);
      }
    }
  } catch {
    problems.add("store_unreachable");
  }
  return { status: problems.size > 0 ? "alert" : "ok", problems: [...problems], head };
}

/** One failed read says nothing about the other shards, so it must not end the check. */
async function checkShard(store: Pick<EdgeObjectStore, "get">, sha256: string): Promise<EdgeHealthProblem | null> {
  try {
    const shard = await store.get(edgeShardKey(sha256));
    return shard && (await verifyEdgeShard(shard.body, sha256)).ok ? null : "shard_missing_or_altered";
  } catch {
    return "store_unreachable";
  }
}
