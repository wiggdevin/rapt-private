import { z } from "zod";
import type { EdgeRefDeriver } from "./refs.js";
import { sha256Hex } from "./sigv4.js";
import { EDGE_MAX_SHARD_BITS, type EdgeEdition, type EdgeShard } from "./verifier.js";

/** An edition that may play, with its current pointer. */
export interface LedgerActiveEdition {
  editionId: string;
  designId: string;
  bundleSha256: string;
  bundleUrl: string;
  minShellVersion: string;
  genericPublic: boolean;
  publicationRev: number;
  releaseEpoch: number;
}

export interface LedgerSnapshot {
  /** Current ledger epoch and sequence. Everything below must reflect at least this sequence. */
  epoch: number;
  seq: number;
  /** Only rows whose grant is final: a witnessed COMMIT. Never `pending_durable`. */
  activeEditions: readonly LedgerActiveEdition[];
  /** Withdrawn AND `pending_durable`: a restriction applies before it is durable. */
  withdrawnEditionIds: readonly string[];
  /** Same rule. Hashed before publication. */
  withdrawnCopies: ReadonlyArray<{ copyId: string; editionId: string }>;
  /** Orders in DELETING or DELETED. Hashed before publication. */
  deletedOrders: ReadonlyArray<{ orderId: string; editionId: string }>;
}

/**
 * Read side of the entitlement ledger. All fields must come from ONE consistent snapshot (a single REPEATABLE READ
 * transaction on the primary), because the sequence is published as a promise about the rest.
 */
export interface LedgerReadPort {
  readSnapshot(): Promise<LedgerSnapshot>;
}

/** What the ledger says, in public terms: no copy ids, no order ids. */
export interface EdgeContent {
  refKid: string;
  editions: Map<string, EdgeEdition>;
  withdrawnEditions: Set<string>;
  withdrawnRefs: Map<string, Set<string>>;
}

export interface EdgeShardObject {
  sha256: string;
  body: Uint8Array;
}

export type EdgeWarning =
  | "active_edition_rejected"
  | "withdrawn_edition_id_rejected"
  | "withdrawn_ref_rejected"
  | "grant_held_back"
  | "tombstone_kept"
  | "published_shard_unreadable"
  | "published_shard_restored"
  | "shard_over_target"
  | "shard_refused_by_players";

export type EdgeWarnings = Partial<Record<EdgeWarning, number>>;

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
/** Ids and versions are public, so the alphabet rules out addresses, URLs and free text. */
const publicId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);

const editionSchema = z.object({
  editionId: publicId,
  designId: publicId,
  bundleSha256: z.string().regex(/^[a-f0-9]{64}$/i),
  bundleUrl: z.string().max(512).refine(isPlainHttpsUrl),
  minShellVersion: publicId,
  genericPublic: z.boolean(),
  publicationRev: count,
  releaseEpoch: count,
});

function isPlainHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    // A query or fragment is where a token or a card secret would hide. The exact prefix is what the verifier demands:
    // `new URL` also accepts "HTTPS://" and " https://", and one refused edition makes its whole shard unreadable.
    return value.startsWith("https://") && !url.username && !url.password && !/[?#\s]/.test(value);
  } catch {
    return false;
  }
}

export function warn(warnings: EdgeWarnings, key: EdgeWarning, by = 1): void {
  if (by > 0) warnings[key] = (warnings[key] ?? 0) + by;
}

/**
 * A bad row can only hurt itself: it is left out, which makes that edition "temporarily unavailable", and counted.
 * Refusing the whole publish instead would let one bad row block somebody else's withdrawal.
 */
export function buildEdgeContent(
  snapshot: LedgerSnapshot,
  refs: EdgeRefDeriver,
  warnings: EdgeWarnings = {},
): EdgeContent {
  if (!count.safeParse(snapshot.epoch).success || !count.safeParse(snapshot.seq).success) {
    throw new Error("Ledger epoch and sequence must be non-negative integers");
  }
  const withdrawnEditions = new Set<string>();
  for (const id of snapshot.withdrawnEditionIds) {
    if (publicId.safeParse(id).success) withdrawnEditions.add(id);
    else warn(warnings, "withdrawn_edition_id_rejected");
  }

  const editions = new Map<string, EdgeEdition>();
  const seen = new Set<string>();
  for (const row of snapshot.activeEditions) {
    const parsed = editionSchema.safeParse(row);
    if (!parsed.success) {
      warn(warnings, "active_edition_rejected");
      continue;
    }
    const e = parsed.data;
    if (seen.has(e.editionId)) {
      // Two pointers for one edition: neither can be trusted.
      editions.delete(e.editionId);
      warn(warnings, "active_edition_rejected");
      continue;
    }
    seen.add(e.editionId);
    if (withdrawnEditions.has(e.editionId)) continue; // Withdrawal always wins.
    editions.set(e.editionId, {
      design_id: e.designId,
      bundle_sha256: e.bundleSha256.toLowerCase(),
      bundle_url: e.bundleUrl,
      min_shell_version: e.minShellVersion,
      generic_public: e.genericPublic,
      publication_rev: e.publicationRev,
      release_epoch: e.releaseEpoch,
    });
  }

  const withdrawnRefs = new Map<string, Set<string>>();
  const addRef = (editionId: string, ref: string) => {
    if (!publicId.safeParse(editionId).success) return warn(warnings, "withdrawn_ref_rejected");
    const set = withdrawnRefs.get(editionId) ?? new Set<string>();
    withdrawnRefs.set(editionId, set.add(ref.slice(refs.refKid.length + 1)));
  };
  for (const c of snapshot.withdrawnCopies) addRef(c.editionId, refs.copyRef(c.copyId));
  for (const o of snapshot.deletedOrders) addRef(o.editionId, refs.orderRef(o.orderId));

  return { refKid: refs.refKid, editions, withdrawnEditions, withdrawnRefs };
}

/**
 * At an unchanged ledger position, content may only become more restrictive. This covers a withdrawal that is
 * blocking but not yet durable, and stops a stray database edit from granting playback without a ledger entry.
 */
export function clampToRestriction(
  next: EdgeContent,
  current: EdgeContent,
  warnings: EdgeWarnings = {},
): EdgeContent {
  const withdrawnEditions = new Set(next.withdrawnEditions);
  for (const id of current.withdrawnEditions) {
    if (!withdrawnEditions.has(id)) warn(warnings, "tombstone_kept");
    withdrawnEditions.add(id);
  }

  const withdrawnRefs = new Map([...next.withdrawnRefs].map(([id, refs]) => [id, new Set(refs)]));
  // Refs from another key cannot be matched up; the new set stands on its own.
  if (next.refKid === current.refKid) {
    for (const [id, refs] of current.withdrawnRefs) {
      const merged = withdrawnRefs.get(id) ?? new Set<string>();
      for (const ref of refs) {
        if (!merged.has(ref)) warn(warnings, "tombstone_kept");
        merged.add(ref);
      }
      withdrawnRefs.set(id, merged);
    }
  }

  const editions = new Map<string, EdgeEdition>();
  for (const [id, edition] of next.editions) {
    if (withdrawnEditions.has(id)) continue;
    const before = current.editions.get(id);
    // Starting to need the copy check is a restriction, so it is the one field that may change here.
    const kept = before && { ...before, generic_public: before.generic_public && edition.generic_public };
    if (!kept || !sameEdition(kept, edition)) warn(warnings, "grant_held_back");
    if (kept) editions.set(id, kept);
  }
  return { refKid: next.refKid, editions, withdrawnEditions, withdrawnRefs };
}

function sameEdition(a: EdgeEdition, b: EdgeEdition): boolean {
  return JSON.stringify(orderEdition(a)) === JSON.stringify(orderEdition(b));
}

function orderEdition(e: EdgeEdition): EdgeEdition {
  return {
    design_id: e.design_id,
    bundle_sha256: e.bundle_sha256,
    bundle_url: e.bundle_url,
    min_shell_version: e.min_shell_version,
    generic_public: e.generic_public,
    publication_rev: e.publication_rev,
    release_epoch: e.release_epoch,
  };
}

export function mergeShards(shards: readonly EdgeShard[]): EdgeContent {
  const content: EdgeContent = {
    refKid: shards[0]?.ref_kid ?? "",
    editions: new Map(),
    withdrawnEditions: new Set(),
    withdrawnRefs: new Map(),
  };
  for (const shard of shards) {
    for (const [id, e] of Object.entries(shard.editions)) content.editions.set(id, e);
    for (const id of shard.withdrawn_editions) content.withdrawnEditions.add(id);
    for (const [id, refs] of Object.entries(shard.withdrawn_refs)) content.withdrawnRefs.set(id, new Set(refs));
  }
  return content;
}

function shardIdCount(s: EdgeShard): number {
  return new Set([...Object.keys(s.editions), ...s.withdrawn_editions, ...Object.keys(s.withdrawn_refs)]).size;
}

/** Shards stay near this size or below. See docs/edge/manifest-v2.md for the arithmetic. */
export const EDGE_SHARD_TARGET_BYTES = 24 * 1024;

/**
 * Splits content into 2^bits shards by the leading bits of SHA-256(edition_id), using the fewest bits that keep
 * every shard under the target. `minBits` is the current count, so shards split but never merge back and flap.
 * Same content, same bytes: keys are sorted and nothing here is time-dependent.
 */
export function buildEdgeShards(
  content: EdgeContent,
  minBits = 0,
  warnings: EdgeWarnings = {},
): { shardBits: number; shards: EdgeShardObject[] } {
  const ids = [...new Set([...content.editions.keys(), ...content.withdrawnEditions, ...content.withdrawnRefs.keys()])]
    .sort()
    .map((id) => ({ id, prefix: parseInt(sha256Hex(id).slice(0, 2), 16) }));

  for (let bits = minBits; ; bits++) {
    const shards: EdgeShard[] = Array.from({ length: 2 ** bits }, () => ({
      v: 2,
      ref_kid: content.refKid,
      editions: {},
      withdrawn_editions: [],
      withdrawn_refs: {},
    }));
    for (const { id, prefix } of ids) {
      const shard = shards[prefix >> (8 - bits)];
      if (!shard) throw new Error("Shard index out of range");
      const edition = content.editions.get(id);
      if (edition) shard.editions[id] = orderEdition(edition);
      if (content.withdrawnEditions.has(id)) shard.withdrawn_editions.push(id);
      const refs = content.withdrawnRefs.get(id);
      if (refs?.size) shard.withdrawn_refs[id] = [...refs].sort();
    }
    const bodies = shards.map((s) => Buffer.from(JSON.stringify(s), "utf8"));
    const large = shards.filter((_, i) => (bodies[i]?.length ?? 0) > EDGE_SHARD_TARGET_BYTES);
    const over = large.length;
    // More shards cannot help an edition that is too big on its own.
    const splittable = large.some((s) => shardIdCount(s) > 1);
    if (!splittable || bits >= EDGE_MAX_SHARD_BITS) {
      // Too big is slow, not unsafe, so it is reported and still published.
      warn(warnings, "shard_over_target", over);
      return { shardBits: bits, shards: bodies.map((body) => ({ sha256: sha256Hex(body), body })) };
    }
  }
}
