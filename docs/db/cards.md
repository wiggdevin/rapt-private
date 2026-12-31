# Cards, editions and publication approvals

Migration `0009_cards` gives `rapt_app` SELECT and INSERT on all six tables through
`rapt_own_table`. Only the named columns allow UPDATE. No table allows DELETE or
TRUNCATE. The owner also encounters `no_delete` or `append_only` on prohibited writes.

| Table | Class | UPDATE columns |
| --- | --- | --- |
| `edition_pointers` | `keep_rows` | `bundle_sha256`, `bundle_url`, `min_shell_version`, `generic_public`, `status`, `publication_rev`, `rights_rev`, `release_epoch` |
| `card_batches` | `append_only` | None |
| `card_entitlements` | `keep_rows` | `status`, `personalized_media_prefix` |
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
