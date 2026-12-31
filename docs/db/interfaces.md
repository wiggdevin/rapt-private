# Interfaces for later slices

Import from `src/db/index.ts` and `src/auth/index.ts`. Do not edit the schema.

| Slice | Implement or call | Tables |
|---|---|---|
| Deletion fence | `DurableDeletionStore` and `MediaBucketAdapter` from `src/deletion/fence.ts` | `orders`, `staging_upload_grants`, `registered_media_copies`, `deletion_*` |
| Stripe | `runStripeEventOnce(database, event, apply)` | `stripe_events`, `orders`, `payments`, `refunds`, `disputes` |
| Checkout | `database.withTransaction` | `customers`, `orders`, `order_items`, `order_recipients`, `inventory_reservations` |
| Mode B and QA | `evaluateAutomatedQaGate` from `src/qa/gate.ts` | `mode_b_jobs`, `qa_decisions`, `qa_exception_queue` |
| Print | Unique `idempotency_key` per submission | `print_jobs`, `print_job_items`, `print_events` |
| Email | Insert into the outbox in the transaction that causes the email | `email_outbox`, `email_events`, `email_suppressions` |
| CRM, inventory, content | `guard.protect(roles, handler)` | `crm_*`, `print_inventory`, `inventory_*`, `content_*` |
| Publisher | `proposePublication`, `withdrawApproval`, `consumeApproval(tx, ...)` | `edition_pointers`, `publication_approvals`, `consumed_approvals` |

Shared types and helpers:

- `PlaneCDatabase`: `.db`, `.withTransaction(work, options)`, `.health()`, `.stats()`, `.close()`.
- `PlaneCTransaction`: take this in any helper that must be atomic with its caller. Take
  `PlaneCQueryable` when either will do.
- `writeAudit(tx, entry)`: in the same transaction as the change it describes.
- `Guard`, `HumanPrincipal`, `Handler` (`(request: Request) => Promise<Response>`).
- `violatesConstraint(error, name)`, `PlaneCDatabaseError`, `safeDbError(error)`, `newId(prefix)`.

## Notes for the deletion store

- `acquirePromotionSlot`: one `UPDATE orders SET in_flight_promotions = in_flight_promotions + 1
  WHERE id = $1 AND deletion_state = 'ACTIVE' AND order_generation = $2 RETURNING id`.
- `patchOrder` must never write `in_flight_promotions`.
- `saveReceipt` must write the receipt and its three copy rows in one `withTransaction`.
- Mark internal copies with `deleted_at` before moving to DELETED, or the database refuses.
- Register every external copy in `registered_media_copies`, even one found after the receipt was
  issued. That reopens the receipt; confirm the line, with the time
  the vendor confirmed, and set FINAL again in one transaction.
- A confirmation covers copies registered up to its time. If a vendor's rounded time falls just before
  `registered_at` for a copy it did confirm, set that copy's `deleted_at` to the vendor's time in the
  same transaction. Never replace the vendor's time with a later one.
- Insert the deletion receipt email after DELETED, because that step cancels unsent email.

## Notes for uploads and cards

- A `staging_upload_grants` row needs the `order_item_id` it is for, and cannot be changed later. For
  a longer window, insert a new grant with the next attempt number.
- A Mode B job finds its order line through its grant. Set `order_item_id` on media copies and cards
  when they belong to one line, and give each line its own prefix, `orders/<order_id>/<item_id>/`.

## Notes for print

Insert the job as `queued`, add its lines, then set `submitting` and raise `attempts` before calling
the vendor. If that update fails with `order_must_be_active`, cancel the job.

After a timeout, leave the job `submitting`, set `next_attempt_at`, and try again with the same
idempotency key, raising `attempts`. Mark it `failed` or `cancelled` only when the vendor says it does
not have it: both are final, and both free the line for another vendor.

## Notes for workers

Claim rows with `FOR UPDATE SKIP LOCKED` in a short transaction, call the provider outside it, then
record the result in a second transaction.
