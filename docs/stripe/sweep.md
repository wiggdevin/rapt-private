# Sweep for missed Stripe events

A webhook can get lost: the endpoint was off for longer than Stripe retries, a type was missing from the
subscription, or the signing secret was wrong. Then a refunded card would keep playing. The sweep asks
Stripe what it has sent lately and stores every event the inbox does not have, just as the webhook would
have done.

- **A missed refund or dispute has its card off before the run ends.** It writes the same pending
  restriction. The next drain makes it permanent and does the books.
- **A missed payment marks its order paid** at the next drain.
- **Doing it again changes nothing.** The inbox knows its events by id. Runs may overlap each other, the
  webhook and any drain. If the webhook comes in later, it is a duplicate.
- **Refunds and disputes go first.** A flood of payments cannot use up a run before they have been seen. If
  both a payment and its refund were missed, the refund is in place first.

## Run it every hour

```ts
const sweep = new StripeEventSweep({ livemode: true, inbox, stripe: events });

let next: SweepPosition | null = null;
do {
  const report = await sweep.run(next);
  // Alert on report.replayed and report.unreadable, see below.
  next = report.next;
} while (next);
await processor.drain();
```

One run looks back 3 days, as long as Stripe retries in live mode. It ends after 100 pages of 100 events
or after a minute, whichever comes first, and says in `next` where to go on. `next` is plain JSON, so a
job with a short time limit can store it and go on in its next call. **If you ignore `next`, older events
are never looked at.** The limits are in `SweepOptions`.

After an outage of more than 3 days, run it once with `lookbackDays: 30`. Stripe keeps events no longer
than that. Older refunds and disputes have to be looked up in the Dashboard.

## What to alert on

| Result | Meaning | What to do |
|---|---|---|
| `replayed` has events older than a few minutes | Webhooks are not arriving. The cards are off already | Check the endpoint in Stripe: enabled, right URL, right secret, all of `HANDLED_EVENT_TYPES` |
| `replayed` has only events of the last minutes | Their webhooks may still be on the way | Nothing |
| `unreadable` | We cannot read an event of a type we handle. **Its card may still be on** | Look it up in Stripe by its id, and fix the reader |
| `checked: 0` on a shop that sells | The key has no access, or it is for another account | Check the key |
| `SweepIncompleteError` | Stripe or the inbox failed. `report.notStored` lists events that are not stored yet | The next run tries again. Alert if it happens twice in a row |
| `WrongStripeModeError` | A test key in production, or the other way round. Nothing was stored | Change the key |

The report and the errors hold ids, types, times, field names and fixed codes. The listed events hold the
buyer's name, email and address: never log one.

## The client

`StripeEventsApi` has one method, `listEvents`. It is `fetch` between `buildListEventsRequest` and
`parseEventPage`, plus the `Authorization` header. Map failures as for `StripeApi` in the
[README](README.md). The sweep trusts what it gets, because the answer comes from Stripe over TLS to our
own request. There is no signature to check.

- **Give it a key of its own,** separate from the one for checkout, with read access only: `event_read`,
  `checkout_session_read`, `charge_read` and `dispute_read`. Stripe asks for access to the resource behind
  an event as well, and does not say whether it leaves out events the key may not see or fails. Prove it in
  test mode before launch: make a payment, a refund and a dispute with the webhook endpoint switched off,
  and see that one run replays all three.
- **API version.** Stripe renders a listed event in the account's default version at the time, not in the
  version of the webhook endpoint. If they differ, a replayed event says `other` in the inbox. It is
  accepted if we can read it, as from the webhook.

## Keep the inbox rows

**Never delete an inbox row that is younger than the longest look-back, 30 days, plus a margin.** To the
sweep, an event without a row is a missed one. It would store it again and hold the card again, even if an
owner has reinstated it since. The same goes for the ids of finished commands.

## Not covered

- Events older than 30 days.
- An event in the inbox that is stuck. `DrainReport.stuck` covers those.
- `delivery_success=false`, Stripe's own filter for failed deliveries, is not used. It leaves out an event
  that was answered with 200 and lost afterwards, and Stripe does not say what it does with an event no
  endpoint was subscribed to.
