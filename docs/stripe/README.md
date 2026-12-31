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
   restriction**, in the same transaction. A second delivery of the same id changes nothing.
3. **Acknowledge.** 200 goes back only after the store has committed. A refunded card is already off.
4. **Process.** `StripeInboxProcessor.drain()` claims stored events and issues commands. Call it from
   `onStored` for speed and from a schedule (once a minute) so nothing waits on a lost call. Drains
   may overlap, so start each one on time even if the last is still running.

| Reply | Meaning | What Stripe does |
|---|---|---|
| 200 `stored`, `duplicate`, `ignored` | We have it | Stops |
| 400 | Not proven to be a delivery for this endpoint, or the wrong mode (live or test) | Retries |
| 413, 405 | Not a Stripe delivery | |
| 500 `not_stored`, `unexpected_event_shape` | Genuine, but we could not keep it | Retries |

Stripe retries for up to three days in live mode, and three times over a few hours in a sandbox.

The inbox keeps ids, amounts and states. It never keeps the payload, which holds the buyer's name,
email and address. Read an event in the Stripe Dashboard by its id if you need the rest.

## May this card play or print?

Ask `OrderCommands.mayPlayOrPrint(orderId)`. It is yes when the order is paid and no restriction names
its payment intent or its charge. It counts both kinds of restriction:

- **Pending**, written with the inbox row. It covers the time until the event is processed, however
  long that takes: a queue, a dead worker or a failing command.
- **Permanent**, written by `withdraw_playback`. The pending one is dropped only after this one has
  committed, so there is no moment without either.

A restriction has a `hold`: `refund`, `inquiry` (the bank asked a question) or `dispute` (a formal
chargeback). An inquiry can end without a chargeback, so a person should look at those first. If it
does become a chargeback, the hold says `inquiry` until the next event for it arrives.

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
| `charge.dispute.closed` | `withdraw_playback`, `record_dispute` | Review if it ended in our favour |
| Anything else | None. Stored as ignored | |

- **Every refund and dispute event withdraws,** whatever its status. So a closed dispute turns the card
  off even if the event that opened it never came. A webhook never restores playback. A person does
  that through the approval path. A later refund or dispute event for the same payment withdraws it
  again.
- **By payment intent and by charge.** Stripe may leave the payment intent out of a refund or dispute.
  Then the charge alone turns the card off. Checkout events do not name the charge, so the processor
  asks Stripe for it before it marks an order paid. If Stripe does not answer, the payment waits.
- **Partly readable.** If only the payment or charge can be read, for example in another API version,
  the card still goes off and a person looks at the rest. A payment event has to be readable in full,
  or nothing is granted and Stripe sends it again.
- **Paid once.** The `mark_paid` id is built from the order and the payment, so repeats, both paid
  events and separate Stripe event objects all give the same command.
- **One payment, one order.** A payment intent, a charge and a session belong to one order for good. An
  event that says otherwise goes to a person and grants nothing.
- **The books only take what fits.** A refund has to be in the payment's currency and no more than was
  paid. If it arrives before the payment, it is kept aside and checked when the payment is known. A
  dispute can be for another amount or currency.
- **Any order.** Commands depend on the event alone. Two statuses from the same second always end the
  same way. If they cannot both be right, a person gets one of them and reads the status in Stripe.

### Lanes and retries

| Lane | Work | Longest wait between tries |
|---|---|---|
| `restricting` | `withdraw_playback`, nothing else | 45 seconds |
| `accounting` | The bookkeeping of the same events, afterwards | 30 minutes |
| `standard` | Payments | 30 minutes |

Each lane goes by due time, then by the order the events were stored in. So an event that keeps failing
goes to the back of its lane and cannot keep a new one waiting. The first retry comes after 5 seconds,
and the wait doubles from there. Nothing is ever given up.

### Alerts

- **Inbox rows with status `needs_review`.** They are settled and not retried. The reasons are
  `REVIEW_REASONS` in `commands.ts`, one per event, the most pressing. Show the rows with
  `hold = 'inquiry'` first. `DrainReport.needsReview` lists the ones from that run, and is lost if the
  process stops.
- **Refunds and disputes still kept aside after a day.** Their payment is not one of ours, or its event
  never came. The adapter has the list.
- **`DrainReport.stuck`**, and **`DrainIncompleteError`**, which means the inbox itself failed.
- **`onFailure`** with `not_stored` or `unexpected_event_shape`. Stripe is still retrying.

Failures carry a code from a fixed list and never the original error, which can quote a customer's
row. Log the original inside the adapter if it is safe there.

## Checkout

`CheckoutService.start(orderId)` takes an order id and nothing else. Prices come from the stored
order. Lines must be in one currency, in whole cents, and add up to the order total. The total must be
from $0.50 to $999,999.99, which is what Stripe can charge. Shipping and tax are lines. Take discounts
off the unit price first. Descriptions are catalog text only, never a name or a message.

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
- API key: write access to Checkout Sessions and read access to PaymentIntents. Nothing more.
- Rotating the signing secret: roll it in Stripe with a delay, deploy the new one as `signingSecret`
  and the old one as `previousSigningSecret`, then remove the old one when Stripe has expired it.

## What the database adapter must guarantee

The rules for each method are on the interfaces in `ports.ts`. This table is the contract for building
them on Postgres.

| Area | Required behavior |
|---|---|
| Isolation | Use short `READ COMMITTED` transactions, consistent with PR #4's trigger requirements. Use conditional writes and unique constraints for concurrency. |
| Inbox identity | Unique `event_id`, with account/mode separation if identifiers share infrastructure. Commit before acknowledgment. |
| Inbox columns | `event_id`, event type, provider creation time, received time or sequence, mode, API-version indicator, reduced facts JSON, lane, status, attempt, `due_at`, safe review/error code. Include searchable payment-intent and charge references for restrictions. |
| Claims | Atomically select and lease due waiting or expired rows using `FOR UPDATE SKIP LOCKED`, deterministic ordering, an incremented attempt and a database-clock deadline. Commit before external work. |
| Lease fencing | Conditional completion and release on event ID, leased state, attempt and unexpired deadline. A timed-out worker must never overwrite a newer owner. |
| Commands | Unique command ID committed with the effect. Unique payment-intent and session ownership, atomic order transition, and immutable accepted commercial facts. |
| Restrictions | Independent payment/charge-keyed pending and permanent restriction records. No foreign key requiring an existing order. No dependency on locks held by payment or grant processing. |
| Eligibility | Fresh paid-order check against pending and committed restrictions at playback, grant and print authorization. Recheck in-flight work before irreversible publication or handoff. |
| Accounting | Unique provider refund and dispute IDs, retained currency, monotonic cumulative refund accounting, deferred reconciliation and safe handling of ambiguous status snapshots. |
| Recovery | Separate restricting capacity and connection pool, bounded transaction timeouts, fair retry scheduling, durable review alerts and reconciliation for unresolved provider identities. |

How that maps to the ports:

- **`insertIfNew`** writes the inbox row and the pending restriction in one transaction:
  `insert ... on conflict do nothing` for the row, then the restriction only if the row was new.
- **`claim`** orders by `due_at`, then by an insertion sequence.
- **`moveToAccounting`** deletes the pending restriction and moves the row in one transaction. Add the
  `hold` to the row in `complete`, so the review queue can sort on it.
- **`complete`, `release` and `moveToAccounting`** all have `where event_id = $1 and status = 'leased'
  and attempt = $2 and due_at > now()`. Finishing late is not allowed, even if nobody else has claimed
  the event yet. It is safe to do the work again.
- **`apply`** stores the `review` it returned with the command id, and returns it again for a repeat.
  Otherwise a crash right after the commit would lose the review.
- **`mayPlayOrPrint`** reads both restriction tables in **one statement**. Two statements could look at
  the permanent table just before the handover and at the pending table just after it, and miss the
  restriction in both. Do not store the answer. `mark_paid` and `withdraw_playback` can commit at the
  same moment without seeing each other.
- **`saveCheckoutRequest`** is insert-if-absent and returns the row that won.
- **Timeouts.** Set statement, lock and idle-in-transaction timeouts below `callTimeoutMs`.
- **To run a reviewed event again,** set it back to waiting in the `accounting` or `standard` lane.

Two things the tables of the database pull request do not cover yet:

- Its `stripe_events` table cannot be this inbox. It is append-only and is written together with the
  effects. It can stay as a journal of finished events, next to a table that can be updated.
- Its order status has no `payment_failed`. Keep the failure on a payment attempt, and make sure that
  `payable` is then false.

The withdrawal has to go through the same ledger as every other one: Log A, Witness B and the single
decision file per operation. `withdraw_playback` counts as applied only once that ledger has it. The
pending restriction covers the time until then.

**Media deletion.** The plan is to delete customer media on a refund, and deletion cannot be undone.
`fullyRefunded` means a full refund was issued, not that it arrived: it can be canceled within minutes
or fail weeks later. Decide how long to wait. Starting it belongs to the adapter.

**`StripeApi`** is `fetch` between a `build...Request` and its `parse...` function in `checkout.ts`, plus
the `Authorization` header. Map timeouts, 401, 403, 409, 429 and 5xx to `unavailable` first, whatever the
error type: none of them says that nothing was created. Then map `idempotency_error` to
`idempotency_mismatch` and any other 4xx to `rejected`.
