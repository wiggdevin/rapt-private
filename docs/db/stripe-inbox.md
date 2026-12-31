# The Stripe inbox

`drizzle/0007_stripe_events.sql` adds the table `stripe_events`: every event of Stripe that was acknowledged, once.
`PostgresWebhookInbox` in `src/db/stripe-inbox.ts` is the `WebhookInbox` on it. What the methods promise is in
`src/stripe/ports.ts` and in [the Stripe contract](../stripe/README.md).

## A row

| Column | Holds |
|---|---|
| `id` | The order in which events were stored. A number is never used twice, and there are gaps. Of two events stored at the same moment, the higher number can appear first, so do not read on from the last one seen |
| `event_id` | Stripe's id. Unique |
| `type`, `occurred_at`, `livemode`, `api_version` | The type, when Stripe created it, the mode, and `pinned`, `other` or `missing` |
| `facts` | The reduced facts, `StripeFactsSchema`. Null for a type that we do not act on |
| `stripe_payment_intent_id`, `stripe_charge_id` | The two ids from the facts, to search by |
| `start_lane`, `lane` | The lane it started in, and the one it is in now |
| `status` | `waiting`, `leased`, `processed`, `needs_review` or `ignored` |
| `attempt` | How often it was claimed |
| `due_at` | When it can be claimed. While it is leased, when the lease ends |
| `note` | The reason of a review, or why the last attempt failed |
| `hold` | `refund`, `inquiry` or `dispute`, with a review only |
| `created_at` | When it was stored |

`rapt_app` may insert and read rows, and update `lane`, `status`, `attempt`, `due_at`, `note` and `hold`. The other columns
never change, and it cannot delete a row.

| Refused with | When |
|---|---|
| `stripe_events_starts_new` | An event is not stored as new in its first lane, or as `ignored` |
| `stripe_events_steps` | A step that the inbox does not have. A claim adds one attempt, only a leased event is finished or put back, a restricting event cannot become `processed` before moving to `accounting`, a review requeue keeps its lane, the application cannot move `due_at` without a step, and a finished event stays as it is, except that a review can wait again |
| `stripe_events_restricted` | A refund or dispute that names a payment has no restriction of its own, pending or permanent, for the same two ids when the transaction commits |
| `stripe_events_handover` | An event goes to `accounting` before its permanent restriction, for the same two ids, is in |
| `stripe_events_…_check` | Parts that do not belong together, such as an ignored event with a lane, a refund or dispute starting in `standard`, non-string payment references in `facts`, a review without a reason, or a hold without a review |

The parser and the tables accept the same dates and ids: a creation time in whole seconds from 1 to the last second of the
year 9999, event ids starting with `evt_` of up to 254 characters, other Stripe ids of up to 255, and an order id that starts
with a letter or a digit. Change both together.

## The adapter

- Each method is one short `READ COMMITTED` transaction. No error is caught inside it, so a method that fails has done
  nothing, unless it reports `CommitOutcomeUnknownError`. Then it may have. Every method can be called again.
- `ensurePending`, `moveToAccounting`, `complete` and `release` lock the row first, in a statement of its own. The lease is
  checked after that, by `clock_timestamp()`.
- `claim` skips rows that are locked, and reads `stripe_events_claim_idx` in the order of `due_at` and `id`.
- None of them takes a lock that a payment, a refund, a dispute or an order takes.
- **Timeouts.** A statement gets 6 seconds, and a wait for a lock the 5 seconds of the pool. Both are below the 10 seconds
  of `callTimeoutMs`. A wait for a free connection is not: the default of `waitTimeoutMs` is 15 seconds. Nor is the pool's
  client-side `query_timeout` (default 12 seconds), which per-transaction `statementTimeoutMs` does not shorten. Whoever
  builds an inbox pool sets `waitTimeoutMs` lower than `callTimeoutMs` and `statementTimeoutMs` to 6,000 ms or less. The
  restricting lane needs a pool of its own.
- **To run a review again,** set `status` to `waiting`, `hold` to null and `due_at` to now. It stays in its lane.

`atStep`, an option of `PlaneCDatabase`, is for [the conformance kit](../stripe/conformance.md). It is awaited before every
query and again after its reply, and if it throws, the connection counts as lost. Without the option the connection stays
as `pg` made it, so in production it costs nothing.

## Which cases of the kit run

`tests/db/stripe-inbox-conformance.test.ts` has three lists: the cases that need only the inbox, those that also need a paid
order or a permanent restriction, and the open ones. For the second list a stand-in writes these rows. It exists only in the
tests, checks nothing, and is not an adapter. The open cases wait for `OrderCommands`. A test compares the three lists with
the kit, so no case can be left out unseen.

## The order of kept reports

A refund or dispute command that comes before its payment is kept until the payment is there. Then the kept ones are applied
in the order in which they were stored. Of two with the same time and status but different amounts, the first one counts.

The inbox row is not the place to keep them. It does not say whether its command was applied, commands also run without a
row, and rows will be removed one day. They need a table of their own, by event id and with a sequence of its own. That
sequence is the order meant here, as in `memory.ts`. `id` of the inbox is the order in which the events were stored, also
within one second. The two differ when an earlier event had to be tried again and its command was kept later.

## No audit rows

The other tables that a payment touches leave audit rows. This one does not. It says itself where an event is, how often it was
tried and what came of it, and each event would add several rows. What takes a card off still leaves its trace, through
the restrictions.

## Personal data

A row holds ids of Stripe (event, session, payment intent, charge, refund, dispute), our order id, amounts, currencies,
times, and words from fixed patterns such as a status or the reason of a dispute. It holds no name, no address and no
message, and never the payload. But the ids lead to a buyer, in Stripe and through the order.

**Open: nobody removes rows yet.** `rapt_app` cannot, no job does, and deleting an order leaves the rows about it. Before the
inbox takes live events, somebody has to decide how long a finished row is kept, and what the deletion of an order does with its
rows. An event that is delivered again after its row is gone counts as new. So no row may go before it is older than the
longest look-back of [the sweep](../stripe/sweep.md), 30 days, plus a margin.
