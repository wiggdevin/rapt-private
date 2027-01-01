# Card-bound print jobs

[Migration 0010](../../drizzle/0010_print.sql) adds two `keep_rows` tables, and 0019 adds [`print_artworks`](#artwork). All three
have row security and grant `rapt_app` SELECT and INSERT. None grants DELETE or table-wide UPDATE, and `print_artworks` no UPDATE at all.

| Table | Contents | Columns the application can update |
|---|---|---|
| `print_jobs` | One vendor submission for one order generation, with a unique idempotency key | `vendor_order_id`, `fulfillment_mode`, `status`, `cost_cents`, `attempts`, `next_attempt_at`, `lease_owner`, `lease_expires_at`, `last_error_code`, `submitted_at`, `shipped_at`, `delivered_at`, and once each `handed_over_at` with `handover_sha256`, `withdrawal`; `withdraw_after`, `follow_after`, `attention` |
| `print_parcels` | One parcel that left the printer. It is deleted with the address of the order | `carrier`, `tracking_number`, `tracking_url` |
| `print_job_items` | One physical card per row, keyed by job and copy | `artwork_sha256` once while queued |

Use machine IDs and error codes only. Recipient data stays in `order_recipients` until
`DELETED`. Tracking is in `print_parcels` only. No table here stores addresses, vendor payloads or printed codes.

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
4. **Queue.** Once every card of the order is approved, it makes the jobs of each printer, with whole lines and up to 100 cards in
   each. Ids are derived from the order, and it
   makes them in one transaction that locks the order and reads everything again. If a file, a printer or the payment has changed
   since the gate was asked, it queues nothing and the next run begins again. A card that was ever in a job is not queued again on its own, also not after that job was
   cancelled or its product changed printer. The one exception is a job that the worker took back before it ever left (`cards_returned`).

Artwork that was refused stays refused until something changes that could give another file: the renderer, the fronts, the base of
the links or the settings of the gate. Then only the refused cards are drawn again, as the next revision. Going back to
an earlier state does not count, so that two versions of the worker cannot draw over each other during a deployment. An approval that the gate no longer
accepts, for example after a new print size, is drawn and reviewed again too, once the file is an hour old. Until then another
version of the worker may still be running that accepts it. A card has 100 revisions at most. After that the worker reports
`artwork_exhausted`, or the order stays listed as `artwork_refused`.

`approved` in the rows is not enough to print. The worker asks the gate again right before the files go to the printer.

Not there yet: a source of fronts, the coordinator, and artwork for personalized lines. So the lane is not connected in
`src/worker/index.ts`. The links must begin with the address that printed cards should have for as long as they exist.

| Refusal | Meaning |
|---|---|
| `print_artworks_card_ineligible` | The card is not active, or belongs to another order or generation |
| `print_artworks_edition_restricted` | The edition is not active |
| `print_artworks_revision_order` | A revision was left out |
| `print_artworks_content_key` | The file belongs to another card |

## At the printer

The worker sends the jobs of `prodigi` through [`PrintVendorPort`](../../src/print/vendor.ts), which the coordinator will implement. Jobs of
the other printers are for people, who claim them with `POST /api/staff/print-jobs/next`. That route never hands out a `prodigi` job.

**`print-submit`** takes one job after the other.

1. It asks the gate about each file. A job that was never sent and whose approval these settings no longer accept is passed over for an
   hour, in which another version of the worker can send it. Then it is cancelled with `cards_returned`, and its cards are drawn again.
2. It claims the job. The next try is set in the same step: after 5 minutes, then twice as long each time, up to 6 hours.
3. If the job was sent before, it first asks the printer for it by its id. If the printer has it, that is the end.
4. It reads each file from storage and compares it with the hash that was approved. A file that is missing or changed stops the job
   as `print_file_changed`. Then it signs the links with the time of the first handover, so that they are the same each time. Then `handed_over_at` and
   `handover_sha256` are written in the update that checks again whether the order may print, together with the
   [external copy](../deletion/fence.md) for a later deletion. Only after that commit is the order sent.
5. An acceptance counts whoever holds the job by then. On a job that was cancelled meanwhile only the number is kept.

What was sent once is only ever sent again as exactly the same request under the same key, and for 23 hours. The links last 48, and the
coordinator refuses any with less than 24 left. If the address, the links or the `version` of the port changed, or the time is over,
the worker only keeps asking whether the printer has the order. Nothing is ever sent under a second key on its own.

A rejection ends the job as `failed` only if it answers the first try. After a try with an unknown end, the order may be there.

**`print-withdraw`** stops the jobs of an order that will never print again.

| What happened | The job |
|---|---|
| Deletion, a full refund, a lost dispute, an order that is `canceled` or `refunded`, a withdrawn card | Cancelled here, and at the printer if it was sent |
| A person cancelled the job after it was sent | Cancelled at the printer |
| An open dispute, a refund in progress, an edition or card that is not on, no address | Waits. Nothing is sent, and what was sent is left alone, because a cancelled order does not come back |

`withdrawal` keeps how that ended: `cancelled`, `refused` if it is being printed already, or `not_found` if the printer still does not know
the order 24 hours after the handover. A cancelled order is no proof that the printer erased the files. So every job that
was ever handed over stays on the list of external copies, whatever became of it.

An order goes from `generating` to `printing` once each of its cards is in a job that a printer accepted. `orders-waiting` names the rest:

| Reason | What to do |
|---|---|
| `print_failed` | The printer rejected it. Look at the address |
| `print_cancelled` | Decide whether the cards should still be printed |
| `print_unresolved` | Sent over two hours ago, with no answer. Look for the job id at the printer before anything is sent again |
| `not_sent` | Queued for over two hours |
| `print_attention` | The printer reports a problem, named in `attention`. Look at the order there |
| `not_shipped` | The printer has had it for over a week |

Not connected yet, like `cards-print`. It has to be connected in a later release than the one that brings migration 0020, because an
older server still lets people claim these jobs by hand. Before that, the horizon of a deletion has to be longer than the links last, and its
sweeps have to run.

### Until it left

**`print-follow`** asks the printer about each order that it took: an hour after that, 4 hours later, then every 12 hours, and once a
day after three weeks. It never stops by itself, and the printer does not call us. So we may hear of a parcel 12 hours late, or a
day late after three weeks, and the date in the mail is when we heard.

- `status` only goes forward. If the printer stopped the order on its own, the job ends as `cancelled` and `orders-waiting` names the order.
- An order that left without a parcel to tell of is not `shipped` yet. We go on asking, and `attention` is `unknown_status` unless the printer names a problem.
- `attention` is one of a fixed list. It outlives the address, so it never holds the printer's own text.
- Each parcel has an id made from the job and the printer's own id for it. The same parcel gives the same id
  at every look, so the buyer gets one `card_shipped` mail for it. What the carrier adds later is stored and sends no second mail.
- Carrier text that is too long and links that are not `https` are left out. They do not hold up the order.
- If the buyer may not be told at that moment, for example during a dispute, the parcel is still stored and the run counts it as `notTold`.
  Nobody sends that mail later. Any other error in queueing the mail fails the job, and it is asked about again.
- Connect this only once every worker knows `card_shipped`. An older one puts such mail off by an hour.
- Once the deletion of an order began, or the address is gone, no parcel is stored.

An order goes from `printing` to `shipped` once each of its cards is in a job that left. `delivered` is never set: the printer does not say.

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
| `print_jobs_handover`, `print_jobs_handover_check`, `print_jobs_withdrawal_check`, `print_jobs_returned_check` | Handed over by someone without the lease or at another time, half a handover, a withdrawal of a job that never left, or cards returned from one that did |
| `print_jobs_attempts`, `print_jobs_lease_held`, `print_jobs_lease_check`, `print_jobs_vendor_order_check` | Invalid attempt count, lease conflict, invalid lease or missing vendor ID |

Named guard refusals use SQLSTATE `23514`. Cancellation and late vendor acknowledgements
for a submitted job remain possible after eligibility is lost.
