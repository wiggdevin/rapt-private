# Mailer

`src/mailer/` is the sending side of our transactional email. This part holds the message check, the list of addresses we
must not write to again, and the handler for Resend's webhooks. **Nothing here sends email.** The sender, its outbox and
its settings follow in the next change.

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

`new ResendWebhookHandler({ secret, store }).handle(rawBody, { id, timestamp, signature })` takes the three `svix-*`
headers.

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

1. Implement `MailSuppressionPort` and `MailWebhookStorePort` on Postgres. The in-memory versions forget everything on
   restart and are for tests only.
   - Suppression, `whileNotSuppressed(address, start)`: **lock the address, read, call `start`, unlock.** One way in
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
   - Never put an address in an error message. The handler drops the error of the store, so log its cause in the store,
     without the detail of the database error.
2. Webhook route:
   - Pass the body exactly as received, before any JSON parsing.
   - Refuse a request with 400 when it carries `svix-id`, `svix-timestamp` or `svix-signature` more than once. The handler
     gets one value for each and cannot see that: many servers join repeated headers with a comma and a space. Look at
     the raw header list, or refuse a value that contains a comma followed by a space. Several signatures in ONE header,
     separated by spaces, are normal during a secret rotation.
   - Answer 400 for `MailWebhookError`, 500 for any other error, and 200 otherwise, but only after you acted on the event.
     Resend repeats after both 400 and 500.
   - Subscribe to delivered, bounced and complained.

## Not tested against the real service

No real webhook has been received. The signature check passes the example that Svix publishes.
