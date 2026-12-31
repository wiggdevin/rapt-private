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
| `stripe_events` | One row per handled event id. Append-only | `runStripeEventOnce` |
| `print_inventory` | One row per SKU. Quantities are derived by trigger | Inventory API (not the quantities) |
| `inventory_reservations` | Holds on physical stock: held, committed, released | Checkout, print |
| `inventory_movements` | Stock ledger. Append-only | Inventory API |
| `edition_pointers` | Live bundle and revisions per edition. Forward only | Publisher |
| `card_batches`, `card_entitlements` | Print runs and cards. Codes only as a keyed HMAC | Card issuing |
| `ledger_entries` | Entitlement changes already durable in the coordinator. Append-only | Coordinator sync |
| `publication_approvals` | Proposals and signed approvals | `src/auth/approvals.ts` |
| `consumed_approvals` | Spent approvals. Append-only | `consumeApproval` |
| `print_jobs`, `print_job_items` | One submission to one vendor, and its lines | Print worker |
| `print_events` | Vendor status history. Append-only | Print worker and webhooks |
| `staging_upload_grants` | Permission to upload one staging key, for one order line, until it expires. Append-only | Upload API |
| `registered_media_copies` | Every known copy of a customer's media | Upload API, Mode B, deletion |
| `mode_b_jobs` | Photo-to-artwork jobs | Mode B worker |
| `qa_decisions` | Result of the automated gate. Append-only | Mode B worker |
| `qa_exception_queue` | Only what the gate escalated | QA console |
| `deletion_receipts`, `deletion_external_copies` | Receipt plus its three external-copy rows | Deletion fence |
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
- **Receipts.** Write a receipt and its three copy rows in one transaction. The check runs at
  COMMIT: PROVISIONAL while any copy is outstanding, FINAL only when none is, and no line may say
  `not_applicable` or `confirmed` while a registered copy exists there. Confirming a line marks that
  location's registered copies deleted.
- **A copy found late** can still be registered at an external location. The database then sets that
  line back to `outstanding` and the receipt back to PROVISIONAL, and writes a
  `deletion_receipt.reopen` audit row. Nothing else can reopen a FINAL receipt. This also works for
  an asset id that was confirmed deleted and turns up again.
- **A confirmation** covers the copies registered before its `confirmed_at`, so store the time the
  vendor confirmed, not the time you recorded it. If a later copy exists, COMMIT is refused.
- **Stock.** A new SKU starts at 0. Change stock by inserting movements or reservations.
- **Payments.** An order can have more than one successful payment, because a customer can be charged
  twice. Record the duplicate and refund it.
- **Refunds** that are pending or succeeded can never add up to more than the payment.
- **Print jobs** start `queued`. Submitting one, or trying again, needs an ACTIVE order and at least
  one line; the lines cannot change after that. Each submission raises `attempts`. A job never goes
  back to `queued`, because after a timeout the vendor may have it. Later vendor updates and cancelling are always
  allowed. An order line can be in only one open job, across all vendors.
- **Order lines.** Grants name their order line, and media copies and cards can. The database checks
  that the line belongs to the same order. `personalized_media_prefix` must start with
  `orders/<order_id>/` and end with `/`.
- **Approvals.** The envelope is frozen at proposal. An enabled owner who is not the proposer
  approves it, for at most four hours. It is spent once, for exactly the same envelope, and only while
  the approver is still an enabled owner and the passkey that signed it still exists. Until then it
  can be withdrawn (`revoked`).
- **Email.** When an order is DELETED or a customer erased, unsent email for that order or customer is
  canceled and its address cleared. Insert the deletion receipt email after the order is DELETED.
- **Agents** cannot have a session, a passkey or an invite (composite foreign key).
- **A session** belongs to the passkey that opened it and goes away with it.
- **Isolation.** Rules that lock a row and then read others refuse `repeatable read` and
  `serializable` (`read_committed_required`), because those levels would read data from before the
  lock. Use the default in transactions that write orders' deletion state, refunds, print jobs,
  approvals, receipts or external media copies.
- **Append-only tables** refuse UPDATE, DELETE and TRUNCATE for every role.

## Personal data

Only in `customers`, `order_recipients`, `crm_*`, `email_outbox.recipient_email` (cleared once the
email is final) and `auth_users`. Never put it in `audit_log`, reason codes or ids. The database
refuses audit details that contain `@`.

## Roles

`rapt_app` can read and insert everywhere, and update or delete only where the rules allow. It
cannot write stock quantities at all. It has no login. Outside this repo, create a login and `grant rapt_app to <login>`; use it in
`DATABASE_URL`. `DATABASE_DIRECT_URL` used for migrations needs the owner role. Row level security
is on for every table with a policy for `rapt_app` only, so Supabase's REST roles see nothing.
