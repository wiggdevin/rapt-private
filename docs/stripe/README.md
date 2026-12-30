# Stripe checkout and webhooks

`src/stripe` opens a Stripe Checkout page for an order and turns Stripe's webhooks into order
commands. It makes no network calls and holds no key. Everything outside goes through a port, and
each port has an in-memory version in `memory.ts`.

Import from `src/stripe/index.ts`. The package root still exports only `webhooks.ts`.

## Webhook flow

1. **Verify.** HMAC-SHA256 over `<t>.<raw body bytes>`, every `v1` value against every configured
   secret, constant time, 300 seconds either way.
2. **Store.** The event goes into the inbox under its id. A second delivery of the same id changes
   nothing.
3. **Acknowledge.** 200 goes back only after the store has committed.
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

## What each event does

| Event | Commands, in order |
|---|---|
| `checkout.session.completed`, paid | `mark_paid` |
| `checkout.session.completed`, unpaid | None. A delayed payment method is still settling |
| `checkout.session.async_payment_succeeded` | `mark_paid`, the same command as above |
| `checkout.session.async_payment_failed` | `mark_payment_failed` |
| `charge.refunded` | `withdraw_playback`, `record_refund_total` |
| `refund.updated` | `withdraw_playback`, `record_refund` |
| `refund.failed`, and `refund.updated` when failed or canceled | `record_refund`, then a person reviews |
| `charge.dispute.created` | `withdraw_playback`, `record_dispute` |
| `charge.dispute.closed`, lost | `withdraw_playback`, `record_dispute` |
| `charge.dispute.closed`, won or inquiry closed | `record_dispute`, then a person reviews |
| Anything else | None. Stored as ignored |

- **Paid once.** The `mark_paid` id is built from the order and the payment, so repeats, both paid
  events and separate Stripe event objects all give the same command.
- **Withdraw first.** Refunds and disputes have their own lane. It runs beside the payment lane and
  never waits for it. The withdrawal names the payment, so it applies even before the order is
  known to be paid.
- **Any order.** Commands depend on the event alone. Playback, once withdrawn, is never restored by
  a webhook. A person does that through the approval path. A later refund or dispute event for the
  same payment withdraws it again.
- **Every refund withdraws**, a partial one too. So does a bank inquiry.
- **Review.** Alert on inbox rows with status `needs_review`. They are settled and not retried. The
  reasons are `ReviewReason` in `commands.ts`. `DrainReport.needsReview` lists the ones from that run,
  and is lost if the process stops. If playback is still on when you review a canceled refund or a won
  dispute, look again later: the event that opened it may still arrive and turn playback off.
- **Retries.** A failed event waits 5 seconds, then doubles, up to 45 seconds for refunds and disputes
  and 30 minutes for payments. It is retried until it succeeds. Alert on `DrainReport.stuck` and on
  `DrainIncompleteError`, which means the inbox itself failed.

## Checkout

`CheckoutService.start(orderId)` takes an order id and nothing else. Prices come from the stored
order. Lines must be in one currency, in whole cents, and add up to the order total. Shipping and tax
are lines. Take discounts off the unit price first.

- The idempotency key is `checkout-session/<orderId>`, one per order.
- The page closes 23 hours after the order was created. Stripe keeps a key for at least 24 hours, so
  the key outlives the page and an order never has two pages open. After that the buyer needs a new
  order. `start()` stops 31 minutes earlier, so let the page close before making the new order.
- Stripe also saves a 500 under the key. An order that hits one keeps getting it, and the buyer needs
  a new order.
- Adaptive Pricing is switched off per session. Otherwise the account setting could charge in another
  currency.
- Metadata on the session and on the payment is the order id only.

## Set up the endpoint

- API version: `STRIPE_API_VERSION` in `config.ts`. Create the endpoint through the API with
  `api_version` set to it. The Dashboard offers only the account default and the latest version. An
  event in another version is accepted if the fields we read are intact, and its receipt says
  `apiVersionMatches: false`. Alert on it.
- Event types: exactly `HANDLED_EVENT_TYPES` in `events.ts`.
- Rotating the signing secret: roll it in Stripe with a delay, deploy the new one as `signingSecret`
  and the old one as `previousSigningSecret`, then remove the old one when Stripe has expired it.

## Writing the real ports

**`WebhookInbox`** needs a table that can be updated, one row per event id: the stored event as JSON,
`lane`, `status`, `attempt`, `due_at`, `note`. Return the JSON as stored. The processor validates it.

- `insertIfNew`: `insert ... on conflict do nothing`.
- `claim`: `for update skip locked`, rows of the requested lane that are waiting or leased with
  `due_at <= now()`, oldest first. Set `status` to leased, raise `attempt`, and set `due_at` to the end
  of the lease.
- `complete` and `release`: `update ... where event_id = $1 and status = 'leased' and attempt = $2`.
- To run a reviewed event again, set it back to waiting.

**`OrderCommands`** has its rules on the interface. Four need care in Postgres:

- **Store by payment.** A withdrawal, refund or dispute can arrive before its payment has an order, or
  for a payment that never gets one. Key them on the payment intent id with no foreign key to the
  order.
- **Read playback live.** `mark_paid` and `withdraw_playback` can commit at the same moment without
  seeing each other. So a withdrawal only inserts its own row, and "may play" and "may print" are
  always read as "paid, and no withdrawal row for this payment". Do not store the answer. Do not
  share a lock between the two either, or a slow grant would hold up the withdrawal.
- **Keep the lanes apart.** Set statement, lock and idle-in-transaction timeouts below
  `callTimeoutMs`, and give the restricting lane connections that payments cannot use up.
- **Media deletion.** The plan is to delete customer media on a refund, and deletion cannot be
  undone. `fullyRefunded` means a full refund was issued, not that it arrived: it can be canceled
  within minutes or fail weeks later. Decide how long to wait. Starting it belongs to the adapter.

**`StripeApi`** is `fetch` between `buildCheckoutSessionRequest` and `parseCheckoutSessionResponse`,
plus the `Authorization` header. Map timeouts, 409, 429 and 5xx to `unavailable` first, whatever the
error type. Then map `idempotency_error` to `idempotency_mismatch` and any other 4xx to `rejected`.
