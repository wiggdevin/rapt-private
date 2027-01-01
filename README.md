# rapt-private
Rapt AR Cards — Isolated Plane C customer, orders/CRM/inventory, Stripe, edge manifest &amp; Mode B QA service

## Plane C HTTP server

Run `npm run build` and `npm start` after applying the existing migrations (inside the container image,
run `node dist/db/migrate.js`). Run `npm run worker` (`node dist/server/worker.js`) as a separate process
to drain the Stripe inbox on `STRIPE_DRAIN_INTERVAL_MS` (default 2,000 ms, 100–60,000 ms). The server
listens on `PORT` (default 3000) and optional `HOST` (bind loopback or a private interface behind the
HTTPS proxy). Set `TRUSTED_PROXY_HEADER` to `cf-connecting-ip` or `x-forwarded-for` (rightmost entry
behind a single trusted proxy hop) only when the origin is unreachable outside that proxy, so clients
cannot spoof either header. Terminate HTTPS at a trusted proxy and keep cookies, URL query strings (including
`sessionId`), signed links, webhook headers and bodies out of access logs. The request limit is 1 MiB.

| Settings | Purpose |
|---|---|
| `DATABASE_URL`, optional `DATABASE_POOL_MAX` and `STRIPE_RESTRICTING_POOL_MAX` | Application role on the primary. Separate pools default to 5 and 2 connections. |
| `STRIPE_POOL_WAIT_MS`, `STRIPE_STATEMENT_MS` | Both pools default to 2,000 ms admission and 6,000 ms statements. Admission plus statements must not exceed the 10,000 ms call timeout, and statements must stay at or below 6,000 ms. |
| `STRIPE_API_KEY`, `STRIPE_LIVEMODE`, `STRIPE_WEBHOOK_SECRET`, optional `STRIPE_PREVIOUS_WEBHOOK_SECRET` | Set mode explicitly to `true` or `false` to match the key. Use `STRIPE_PREVIOUS_WEBHOOK_SECRET` during webhook secret rotation. The return URLs are fixed in `src/stripe/config.ts`, because the shop has those pages. |
| `STRIPE_SHIPPING_COUNTRIES` | Comma-separated two-letter codes of the countries we send to. Stripe's page offers the buyer only these. |
| `STOREFRONT_ORIGINS` | Comma-separated origins of the shop's pages, such as `https://raptcards.com`. Only these may call the two shop routes from a browser. `http://localhost` and `http://127.0.0.1`, with any port, are allowed in test mode only. |
| `EMAIL_HMAC_KEY`, `RESEND_WEBHOOK_SECRET` | Standard base64 encoding of at least 32 random bytes shared with the mail and CRM workers, and the separate Svix secret. |
| `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`, `PASSKEY_RP_ID`, `PASSKEY_RP_NAME` | [Console sign-in and idle limits](docs/db/auth.md). Note: `createPlaneCAuth` mounts without `clientAddress` by default, so unauthenticated sign-in shares one 120/min bucket until a trusted-proxy extractor is explicitly configured. |
| `CLOUDFLARE_ACCOUNT_ID`, `R2_BUCKET_MEDIA`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `PRINT_ASSET_ALLOWED_HOSTS` | Private media signing. Include the exact [finished-file scope](docs/edge/signed-urls.md) in the comma-separated host list. |

Stripe delivery acknowledges durable intake only. A separate worker running
`createStripeProcessor(deps).drain()` is a release prerequisite to process the
[inbox](docs/db/stripe-inbox.md). Restricting deliveries, claims, withdrawals and settlements use
the dedicated pool.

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
Every production `RaceFreeDeletionFence` must receive `config.maxGrantHorizonMs`. With default skew
and transaction delay, the second sweep must wait at least 172,840,000 ms to outlast the longest
link. The first sweep runs immediately. Already downloaded copies still require external confirmation.

Owners and operators may sign links and claim (`POST /api/staff/print-jobs/next`) or cancel print
jobs. Cancellation takes `id`, returns `previousStatus` and `vendorCancellationNeeded` when a job
was active beyond `queued`, and does not itself cancel a vendor order. Only owners can erase by
`customerId`; erasure shares the pool's `statementTimeoutMs` (<= 6s), so test large customer
histories or isolate erasure if needed. All staff actions except cancellation require sign-in within
15 minutes. The server reads the address for erasure from the locked customer row.
