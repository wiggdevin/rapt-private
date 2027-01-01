# Cards, editions and publication approvals

Migration `0009_cards` gives `rapt_app` SELECT and INSERT on its tables through
`rapt_own_table`, and `0024_card_withdrawals` on `card_withdrawals`. Only the named columns allow UPDATE. No table allows DELETE or
TRUNCATE. The owner also encounters `no_delete` or `append_only` on prohibited writes.

| Table | Class | UPDATE columns |
| --- | --- | --- |
| `edition_pointers` | `keep_rows` | `bundle_sha256`, `bundle_url`, `min_shell_version`, `generic_public`, `status`, `publication_rev`, `rights_rev`, `release_epoch` |
| `card_batches` | `append_only` | None |
| `card_entitlements` | `keep_rows` | `status`, `personalized_media_prefix` |
| `card_withdrawals` | `append_only` | None |
| `reinstatements` | `append_only` | None |
| `publication_approvals` | `keep_rows` | `status`, `approver_id`, `envelope_digest`, `signature`, `expires_at`, `revoked_by` |
| `consumed_approvals` | `append_only` | None |

## Publishing and restricting

An edition keeps its design. A different bundle hash requires a higher publication revision.
The rights revision and release epoch also never decrease. Each batch names one edition
and HMAC key. Store only the printed code's keyed digest and key ID. Use opaque identifiers,
public HTTPS bundle paths without parameters and machine decision references.

A linked card must match the order's current ACTIVE generation and any named line must
belong to that order and edition. New links, activation and attaching or changing media
lock the order then its fence `FOR SHARE`. Activation and media attachment also call
`rapt_orders_may_play_or_print`. Recheck [eligibility](payments.md) at play and print time.
Withdrawing a card or clearing its media remains possible after payment or deletion changes.

Both `pending_durable` and `withdrawn` keep a subject off. A new pending subject can
activate once without reinstatement. After restriction, insert an enabled human owner's
`reinstatements` row for that edition or copy before lifting the restriction in the same
transaction. PostgreSQL locks the owner and stamps the transaction ID and time. Writing a
restricted status again renews the restriction and invalidates earlier decisions.
The coordinator must still record the operation in Log A, Witness B and the atomic decision
object before expanding access.

## Cards of a paid order

The [worker](../../README.md#worker) takes a paid order through two steps.

1. **Make.** One transaction inserts a batch for each order line and a card for each copy, all `pending_durable`, and
   moves the order from `paid` to `generating`. So two workers, or a crash, cannot make them twice.
2. **Switch on.** Each batch, then each of its cards, goes to the [ledger](../../src/cards/ledger.ts) as
   `BATCH_MINTED` and `CREDENTIAL_MAPPED`. Only when all are final does one transaction activate the cards and put
   `order_confirmation` in the outbox. A run that was cut off sends the same operations again. The transaction looks at the
   order once more and switches on all of its cards or none. `rapt_media_check` runs in it on its own, because a mail that
   is refused takes its checks with it.

Until the coordinator is connected there is no ledger, so the second step does not run and the cards stay off.

Cards that are on go to [artwork and a print job](print.md#artwork).

Both steps leave an order alone while it has no customer or address, the customer was erased, an edition of it is not
active, a line comes from physical stock (those cards were printed earlier, with their own links), one of its cards was
withdrawn, or a line does not have a card for each copy. `orders-waiting` names it with that reason. It also names orders
whose cards are on and in no print job yet: `artwork_in_review`, `artwork_refused`, `personalized` or `not_queued`, and orders whose
[print job needs a person](print.md#at-the-printer). The
oldest orders of each reason come first. An order under a refund, a dispute or a deletion is left alone without a report.

## Withdrawn cards

A refund, a dispute or a restriction of the card takes it off in this database at once. The ledger has to know too, or a
database rebuilt from it would bring the card back. Every five seconds the job `cards-withdraw` looks for such cards and calls
`withdrawals(copyId, round)` for each. That is `WITHDRAW_COPY` in both logs of the ledger. The answer goes to `card_withdrawals`.

- **Which cards.** All cards of an order that may no longer play: its payment has a permanent or a pending restriction, went
  back in full or lost a dispute, or the order is `canceled` or `refunded`. A pending restriction counts because some stay pending for
  good. Also cards that are off after having been restricted themselves. Cards that were never on count too, as their grant may have reached the ledger.
- **Round.** 1, and one more for each reinstatement of the card in `reinstatements`. In the ledger a reinstatement ends the
  withdrawals before it. Nothing tells the ledger of one yet, so a card that an owner brings back stays off there.
  Right before each call the job looks whether the card is still off. An owner can still bring it back during the call. What
  will record reinstatements has to put the two in order.
- **A run.** At most 50 cards of an order, then the next order. Each card is kept on its own, so the next run goes on from there. A card
  that the ledger refuses does not hold up the others: it is tried again after them, and the log names it in `failedCards`. It stays off here, and `/health` answers 503 once the job has not succeeded for five minutes.
- **Until then.** If the database were lost between a refund and this record, the card would be on again. Stripe keeps
  its events for 30 days. A new database has no cursor, so the sweep starts 29 days back and finds a refund of that time again.
- **Not recorded.** A withdrawn edition (`WITHDRAW_EDITION`), and cards without an order. Nothing makes such cards yet. Deleted orders are in
  the ledger as [`DELETE_ORDER`](deletion-store.md#the-ledger).

## The master key

A card's secret is the first 128 bits of `HMAC(secret key, copy id)`. It is stored nowhere, so the artwork can be made again
after a crash. The database and the ledger hold `HMAC(hash key, secret)`. Both keys are derived from `CARD_MASTER_KEY`.
Looking a card up needs the hash key only, and that key cannot make a link. `key_id` is a fingerprint of the hash key.

- Whoever has the master key and a copy id can make that card's link. Only the worker gets it. If it leaks, a new key is not
  enough: every card with the old `key_id` has to be withdrawn.
- A new master key gives a new `key_id`. Cards printed before need the old hash key for as long as they should play, and
  artwork of an older `key_id` needs the old master key. So finish what is in print before changing it, and keep every key.
- If it is lost, printed cards still play as long as the hash key is kept, but no link can be made again.
- Nothing hands out the hash key yet. Until the step that connects the edge does, the master key is the only copy of both,
  so it belongs in the vault before the first card is made.
- `key_id` is 32 bits, enough to tell a handful of keys apart and short enough for the printed code. Before a new key goes
  into use, check that `card_batches` does not hold its `key_id` yet.

## Approval lock order

Use READ COMMITTED. Auth verifies the WebAuthn assertion and updates its counter.
The database stamps proposal, decision, revocation and consumption times. Omit
`decided_at` and `revoked_at` from application updates. An agent may propose. The
decision maker and revoker must be human, and approval needs a different, enabled owner
with the signing passkey. The envelope, nonce and rollback targets freeze at proposal.
Approval expires within four hours.

1. Read the approved signer without a row lock. Never pre-lock the approval for consumption.
2. Lock `auth_users` for that owner `FOR SHARE`, then the matching `auth_passkeys` row
   `FOR KEY SHARE`.
3. Lock `publication_approvals` `FOR SHARE`, rechecking approved status and expiry before
   inserting the matching envelope into `consumed_approvals` in the authorized transaction.

Auth must take the user lock first for disable, passkey removal and recovery, remove
passkeys, then withdraw unused approvals in a fresh statement. This lets an earlier restriction finish while consumption waits.
If consumption wins first, withdrawal sees the spent row. Auth must skip spent approvals
when withdrawing access so one spent approval cannot undo the restriction.

## Refusals

Trigger refusals carry SQLSTATE `23514` and the following constraint names.
Foreign key mismatches use `23503`. Repeated approval IDs or nonces use `23505`.

| Rule | Constraint names |
| --- | --- |
| Edition identity and revisions | `edition_pointers_frozen`, `edition_pointers_monotonic` |
| Card identity and eligibility | `card_entitlements_frozen`, `order_not_active`, `card_entitlements_order_ineligible` |
| Owner and decision freshness | `reinstatements_current_owner`, `reinstatement_required` |
| Approval transitions | `publication_approvals_start_proposed`, `publication_approvals_envelope_frozen`, `publication_approvals_final`, `publication_approvals_current_owner`, `publication_approvals_consumed` |
| Consumption | `consumed_approvals_must_be_approved`, `consumed_approvals_approver_current`, `consumed_approvals_not_expired` |
| Isolation | `read_committed_required` |
