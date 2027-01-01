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
| `lease_running_out` | So much time has passed that a request could outlive our lease on the row, and another worker might send at the same time. So none was started |
| `suppression_unavailable` | The suppression list could not be read within 8 s, or its lock was lost |
| `queued` | Stored, and not tried yet |

An earlier try of the same mail can still be uncertain. The outbox remembers that.

`send` throws only for a malformed message (`MailInvalidError`) or when the outbox itself fails. A logger that
throws, or whose promise is rejected, is ignored: it changes no result.

## Rules and the cases they answer

| Case | Rule |
|---|---|
| The same event is handled twice | One outbox row for each idempotency key, and Resend's `Idempotency-Key` as a second guard |
| One key, two different emails | `failed: idempotency_key_reused`. Nothing is sent. Only a `suppressed` email with no uncertain attempt can be replaced |
| Resend is slow, limited or down | 429 and 5xx: up to 4 tries, waiting at least `Retry-After` plus jitter. Then the outbox. A `Retry-After` of more than 24 h counts as 24 h |
| We send too fast | 2 requests a second for each `ResendMailer`. Resend allows [10 for the whole team](https://resend.com/docs/api-reference/rate-limit), across all API keys. With several mailers in one process, give them one `InProcessMailRateLimiter`. With more than four processes, give each a smaller share, such as `new InProcessMailRateLimiter(0.5)`. The slot is taken in the step in which the request starts, so requests start one slot apart however slow the list is |
| No slot is free | The mailer gives the address back, waits, and then reads the suppression list **again**. The list, the lock and all waits for a slot have 8 s together. Then the mail goes to the outbox |
| No reply, so we do not know if it was sent | Not repeated at once. The outbox repeats it with the same key |
| Resend forgets a key [after 24 h](https://resend.com/docs/dashboard/emails/idempotency-keys) | An uncertain send is not repeated after 23 h: `failed: outcome_unknown`. See "When the limits are checked" |
| Quota used up | `deferred` without tries in between |
| Any other error | See "Error classes" |
| Endless retries | Waits grow from about 1 minute to 6 hours. After 7 days: `failed: expired_in_outbox`. So after a long outage is fixed, mail can take up to 6 hours to leave |
| A worker dies while sending | Its lease ends after 2 minutes and another takes over with the same key |
| The outbox answers a claim so late that the lease is over | The lease counts from the moment before the claim was asked for. No request starts, and the result of the worker that took over counts |
| A worker loses its lease while sending | It reports what the new owner stored, never its own `sent`. The log says `lease_lost` |
| Address bounced or complained | Checked before **every attempt**, after every backoff. If the list cannot be read, the mail waits |
| A complaint arrives in the moment between that check and the request | It cannot be stored in between. The address is locked from the check until the request has started, and the webhook store takes the same lock. So the complaint is stored first and stops the email, or it is stored after the request began. The one exception is under "What the lock cannot promise" |
| Many emails wait when a complaint about their address arrives | An email that waits for a **slot** has given the address back, so the complaint is stored without waiting for it and stops it. Emails that already queue for the **lock** go first, one after the other. Each of them starts its request if a slot is free, or gives the address back |
| `fromName`, the sender or `replyTo` is changed between a timeout and its repeat | The repeat has the same key and another body. If Resend has the first email, it answers 409 and the result is `failed: invalid_idempotent_request`. Nothing is sent twice. If the first one never arrived, the repeat goes out with the new settings |
| It is suppressed while an earlier attempt is still uncertain | Resend may hold the first email under this key and would answer 409 to another. So the key stays taken: `failed: idempotency_key_reused`. Mail to the corrected address needs a new key, such as `card_shipped/<parcel>/2`. Nothing writes or sends such mail yet |
| Someone spoofs the sender | The sender comes only from configuration. `from` and `replyTo` on a message are ignored |
| Header injection, several recipients | One plain address. No control characters in the subject |
| Personal data in logs | A log event has no field for it: template, short key hash, status, code. Resend's error text can quote the address, so it is dropped |

## When the limits are checked

The 23 hours and the 7 days are checked once for each claim, against the time of the claim on the outbox's clock
(`claimedAtMs`), because the worker's own may be wrong. They are **not** checked again before each try of that claim. No
request starts more than 100 s after the claim was asked for, so an uncertain
send can be repeated until 23 h and 100 s after the claim that left it uncertain. Resend keeps the key for 24 h.

## Error classes

From [Resend's error list](https://resend.com/docs/api-reference/errors), read in December 2026.

| Answer | Class |
|---|---|
| 429 `rate_limit_exceeded`, 5xx | Tried again at once, then `deferred` |
| 429 with a name that ends in `_quota_exceeded` | `deferred`, no tries in between |
| 409 `concurrent_idempotent_requests` | `deferred`. The first request may still succeed |
| 409 `resource_locked` | `deferred`. Resend: "Retry the request after a short delay." |
| 401 and 403, any name | `deferred`: a wrong or restricted key or an unverified domain is not the mail's fault |
| 400 `validation_error` whose message starts with "API key is invalid" | `deferred` as `api_key_rejected`. The sending endpoints answer 400 for a malformed `Authorization` header, and 401 for a key that does not exist, was deleted or is inactive. Both wait in the outbox |
| Every other 4xx, including 400 and 422 `validation_error`, 409 `invalid_idempotent_request` and `resource_in_use` | `failed`: the same request would fail again |
| No answer, or a 2xx without an id | `deferred`, outcome unknown |

## What the lock cannot promise

A database can drop a connection, and with it the lock, before our process hears of it. If a complaint is stored in exactly
that gap, one email that was already checked can still go out. The mailer keeps the gap as short as it can: nothing waits
between the answer of the list and the start of the request. Closing it needs a send authorization that is stored in the
database and that every writer of suppressions respects. That comes with the database outbox.

## Addresses

There is one rule for the address of a recipient, the one in
[recipient-addresses.md](../stripe/recipient-addresses.md). `normalizeMailAddress` runs the code of `src/emails` for it, so
the mailer and the templates cannot disagree. It repairs nothing: an address with a capital or a space gives `null`, and
`validateMail` refuses the message.

Two places do more:

| Place | Rule |
|---|---|
| Suppression list | Takes the stored form only and throws for anything else. A complaint under a second spelling would stop nothing. The error does not contain the address |
| Address in a webhook | The provider may add a name or capitals. The name is removed and A to Z are lower-cased, then the rule applies. Other letters stay as they are: lower-casing the Kelvin sign would suppress somebody else |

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
| A recipient outside the address rule | The whole event is refused as `malformed_event`, also for its other recipients. Each of our emails has one recipient that passed the rule, so such an event is not about one of them. The answer is 400, and Resend repeats such an event for about 28 hours although it can never succeed. Log the code: Resend [disables an endpoint](https://resend.com/docs/webhooks/retries-and-replays) that keeps failing |
| The store fails | `MailWebhookStoreError`, always the same text and without the original error, because the detail of a database error can hold the address. Nothing was kept, or everything was: the repeat finds out |
| The clock gives no number | Refused as `stale_timestamp` |
| Secret rotation | Any valid `v1` signature in the header is enough |

| Event | Result |
|---|---|
| `email.bounced`, permanent | `handled`, and the address is suppressed |
| `email.bounced`, transient or undetermined | `handled`, nothing is suppressed |
| `email.complained` | `handled`, and the address is suppressed |
| `email.delivered` | `handled`, nothing is suppressed |
| `email.suppressed` and every other type | `ignored`, nothing is stored. [`email.suppressed`](https://resend.com/docs/webhooks/emails/suppressed) says that Resend did not send because the address is on its own list. It does not add the address to ours |

The returned event has no address: match it by `providerId`.

## API team: what to do

1. Implement `MailOutboxPort`, `MailSuppressionPort` and `MailWebhookStorePort` on Postgres. The in-memory versions forget
   everything on restart and are for tests only.
   - Outbox: unique idempotency key. Claim atomically (`FOR UPDATE SKIP LOCKED`) and set `uncertainSinceMs` in the same
     statement if it is null. Return the value from **before** this claim, not what `RETURNING` gives: otherwise a mail
     that was certainly not sent counts as uncertain and is given up after 23 h. `settle` must compare the lease token. Final states erase address, subject and body.
     `enqueue` replaces a `suppressed` row when the digest differs and its `uncertainSinceMs` is null, and only then.
   - Suppression, `whileNotSuppressed(address, start, uncertainSinceMs)`: **lock the address, read, call `start`, unlock.** One way in
     Postgres is a transaction on the primary with `pg_advisory_xact_lock(<hash of the address>)`, then the read, then
     `start()`, then the commit. Under READ COMMITTED, the read must be its own statement after the lock, or it can miss a
     complaint that committed while it waited. A lagging replica would miss it too.
     - `start` returns at once: it begins the request and does not wait for the answer. It is never `async`, or the lock
       would be gone before the request began: its type is `() => undefined`. Call it in the same step in which the answer
       of the read arrives, with no `await` in between, and never twice. An error after `start` is safe: the
       request counts as made.
     - If the connection is lost, the lock is gone: reject, and do not call `start`.
     - Give up by yourself, with a `lock_timeout` and a `statement_timeout` of a few seconds, and reject then.
   - Webhook store: insert the event under its unique `eventId` and add the suppressions in **one** transaction. On a
     conflict, return the stored event. Throw if the commit is not certain. Before the suppressions, take **the same
     lock** for each address, in the sorted order of the lock keys so that two events cannot block each other, and hold it
     until the commit. If Resend gives up before that, it sends the event again.
   - Every other place that adds a suppression, such as a support tool, takes the lock too. Write only addresses whose
     lock this transaction holds. The in-memory `transaction` refuses any other.
   - Outbox rows hold personal data until then. Restrict access, and delete an order's rows when the order is deleted.
     Send its deletion receipt after that.
   - Never put a row's content or an address in an error message. The webhook handler drops the error of its store, so log
     the cause in the store, without the detail of the database error.
2. Call `dispatchDue()` at least once a minute. Our [worker](#the-worker) does so every 5 seconds.
3. Webhook route:
   - Pass the body exactly as received, before any JSON parsing.
   - Refuse a request with 400 when it carries `svix-id`, `svix-timestamp` or `svix-signature` more than once. The handler
     gets one value for each and cannot see that: many servers join repeated headers with a comma and a space. Look at
     the raw header list, or refuse a value that contains a comma followed by a space. Several signatures in ONE header,
     separated by spaces, are normal during a secret rotation.
   - Answer 400 for `MailWebhookError`, 500 for any other error, and 200 otherwise, but only after you acted on the event.
     Resend repeats after both 400 and 500.
   - Subscribe to delivered, bounced and complained.
4. Use one idempotency key for each real event, such as `card_shipped/<parcel>`. Never a random value for each call.
   `null` is refused.
5. Do not put personal data in `template`, tags or idempotency keys. Resend stores them.
6. Alert on `failed`, on `deferred` with a 401, 403 or quota code, `api_key_rejected` or `suppression_unavailable`, and on
   `lease_lost` in the log.

Variables: `RESEND_API_KEY`, `RESEND_FROM_DOMAIN`, `RESEND_WEBHOOK_SECRET`.

## Migration notes

Compared with the versions in the earlier, unmerged pull request:

| Before | Now |
|---|---|
| `MailSuppressionPort.isSuppressed(address)` | `whileNotSuppressed(address, start, uncertainSinceMs)`, and `start` is synchronous. The in-memory class still has `isSuppressed` for tests |
| `MailSuppressionPort.suppress(address, reason, nowMs)` | Gone from the port: `MailWebhookStorePort.record` adds suppressions. The in-memory class has `suppress(address, reason)`, which waits while the address is locked, and `transaction` |
| A store error left the webhook handler as it was | `MailWebhookStoreError`, without the original |
| `MailRateLimiterPort.reserve(nowMs, maxWaitMs)`, a promise | `take(nowMs)`, an answer at once: zero and the slot is taken, or the time until the next one and nothing is taken |
| `normalizeMailAddress` trimmed and lower-cased | It refuses any address that is not in the stored form already |
| One limiter shared by several processes | Not possible any more. Divide the limit between them |

## Not tested against the real service

No email has been sent and no real webhook received. The signature check passes the example that Svix publishes.

## The worker

[`mail-send`](../../src/worker/mail.ts) sends the order mail of the [outbox in Postgres](../db/email.md). That outbox holds
references only, so each mail is written from the order as it is when it is sent.

- **What may not go out now**, for example during a dispute, is passed over, up to 500 in one claim, and looked at again
  after 15 minutes. The log names it as `held`, with the reason. What never may go out is `canceled`.
- **Changed after the claim.** Right before each request, in the transaction that reads the suppressions, the worker
  locks the claimed row, the buyer, the address and the order, and checks again what the claim checked. After an erasure,
  a refund or a dispute, or if the buyer has another address by now, the row is canceled and nothing is sent. An erasure
  at that very moment is refused as busy and tries again. If one comes after the request began and the mail was accepted,
  the row ends as `sent`, without the address.
- **A claim that ran out** before the request sends nothing. The mail goes back into the outbox.
- **A locked order or buyer** holds up its own mail only. The run goes on with the next one and looks at
  this one again a minute later. If the lock comes after the claim, the result cannot be stored: `notStored` names the
  mail, and once its lease is over it is tried again under the same key.
- **One confirmation for each order.** A row whose key is not the one that the template gives ends as `failed`, with
  `wrong_key`: the provider tells two mails apart by their keys only.
- **Clocks.** The database's clock says how old a mail and its uncertainty are, and when its next try is
  due. A `Retry-After` that is a date counts from the `Date` of the same response.
- **The buyer's own text.** If a template refuses the name or the address, for example a name with a web address in it,
  the confirmation goes out without both.
- **A mail that cannot be written** stays `pending` for another try, with `render_refused` or a similar code, and fails
  after 7 days.
- **An outage.** The run ends at the first mail that has to wait. The next run begins with the mail after it. A run that
  finds nothing to send while such mail waits fails too, as `mail_outage`, until a mail was sent or none of it is left.
  Mail that was put on hold meanwhile no longer counts. After 15 minutes without a good run the worker is unhealthy.
- **A second try with other words.** Resend refuses another text under the same key with `invalid_idempotent_request`.
  That can only happen if the order's address or our template changed between two tries, and it means that Resend has the
  first one. The row ends as `failed`, although the buyer probably has the mail.
- **The log** never holds an address. It names mail and orders by id, with the provider's HTTP status in `notSent`.
  `leaseLost` names mail whose claim another worker took over. That worker reports the result.
