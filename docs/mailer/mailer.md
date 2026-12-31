# Mailer

`src/mailer/` sends transactional email through Resend and handles its webhooks. It does not render anything: the
output of `src/emails` plus a `to` address fits `MailMessage`.

```ts
const mailer = createResendMailerFromEnv(process.env, {
  fromLocalPart: "orders",
  fromName: "Rapt Cards",
  replyTo, // optional
  outbox,
  suppression,
  log: (event) => logger.info(event),
});
const result = await mailer.send({ ...rendered, to });
```

## Results

| `status` | Meaning | Caller |
|---|---|---|
| `sent` | Resend accepted it. Keep `providerId` | Done |
| `already_sent` | This key was sent before | Done |
| `deferred` | Kept in the outbox until `retryAtMs` | Done. The job delivers it |
| `in_progress` | Another worker holds it | Done |
| `suppressed` | The address bounced or complained earlier | Ask the customer for another address, then `send` again with the **same** key. If that gives `failed: idempotency_key_reused`, an earlier attempt may have reached the old address: use a new key |
| `failed` | Final. `code` says why | Alert |

Codes of `deferred` that are ours, not Resend's. In all of them, nothing was sent in this try:

| `code` | Meaning |
|---|---|
| `rate_limited` | No free slot within 8 s, or the rate limiter failed. The provider was not asked. Often: more mail at once than 2 a second allows |
| `lease_running_out` | The waits took so long that a request could outlive our lease on the row, and another worker might send at the same time. So none was started |
| `suppression_unavailable` | The suppression list could not be read, or its lock was lost |
| `queued` | Stored, and not tried yet |

An earlier try of the same mail can still be uncertain. The outbox remembers that.

`send` throws only for a malformed message (`MailInvalidError`) or when the outbox itself fails.

## Rules and the cases they answer

| Case | Rule |
|---|---|
| The same event is handled twice | One outbox row for each idempotency key, and Resend's `Idempotency-Key` as a second guard |
| One key, two different emails | `failed: idempotency_key_reused`. Nothing is sent. Only a `suppressed` email with no uncertain attempt can be replaced |
| Resend is slow, limited or down | 429 and 5xx: up to 4 tries, waiting at least `Retry-After` plus jitter. Then the outbox |
| We send too fast | 2 requests a second for each `ResendMailer`. Resend allows [10 for the whole team](https://resend.com/docs/api-reference/rate-limit), across all API keys. With several mailers in one process, give them one `InProcessMailRateLimiter`. With more than four processes, pass a shared `rateLimiter`. The slot is taken **after** the suppression list was read, so requests start one slot apart however slow the list is |
| No reply, so we do not know if it was sent | Not repeated at once. The outbox repeats it with the same key |
| Resend forgets a key [after 24 h](https://resend.com/docs/dashboard/emails/idempotency-keys) | An uncertain send is not repeated after 23 h: `failed: outcome_unknown` |
| Quota used up | `deferred` without tries in between |
| Any other error | See "Error classes" |
| Endless retries | Waits grow from about 1 minute to 6 hours. After 7 days: `failed: expired_in_outbox`. So after a long outage is fixed, mail can take up to 6 hours to leave |
| A worker dies while sending | Its lease ends after 2 minutes and another takes over with the same key |
| A worker loses its lease while sending | It reports what the new owner stored, never its own `sent`. The log says `lease_lost` |
| Address bounced or complained | Checked before **every attempt**, after every backoff. If the list cannot be read, the mail waits |
| A complaint arrives in the moment between that check and the request | It cannot be stored in between. The address is locked from the check until the request has started, and the webhook store takes the same lock. So the complaint is stored first and stops the email, or it is stored after the request began |
| It is suppressed while an earlier attempt is still uncertain | Resend may hold the first email under this key and would answer 409 to another. So the key stays taken: `failed: idempotency_key_reused`. Send to the corrected address with a new key, such as `card_shipped/<shipment>/2` |
| Someone spoofs the sender | The sender comes only from configuration. `from` and `replyTo` on a message are ignored |
| Header injection, several recipients | One plain address. No control characters in the subject |
| Personal data in logs | A log event has no field for it: template, short key hash, status, code. Resend's error text can quote the address, so it is dropped |

## Error classes

From [Resend's error list](https://resend.com/docs/api-reference/errors), read in December 2026.

| Answer | Class |
|---|---|
| 429 `rate_limit_exceeded`, 5xx | Tried again at once, then `deferred` |
| 429 with a name that ends in `_quota_exceeded` | `deferred`, no tries in between |
| 409 `concurrent_idempotent_requests` | `deferred`. The first request may still succeed |
| 409 `resource_locked` | `deferred`. Resend: "Retry the request after a short delay." |
| 401 and 403, any name | `deferred`: a wrong or restricted key or an unverified domain is not the mail's fault |
| 400 `validation_error` whose message starts with "API key is invalid" | `deferred` as `api_key_rejected`. Resend documents this 400 for the sending endpoints too, for an invalid key and for a malformed `Authorization` header, next to 401. Both are safe here |
| Every other 4xx, including 400 and 422 `validation_error`, 409 `invalid_idempotent_request` and `resource_in_use` | `failed`: the same request would fail again |
| No answer, or a 2xx without an id | `deferred`, outcome unknown |

## Webhooks

`createResendWebhookHandlerFromEnv(env, { store }).handle(rawBody, { id, timestamp, signature })` takes the
three `svix-*` headers.

| Case | Rule |
|---|---|
| Forged event | HMAC over id, timestamp and the raw body, compared in constant time |
| Old recording | Timestamp must be within 5 minutes |
| Same event again | `svix-id` is stored for 7 days. Resend [retries for about 28 hours](https://resend.com/docs/webhooks/retries-and-replays): `duplicate`, **with the stored event** |
| Crash halfway | The id, the event and its suppressions are one transaction: all or nothing |
| Crash after storing, before you used the event | The retry returns the stored event as `duplicate`. **Act on it as on `handled`**, in a way that is safe to repeat |
| Secret rotation | Any valid `v1` signature in the header is enough |

A permanent bounce and a complaint suppress the address. Transient and undetermined bounces do not. Other event types
return `ignored`. The returned event has no address: match it by `providerId`.

## API team: what to do

1. Implement `MailOutboxPort`, `MailSuppressionPort` and `MailWebhookStorePort` on Postgres. The in-memory versions forget
   everything on restart and are for tests only.
   - Outbox: unique idempotency key. Claim atomically (`FOR UPDATE SKIP LOCKED`) and set `uncertainSinceMs` in the same
     statement if it is null. Return the value from **before** this claim, not what `RETURNING` gives: otherwise a mail
     that was certainly not sent counts as uncertain and is given up after 23 h. `settle` must compare the lease token. Final states erase address, subject and body.
     `enqueue` replaces a `suppressed` row when the digest differs and its `uncertainSinceMs` is null, and only then.
   - Suppression, `whileNotSuppressed(address, start)`: **lock the address, read, call `start`, unlock.** One way in
     Postgres is a transaction on the primary with `pg_advisory_xact_lock(<hash of the normalised address>)`, then the
     read, then `await start()`, then the commit. Under READ COMMITTED, the read must be its own statement after the lock,
     or it can miss a complaint that committed while it waited. A lagging replica would miss it too. `start` waits for a
     rate limit slot, so the lock and its connection can be held for about 8 s: allow that in
     `idle_in_transaction_session_timeout` and in the size of the pool. If the connection is lost, the lock is gone:
     reject at once, and the mailer does not start the request. Never call `start` twice. An error after `start` is safe:
     the request counts as made.
   - Webhook store: insert the event under its unique `eventId` and add the suppressions in **one** transaction. On a
     conflict, return the stored event. Throw if the commit is not certain. Before the suppressions, take **the same
     lock** for each address, in the sorted order of the lock keys so that two events cannot block each other, and hold it
     until the commit. That can take about 8 s for each email to that address that is waiting to start. If Resend gives up
     before that, it sends the event again.
   - Every other place that adds a suppression, such as a support tool, takes the lock too.
   - Outbox rows hold personal data until then. Restrict access, and delete an order's rows when the order is deleted.
     Send its deletion receipt after that.
   - Never put a row's content in an error message.
2. Call `dispatchDue()` about once a minute.
3. Webhook route: pass the body exactly as received, before any JSON parsing. Answer 400 for `MailWebhookError`, 500 for
   any other error so Resend tries again, and 200 otherwise, but only after you acted on the event. Subscribe to delivered, bounced and complained.
4. Use one idempotency key for each real event, such as `card_shipped/<shipment>`. Never a random value for each call.
   `null` is refused.
5. Do not put personal data in `template`, tags or idempotency keys. Resend stores them.
6. Alert on `failed`, on `deferred` with a 401, 403 or quota code, `api_key_rejected` or `suppression_unavailable`, and on
   `lease_lost` in the log.

Variables: `RESEND_API_KEY`, `RESEND_FROM_DOMAIN`, `RESEND_WEBHOOK_SECRET`.

## Migration notes

The first two rows compare with the first version of this module, the last two with the version before the lock.

| Before | Now |
|---|---|
| `MailSuppressionPort.isSuppressed(address)` | `whileNotSuppressed(address, start)`. The in-memory class still has `isSuppressed` for tests |
| `MailSuppressionPort.suppress(address, reason, nowMs)` | Gone from the port: `MailWebhookStorePort.record` adds suppressions. The in-memory class has `suppress(address, reason)`, which waits while the address is locked, and `transaction` |
| `MailWebhookStorePort.record` | Same signature. It must take the lock described above |
| A complaint during the wait for a rate limit slot stopped the email | It is stored right after that request has started, and after those of other emails that already wait for the same address: up to about 8 s for each. It stops every later one. During a backoff it still stops the email |

## Not tested against the real service

No email has been sent and no real webhook received. The signature check passes the example that Svix publishes.
