# Transactional email

[Migration 0012](../../drizzle/0012_email_outbox.sql) grants `rapt_app` SELECT and INSERT
through `rapt_own_table` with row security. No table grants DELETE, TRUNCATE or table-wide UPDATE.

| Table | Class | UPDATE columns |
| --- | --- | --- |
| `email_outbox` | `keep_rows` | `status`, `attempts`, `next_attempt_at`, `lease_token`, `lease_expires_at`, `uncertain_since_at`, `provider_message_id`, `last_error_code`, `sent_at` |
| `email_events` | `append_only` | None |
| `email_suppressions` | `keep_rows` | `reason` only, so a later webhook can update it |

## Two template classes

Every [template](../../src/emails/render.ts) needs an order and its current fence generation.
The optional customer must be the buyer. The optional line must belong to the order.

| Class | Group | Templates | Eligibility |
| --- | --- | --- | --- |
| Order mail | Fulfillment | `order_confirmation`, `card_shipped`, `gift_received`, `print_delayed`, `card_delivered` | ACTIVE, eligible payment, active editions and cards |
| Order mail | Lifecycle | `refund_issued`, `order_cancelled`, `playback_turned_off` | ACTIVE, even after refund, cancellation or withdrawal |
| Deletion compliance | Deletion notices | `deletion_request_received`, `deletion_receipt` | Request while ACTIVE or DELETING. Receipt only when DELETED |

Fulfillment uses [the media guard](media.md) for `rapt_orders_may_play_or_print`,
holds, lost disputes, full refund reports and withdrawals. Each covered line must
also have a card at this generation. A linked message covers its line, an unlinked
one covers every line, and order-wide restrictions apply to both.

A receipt names the current `deletion_receipt_revisions` row by order and revision.
Its receipt ID and generation must match. As in [the receipt rules](../../src/deletion/receipts.ts),
the horizon must have passed and internal storage must have been verified empty.
A provisional receipt also needs an outstanding external copy. The renderer controls
permission to send corrections.

## Dispatch and retention

Enqueue as `pending` with a unique event key and zero attempts. Render at dispatch.
Store only opaque IDs, codes and typed `template_refs` accepted by `rapt_typed_refs_ok`
(up to 2,000 characters, no `@`). Relational bindings take precedence and conflicting
references are refused. Never persist subjects, bodies or webhook payloads here.

Use short READ COMMITTED transactions. Enqueue and every claim check eligibility
immediately and again at commit. Leave the commit check deferred, retry SQLSTATE
`40001` and wait for commit before dispatch. Keep claims and cancellations in
separate transactions because the deferred check evaluates the row as written at
each event. Claim a due or expired row with `FOR UPDATE SKIP LOCKED`, set `sending`,
increment attempts once and supply a fresh token and future expiry. Return the
**previous** uncertainty time to the [mailer](../mailer/mailer.md). The trigger
records the first unsettled attempt and preserves it across expired leases. Settle
with the ID and current token in the WHERE clause. A retry returns to `pending`
with the outcome's uncertainty time; if a retry settlement hits an eligibility
refusal, cancel the row with the same uncertainty time rather than leaving it `sending`, and retry only on `40001`.

Only `sending` and a late acknowledgement of a previously claimed `canceled` row
(`attempts > 0`) can become `sent`. Record the unique provider ID and send time
together. Terminal states erase the address, HMAC and lease. Cancellation also clears
references.

The worker's `order-deletions` queues both deletion mails: the first once a deletion has started, the receipt once it may
be sent. An order without a buyer, or whose buyer was erased, gets neither.

[Migration 0013](crm-content.md) closes W2. On entry to `DELETING`, the fence
cancels pending and sending rows except `deletion_request_received`. A request
from the prior generation still fails the generation check. At `DELETED`, only
`deletion_receipt` is exempt and the order loses its recipient. Customer erasure
cancels every live match by buyer, order or address digest, including receipts.
Enqueue, claim and retry lock the buyer and the class 6 address key through
commit. Before dispatch, recheck the live lease and erasure under those locks
as well as taking the suppression lock below. `PostgresMailSuppression.whileClaimed`
does so, and also rechecks eligibility and that the buyer still has this address.

## Suppression

Compute a keyed HMAC of the validated stored address in the application. Supply the
same lowercase hex digest to both tables. PostgreSQL checks its shape and membership.
All templates, including receipts, honor `hard_bounce`, `complaint`, `unsubscribed`
and `manual`. The [mailer](../../src/mailer/suppression.ts) currently emits the
first two. Unsuppression requires an owner migration.

Record the unique webhook event and any suppression together. Events can precede
the outbox acknowledgement. Suppression inserts lock `(5, hashtext(email_hmac_hex))`
exclusively. Immediately before sending, take the corresponding shared transaction
lock on the primary, reread suppression in a separate statement and start the
request under that lock. A claim alone cannot cover the time until dispatch.
