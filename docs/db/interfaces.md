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
| Publisher | `proposePublication`, `consumeApproval(tx, ...)` | `edition_pointers`, `publication_approvals`, `consumed_approvals` |

Shared types and helpers:

- `PlaneCDatabase`: `.db`, `.withTransaction(work, options)`, `.health()`, `.stats()`, `.close()`.
- `PlaneCTransaction`: take this in any helper that must be atomic with its caller. Take
  `PlaneCQueryable` when either will do.
- `writeAudit(tx, entry)`: in the same transaction as the change it describes.
- `Guard`, `HumanPrincipal`, `Handler` (`(request: Request) => Promise<Response>`).
- `violatesConstraint(error, name)`, `safeDbError(error)`, `newId(prefix)`.

## Notes for the deletion store

- `acquirePromotionSlot`: one `UPDATE orders SET in_flight_promotions = in_flight_promotions + 1
  WHERE id = $1 AND deletion_state = 'ACTIVE' AND order_generation = $2 RETURNING id`.
- `patchOrder` must never write `in_flight_promotions`.
- `saveReceipt` must write the receipt and its three copy rows in one `withTransaction`.
- Mark internal copies with `deleted_at` before moving to DELETED, or the database refuses.

## Notes for workers

Claim rows with `FOR UPDATE SKIP LOCKED` in a short transaction, call the provider outside it, then
record the result in a second transaction.
