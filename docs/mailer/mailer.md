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
| `suppressed` | The address bounced or complained earlier | Ask the customer for another address, then `send` again with the **same** key |
| `failed` | Final. `code` says why | Alert |

`send` throws only for a malformed message (`MailInvalidError`) or when the outbox itself fails.

## Rules and the cases they answer

| Case | Rule |
|---|---|
| The same event is handled twice | One outbox row for each idempotency key, and Resend's `Idempotency-Key` as a second guard |
| One key, two different emails | `failed: idempotency_key_reused`. Nothing is sent. Only a `suppressed` email can be replaced |
| Resend is slow, limited or down | 429 and 5xx: up to 4 tries, waiting at least `Retry-After` plus jitter. Then the outbox |
| No reply, so we do not know if it was sent | Not repeated at once. The outbox repeats it with the same key |
| Resend forgets a key after 24 h | An uncertain send is not repeated after 23 h: `failed: outcome_unknown` |
| Quota used up | `deferred` without tries in between |
| Wrong API key or unverified domain (401, 403) | `deferred`, because the mail itself is fine and goes out after the fix |
| Any other 4xx | `failed` at once |
| Endless retries | Waits grow from about 1 minute to 6 hours. After 7 days: `failed: expired_in_outbox`. So after a long outage is fixed, mail can take up to 6 hours to leave |
| A worker dies while sending | Its lease ends after 2 minutes and another takes over with the same key |
| Address bounced or complained | Checked right before every delivery. If the list cannot be read, the mail waits |
| Someone spoofs the sender | The sender comes only from configuration. `from` and `replyTo` on a message are ignored |
| Header injection, several recipients | One plain address. No control characters in the subject |
| Personal data in logs | A log event has no field for it: template, short key hash, status, code. Resend's error text can quote the address, so it is dropped |

## Webhooks

`createResendWebhookHandlerFromEnv(env, { suppression, replay }).handle(rawBody, { id, timestamp, signature })` takes the
three `svix-*` headers.

| Case | Rule |
|---|---|
| Forged event | HMAC over id, timestamp and the raw body, compared in constant time |
| Old recording | Timestamp must be within 5 minutes |
| Same event again | `svix-id` is remembered for 7 days: `duplicate` |
| Crash halfway | The id is stored after the suppression, so a retry repeats a harmless write |
| Two copies at the same moment | Both can return `handled`. Whatever you do with the event must be safe to repeat |
| Secret rotation | Any valid `v1` signature in the header is enough |

A permanent bounce and a complaint suppress the address. Transient and undetermined bounces do not. Other event types
return `ignored`. The returned event has no address: match it by `providerId`.

## API team: what to do

1. Implement `MailOutboxPort`, `MailSuppressionPort` and `MailReplayPort` on Postgres. The in-memory versions forget
   everything on restart and are for tests only.
   - Outbox: unique idempotency key. Claim atomically (`FOR UPDATE SKIP LOCKED`) and set `uncertainSinceMs` in the same
     statement if it is null. `settle` must compare the lease token. Final states erase address, subject and body.
     `enqueue` replaces a `suppressed` row when the digest differs, and only then.
   - Outbox rows hold personal data until then. Restrict access, and delete an order's rows when the order is deleted.
     Send its deletion receipt after that.
   - Never put a row's content in an error message.
2. Call `dispatchDue()` about once a minute.
3. Webhook route: pass the body exactly as received, before any JSON parsing. Answer 400 for `MailWebhookError`, 500 for
   any other error so Resend tries again, and 200 otherwise. Subscribe to delivered, bounced and complained.
4. Use one idempotency key for each real event, such as `card_shipped/<shipment>`. Never a random value for each call.
   `null` is refused.
5. Do not put personal data in `template`, tags or idempotency keys. Resend stores them.
6. Alert on `failed`, and on `deferred` with a 401, 403 or quota code.

Variables: `RESEND_API_KEY`, `RESEND_FROM_DOMAIN`, `RESEND_WEBHOOK_SECRET`.

## Not tested against the real service

No email has been sent and no real webhook received. The signature check passes the example that Svix publishes.
