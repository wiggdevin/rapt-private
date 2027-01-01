# rapt-private
Rapt AR Cards — Isolated Plane C customer, orders/CRM/inventory, Stripe, edge manifest &amp; Mode B QA service

## Plane C HTTP server

Run `npm run build` and `npm start` after applying the existing migrations. The server listens on
`PORT` (default 3000) and optional `HOST` (bind loopback or a private interface behind the HTTPS
proxy). Terminate HTTPS at a trusted proxy and keep cookies, URL query strings (including
`sessionId`), signed links, webhook headers and bodies out of access logs. The request limit is 1 MiB.

| Settings | Purpose |
|---|---|
| `DATABASE_URL`, optional `DATABASE_POOL_MAX` and `STRIPE_RESTRICTING_POOL_MAX` | Application role on the primary. Separate pools default to 5 and 2 connections. |
| `STRIPE_POOL_WAIT_MS`, `STRIPE_STATEMENT_MS` | Both pools default to 2,000 ms admission and 6,000 ms statements. Admission plus statements must not exceed the 10,000 ms call timeout, and statements must stay at or below 6,000 ms. |
| `STRIPE_API_KEY`, `STRIPE_LIVEMODE`, `STRIPE_WEBHOOK_SECRET`, optional `STRIPE_PREVIOUS_WEBHOOK_SECRET` | Set mode explicitly to `true` or `false` to match the key. Use `STRIPE_PREVIOUS_WEBHOOK_SECRET` during webhook secret rotation. The return URLs are fixed in `src/stripe/config.ts`, because the shop has those pages. |
| `STRIPE_SHIPPING_COUNTRIES` | Comma-separated two-letter codes of the countries we send to. Stripe's page offers the buyer only these. |
| `STOREFRONT_ORIGINS` | Comma-separated origins of the shop's pages, such as `https://raptcards.com`. Only these may call the two shop routes from a browser. `http://localhost` and `http://127.0.0.1`, with any port, are allowed in test mode only. |
| `EMAIL_HMAC_KEY`, `RESEND_WEBHOOK_SECRET` | Standard base64 encoding of at least 32 random bytes shared with the mail and CRM workers, and the separate Svix secret. |
| `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`, `PASSKEY_RP_ID`, `PASSKEY_RP_NAME` | [Console sign-in and idle limits](docs/db/auth.md). |
| `TRUSTED_PROXY_HEADER` | Optional: `cf-connecting-ip`, `x-real-ip` or `x-forwarded-for` (its last entry). The header with the caller's address, for the limits on signing in. Without it all strangers share one limit of 120 a minute on each route. Set it only if nobody can reach the server past the proxy, and the proxy replaces this header, or adds to the end of `x-forwarded-for`. The address must be the caller's, not that of another proxy in between, such as a CDN. Check both first, in `auth_rate_limits`: a request with a made-up address in the header, also in two header lines, must count in the same `client` row as a plain one from that caller, not in a row of its own and not in `shared`. Requests from two networks must count apart. |
| `CLOUDFLARE_ACCOUNT_ID`, `R2_BUCKET_MEDIA`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `PRINT_ASSET_ALLOWED_HOSTS` | Private media signing. `MEDIA_R2_ACCESS_KEY_ID` and `MEDIA_R2_SECRET_ACCESS_KEY` replace the two R2 key settings if they are set, and a blank one is refused. Include the exact [finished-file scope](docs/edge/signed-urls.md) in the comma-separated host list. |

Stripe delivery acknowledges durable intake only. The [worker](#worker) processes the
[inbox](docs/db/stripe-inbox.md), so the service needs both processes. Restricting deliveries, claims,
withdrawals and settlements use the dedicated pool.

The shop's pages call two open routes. Both take JSON of at most 16 KiB and send CORS headers for
`STOREFRONT_ORIGINS`. Neither has a rate limit of its own yet, so set one at the proxy.

| Route | Request | Reply |
|---|---|---|
| `POST /checkout-sessions` | `Idempotency-Key`: a lower-case version 4 UUID. `{ "items": [{ "productId", "quantity" }] }`, 1 to 20 different products, 1 to 99 of each | 200 `{ "id", "url" }` of the Stripe page. 409 `product_unavailable`, `order_not_payable` or `checkout_window_closed`. 422 `idempotency_key_reused` if the key had another cart |
| `POST /order-status` | `{ "sessionId" }` | 200 `{ "stage", "items" }`, or 404. Stages: `pending`, `paid`, `printing`, `shipped`, `delivered`, `cancelled`, `refunded` |

The price comes from the catalog, never from the request. A repeat with the same key and cart gives the
same order and page. [How a shop order is made](docs/db/orders.md#an-order-of-the-shop).

The staff media routes take `orderId`, `filename` and optional `expiresInSeconds`. Print links last
136,800 to 172,800 seconds, allowing 24 hours for the vendor and at least 14 for queueing and retries.
Every production `RaceFreeDeletionFence` must receive `MAX_GRANT_HORIZON_MS`. With default skew
and transaction delay, the second sweep must wait at least 172,840,000 ms to outlast the longest
link. The first sweep runs immediately. Each print link counts as a copy outside our storage, under the `copyId` in
its answer. A deletion receipt stays provisional until that copy is confirmed gone.

`POST /api/staff/orders/delete` deletes the media of an order, for owners only. With `{ "orderId" }` it changes nothing:
it answers `preview` with what would be lost and a `confirm` value. Sending that value back starts the deletion, and
**nothing can take it back**. If the facts changed in between, the answer is 409 with `changed`, the new facts and a new
value. [The worker does the rest](docs/deletion/fence.md#who-calls-the-steps).

`POST /api/staff/orders/copies` with `{ "orderId" }` lists the copies elsewhere, for owners only. Once one of them is gone,
`POST /api/staff/orders/copies/confirm` takes `{ "orderId", "copyId", "evidenceRef" }`, where the last one names the proof, such
as a ticket, and never holds it. That is final too. Ask for the
proof only when the list says `DELETED`: until then a link could give the file out once more, and the answer is 409 with
`deletion_not_finished`.

If media turned up again after a deletion, that list has a `finding` with an `id`, and the receipt stays open. Once you know why,
`POST /api/staff/orders/findings/review` takes `{ "orderId", "finding", "evidenceRef" }`, for owners only. The worker then looks
at the storage again. The answer is 409 with `no_finding` if there is none, or a newer one.

Artwork that the quality check does not approve by itself waits for an owner or operator:

1. `POST /api/staff/artwork/reviews` lists what waits, oldest first, 50 at a time: the card, the reasons with what to look at, and
   whether `mayApprove`. `orderId` picks one order, and `after` takes the last `id` of a page. Orders that are not going to
   print are left out.
2. `POST /api/staff/artwork/reviews/claim` with `{ "id" }` reserves one for 15 minutes and answers with a `link` to the file
   that lasts 5. Claiming it again starts both anew.
3. `POST /api/staff/artwork/reviews/resolve` takes `{ "id", "resolution" }`, `approve` or `reject`, from whoever holds the claim. That is
   final. Once all cards of an order are approved, the worker queues it for print. A rejected card is only
   [drawn again](docs/db/print.md) once something changed that can give another file.

The answer is 409 with `already_claimed`, `not_claimed_by_reviewer`, `already_resolved` or `approval_not_allowed` if the rules say no, and
403 with `media_refused` if the order may not print now.

Owners and operators may sign links and claim (`POST /api/staff/print-jobs/next`) or cancel print
jobs. The jobs of `prodigi` are not handed out, because the worker sends those. Cancellation takes `id`, returns `previousStatus` and `vendorCancellationNeeded` when a job
was active beyond `queued`, and does not itself cancel a vendor order. Only owners can erase by
`customerId`; erasure shares the pool's `statementTimeoutMs` (<= 6s), so test large customer
histories or isolate erasure if needed. All staff actions except cancellation require sign-in within
15 minutes. The server reads the address for erasure from the locked customer row.

## Worker

Run `npm run build` and `npm run start:worker` beside the server, on the same database. Each job has its own
clock. It never overlaps itself, and one that fails or hangs does not hold up the others.

| Job | Every | Overdue after | Does |
|---|---|---|---|
| `stripe-restricting` | 5 s | 2 min | Takes cards off after a refund or dispute, on the dedicated pool |
| `stripe-accounting` | 5 s | 2 min | Books refunds and disputes |
| `stripe-standard` | 5 s | 2 min | Payments |
| `stripe-sweep` | 1 h | 3 h | Stores [events whose webhook never arrived](docs/stripe/sweep.md) |
| `sign-in-cleanup` | 1 h | 3 h | Removes [expired sign-in rows](docs/db/auth.md) |
| `cards-make` | 5 s | 5 min | Makes the [cards of paid orders](docs/db/cards.md#cards-of-a-paid-order), still off. Only with `CARD_MASTER_KEY` |
| `cards-switch-on` | 5 s | 5 min | Records those cards in the ledger, switches them on and queues the confirmation mail. Only when [started with the ledger](#with-the-ledger) |
| `cards-print` | 5 s | 5 min | Draws the [artwork of each card](docs/db/print.md#artwork), has it checked and queues the print job. Not connected yet |
| `print-submit` | 30 s | 15 min | Sends [queued jobs to the printer](docs/db/print.md#at-the-printer), each once. Not connected yet |
| `print-withdraw` | 30 s | 15 min | Cancels jobs there whose order has ended. Not connected yet |
| `print-follow` | 30 s | 15 min | Asks how far [orders at the printer](docs/db/print.md#until-it-left) are, and queues the mail for each parcel. Not connected yet |
| `mail-send` | 5 s | 15 min | Sends the [queued mail](docs/mailer/mailer.md#the-worker). Only with `RESEND_API_KEY` |
| `mail-expire` | 1 h | 3 h | Cancels mail that nobody sent for 8 days, also without `RESEND_API_KEY`, because each row holds an address |
| `orders-refunded` | 1 min | 15 min | Ends [orders whose payment went back](docs/db/payments.md#after-a-refund) and queues a mail for each refund |
| `order-deletions` | 1 min | 15 min | Carries on the [deletions that the owner started](docs/deletion/fence.md#who-calls-the-steps) and queues their mails. Only with the media bucket, and when [started with the ledger](#with-the-ledger) |
| `deletion-orphans` | 1 day | 3 days | Lists all media and removes what [turned up after a deletion](docs/deletion/fence.md#media-that-turns-up-later). Under the same conditions |
| `deletions-watch` | 1 h | 3 h | Names the [deletions that need a person](docs/deletion/fence.md#what-needs-a-person), from the database alone |
| `orders-abandoned` | 1 h | 3 h | Cancels [shop orders that nobody paid](docs/db/orders.md) for 15 days |
| `orders-waiting` | 1 h | 3 h | Names the paid orders that stand still for over 15 minutes, and why |

A long backlog is worked off in runs of about a minute each.

After a failure an hourly job is tried again a minute later, and then after twice as long each time, up to an
hour. A job that runs every 5 seconds slows down to once a minute.

| Settings | Purpose |
|---|---|
| `DATABASE_URL`, `DATABASE_POOL_MAX`, `STRIPE_RESTRICTING_POOL_MAX`, `STRIPE_POOL_WAIT_MS`, `STRIPE_STATEMENT_MS` | As for the server. The worker opens two pools of its own, so count their connections too. |
| `STRIPE_API_KEY`, `STRIPE_LIVEMODE` | As for the server. |
| `STRIPE_SWEEP_API_KEY` | A restricted key for the sweep only, with the [access it needs](docs/stripe/sweep.md#the-client). |
| `EMAIL_HMAC_KEY` | The same key as the server's. With another one the worker would not recognise a buyer whose address was erased. |
| `AUTH_SESSION_IDLE_MINUTES` | The same value as the server's. |
| `CARD_MASTER_KEY` | Standard base64 of at least 32 random bytes, for the worker only. Keep a copy in the print vault: [every printed card depends on it](docs/db/cards.md#the-master-key). Without it no cards are made. |
| `CLOUDFLARE_ACCOUNT_ID`, `R2_BUCKET_MEDIA`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | The media bucket, for deletions. `MEDIA_R2_ACCESS_KEY_ID` and `MEDIA_R2_SECRET_ACCESS_KEY` replace the two key settings if they are set, and a blank one is refused. Production needs them, because the ledger in the same process has an R2 key too, and neither key may reach the bucket of the other. All four or none: with only some of them the worker does not start. [Bind the bucket](docs/deletion/fence.md#which-bucket) first. |
| `RESEND_API_KEY` | Optional, for sending only. **With it, real buyers get mail**, so the owner decides when to set it. |
| `MAIL_REPLY_TO` | Required with `RESEND_API_KEY`: a mailbox that somebody reads, for the answers of buyers. Not on `send.raptcards.com`, which receives nothing. |
| `WORKER_HOST`, `WORKER_PORT` | Where `GET /health` answers. Default `127.0.0.1:3001`. Keep it private. |

### With the ledger

The ledger lives in `rapt-coordinator`, which this package does not know. So that side starts the worker: it imports
`dist/worker/index.js` and calls `runWorker({ ledger, withdrawals, deletions })`. `ledger` is its `CardLedgerPort` and `withdrawals` its `AppendWithdrawCopy`
(both in `src/cards/ledger.ts`, and neither is accepted without the other), and `deletions` its `AppendDeleteOrder` ([what it must answer](docs/db/deletion-store.md#the-ledger)). The settings are the
same, and `CARD_MASTER_KEY` is required then. `npm run start:worker` starts it without the ledger: cards stay off, and a
started deletion waits with its media still there. The worker refuses to print without the deletions. With the ledger and without them, a deletion waits as well, so the coordinator always gives all three.

### Running it

- **Health.** `GET /health` answers 200, or 503 while a job is overdue, with the state of each job. Point the
  host's check at it and alert on 503.
- **Log.** One JSON line per run that did something or failed, with ids, counts and fixed codes only. Alert on `"alert": true`,
  `needsReview`, `stuck`, `lostFrom`, `waiting`, `notSent`, `leaseLost`, `notStored`, and on `ok: false` with a high `failuresInARow`.
- **Two at once.** Safe, for example during a deploy. They share the inbox and the sweep's cursor.
- **Stopping.** On SIGTERM or SIGINT it starts nothing more and gives running jobs 30 seconds. It exits with 1
  if one did not end. Events it had claimed come back when their lease ends.

## One whole order, on your machine

`tests/e2e/whole-order.test.ts` takes one order from the shop to its deletion: bought, paid, cards made and drawn, approved,
printed, shipped, refunded, withdrawn in the ledger, deleted, and no table names the buyer afterwards. The server, the worker's
jobs and the database run as they do in production. Time passes by making everything in the database older.

```sh
export DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres DATABASE_DIRECT_URL=postgres://postgres@127.0.0.1:5432/postgres
STOREFRONT_REPO=../shop STOREFRONT_REF=HEAD npm run order:local
```

- **The shop.** `STOREFRONT_REPO` is a checkout of the shop, which has `web/shop/checkout-client.js`. The command loads that file from the commit that
  `STOREFRONT_REF` names and sends its requests the way a browser does. `npm test` and CI do not have the shop, so they use a
  stand-in with the same requests.
- **What it does not show.** Stripe, Resend, the printer, the bucket, the ledger and the card fronts are stand-ins.
