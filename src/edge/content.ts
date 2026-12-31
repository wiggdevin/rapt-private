import { z } from "zod";
import { EdgePublishRefusedError } from "./refusal.js";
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

/** A witnessed COMMIT that lifts one restriction. There is none for a deleted order. */
export type LedgerReinstatement = {
  editionId: string;
  opId: string;
  /**
   * The ledger sequence at which this COMMIT became final and visible. Raise the sequence when the witness confirms; the
   * number reserved earlier will not do, because a newer one may be public by then. It lifts only what was published
   * before it.
   */
  commitSeq: number;
  /** True only when both the log and the witness hold the COMMIT and no ABORT exists. */
  witnessed: boolean;
} & ({ kind: "edition" } | { kind: "copy"; copyId: string });

export interface LedgerPosition {
  epoch: number;
  /** One sequence for the whole ledger. It never goes back, also not when the epoch goes up. */
  seq: number;
}

export interface LedgerSnapshot extends LedgerPosition {
  /** When the database took this snapshot, by its own clock: `transaction_timestamp()`. */
  readAtMs: number;
  /** `NOT pg_is_in_recovery()`, read in the same transaction. */
  primary: boolean;
  /** Only rows whose grant is final: a witnessed COMMIT. Never `pending_durable`. */
  activeEditions: readonly LedgerActiveEdition[];
  /** Withdrawn AND `pending_durable`: a restriction applies before it is durable. */
  withdrawnEditionIds: readonly string[];
  /** Same rule. Hashed before publication. */
  withdrawnCopies: ReadonlyArray<{ copyId: string; editionId: string }>;
  /** Orders in DELETING or DELETED, with the printed copies that belong to them. Hashed before publication. */
  deletedOrders: ReadonlyArray<{ orderId: string; editionId: string; copyIds: readonly string[] }>;
  /** At least every one with a `commitSeq` above the published sequence. A restriction without one is never lifted. */
  reinstatements: readonly LedgerReinstatement[];
}

/**
 * Read side of the entitlement ledger. All fields must come from ONE consistent snapshot (a single REPEATABLE READ
 * transaction on the primary), because the sequence is published as a promise about the rest. Throw if it cannot be
 * read: then nothing is published. Never answer from a cache.
 */
export interface LedgerReadPort {
  /** `published` is the position of the current head, or null at bootstrap. */
  readSnapshot(published: LedgerPosition | null): Promise<LedgerSnapshot>;
}

/** What the ledger says, in public terms: no copy ids, no order ids. */
export interface EdgeContent {
  editions: Map<string, EdgeEdition>;
  withdrawnEditions: Set<string>;
  /** Editions with a restriction that could not be read. */
  unavailableEditions: Set<string>;
  /** Ref key id, then edition id, to hashes. */
  withdrawnRefs: Map<string, Map<string, Set<string>>>;
}

export interface EdgeShardObject {
  sha256: string;
  body: Uint8Array;
}

export type EdgeWarning =
  | "active_edition_rejected"
  | "restriction_malformed"
  | "restriction_kept"
  | "restriction_unmatched"
  | "reinstatement_rejected"
  | "grant_held_back"
  | "published_shard_restored"
  | "published_shard_unverified"
  | "shard_over_target"
  | "shard_refused_by_players";

export type EdgeWarnings = Partial<Record<EdgeWarning, number>>;

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
/** Ids and versions are public, so the alphabet rules out addresses, URLs and free text. */
const publicId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);

/** Copy, order and operation ids: hashed or dropped, never published. No blanks, so a stray space is an error. */
const ledgerId = z.string().regex(/^[\x21-\x7e]{1,256}$/);
const copySchema = z.object({ copyId: ledgerId, editionId: publicId });
const orderSchema = z.object({ orderId: ledgerId, editionId: publicId, copyIds: z.array(ledgerId) });
const committed = { editionId: publicId, opId: ledgerId, commitSeq: count, witnessed: z.literal(true) };
const reinstatementSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("edition"), ...committed }),
  z.object({ kind: z.literal("copy"), copyId: ledgerId, ...committed }),
]);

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

/** The edition a malformed row is about, or null. Only surrounding blanks are forgiven. */
function identifyEdition(row: unknown): string | null {
  const value = typeof row === "object" && row !== null ? (row as Record<string, unknown>)["editionId"] : undefined;
  const parsed = publicId.safeParse(typeof value === "string" ? value.trim() : value);
  return parsed.success ? parsed.data : null;
}

/**
 * Rows that grant and rows that restrict fail in opposite ways:
 * - A bad grant is left out, together with every other grant for that edition.
 * - A bad restriction turns its edition off. If it does not say which edition, nothing is published at all, because
 *   the card it was meant to stop could be any card.
 *
 * `refs`: the current key first, then older ones that players may still hold refs from.
 */
export function buildEdgeContent(
  snapshot: LedgerSnapshot,
  refs: readonly EdgeRefDeriver[],
  warnings: EdgeWarnings = {},
): EdgeContent {
  const withdrawnEditions = new Set<string>();
  const unavailableEditions = new Set<string>();
  const withdrawnRefs = new Map(refs.map((r) => [r.refKid, new Map<string, Set<string>>()]));

  const malformed = (row: unknown): void => {
    const id = identifyEdition(row);
    if (id === null) throw new EdgePublishRefusedError("restriction_unreadable");
    unavailableEditions.add(id);
    warn(warnings, "restriction_malformed");
  };
  const restrict = (editionId: string, refsOf: (deriver: EdgeRefDeriver) => string[]): void => {
    for (const deriver of refs) {
      for (const ref of refsOf(deriver)) addRef(withdrawnRefs, deriver.refKid, editionId, hashOf(ref));
    }
  };

  for (const id of restrictionRows(snapshot.withdrawnEditionIds)) {
    const parsed = publicId.safeParse(id);
    if (parsed.success) withdrawnEditions.add(parsed.data);
    else malformed({ editionId: id });
  }
  for (const row of restrictionRows(snapshot.withdrawnCopies)) {
    const { data } = copySchema.safeParse(row);
    if (data) restrict(data.editionId, (r) => [r.copyRef(data.copyId)]);
    else malformed(row);
  }
  for (const row of restrictionRows(snapshot.deletedOrders)) {
    const { data } = orderSchema.safeParse(row);
    if (!data) malformed(row);
    else {
      restrict(data.editionId, (r) => [
        r.orderRef(data.orderId),
        ...data.copyIds.flatMap((id) => [r.copyRef(id), r.deletedCopyMark(id)]),
      ]);
    }
  }

  const editions = new Map<string, EdgeEdition>();
  const seen = new Set<string>();
  for (const row of snapshot.activeEditions) {
    const { data: e } = editionSchema.safeParse(row);
    const id = e?.editionId ?? identifyEdition(row);
    if (!e || seen.has(e.editionId)) {
      // Two rows for one edition: neither can be trusted.
      if (id !== null) editions.delete(id);
      warn(warnings, "active_edition_rejected");
    } else {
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
    if (id !== null) seen.add(id);
  }
  return withdrawalWins({ editions, withdrawnEditions, unavailableEditions, withdrawnRefs });
}

function restrictionRows(rows: unknown): readonly unknown[] {
  if (!Array.isArray(rows)) throw new EdgePublishRefusedError("restriction_unreadable");
  return rows;
}

function withdrawalWins(content: EdgeContent): EdgeContent {
  for (const id of [...content.withdrawnEditions, ...content.unavailableEditions]) content.editions.delete(id);
  return content;
}

const hashOf = (ref: string): string => ref.slice(ref.indexOf(".") + 1);

function addRef(all: EdgeContent["withdrawnRefs"], refKid: string, editionId: string, hash: string): void {
  const byEdition = all.get(refKid) ?? new Map<string, Set<string>>();
  all.set(refKid, byEdition.set(editionId, (byEdition.get(editionId) ?? new Set<string>()).add(hash)));
}

/**
 * What was restricted stays restricted, unless the snapshot carries a witnessed reinstatement that is newer than what
 * is published. A row that merely disappeared from the ledger lifts nothing. A deleted order is never lifted.
 *
 * At an unchanged ledger position, grants cannot grow either. This covers a withdrawal that is blocking but not yet
 * durable, and stops a stray database edit from granting playback without a ledger entry.
 */
export function carryRestrictions(
  next: EdgeContent,
  published: EdgeContent,
  at: { published: LedgerPosition; snapshot: LedgerSnapshot; refs: readonly EdgeRefDeriver[] },
  warnings: EdgeWarnings = {},
): EdgeContent {
  const { snapshot, refs } = at;
  const { lifted, tooOld } = readReinstatements(snapshot, at.published, warnings);
  const editionLifted = (id: string) => lifted.some((r) => r.kind === "edition" && r.editionId === id);

  const result: EdgeContent = {
    editions: new Map(next.editions),
    withdrawnEditions: new Set(next.withdrawnEditions),
    unavailableEditions: new Set(next.unavailableEditions),
    withdrawnRefs: new Map(
      [...next.withdrawnRefs].map(([kid, byEdition]) => [
        kid,
        new Map([...byEdition].map(([id, hashes]) => [id, new Set(hashes)])),
      ]),
    ),
  };
  const keep = (from: ReadonlySet<string>, to: Set<string>): void => {
    for (const id of from) {
      if (to.has(id) || editionLifted(id)) continue;
      to.add(id);
      warn(warnings, "restriction_kept");
    }
  };
  keep(published.withdrawnEditions, result.withdrawnEditions);
  keep(published.unavailableEditions, result.unavailableEditions);

  const shared = refs.filter((r) => published.withdrawnRefs.has(r.refKid));
  const hasRefs = [...published.withdrawnRefs.values()].some((byEdition) => byEdition.size > 0);
  if (hasRefs && shared.length === 0) throw new EdgePublishRefusedError("ref_key_unknown");
  const addsKey = shared.length < refs.length;
  for (const deriver of shared) {
    for (const [editionId, hashes] of published.withdrawnRefs.get(deriver.refKid) ?? []) {
      const liftedHashes = new Set<string>();
      for (const r of lifted) {
        if (r.kind !== "copy" || r.editionId !== editionId) continue;
        if (!hashes.has(hashOf(deriver.deletedCopyMark(r.copyId)))) liftedHashes.add(hashOf(deriver.copyRef(r.copyId)));
      }
      for (const hash of hashes) {
        if (next.withdrawnRefs.get(deriver.refKid)?.get(editionId)?.has(hash) || liftedHashes.has(hash)) continue;
        addRef(result.withdrawnRefs, deriver.refKid, editionId, hash);
        warn(warnings, "restriction_kept");
        if (!addsKey) continue;
        // No row says which copy this is, so it has no name under the new key. The edition is all we can stop.
        result.unavailableEditions.add(editionId);
        warn(warnings, "restriction_unmatched");
      }
    }
  }

  // Someone reinstated this and it stays off, so say so. Unless the ledger itself restricts it again.
  const needed = tooOld.filter((r) => {
    if (r.kind === "edition") {
      const { editionId: id } = r;
      const before = published.withdrawnEditions.has(id) || published.unavailableEditions.has(id);
      return before && !next.withdrawnEditions.has(id) && !next.unavailableEditions.has(id);
    }
    return shared.some((deriver) => {
      const has = (content: EdgeContent, ref: string) =>
        content.withdrawnRefs.get(deriver.refKid)?.get(r.editionId)?.has(hashOf(ref)) ?? false;
      const ref = deriver.copyRef(r.copyId);
      return has(published, ref) && !has(next, ref) && !has(published, deriver.deletedCopyMark(r.copyId));
    });
  });
  warn(warnings, "reinstatement_rejected", needed.length);

  if (snapshot.epoch === at.published.epoch && snapshot.seq === at.published.seq) {
    for (const [id, edition] of next.editions) {
      if (result.withdrawnEditions.has(id) || result.unavailableEditions.has(id)) continue;
      const before = published.editions.get(id);
      // Starting to need an entitlement is a restriction, so it is the one field that may change here.
      const kept = before && { ...before, generic_public: before.generic_public && edition.generic_public };
      if (!kept || !sameEdition(kept, edition)) warn(warnings, "grant_held_back");
      if (kept) result.editions.set(id, kept);
      else result.editions.delete(id);
    }
  }
  return withdrawalWins(result);
}

function readReinstatements(
  snapshot: LedgerSnapshot,
  published: LedgerPosition,
  warnings: EdgeWarnings,
): Record<"lifted" | "tooOld", Array<z.infer<typeof reinstatementSchema>>> {
  const rows: readonly unknown[] = Array.isArray(snapshot.reinstatements) ? snapshot.reinstatements : [];
  const valid = rows.flatMap((row) => {
    const { data } = reinstatementSchema.safeParse(row);
    if (data && data.commitSeq <= snapshot.seq) return [data];
    warn(warnings, "reinstatement_rejected");
    return [];
  });
  // An older one was visible when the restriction was published, so the restriction came after it.
  return {
    lifted: valid.filter((r) => r.commitSeq > published.seq),
    tooOld: valid.filter((r) => r.commitSeq <= published.seq),
  };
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
    editions: new Map(),
    withdrawnEditions: new Set(),
    unavailableEditions: new Set(),
    withdrawnRefs: new Map(),
  };
  for (const shard of shards) {
    for (const [id, e] of Object.entries(shard.editions)) content.editions.set(id, e);
    for (const id of shard.withdrawn_editions) content.withdrawnEditions.add(id);
    for (const id of shard.unavailable_editions) content.unavailableEditions.add(id);
    for (const [kid, byEdition] of Object.entries(shard.withdrawn_refs)) {
      if (!content.withdrawnRefs.has(kid)) content.withdrawnRefs.set(kid, new Map());
      for (const [id, hashes] of Object.entries(byEdition)) {
        for (const hash of hashes) addRef(content.withdrawnRefs, kid, id, hash);
      }
    }
  }
  return content;
}

function shardIdCount(s: EdgeShard): number {
  return new Set([
    ...Object.keys(s.editions),
    ...s.withdrawn_editions,
    ...s.unavailable_editions,
    ...Object.values(s.withdrawn_refs).flatMap((byEdition) => Object.keys(byEdition)),
  ]).size;
}

/** Shards stay near this size or below. See docs/edge/manifest-v2.md for the arithmetic. */
export const EDGE_SHARD_TARGET_BYTES = 24 * 1024;

/** The 2^bits shards of this content. Same content, same bytes: keys are sorted and nothing is time-dependent. */
export function edgeShardsAt(content: EdgeContent, bits: number): Array<EdgeShardObject & { shard: EdgeShard }> {
  const refKids = [...content.withdrawnRefs.keys()].sort();
  const shards: EdgeShard[] = Array.from({ length: 2 ** bits }, () => ({
    v: 2,
    editions: {},
    withdrawn_editions: [],
    unavailable_editions: [],
    withdrawn_refs: Object.fromEntries(refKids.map((kid) => [kid, {}])),
  }));
  const ids = new Set([
    ...content.editions.keys(),
    ...content.withdrawnEditions,
    ...content.unavailableEditions,
    ...[...content.withdrawnRefs.values()].flatMap((byEdition) => [...byEdition.keys()]),
  ]);
  for (const id of [...ids].sort()) {
    const shard = shards[parseInt(sha256Hex(id).slice(0, 2), 16) >> (8 - bits)];
    if (!shard) throw new Error("Shard index out of range");
    const edition = content.editions.get(id);
    if (edition) shard.editions[id] = orderEdition(edition);
    if (content.withdrawnEditions.has(id)) shard.withdrawn_editions.push(id);
    if (content.unavailableEditions.has(id)) shard.unavailable_editions.push(id);
    for (const [kid, byEdition] of content.withdrawnRefs) {
      const hashes = byEdition.get(id);
      const target = shard.withdrawn_refs[kid];
      if (hashes?.size && target) target[id] = [...hashes].sort();
    }
  }
  return shards.map((shard) => {
    const body = Buffer.from(JSON.stringify(shard), "utf8");
    return { shard, body, sha256: sha256Hex(body) };
  });
}

/**
 * Splits content by the leading bits of SHA-256(edition_id), using the fewest bits that keep every shard under the
 * target. `minBits` is the current count, so shards split but never merge back and flap.
 */
export function buildEdgeShards(
  content: EdgeContent,
  minBits = 0,
  warnings: EdgeWarnings = {},
): { shardBits: number; shards: EdgeShardObject[] } {
  for (let bits = minBits; ; bits++) {
    const shards = edgeShardsAt(content, bits);
    const large = shards.filter((s) => s.body.length > EDGE_SHARD_TARGET_BYTES);
    // More shards cannot help an edition that is too big on its own.
    const splittable = large.some((s) => shardIdCount(s.shard) > 1);
    if (!splittable || bits >= EDGE_MAX_SHARD_BITS) {
      // Too big is slow, not unsafe, so it is reported and still published.
      warn(warnings, "shard_over_target", large.length);
      return { shardBits: bits, shards: shards.map(({ sha256, body }) => ({ sha256, body })) };
    }
  }
}
