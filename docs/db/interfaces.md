# Interfaces for later slices

Import from `src/db/index.ts` and `src/auth/index.ts`. Do not edit the tables here; a slice that needs its
own table adds a migration ([migrations.md](migrations.md)).

| Slice | Implement or call | Tables |
|---|---|---|
| Deletion fence | `DurableDeletionStore` and `MediaBucketAdapter` from `src/deletion/fence.ts` | `orders`, `staging_upload_grants`, `registered_media_copies`, `copy_deletion_confirmations`, `deletion_*` |
| Stripe | `database.withTransaction`. The event table comes with that slice | `orders`, `payments`, `refunds`, `disputes`, `payment_restrictions` |
| Checkout | `database.withTransaction` | `customers`, `orders`, `order_items`, `order_recipients`, `inventory_reservations` |
| Mode B and QA | `evaluateAutomatedQaGate` from `src/qa/gate.ts`. The QA tables come with that slice | `mode_b_jobs` |
| Print | Unique `idempotency_key` per submission | `print_jobs`, `print_job_items`, `print_events` |
| Email | Insert into the outbox in the transaction that causes the email | `email_outbox`, `email_events`, `email_suppressions` |
| CRM, inventory, content | `guard.protect(action, handler)`, with the action added to `src/auth/actions.ts` | `crm_*`, `print_inventory`, `inventory_*`, `content_*` |
| Publisher | `proposePublication`, `withdrawApproval`, `consumeApproval(tx, ...)` | `edition_pointers`, `reinstatements`, `publication_approvals`, `consumed_approvals` |

Shared types and helpers:

- `PlaneCDatabase`: `.db`, `.withTransaction(work, options)`, `.health()`, `.stats()`, `.close()`.
- `PlaneCTransaction`: take this in any helper that must be atomic with its caller. Take
  `PlaneCQueryable` when either will do.
- `writeAudit(tx, entry)`: in the same transaction as the change it describes.
- `assertPrincipalCurrent(tx, principal, roles, options)`: call it in the transaction of every action a
  person takes ([auth.md](auth.md)).
- `Guard`, `HumanPrincipal`, `Handler` (`(request: Request) => Promise<Response>`).
- `violatesConstraint(error, name)`, `PlaneCDatabaseError`, `safeDbError(error)`, `newId(prefix)`.

## Notes for the deletion store

- `acquirePromotionSlot`: `SELECT rapt_acquire_promotion_slot($1, $2)` with the order and the expected
  generation. `releasePromotionSlot`: `SELECT rapt_release_promotion_slot($1)`. Both return a boolean.
- `patchOrder` must never write `in_flight_promotions`; the database refuses it.
- A promoter that crashed leaves its slot taken, and the deletion waits. An operator checks that nothing
  is still copying and calls the release function once.
- `saveReceipt` must write the receipt and its three copy rows in one `withTransaction`.
- Mark internal copies with `deleted_at` before moving to DELETED, or the database refuses.
- Register every external copy in `registered_media_copies`, even one found after the receipt was
  issued. That reopens the receipt.
- To confirm: insert one `copy_deletion_confirmations` row for each copy, with the time the vendor
  gave, who recorded it and an evidence reference. When every copy at that location has one, set the
  line to `confirmed`; when no line is outstanding, set the receipt to FINAL in the same transaction.
- If the vendor's time is before `registered_at`, that answer does not cover the copy. Ask again; never
  change the vendor's time.
- Insert the `deletion_receipt` email after the receipt, with `order_generation` and
  `deletion_receipt_id`. Erase the customer once that email is `sent`, or has ended as `failed`,
  `suppressed` or `canceled`: erasure cancels one that is still `pending` or `sending`.

## Notes for payments

- Record the provider's event even when it is about an order that has stopped. Refunds and disputes are
  never refused because of an order's state.
- For a full refund or any dispute that arrives before its payment, insert a `payment_restrictions` row with
  the payment intent id. It takes effect as soon as the payment exists. You may insert one for any other
  refund that should stop the order. It is never made to wait, so work that is committing at that moment
  still goes through.
- Restrictions go by payment intent id only. If an event has just a charge id, look up the intent first.
- A refund the bank sends back later stays `succeeded` here. Handle it as a new fact, not as a status change.

## Notes for uploads and cards

- A `staging_upload_grants` row needs the `order_item_id` it is for, and cannot be changed later. For
  a longer window, insert a new grant with the next attempt number.
- A Mode B job finds its order line through its grant. Set `order_item_id` on media copies and cards
  when they belong to one line, and give each line its own prefix, `orders/<order_id>/<item_id>/`.
- Set a card's `order_id`, `order_item_id` and `order_generation` when you insert it. They cannot be
  added or changed later.
- To bring back an edition or a card, insert the `reinstatements` row (`subject_kind`, `subject_id`,
  `decided_by`, `decision_ref`) and change the status in one transaction, after
  `assertPrincipalCurrent` with the fresh-session limit.
- Playback must ask `rapt_order_block_reason` for a card that belongs to an order. A refund does not
  change the card's own status.

## Notes for print

Insert the job as `queued` with the order's current `order_generation` and add its lines. To claim it, set
`submitting`, raise `attempts` by one and set `lease_owner` and `lease_expires_at` in one update, then
call the vendor. Claim inside `withTransaction`: a claim that meets a change to one of its editions fails
with SQLSTATE 40001 and is tried again. If 40001 still comes out, nothing was claimed; leave the job and
claim it later. A refusal named after the order, the customer or the payment
(see "Eligibility" in [schema.md](schema.md)) means it may not be printed: cancel the job.
Make the lease longer than the vendor call's timeout.

After a timeout, leave the job `submitting` and set `next_attempt_at`. Once the lease has run out, claim
it again with the same idempotency key. Mark it `failed` or `cancelled` only when the vendor says it does
not have it: both are final, and both free the line for another vendor.

## Notes for email

Queue with `status = 'pending'`. For an email about an order, set `order_id` and its current
`order_generation`. To claim one, set `sending`, raise `attempts` and set `lease_expires_at`. That is where
the order and customer are checked, so call the provider only after the claim has committed. A claim
refused with `order_must_be_active`, `order_generation_stale` or `customer_erased` was canceled or should be.

## Notes for workers

Claim rows with `FOR UPDATE SKIP LOCKED` in a short transaction, call the provider outside it, then
record the result in a second transaction.

The checks above lock the order after the row being claimed, while a deletion locks the order first, so the
two can deadlock. Postgres ends one of them and `withTransaction` runs it again. Locking the order row
first avoids it.
