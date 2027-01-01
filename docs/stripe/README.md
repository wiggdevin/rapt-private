# Stripe checkout and webhooks

`src/stripe` opens a Stripe Checkout page for an order and turns Stripe's webhooks into order
commands. It makes no network calls and holds no key. Everything outside goes through a port, and
each port has an in-memory version in `memory.ts`.

Import from `src/stripe/index.ts`. The package root still exports only `webhooks.ts`.

> **Before you refund anything, even one dollar:** every refund turns the card off, a partial one
> too. So does a question from the bank. Nothing turns it back on by itself. If the card should keep
> playing, plan to restore it by hand right after.

## Webhook flow

1. **Verify.** HMAC-SHA256 over `<t>.<raw body bytes>`, every `v1` value against every configured
   secret, constant time, 300 seconds either way.
2. **Store.** The event goes into the inbox under its id. A refund or dispute also stores a **pending
   restriction**, in the same transaction. A second delivery of the same id adds nothing. But it does
   put the restriction back if that was ever lost, before it is acknowledged. The event as first stored
   says if it needs one and for which payment, whatever the second delivery says. Only if it named no
   payment, or was of a type we ignored then, does a later delivery that names one set the restriction.
3. **Acknowledge.** 200 goes back only after the store has committed. A refunded card is already off.
4. **Process.** `StripeInboxProcessor.drain()` claims stored events and issues commands. Call it from
   `onStored` for speed and from a schedule (once a minute) so nothing waits on a lost call. [The worker](../../README.md#worker)
   calls `drainLane(lane)` instead, for each lane every 5 seconds. Drains
   may overlap, so start each one on time even if the last is still running.

| Reply | Meaning | What Stripe does |
|---|---|---|
| 200 `stored`, `duplicate`, `ignored` | We have it | Stops |
| 400 | Not proven to be a delivery for this endpoint, or the wrong mode (live or test) | Retries |
| 413, 405 | Not a Stripe delivery | |
| 500 `not_stored`, `unexpected_event_shape` | Genuine, but we could not keep it | Retries |

Stripe retries for up to three days in live mode, and three times over a few hours in a sandbox. An
event that never arrives is found by the hourly [sweep](sweep.md).

The inbox keeps ids, amounts and states. It never keeps the payload, which holds the buyer's name,
email and address. Read an event in the Stripe Dashboard by its id if you need the rest.

## May this card play or print?

Ask `OrderCommands.mayPlayOrPrint(orderId)`. It is yes when the order was paid, it has not been canceled or refunded since,
its deletion has not started, and no restriction names its payment intent or its charge. It counts
both kinds of restriction:

- **Pending**, written with the inbox row. It covers the time until the event is processed, however
  long that takes: a queue, a dead worker or a failing command.
- **Permanent**, written by `withdraw_playback`. The pending one is dropped only after this one has
  committed, so there is no moment without either.

The pending one is not dropped on trust either. The inbox first looks for the permanent one of the same
event, for the payment that the stored event names. If it is not there, the pending one stays.

A restriction has a `hold`: `refund`, `inquiry` (the bank asked a question) or `dispute` (a formal
chargeback). An inquiry can end without a chargeback, so a person should look at those first. It counts
as one whenever its status can be read, even if the rest cannot. If it does become a chargeback, the hold
says `inquiry` until the next event for it arrives.

## What each event does

| Event | Commands, in order | Then |
|---|---|---|
| `checkout.session.completed`, paid | `mark_paid` | |
| `checkout.session.completed`, unpaid | None. A delayed payment method is still settling | |
| `checkout.session.async_payment_succeeded` | `mark_paid`, the same command as above | |
| `checkout.session.async_payment_failed` | `mark_payment_failed` | |
| `charge.refunded` | `withdraw_playback`, `record_refund_total` | |
| `refund.created`, `refund.updated` | `withdraw_playback`, `record_refund` | Review if failed or canceled |
| `refund.failed` | `withdraw_playback`, `record_refund` | Review |
| `charge.dispute.created` | `withdraw_playback`, `record_dispute` | Review if it is an inquiry |
| `charge.dispute.updated` | `withdraw_playback`, `record_dispute` | Review if it is an inquiry, or ended in our favour |
| `charge.dispute.closed` | `withdraw_playback`, `record_dispute` | Review if it ended in our favour |
| Anything else | None. Stored as ignored | |

- **Every refund and dispute event withdraws,** whatever its status. So a closed dispute turns the card
  off even if the event that opened it never came. A webhook never restores playback. A person does
  that through the approval path. A later refund or dispute event for the same payment withdraws it
  again. New evidence counts: Stripe sends `charge.dispute.updated` for it. So send all evidence before
  you turn a disputed card back on.
- **By payment intent and by charge.** Stripe may leave the payment intent out of a refund or dispute.
  Then the charge alone turns the card off. Checkout events do not name the charge, so the processor
  asks Stripe for it before it marks an order paid. If Stripe does not answer, the payment waits.
- **Who paid.** The processor asks Stripe for the email and address of the session at the same time, with
  `StripeApi.getBuyer`, and hands them to `OrderCommands.apply` beside the command. They are never in an
  event, a command, the inbox or a log. A buyer we cannot use does not stop the payment: the order is paid,
  and a person gets `buyer_email_unusable` or `shipping_address_unusable`. An order that already has a
  customer keeps its own. If Stripe gives no answer about the buyer, the payment waits for one, but not for good: from
  the attempt at which an event counts as stuck (the 8th), the order is paid without the buyer.
- **Partly readable.** If only the payment or charge can be read, for example in another API version,
  the card still goes off and a person looks at the rest. The same goes for a refund or dispute whose
  `object` says that it is something else. A payment event has to be readable in full and be a checkout
  session, or nothing is granted and Stripe sends it again.
- **Whole objects.** Stripe can send a payment or charge as a whole object in place of its id. Then the id
  is taken from the object. If there is something else in that place, it is never read as "no payment" or
  "no charge", because it may be another payment. The card that the other id names goes off, nothing goes in
  the books, and a person looks at it.
- **Paid means complete.** A paid event grants something only if its session is `complete`. If it says
  `open` or `expired`, a person looks at it.
- **Paid once.** The `mark_paid` id is built from the order and the payment, so repeats, both paid
  events and separate Stripe event objects all give the same command. If one of them has another
  session, charge, amount or currency, it is not a repeat, and goes to a person.
- **One payment, one order.** A payment intent, a charge and a session belong to one order for good. An
  event that says otherwise goes to a person and grants nothing.
- **The books only take what fits.** A refund has to be in the payment's currency and no more than was
  paid. A refund total has to come from a charge for the whole payment. If a refund arrives before the
  payment, it is kept aside and checked when the payment is known. A dispute can be for another amount
  or currency.
- **Two payments in one refund.** If a refund or dispute has the intent of one payment and the charge of
  another, every card it names goes off, and a person finds out whose it is. It goes in nobody's books.
- **Refunds are added up.** If the successful refunds of a payment come to more than was paid, a person
  looks at them. They all stay on record, because each one is what Stripe reported, and an earlier one can
  still fail and make room. If they came before the payment and one of them also does not fit, the review
  names only that one. So check the sum too when `refund_does_not_fit_payment` is on a payment event, and
  both when `payment_reference_conflict` is.
- **A stored row has to make sense.** If its type, facts and lane do not belong together, no command is
  made from it. It is retried, and shows up in `DrainReport.stuck`.
- **Any order.** Commands depend on the event alone. Two statuses from the same second always end the
  same way. If they cannot both be right, a person gets one of them and reads the status in Stripe.

### Lanes and retries

| Lane | Work | Longest wait between tries |
|---|---|---|
| `restricting` | `withdraw_playback`, nothing else | 45 seconds |
| `accounting` | The bookkeeping of the same events, afterwards | 30 minutes |
| `standard` | Payments | 30 minutes |

The lanes run side by side and none waits for another. The books are looked at again after every batch of
withdrawals, so they are kept even while withdrawals never stop coming.

Each lane goes by due time, then by the order the events were stored in. So an event that keeps failing
goes to the back of its lane and cannot keep a new one waiting. The first retry comes after 5 seconds,
and the wait doubles from there. Nothing is ever given up.

### Alerts

- **Inbox rows with status `needs_review`.** They are settled and not retried. The reasons are
  `REVIEW_REASONS` in `commands.ts`, one per event, the most pressing. Show the rows with
  `hold = 'inquiry'` first. `DrainReport.needsReview` lists the ones from that run, and is lost if the
  process stops.
- **Refunds and disputes still kept aside after a day.** Their payment is not one of ours, or its event
  never came, or they contradict it. The adapter has the list.
- **`DrainReport.stuck`**, and **`DrainIncompleteError`**, which means the inbox itself failed.
- **`DrainReport.leaseLost` in run after run.** Once is normal: a worker was slow. If it goes on, look for
  an event that never leaves the `restricting` lane. Its permanent restriction is missing or names another
  payment. The card stays off, but nothing is booked.
- **`onFailure`** with `not_stored` or `unexpected_event_shape`. Stripe is still retrying.

Failures carry a code from a fixed list and never the original error, which can quote a customer's
row. Log the original inside the adapter if it is safe there.

## Checkout

`CheckoutService.start(orderId)` takes an order id and nothing else. Prices come from the stored
order. Lines must be in one currency, in whole cents, and add up to the order total. The total must be
from $0.50 to $999,999.99, which is what Stripe can charge. Shipping and tax are lines. Take discounts
off the unit price first. Descriptions are catalog text only, never a name or a message.

The page asks the buyer for an email and for an address in one of the `shippingCountries`. What we accept
as an email is in [recipient-addresses.md](recipient-addresses.md).

- The buyer comes back to `https://raptcards.com/order-status/?session_id={CHECKOUT_SESSION_ID}`, or to
  `https://raptcards.com/cart/` after canceling. These are `STOREFRONT_RETURN_URLS`. Stripe fills in
  the placeholder. The page may not take the visit as proof of payment: only the webhook is.
- The idempotency key is `checkout-session/<orderId>`, one per order.
- The page closes 23 hours after the order was created. Stripe keeps a key for at least 24 hours, so
  the key outlives the page and an order never has two pages open.
- Adaptive Pricing is switched off per session. Otherwise the account setting could charge in another
  currency.
- Metadata on the session and on the payment is the order id only.

**Opening a page and finding it again are different.** A new page can be opened until 31 minutes before
it would close, because Stripe refuses a shorter one. A page that may already be open can be found until
the moment it closes. The request is saved before it is first sent, and the session once Stripe has
answered. If the answer was lost, the saved request goes out again unchanged under the same key, and
Stripe answers with the first session.

| `start()` fails with | What to do |
|---|---|
| `StripeApiError` `unavailable` | We do not know if a page is open. Call again for the **same** order |
| `PortError` | Our own store failed. A page may be open. Call again for the **same** order |
| `checkout_window_closed` | No page is open. Now a new order is safe, unless a delayed payment for this one is still settling |
| `session_mismatch`, `invalid_order`, `StripeApiError` `rejected` or `idempotency_mismatch` | A bug or a changed order. Alert |

Stripe also saves a 500 under the key, so an order that hits one can stay `unavailable` until its window
closes. A page may exist all the same. Look for it in the Stripe Dashboard before you make another order.

## Set up the endpoint

- API version: `STRIPE_API_VERSION` in `config.ts`. Create the endpoint through the API with
  `api_version` set to it. The Dashboard offers only the account default and the latest version. An
  event in another version is accepted if the fields we need are intact, and its receipt says
  `apiVersionMatches: false`. Alert on it. The inbox keeps `pinned`, `other` or `missing`, not the
  version.
- Event types: exactly `HANDLED_EVENT_TYPES` in `events.ts`.
- API key: write access to Checkout Sessions, which includes reading them, and read access to
  PaymentIntents. Nothing more. The
  [sweep](sweep.md#the-client) has a key of its own.
- Rotating the signing secret: roll it in Stripe with a delay, deploy the new one as `signingSecret`
  and the old one as `previousSigningSecret`, then remove the old one when Stripe has expired it.

## What the database adapter must guarantee

The interfaces in `ports.ts` define the rules. The [conformance kit](conformance.md) runs against
[`PostgresWebhookInbox`](../db/stripe-inbox.md) and [`PostgresOrderCommands`](../db/payments.md#order-commands-and-checkout) together.

| Area | Required behavior |
|---|---|
| Isolation | Use short `READ COMMITTED` transactions, which the triggers of the tables require. Use conditional writes and unique constraints for concurrency. When a method takes a lock and then looks at other rows, the lock is a statement of its own, and the rest follows in later statements of the same transaction. A single statement does not see what was committed while it waited for the lock. This goes for `ensurePending`, `moveToAccounting` and the sum of refunds. |
| Inbox identity | Unique `event_id`, with account/mode separation if identifiers share infrastructure. Commit before acknowledgment. |
| Inbox columns | `event_id`, event type, provider creation time, received time and insertion sequence, mode, API-version indicator, reduced facts JSON, starting lane, lane, status, attempt, `due_at`, safe review/error code, hold. Include searchable payment-intent and charge references for restrictions. They are listed in [the inbox](../db/stripe-inbox.md#a-row). |
| Claims | Atomically select and lease due waiting or expired rows using `FOR UPDATE SKIP LOCKED`, deterministic ordering, an incremented attempt and a database-clock deadline, counted from `clock_timestamp()`. Commit before external work. |
| Lease fencing | Conditional completion and release on event ID, leased state, attempt and unexpired deadline, by `clock_timestamp()` and after the row is locked. A timed-out worker must never overwrite a newer owner. |
| Commands | Unique command ID committed with the effect. Unique payment-intent and session ownership, atomic order transition, and immutable accepted commercial facts. |
| Repeated payment | Keep the session, charge, amount and currency of an applied `mark_paid` with its command id. A repeat that differs in any of them is rejected with a review code, never answered as a duplicate. |
| Buyer | `apply` gets the buyer beside `mark_paid`. Store them in the transaction of the payment, and only if the order has no customer. If they cannot be stored, store the payment without them and answer with a review. Never put them in the command that is kept. |
| Charge ownership | A charge belongs to one order, and an order has one charge. Unique constraint on the charge id. |
| Session ownership | A checkout session belongs to one order, and an order has one session. Enforce both: a unique constraint on the session id, and a conditional write that never replaces an order's session with another. |
| Session rule | `saveCheckoutSession` ties the session to the order before the buyer gets the address. Every later `mark_paid` and `mark_payment_failed` checks that tie in its own transaction and is rejected if it names another session. If none was saved, it is rejected as well, with `unknown_session`: the command never sets the tie. On a canceled or deleting order `mark_paid` is rejected and `mark_payment_failed` is a duplicate, also if no session was ever saved for it. |
| Payment references | A restriction, refund or dispute belongs to a payment if the payment intents are equal **or** the charges are equal. One is enough to hold the card, even if the other differs. The books need more: if the other differs and neither is null, `contradicts` in `restrictions.ts`, nothing is recorded. A null equals nothing, not even another null, so use `=` and never `is not distinct from`. A restriction with two nulls cannot exist. |
| Restrictions | Independent payment/charge-keyed pending and permanent restriction records, each unique on the event id. Neither is ever replaced by another one of the same event. No foreign key requiring an existing order. No dependency on locks held by payment or grant processing. |
| Handover | Delete a pending restriction only in a transaction that has found the permanent one of the same event for the same payment. Same payment means both ids as in the stored event, not in what the worker hands in. Without it, change nothing and return false. An event that names no payment, or whose type we ignored when it was stored, needs none. |
| Repair | Every delivery sets the pending restriction of a stored refund or dispute again if it is missing, unless the permanent one of the same event for the same payment is there. The stored event says for which payment, even if the delivery names another or none. Never replace a pending restriction. Leave none behind when it meets the handover. |
| Eligibility | Fresh paid-order check against pending and committed restrictions at playback, grant and print authorization. Never for an order that was canceled or refunded after it was paid, or whose deletion has started. Recheck in-flight work before irreversible publication or handoff. |
| Accounting | Unique provider refund and dispute IDs, retained currency, monotonic cumulative refund accounting, deferred reconciliation and safe handling of ambiguous status snapshots. The successful refunds of a payment are added up by refund id. No two of `mark_paid`, the refund commands and the dispute commands may miss each other for one payment: see `apply` below. |
| Recovery | Separate restricting capacity and connection pool, bounded transaction timeouts, fair retry scheduling, durable review alerts and reconciliation for unresolved provider identities. |

How that maps to the ports:

- **`insertIfNew`** writes the inbox row and the pending restriction in one transaction:
  `insert ... on conflict do nothing` for the row, then the restriction only if the row was new.
- **`ensurePending`** locks the inbox row first (`select ... for update`), and throws if there is none. It
  takes `restrictionOf` of the stored event. If we ignored the event when it was stored, or it names no
  payment, it takes the `delivered` one. If that is null as well, there is nothing to do. Then, in a second
  statement of the same transaction, it inserts it `where not exists` the same permanent one, `on conflict
  (event_id) do nothing`. A single statement could miss a handover it had to wait for, and leave a
  restriction behind that nobody drops.
- **`claim`** orders by `due_at`, then by the insertion sequence `id`.
- **`moveToAccounting`** locks the inbox row. Then, in later statements of the same transaction, it looks
  for the permanent restriction, deletes the pending one and moves the row. An event that names no payment
  just moves. If a later delivery gave it a pending restriction, that one stays, or the card would come on.
- **The same restriction,** here and in `ensurePending`, means `sameRestriction`: equal event id, payment
  intent and charge. Two nulls are equal in this one comparison, so use `is not distinct from`.
- **The review queue** can sort on the `hold`, which `complete` writes to the row.
- **`complete`, `release` and `moveToAccounting`** lock the inbox row first, in a statement of its own (`select ... for
  update`). Then all of them have `where event_id = $1 and status = 'leased' and attempt = $2 and due_at >
  clock_timestamp()`. `now()` is when the transaction began, and without the lock the time can be checked before a wait
  and not again after it. Finishing late is not allowed, even if nobody else has claimed the event yet. It is safe to do
  the work again.
- **`apply`** stores the `review` it returned with the command id, and returns it again for a repeat.
  Otherwise a crash right after the commit would lose the review. `paymentConflict`, `refundFits`,
  `refundsExceed`, `refundSupersedes` and `disputeSupersedes` in `commands.ts` are the rules it needs.
  A refund or dispute command first calls `rapt_payments_lock` with the refund or dispute id alone and reads the stored
  row. Then it calls it again with every payment id that the command and that row name. `mark_paid` does the same
  with the ids of the kept refunds and disputes that it will write, and looks for them again after the second call. It
  applies them in the order in which they were stored: of two reports with the same time and status but different amounts,
  the first one counts. If a new report id appeared during the wait, the transaction starts over.
  A refund total needs only the payment lock. Each call is a statement of its own. The second one locks the stored payment, and an id that has no
  stored payment yet. The steps are in [payments](../db/payments.md#two-connections-at-once).
  Two commands for a stored payment take turns even if each names only one of its ids, and a refund cannot miss a payment that is still being
  written. Then read the payment row by either id, and add up the refunds that have its payment intent **or** its
  charge, not only the id of the command. The function locks payment rows by ascending order id on behalf of `rapt_app`.
  **`withdraw_playback` takes no such lock.**
- **`mayPlayOrPrint`** is `select rapt_orders_may_play_or_print($1)`: the order has its payment, the status is not
  `canceled` or `refunded` and `deletion_state` is `ACTIVE`. Do not ask for the status `paid`, because it moves on to
  printing and delivery. It reads both restriction tables in **one statement**. Two statements could look at
  the permanent table just before the handover and at the pending table just after it, and miss the
  restriction in both. Do not store the answer. `mark_paid` and `withdraw_playback` can commit at the
  same moment without seeing each other.
- **`saveCheckoutRequest`** returns the first request in `order_checkouts`. **`saveCheckoutSession`** stores the
  session there and sets `orders.stripe_checkout_session_id` atomically.
- **Timeouts.** Set statement, lock and idle-in-transaction timeouts below `callTimeoutMs`.
- **To run a reviewed event again,** set it back to waiting in the lane it is in, with no `hold`.

### Restriction lookups

**A payment intent alone is not enough.** Stripe may leave it out of a refund or a dispute, and then the
charge is all we have. So both restriction tables need `payment_intent_id` and `charge_id`, each nullable,
with a check that at least one is set. Neither column may reference an order or a payment: the restriction
can come first.

| Who asks | Looks for | By |
|---|---|---|
| `mayPlayOrPrint` | Any pending or permanent restriction on the order's payment | Payment intent **or** charge. The order has both, because `mark_paid` always carries the charge |
| `ensurePending`, `moveToAccounting`, a repeated `withdraw_playback` | The restriction this event has set | Event id, the unique key. The first two then compare both ids with those of the stored event |
| `mark_paid` | Refund and dispute commands kept aside for this payment | Payment intent **or** charge |
| The refund and dispute commands | The order whose payment they are about | Payment intent **or** charge |
| `mark_paid` | Another order with this payment | Payment intent **or** charge. Both are unique on the order |

What a restriction can name:

| Names | Comes from | Holds |
|---|---|---|
| Both ids | The usual refund or dispute | Every order with that intent or that charge. If they belong to two orders, both |
| The charge only | A refund or dispute without a payment intent. A person gets `missing_payment_intent` as well | The order with that charge, also if it is paid later |
| The payment intent only | A refund without a charge | The order with that intent, also if it is paid later |
| Neither | An event like that is stored, but sets no restriction. A person gets `no_payment_reference` | Nothing |

So put an index on each of the two columns in both restriction tables and in the table for the ones set
aside. An `or` over two indexed columns uses both indexes.

### Fitting it to the database

The adapter keeps finished commands and reviews in `stripe_commands`, early reports in `kept_stripe_commands`
and checkout attempts in `order_checkouts`. The rules of the tables are in
[the inbox](../db/stripe-inbox.md), [payments](../db/payments.md) and [orders](../db/orders.md). What the adapter has to do about them:

| There | The adapter |
|---|---|
| `pending_restrictions` and `payment_restrictions` have both ids, either of them nullable, and are unique on the event id alone. One that we ask for ourselves has no event id | Writes with `on conflict (event_id) do nothing`. `ensurePending` and `moveToAccounting` look by event id, so they never take one of ours for the one of an event |
| A pending restriction goes only after the permanent one of its event with the same two ids. Otherwise the delete is refused with `pending_restrictions_handover` | Looks first, and returns false |
| Inserting the payment makes the order `paid`. An order has one payment, set once | `mark_paid` inserts it and never updates the status. A second payment gets `paid_by_another_payment` |
| An order that is `payment_failed` or `canceled`, or whose deletion has started, takes no payment. `payment_failed` stays that way | Makes `payable` false, and rejects a `mark_paid` that still comes with a review reason, so that a person sees the money |
| `refunds` and `disputes` keep whatever was reported, also above the payment and after a final status. Each row holds only the latest report | Checks `contradicts` and `refundFits` before it writes the row, also for an older report, and returns the review instead. While the payment is not there, it writes no row and keeps each command by its event id. `mark_paid` takes the kept ones one by one, in the order in which they were stored, with the same checks as `memory.ts`, and does not rely on a row that came first |
| `occurred_at` is when Stripe created the event. An older report can only add a missing id | Locks the refund or dispute id and reads the row. Then compares with `refundSupersedes` or `disputeSupersedes`. The loser writes only its ids, also in the same second. The number of rows does not say whether the status was taken |
| A refund or dispute row keeps the ids it has. Another one is refused with `write_once`, also in an older report | Compares them first, before the times, and returns `payment_reference_conflict` |
| `refund_totals` has a row per event | Takes the highest that fits |
| Refunds and disputes write no restriction | `withdraw_playback` has written it before |

A trigger that refuses what Stripe has reported makes `apply` fail. The event is then retried for ever, and
nobody is asked.

**Turning a card back on.** An owner does it with a reinstatement record, which has no
table yet. `mayPlayOrPrint` then has to weigh that record against the restrictions it names. Do not delete the
permanent restriction for it. A repeat delivery of the old event would find none, and take the card off
again.

`withdraw_playback` is applied once the permanent restriction is in the database. It does not wait for the ledger, so an
outage there holds up no event. The worker then [records each card](../db/cards.md#withdrawn-cards) in Log A and Witness B.
Before live intake, that worker must be the one that the coordinator starts.

**Media deletion.** A refund does not delete media by itself: deletion cannot be undone, so the owner starts it.
`fullyRefunded` means a full refund was issued, not that it arrived: it can be canceled within minutes
or fail weeks later. When an order becomes `refunded` is in [payments.md](../db/payments.md#after-a-refund).

**`StripeApi`** comes from `createStripeApi({ apiKey, livemode })`. Use the checkout config’s `livemode`.
The client checks the key’s mode, calls `fetch` once against `https://api.stripe.com` and refuses redirects.
After HTTP 421, Node’s `fetch` can retry a GET once. The checkout POST uses a one-shot body so it
is never replayed on 421 and returns `unavailable`. Retry through `start()` for the same order. The default `timeoutMs`
is 8,000 including the body, with a 1 MiB reply limit. Timeouts, connection failures, unreadable replies,
401, 403, 409, 429 and 5xx mean `unavailable` regardless of error type. On remaining 4xx replies,
`idempotency_error` means `idempotency_mismatch`. Only 400, 402 or 404 with `invalid_request_error` or
`card_error` means `rejected`. All other 4xx replies mean `unavailable`. A readable 200 with an unusable
checkout session raises `session_mismatch`. If the request cannot be built, the processor and sweep report
`port_failed` and `start()` reports `unavailable`. A wrapper around the client can read the validated
`requestId` on `StripeApiError` when present. The services discard it.

## Interface changes

Compared with the first version of this module, commit `761b6be`. Import from `src/stripe/index.ts` and
only the rows below matter. Nothing was deployed, so there are no stored rows to convert. If you have some
in a test database, delete them.

### Ports

| Changed | What to do |
|---|---|
| `WebhookInbox.insertIfNew(event, pending)` has a second argument | Store the row and the restriction in one transaction |
| `WebhookInbox.ensurePending(eventId, delivered)` is new. It is called on every delivery | See `ensurePending` above |
| `WebhookInbox.moveToAccounting(claimed)` is new | See `moveToAccounting` above |
| `WebhookInbox.claim` orders by due time and takes a third lane, `accounting`. `ClaimedEvent` has the `lane` it was claimed from | Return it. `HandledEvent.lane` stays the lane the event started in |
| `WebhookInbox.release` takes `failure`, a `FailureCode`, instead of `errorName` | Rename the column. It holds one of `FAILURE_CODES` |
| `complete`, `release` and `moveToAccounting` refuse a lease that has run out | Add the deadline to the condition, by `clock_timestamp()` and after locking the row |
| `InboxOutcome` with `needs_review` has a `hold`, and its `reason` is a `ReviewReason` | Store both |
| `OrderCommands.mayPlayOrPrint(orderId)` is new and asynchronous | Use it for every play, grant and print |
| `OrderCommands.saveCheckoutRequest` and `saveCheckoutSession` are new, and `CheckoutOrder` needs `checkout`, a `CheckoutAttempt` or null | Store the request and the session with the order. `saveCheckoutSession` returns false, and changes nothing, on an ownership conflict |
| `CommandResult` can carry a `review`. `RejectionReason` has nine more values: `amount_not_chargeable`, `payment_bound_to_another_order`, `session_bound_to_another_order`, `order_bound_to_another_session`, `unknown_session`, `payment_has_another_charge`, `payment_reference_conflict`, `refund_does_not_fit_payment`, `refunds_exceed_payment` | Return the review again for a repeat. Refund commands can now be rejected. `withdraw_playback` still may not |
| `StripeApi.getChargeId(paymentIntentId)` is new | `fetch` between `buildPaymentIntentRequest` and `parsePaymentIntentCharge` |
| `StripeApiErrorKind`: 401 and 403 are now `unavailable`, not `rejected`. It and `StripeApiError` moved from `ports.ts` to `failures.ts` | Change the mapping in the HTTP client. With the old one, `start()` could say that no page is open while one is |

### Events and commands

| Changed | What to do |
|---|---|
| `refund.created` and `charge.dispute.updated` are handled, so `HANDLED_EVENT_TYPES` has ten types | Subscribe the endpoint to both |
| `apiVersion` is `pinned`, `other` or `missing` (`ApiVersionIndicator`) instead of the version text | Make it a short column |
| `StripeFacts` of `charge.refunded`: `refundedTotal` and `fullyRefunded` moved into `details`, which also has `charged`, what the charge was for. `details` is null if any of them could not be read. `chargeId` can be null | Read all three from `details`. Check `details` and `chargeId` for null first |
| `StripeFacts` of a refund: `refundId`, `amount` and `status` moved into `details`, which is null if any of them could not be read. `status` can be null too. `chargeId` is new and can be null | Read all three from `details`. Check `details`, `details.status` and `chargeId` for null first |
| `StripeFacts` of a dispute: `disputeId`, `amount` and `reason` moved into `details`, which is null if any of them could not be read. `status` stayed where it was and can be null. `chargeId` is new and can be null | Read all three from `details`. Check `details`, `status` and `chargeId` for null first |
| `StripeFacts` of a checkout session have `sessionStatus`, which can be null | Set it where you build facts yourself, as in a test. A stored event without it is not processed |
| `planCommands` and `CommandPlan` are now `planEvent` and `EventPlan`: `withdraw`, `settle` and `review` instead of a list | Issue `withdraw` first and on its own |
| `mark_paid` has a `chargeId`. The plan has a `PaymentToConfirm`, which is the same without it | The processor fills it in |
| `withdraw_playback` has `hold` instead of `reason` (`HoldKind`), with `inquiry` as a third value | Rename the column |
| Refund, dispute and withdrawal commands name a `PaymentReference`: `paymentIntentId` and `chargeId`, either of which can be null | Match with `samePayment`, or as in "Payment references" above |
| `record_refund_total` has `charged` | Checked by `refundFits` |
| `ReviewReason` comes from the list `REVIEW_REASONS`, which has fourteen more values: the nine new rejection reasons, `unexpected_event_state`, `no_payment_reference`, `unreadable_details`, `inquiry_opened` and `unrecognized_refusal`. The comments there say what each one means | Show them in the review queue |
| `refundSupersedes` and `disputeSupersedes` give two statuses from the same second a fixed order, unknown ones too | Nothing |
| New: `Restriction`, `restrictionOf`, `samePayment`, `sameRestriction`, `contradicts`, `AccountingCommand`, `isConsistent`, `isChargeable`, `paymentConflict`, `refundFits`, `refundsExceed` | Use them in the adapter, so that both sides apply the same rule |

### Processor, intake and checkout

| Changed | What to do |
|---|---|
| `StripeInboxProcessor` needs `stripe` | Pass the `StripeApi` adapter |
| `ProcessorOptions` are checked: `batchSize` 1 to 100, `leaseMs` 1 to 3,600,000 and more than three times `callTimeoutMs`, `callTimeoutMs` 1 to 300,000, `stuckAfterAttempts` 1 to 1,000. Whole numbers only, and an unknown option is refused | The defaults are the same: 10, 60,000, 10,000 and 8 |
| `DrainReport.needsReview` has `hold`, and its `reason` is a `ReviewReason`. `DrainReport.stuck` has `failure` instead of `errorName`. `leaseLost` also counts a withdrawal that the inbox did not hand over | Rename |
| `DrainIncompleteError` has `failure` instead of `cause` | Alert on the code. The original error is in the adapter's log |
| `IntakeFailure` has no `errorName` | The same |
| New: `PortError` with a `code`, and `FAILURE_CODES`. `receive()` and `CheckoutService.start()` throw it when a port fails, and never the adapter's own error. For the Stripe port, `start()` throws a new `StripeApiError` instead. An answer of the wrong type counts as a failure. The adapters are given copies | Catch both where you caught the adapter's error |
| New: `storeEvent(inbox, event)` | Use it for an event that did not come from a webhook |
| New: `StripeEventSweep` with the port `StripeEventsApi` | Run it every hour, with an API key of its own. See [the sweep](sweep.md) |
| New: `CheckoutPage`, which is what `start()` already returned, and `StripeIdSchema` | Nothing |
| `CheckoutService` needs the two new `save` methods. `invalid_order` also covers a total below $0.50 or above $999,999.99. `checkout_window_closed` now means that no page is open, and `session_mismatch` also covers a wrong expiry and a session that could not be tied to the order | See the table under "Checkout" |
| `StripeHttpRequest.method` can be `GET`, and `body` can be null | Handle both in the HTTP client |

### In-memory ports

| Changed | What to do |
|---|---|
| `InMemoryWebhookInbox` and `InMemoryOrderCommands` need an `InMemoryRestrictions` | Give both the same one |
| `InMemoryOrderCommands.addOrder()` for an order that is already there changes its lines, total and `createdAt`, and keeps the rest. It used to start the order again as unpaid | If a test relied on that, use a new order id or a new `InMemoryOrderCommands` |
| `InMemoryOrderCommands.payment()` takes an order id. `isPlayable()` is gone. `unmatched()` is new | Use `mayPlayOrPrint` |
| `PaymentRecord` has `orderId`, `paymentIntentId`, `chargeId`, `paid` and `refundedTotal`, and no longer `withdrawn` or `refundedMinor`. `InboxRow` has `lane` and `hold`, and its `note` is a `ReviewReason` or a `FailureCode` | Ask `InMemoryRestrictions.holdsOn` why a card is off |
| `FakeStripeApi` has `getChargeId` and `setCharge`, and keeps only a fingerprint of each request. It refuses a total below $0.50 or above $999,999.99 | Use a total in between in tests |
