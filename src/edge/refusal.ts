export type EdgePublishRefusal =
  /** The ledger could not be read. */
  | "ledger_unavailable"
  /** The ledger read is not provably current: a replica, a cached answer, or a clock that is far off. */
  | "ledger_not_fresh"
  /** The ledger read is older than what is already public. Usually a lagging replica or a restored database. */
  | "ledger_behind_pointer"
  /** `publishNow` was given a commit that the ledger read does not contain. */
  | "ledger_behind_commit"
  /** A restriction row is malformed and does not say which edition it is about. */
  | "restriction_unreadable"
  /** A published shard that is about to change is gone or damaged, so its restrictions cannot be carried over. */
  | "published_shard_unreadable"
  /** There is no ref key, or none of them made the published refs. Pass the old one in `previousRefs`. */
  | "ref_key_unknown"
  /** A shard is too large for players and cannot be split further. It holds one edition, or a few that always share it. */
  | "shard_too_large"
  /** No head object. Never created implicitly: see `bootstrap`. */
  | "pointer_missing"
  | "pointer_exists"
  /** The head object does not verify with the trusted keys, so its generation cannot be believed. */
  | "pointer_untrusted"
  /** This publisher's own key is not in `trustedKeys`, so no player would accept its heads. */
  | "signer_untrusted";

/** Nothing was published. The public head stays valid until it expires, then every card is "temporarily unavailable". */
export class EdgePublishRefusedError extends Error {
  constructor(readonly code: EdgePublishRefusal) {
    super(`Edge publish refused: ${code}`);
    this.name = "EdgePublishRefusedError";
  }
}
