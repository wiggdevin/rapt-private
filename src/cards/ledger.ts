/** One grant in the coordinator's ledger. The names in the payload are the coordinator's. */
export type CardGrant =
  | { opId: string; opType: "BATCH_MINTED"; payload: { batch_id: string; edition_id: string; key_id: string; size: number } }
  | {
      opId: string;
      opType: "CREDENTIAL_MAPPED";
      payload: { credential_hash: string; copy_id: string; order_id: string; edition_id: string; batch_id: string };
    };

/** The ledger that has to know a card before the card is switched on. The coordinator stands behind it. */
export interface CardLedgerPort {
  /**
   * Resolves only once the grant is final: committed in Log A and witnessed in B. Throws in every other case, also when
   * it does not know. The same grant comes again after a crash, and from two workers at once, with the same `opId` and
   * payload. That must give one grant. The worker stops
   * waiting after its call timeout, and the same grant comes again later.
   */
  record(grant: CardGrant): Promise<void>;
}

/**
 * Records that a card is off for good, so that it stays off when the database is rebuilt. Resolves only once both logs of
 * the ledger have it, and throws in every other case. The same card and round come again after a crash, and from two workers
 * at once, and must give the same entry. `round` is 1, and one more for each time that somebody switched the card back on.
 */
export type AppendWithdrawCopy = (copyId: string, round: number) => Promise<{ ledgerSeq: number; headHash: string }>;
