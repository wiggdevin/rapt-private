# Plane C schema

Postgres 16. Tables are defined in `src/db/schema/*.ts`; triggers, roles and grants are in
`drizzle/0001_plane_c_rules.sql`. Import tables from `src/db/index.ts`.

"Written by" is the only slice that should write the table. Everyone may read.

| Table | Holds | Written by |
|---|---|---|
| `customers` | Buyer email and name, cleared when `erased_at` is set | Checkout, erasure |
| `orders` | Commercial `status` and the separate deletion fence | Stripe webhooks, deletion fence |
| `order_items` | Lines: SKU, edition, quantity, price | Checkout |
| `order_recipients` | Address and gift text. Deleted by trigger when the order is DELETED | Checkout |
| `payments`, `refunds`, `disputes` | Stripe ids, amounts and status | Stripe webhooks |
| `payment_restrictions` | Payment intents that were fully refunded or disputed. No link to an order, so one can arrive first. Append-only | Triggers on `refunds` and `disputes`, Stripe webhooks |
| `print_inventory` | One row per SKU. Quantities are derived by trigger | Inventory API (not the quantities) |
| `inventory_reservations` | Holds on physical stock: held, committed, released | Checkout, print |
| `inventory_movements` | Stock ledger. Append-only | Inventory API |
| `edition_pointers` | Live bundle and revisions per edition. Forward only | Publisher |
| `card_batches`, `card_entitlements` | Print runs and cards. Codes only as a keyed HMAC | Card issuing |
| `reinstatements` | An owner's decision to bring back one edition or card. Append-only | Card issuing, publisher |
| `ledger_entries` | Entitlement changes already durable in the coordinator. Append-only | Coordinator sync |
| `publication_approvals` | Proposals and signed approvals | `src/auth/approvals.ts` |
| `consumed_approvals` | Spent approvals. Append-only | `consumeApproval` |
| `print_jobs`, `print_job_items` | One submission to one vendor, and its lines | Print worker |
| `print_events` | Vendor status history. Append-only | Print worker and webhooks |
| `staging_upload_grants` | Permission to upload one staging key, for one order line, until it expires. Append-only | Upload API |
| `registered_media_copies` | Every known copy of a customer's media | Upload API, Mode B, deletion |
| `mode_b_jobs` | Photo-to-artwork jobs | Mode B worker |
| `copy_deletion_confirmations` | For one external copy: when it was confirmed deleted, by whom, and the evidence. Append-only | Deletion fence |
| `deletion_receipts`, `deletion_external_copies` | Receipt plus its three external-copy lines | Deletion fence |
| `deletion_receipt_revisions` | Every version a receipt has had, with its evidence. Read-only | A trigger |
| `email_outbox` | Template name, ids, idempotency key, attempts. No bodies | Any slice inserts, mail worker updates |
| `email_events`, `email_suppressions` | Provider webhooks (append-only) and blocked addresses (HMAC) | Mail worker |
| `crm_contacts`, `crm_notes`, `crm_tags`, `crm_contact_tags`, `crm_interactions` | CRM | CRM API |
| `content_items`, `content_posts` | Content and its scheduled posts | Content API |
| `content_revisions`, `content_approvals` | Exact text and decisions on it. Append-only | Content API |
| `audit_log` | Who did what to which id. Append-only | `writeAudit` |
| `auth_users`, `auth_sessions`, `auth_passkeys`, `auth_verifications`, `auth_enrollment_invites`, `auth_rate_limits` | Sign-in | `src/auth` |
| `auth_accounts` | Required by better-auth. Always empty: password accounts are refused | Nobody |

## Rules the database enforces

A rule refuses with SQLSTATE 23514 and a constraint name; unique and foreign keys with 23505 and
23503 and theirs. Match them with `violatesConstraint(error, "<name>")`. An update or delete that
`rapt_app` has no right to is 42501, with no name.

- **Deletion fence.** `deletion_state` goes ACTIVE, DELETING, DELETED and never back. Starting a
  deletion raises `order_generation` by one and moves the horizon to the latest live upload grant.
  DELETED needs a recorded durable delete, no promotions in flight, the horizon passed and every
  internal media copy marked deleted. Grants, media and Mode B jobs need an ACTIVE order and its
  current generation. A repurchase is a new order id.
- **`durable_delete_recorded_at`** keeps its first value, so recording it twice is safe.
- **Promotion counter.** `in_flight_promotions` changes only through `rapt_acquire_promotion_slot(order,
  generation)` and `rapt_release_promotion_slot(order)`, one at a time. `rapt_app` cannot write the
  column, and starting a deletion cannot change it.
- **Receipts.** Write a receipt and its three copy rows in one transaction. The check runs at
  COMMIT: PROVISIONAL while any line is outstanding, FINAL only when none is. A line cannot say
  `not_applicable` while a copy is registered there, or `confirmed` while one of those copies has no
  confirmation of its own.
- **One confirmation, one copy.** Insert a `copy_deletion_confirmations` row for each external copy.
  It cannot be older than the registration, dated in the future or changed later.
- **FINAL is frozen**, and so is a confirmed line. A copy found late can still be registered. The
  database then sets that line back to `outstanding` and the receipt back to PROVISIONAL, and writes a
  `deletion_receipt.reopen` audit row. Nothing else reopens a receipt. What it said before stays in
  `deletion_receipt_revisions`.
- **Stock.** A new SKU starts at 0. Change stock by inserting movements or reservations.
- **Payments.** An order can have more than one successful payment, because a customer can be charged
  twice. Record the duplicate and refund it. That refund stops the order for good, like any other full
  refund, so what was bought needs a new order.
- **Order status** moves forward only. `refunded`, `canceled` and `payment_failed` can be reached from
  any status that has the facts for it, and lead nowhere except to each other.
- **Provider ids** on payments, refunds and disputes are written once. Succeeded and canceled payments,
  succeeded refunds and decided disputes keep their status. Refunds that are pending, waiting for the
  customer or succeeded can never add up to more than the payment.
- **Payment restrictions.** Once a payment's refunds cover it, even if only requested, or any dispute is
  recorded, a trigger adds a `payment_restrictions` row. Nothing removes it: not a failed refund, not a
  won dispute. One restricted payment blocks the whole order, even if another payment succeeded. Adding
  a refund or a dispute waits for work on the order that is committing. A row inserted directly does not
  wait, and counts for everything that starts after it commits.
- **Eligibility.** `rapt_order_block_reason(order, generation)` returns null when an order may be printed
  or played, and otherwise the first reason why not: `order_must_be_active`, `order_generation_stale`,
  `order_not_paid`, `order_payment_restricted` or `customer_erased`. An order needs a paid status and
  succeeded payments that cover its total. Extend this one function for a new reason to stop.
- **Editions and cards.** What they are bound to is frozen at insert. Withdrawing always works. Going
  back from `withdrawn`, or from a `pending_durable` that was once `active`, needs a `reinstatements`
  row by an enabled owner, written after the restriction and in the same transaction. Withdrawing again
  is a new restriction. A card that
  belongs to an order also needs that order to pass the eligibility function.
- **Print jobs** start `queued`. Submitting one, or trying again, needs an order that passes the
  eligibility function, at least one line, no withdrawn edition (`print_jobs_edition_restricted`), the
  next attempt number and a lease (`lease_owner`, `lease_expires_at`). While a lease runs nobody else can
  claim the job. After submission the job and its lines are frozen. So are the order, SKU, edition,
  quantity and personalisation of those order lines until the job fails or is cancelled, and the address
  while a job is `submitting`, `accepted` or `in_production`. The status moves forward only and never back
  to `queued`, because after a timeout the vendor may have it. Vendor updates and cancelling are always
  allowed. A claim that meets an edition somebody is changing fails with 40001; `withTransaction` tries it
  again. An order line can be in only one open job, across all vendors. A withdrawn card does not stop
  a reprint of its line.
- **Mode B jobs** go `queued`, `running`, `qa_passed` or `qa_flagged`, `promoted`. A failed job can be
  queued again. Every step that moves work forward needs an ACTIVE order on the job's generation;
  `cancelled`, `rejected_stale` and `failed` never do. Rows can be deleted once the order's deletion has
  started.
- **Order lines.** Grants name their order line, and media copies and cards can. The database checks
  that the line belongs to the same order. `personalized_media_prefix` must start with
  `orders/<order_id>/` and end with `/`.
- **Approvals.** The envelope is frozen at proposal. An enabled owner who is not the proposer
  approves it, for at most four hours. It is spent once, for exactly the same envelope, and only while
  the approver is still an enabled owner and the passkey that signed it still exists. Until then it
  can be withdrawn (`revoked`).
- **Email** for an order carries its `order_generation`. Queueing and claiming both check, under lock,
  that the order is ACTIVE on that generation and the customer is not erased. Starting a deletion or
  erasing a customer cancels unsent email and clears its address and `template_refs`. The only email
  about a DELETED order is `deletion_receipt`, and it must name that order's receipt.
- **Agents** cannot have a session, a passkey or an invite (composite foreign key).
- **A session** belongs to the passkey that opened it and goes away with it.
- **Isolation.** Rules that lock a row and then read others refuse `repeatable read` and
  `serializable` (`read_committed_required`), because those levels would read data from before the
  lock. Use the default in every transaction that writes.
- **Append-only tables** refuse UPDATE, DELETE and TRUNCATE for every role.

- **Ledger order.** `ledger_entries.seq` is assigned before commit, so a lower number can appear after a
  higher one. Its maximum does not show that nothing is missing. A publisher must use the coordinator's
  own contiguous committed position, which each row names in `durable_log_ref`.

## Personal data

| Table | What | Kept until |
|---|---|---|
| `customers` | Email, name | Erasure. The Stripe customer id is kept |
| `order_recipients` | Name, address, gift text | The order is DELETED, or erasure |
| `crm_contacts`, `crm_interactions` | Name, company, email, summary | Erasure replaces the text and keeps the row, which then takes no new text (`erased_at`). Matches the customer, their orders, and contacts with the same address. A new contact with that address is not recognised |
| `crm_notes`, `crm_contact_tags` | Free text and labels | Erasure |
| `email_outbox` | Address | The email is sent, canceled, suppressed or failed |
| `email_suppressions` | Keyed hash of an address | Kept, so a blocked address stays blocked |
| `registered_media_copies`, `staging_upload_grants`, `mode_b_jobs` | Where a customer's photos and artwork are, by id | Kept as proof of deletion; Mode B jobs can be deleted |
| `deletion_receipts`, `deletion_external_copies`, `copy_deletion_confirmations`, `deletion_receipt_revisions` | Ids, times, and who confirmed a deletion | Kept as proof of deletion |
| `orders`, `payments`, `refunds`, `disputes`, `payment_restrictions`, `print_jobs`, `print_events` | Provider ids and tracking numbers that lead to a person at the provider | Kept as financial and shipping records |
| `auth_users` | Staff name and email | Kept, because the audit log refers to it |
| `auth_passkeys`, `auth_sessions`, `auth_enrollment_invites` | Staff credentials, session times, invites | Revoked, ended or expired |
| `auth_verifications` | Temporary sign-in and enrolment challenges, with the staff member's id, name and email during enrolment | 5 minutes, then the next `pruneExpiredAuthRows` |
| `auth_rate_limits` | Digest of a client's network address, and ids of staff and agent identities | The window ends, then the next `pruneExpiredAuthRows` |
| `content_revisions`, `content_items` | Text written for publication. No customer data | Kept |

How long the rows that are kept stay is the owner's decision and is not set here.

Erasing a customer does not delete photos or artwork; deleting each order does. Delete the orders and
send their receipts first, because nothing is mailed to an erased customer.

Never put personal data in `audit_log`, reason codes, decision references or ids. Audit details and
email `template_refs` accept only the keys listed in `rapt_typed_refs_ok`, each with an id, a code, a
number or true/false. An audit `target_type` comes from a fixed list and `target_id` is an id.

## Roles

`rapt_app` can read everywhere, and insert, update or delete only where the rules allow. It cannot
write stock quantities, the promotion counter or receipt revisions. It has no login. Outside this repo, create a login and `grant rapt_app to <login>`; use it in
`DATABASE_URL`. `DATABASE_DIRECT_URL` used for migrations needs the owner role. Row level security
is on for every table with a policy for `rapt_app` only, so Supabase's REST roles see nothing.
