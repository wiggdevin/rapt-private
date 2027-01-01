# CRM, erasure and content

[Migration 0013](../../drizzle/0013_crm_content.sql) keeps the customer and order
keys needed for accounting. Erasure removes the name and Stripe customer ID and
replaces the address with a unique lowercase placeholder under `erased.invalid`.
The placeholder encodes the case-sensitive customer ID. Erasure is final.

## Erasing a customer or address

In a short READ COMMITTED transaction, read the customer's current email
`FOR UPDATE`. Compute the same keyed HMAC used by [transactional email](email.md)
over the [normalized address](../../src/mailer/types.ts). Call
`select public.rapt_erase_customer($1, $2)` with the ID and 64 lowercase hex
digits. Retry the entire transaction on SQLSTATE `40001` or `40P01`. Repeating a completed
erasure leaves it unchanged. PostgreSQL checks the digest shape and detects a
conflicting CRM address digest. Only the application has the key and can verify
the HMAC. Never supply an unkeyed address hash.

The function runs as its caller. The customer trigger consumes a reserved
`!erase-customer:` instruction in the email update and writes the placeholder
and timestamp itself. The application has no UPDATE grant on `customers.erased_at`.
For a standalone contact, set `crm_contacts.erased_at` to `now()`. To erase an
address without a contact, insert its digest into `erased_email_hashes` with
`ON CONFLICT DO NOTHING`. The digest registry contains no plaintext.

Writers lock the buyer, when present, before taking the shared transaction lock
`(6, hashtext(email_hmac_hex))`. Erasure takes the exclusive address lock before
recording the digest. Both use nonblocking acquisition. The writer checks the
registry after locking and holds its locks through commit. A writer that commits
first is covered by the retried sweep. When erasure commits first, a retry sees
the erased buyer or digest. Child writes also lock the contact. An order can be
without a buyer until it is paid. Mail and interactions for such an order lock the
order itself, so that it gets no buyer before they have committed.

Erasure cancels live deliveries by digest, customer or customer order, including
receipts, and removes the buyer's order recipients (even on a paid, unshipped order,
leaving it unfulfillable). Callers must treat `email_erased` and `customer_erased`
as "skip mail" rather than retryable errors (never rolling back payment commits on
them). Affected contacts lose their personal fields, notes and tag assignments.
Their interactions and interactions on the buyer's orders retain only `[erased]`
as summary; notes on unrelated contacts may still contain text entered by staff.
Customer links and standalone addresses stay fixed once assigned. Erasing a
standalone contact whose address belongs to a live customer is refused; erase the
customer record instead. Use a new contact for a new address. Use tags only for
shared categories.

If a standalone contact shares a live customer's email but its stored digest
differs from the correct HMAC, customer erasure fails with `customer_erasure_digest`.
In a fresh transaction, lock the customer as above. Insert the contact's stored
`email_hmac_hex` into `erased_email_hashes` to sweep the contact, then call
`rapt_erase_customer` with the customer's ID and the correct HMAC.

Erasure sweeps use `FOR UPDATE NOWAIT` and report lock contention as `40001`.
The join table `crm_contact_tags` has no UPDATE grant, so its sweep uses a plain
`DELETE`, which can wait. Concurrent tag inserts take `FOR SHARE NOWAIT` on the
parent `crm_contacts` row, serializing them with erasure.

## Application grants

All ten tables have row security and grant SELECT and INSERT to `rapt_app`.
Only the two deletable tables grant DELETE. No table grants TRUNCATE.

| Class | Tables | UPDATE columns |
| --- | --- | --- |
| `append_only` | `erased_email_hashes`, `content_revisions`, `content_approvals` | None |
| `deletable` | `crm_notes`, `crm_contact_tags` | Note body only |
| `keep_rows` | `crm_contacts` | Customer link, kind, display name, address pair, company, owner, erasure time |
| `keep_rows` | `crm_tags`, `crm_interactions` | Tag name, interaction order link and summary |
| `keep_rows` | `content_items`, `content_posts` | Item title, post status, schedule, publication time and URL |

## Publication

The editable item title is internal. Publish only the immutable revision's body
and optional HTTPS asset. A revision has one decision. Composite foreign keys
bind the author to that revision and the reviewer to an enabled human principal.
The reviewer must differ from the author. Scheduling, publishing and publication
require approval of that exact revision. Supply the optional `content_posts.post_url`
in the same write that sets the status to `published`. Earlier states prohibit a URL,
and a published post cannot change. After rejection, submit a new revision.
