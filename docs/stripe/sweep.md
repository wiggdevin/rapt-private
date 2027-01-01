# Sweep for missed Stripe events

A webhook can get lost: the endpoint was off for longer than Stripe retries, a type was missing from the
subscription, or the signing secret was wrong. Then a refunded card would keep playing. The sweep asks
Stripe what it has sent lately and stores every event the inbox does not have, just as the webhook would
have done.

- **When a run finishes, the card of every missed refund or dispute of its period is off,** if it names a
  payment we can match. The run writes the same pending restriction as the webhook, and a drain makes it
  permanent.
- **A missed payment marks its order paid** when a drain works it off, if the order accepts it.
- **Refunds and disputes are asked for first.** If one of them cannot be read or stored, the run ends
  without asking for payments. The order of a payment could be the one that was refunded, and its card would
  come on. A drain that runs before the restriction is stored, or after storing it failed, can still bring
  the card on, and the next run that stores it takes the card off. A refund or dispute that is made during a
  run, and whose webhook is lost too, is found by the next run. Until then its card can be on.
- **Missed payments wait only during that first pass.** If a refund or dispute that we cannot read comes up
  later, among the payments, then the payments of earlier pages are already stored, and a drain can bring
  the card on.
- **A list that does not add up ends the run.** The same event twice, a newer one after an older one, a
  type that was not asked for, or an empty page where there should be events: then others can be missing
  too. Of that page, only refunds and disputes are stored. Payments of earlier pages stay stored. If Stripe
  leaves out an event and nothing shows it, the sweep cannot know.
- **Doing it again stores nothing twice.** The inbox knows its events by id. Runs may overlap each other,
  the webhook and any drain. If the webhook comes in later, it is a duplicate.

## Run it every hour

```ts
const sweep = new StripeEventSweep({ livemode: true, inbox, stripe: events });

try {
  // `from` is what the last run left behind, kept where the next one finds it. Null if there is nothing.
  const { replayed } = await sweep.run({ from });
  from = null;
  // Alert if one of them is older than a few minutes.
} catch (error) {
  // Alert. A SweepIncompleteError has `failures`, a `report` and `nextFrom`.
  if (error instanceof SweepIncompleteError) from = error.nextFrom;
} finally {
  await processor.drain();
}
```

The [worker](../../README.md#worker) does this. Its `from` is in the table `stripe_sweep_cursor`, one row with
`next_from` in Unix seconds: every event that Stripe created before it is in the inbox, or in the lost period
below. The very first run sets it to 29 days back before it looks at anything, so a first run that fails keeps its
place too. What is older than that was never covered.

| Run | Cursor |
|---|---|
| Finished | An hour before the run began, because Stripe can list an event a little late. Only if the cursor is still what the run read. Otherwise another run found a gap in the meantime |
| `SweepIncompleteError` | `nextFrom`, or the cursor if that is earlier |
| Any other error | Stays |

So a run after an outage of more than 3 days looks back to the last good one by itself. If that was more than
30 days ago, Stripe no longer lists some of it. An hour less than that already counts, by the later of two clocks. The worker stores that period with the cursor and logs it as
`lostFrom` and `lostBefore` at every run. Look up the refunds and disputes between them in the Dashboard, then
clear it: `update stripe_sweep_cursor set lost_from = null, lost_before = null`.

- **The run needs two clocks that agree.** If the worker's and the database's are more than 5 minutes apart, it
  fails with `clocks_differ`. On a clock that is ahead, the cursor would move past events nobody has looked at.
- **Refunds and disputes have a pool of their own,** and so does the cursor. A busy pool for payments holds up
  only missed payments.

`run` returns only if every event Stripe listed for the period is in the inbox. Every run starts over from
the newest event.

**After a run that did not finish, you have to give its `nextFrom` to the next one as `from`.** It is where
that run began to look, in Unix seconds. An hour later, the 3 days no longer reach back that far, and what
is older by then would never be looked at again. Keep it until a run finishes, also over a restart. If a
run throws anything else, keep the one you have. `from` can only make the period longer.

A run looks back 3 days, as long as Stripe retries in live mode. It reads at most 500 pages of 100 events.
After 10 minutes it starts on no further page or event, and only finishes the one it is at. If anything is
left to look at, the run fails with `limit_reached`. The limits are in `SweepOptions`.

Without the cursor, run it once with `lookbackDays: 30` and higher limits after an outage of more than 3 days.
Stripe keeps events no longer than that. Older refunds and disputes have to be looked up in the Dashboard. The same goes
if `from` is more than 30 days ago.

## What to alert on

| Result | Meaning | What to do |
|---|---|---|
| `replayed` has events older than a few minutes | Webhooks are not arriving. The card of a refund or dispute is off already, if we can match its payment | Check the endpoint in Stripe: enabled, right URL, right secret, all of `HANDLED_EVENT_TYPES` |
| `replayed` has only events of the last minutes | Their webhooks may still be on the way | Nothing |
| `clocks_differ` | The worker's clock or the database's is wrong. Nothing was looked at | Set the clock |
| `lostFrom`, `lostBefore` | Stripe no longer lists events of this period that we never looked at | Look them up in the Dashboard, then clear the period |
| `checked: 0` | A quiet period. If the shop did sell, the key has no access, or is for another account or mode | Check the key |
| `WrongStripeModeError` | A test key in production, or the other way round. Nothing of the other mode was stored | Change the key |
| `SweepIncompleteError` with `event_unreadable` | We cannot read an event in `report.unreadable`. **Its card may still be on.** If it is a refund or dispute, missed payments wait until it can be read. But if it came up among the payments, those of earlier pages are already stored, and a drain can bring the card on | Look it up in Stripe by its id, and fix the reader |
| `SweepIncompleteError` with `limit_reached` | The run used up its pages or its time | Raise the limits |
| `SweepIncompleteError` with `list_inconsistent` | Stripe's list does not add up, or our client changes it. No payment after that is stored | The next run tries again. If it happens twice in a row, check the client |
| `SweepIncompleteError` with anything else | Stripe, the inbox or the clock failed. `report.notStored` lists the events that the inbox failed on. The event can be in, and its restriction not. There can be more, because a run stops after five in a row | The next run tries again. Alert if it happens twice in a row |

`failures` can name several of these. The report and the errors hold ids, types, times, field names and
fixed codes. The listed events hold the buyer's name, email and address: never log one.

## The client

Create `StripeEventsApi` with `createStripeEventsApi({ apiKey, livemode })`, using the sweep’s mode
and its own restricted key. Its only method, `listEvents`, reads up to 8 MiB per page. It uses the
same deadline and [failure rules](README.md) as `StripeApi`. Each page calls `fetch` once, and Node’s
`fetch` can retry the GET once after HTTP 421. A local failure building the request gives `port_failed`.
The sweep reads Stripe’s reply over TLS. There is no webhook signature to check.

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
