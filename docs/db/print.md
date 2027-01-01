# Card-bound print jobs

[Migration 0010](../../drizzle/0010_print.sql) adds two `keep_rows` tables, and 0019 adds [`print_artworks`](#artwork). All three
have row security and grant `rapt_app` SELECT and INSERT. None grants DELETE or table-wide UPDATE, and `print_artworks` no UPDATE at all.

| Table | Contents | Columns the application can update |
|---|---|---|
| `print_jobs` | One vendor submission for one order generation, with a unique idempotency key | `vendor_order_id`, `fulfillment_mode`, `status`, `cost_cents`, `attempts`, `next_attempt_at`, `lease_owner`, `lease_expires_at`, `last_error_code`, `submitted_at`, `shipped_at`, `delivered_at` |
| `print_job_items` | One physical card per row, keyed by job and copy | `artwork_sha256` once while queued |

Use machine IDs and error codes only. Recipient data stays in `order_recipients` until
`DELETED`. Neither table stores addresses, tracking links, vendor payloads or printed codes.

## Card and artwork eligibility (BLOCK 3)

Each copy must be active and belong to the exact order, line, edition and generation.
Its edition must be active too. The guards check both under lock when adding artwork
or a line and on every submission, retry and renewal. Each row has `copies = 1`.
Use distinct copies up to the quantity sold. A line can have only one open job across vendors.

The worker must hash the actual card artwork and verify that digest before handoff.
A digest cannot be assigned to another copy, even after cancellation. To replace a
withdrawn copy, close its open job and bind the new active card and new artwork in a new job.
An active sibling never authorizes the old artwork.

## Artwork

`cards-print` in the [worker](../../README.md#worker) takes an order whose cards are all on to a queued print job. Each step is
stored before the next one begins, so a crash repeats at most one step of one card.

1. **Draw.** It prints the card's link as a QR code on the front of its design. The fronts come from
   [`CardArtworkPort`](../../src/cards/artwork.ts), which never sees a link. The same card, front and revision give the same bytes.
2. **Store.** The file goes to `orders/<order>/<sha256>.png` through the [deletion fence](../deletion/fence.md), then a row to
   `print_artworks`. That table is `append_only`. It holds the hash and what the check needs to know, never the link.
3. **Check.** The [quality gate](../qa/README.md) reads the stored file back and compares its code with the link of that card.
   Automatic approval is off, so a person looks at every file that passes.
4. **Queue.** Once every card of the order is approved, it makes one job for each printer. Ids are derived from the order, and it
   makes them in one transaction that locks the order and reads everything again. If a file, a printer or the payment has changed
   since the gate was asked, it queues nothing and the next run begins again. A card that was ever in a job is not queued again on its own, also not after that job was
   cancelled or its product changed printer.

Artwork that was refused stays refused until something changes that could give another file: the renderer, the fronts, the base of
the links or the settings of the gate. Then only the refused cards are drawn again, as the next revision. Going back to
an earlier state does not count, so that two versions of the worker cannot draw over each other during a deployment. An approval that the gate no longer
accepts, for example after a new print size, is drawn and reviewed again too, also once for each state of the settings. A worker whose
settings the card has already had reports `artwork_outdated` instead: normal for the old version during a deployment, and after
going back to old settings a sign that the fronts need a new version. A card has 100 revisions at most. After that the worker reports
`artwork_exhausted`, or the order stays listed as `artwork_refused`.

`approved` in the rows is not enough to print. Ask `disposition()` of the gate again right before the file goes to the printer.

Not there yet: a source of fronts, the coordinator, and artwork for personalized lines. So the lane is not connected in
`src/worker/index.ts`. The links must begin with the address that printed cards should have for as long as they exist.

| Refusal | Meaning |
|---|---|
| `print_artworks_card_ineligible` | The card is not active, or belongs to another order or generation |
| `print_artworks_edition_restricted` | The edition is not active |
| `print_artworks_revision_order` | A revision was left out |
| `print_artworks_content_key` | The file belongs to another card |

## Claims and restrictive writes (BLOCK 5)

Use a short READ COMMITTED transaction for the claim. Move from `queued` to `submitting`
with a live lease and increment attempts by one. Renew only a live lease without
shortening it. After expiry, increment attempts again under the same idempotency key.
Vendor progress can skip forward from acceptance through production, shipment and
delivery. Delivery, cancellation and failure are terminal. Leaving submission clears the lease.

Lock orders and fences first, then the order line, edition pointers and cards, then
the job and its lines. Line writers share-lock the queued job. An UPDATE already owns
the job when its trigger runs, so it takes upstream locks with `FOR SHARE NOWAIT`,
in ID order within each set. A claim probes the payment writer lock and both payment
references without waiting. Pending and permanent restrictions mark their references
with shared transaction locks, independent of the payment writer.

After locking, the guard checks the ACTIVE generation and calls
`rapt_orders_may_play_or_print`. A lost dispute or a full refund also blocks submission
before the order or restrictions catch up. The immediate check releases its probe
locks via a subtransaction. A deferred trigger repeats the check and holds the locks
through commit. Leave the trigger deferred. A restriction can overtake an open claim.
Wait for successful commit before contacting the vendor and recheck eligibility
immediately before handoff. The lease grants no callback access.

| Refusal | Meaning |
|---|---|
| SQLSTATE `40001` | A dependency is changing. Retry the whole transaction with a fresh eligibility check. |
| `read_committed_required`, `order_not_active`, `print_jobs_order_ineligible` | Wrong isolation, stale or deleting generation, unpaid, canceled, refunded or restricted payment |
| `print_jobs_card_ineligible`, `print_jobs_edition_restricted` | Wrong or inactive copy, or inactive edition |
| `print_job_items_binding`, `print_item_single_open_job`, `print_job_items_quantity` | Wrong line, competing job or excess quantity |
| `print_jobs_need_recipient` | The order has no address: it was paid without one, or its buyer was erased |
| `print_jobs_need_items`, `print_jobs_need_artwork`, `print_job_items_artwork_bound` | Empty job, missing digest or digest linked to a different copy |
| `print_jobs_start_queued`, `print_jobs_frozen`, `print_job_items_frozen`, `print_jobs_no_requeue`, `print_jobs_transition`, `print_jobs_terminal` | Invalid initial state, immutable field or invalid transition |
| `print_jobs_attempts`, `print_jobs_lease_held`, `print_jobs_lease_check`, `print_jobs_vendor_order_check` | Invalid attempt count, lease conflict, invalid lease or missing vendor ID |

Named guard refusals use SQLSTATE `23514`. Cancellation and late vendor acknowledgements
for a submitted job remain possible after eligibility is lost.
