# Conformance kit for the Stripe ports

`tests/stripe/conformance-kit.ts` checks that an implementation of `WebhookInbox` and `OrderCommands` keeps the
promises in `ports.ts`. The in-memory ports pass it in `tests/stripe/conformance.test.ts`. The Postgres
adapter has to pass the same list before it goes live.

It needs no test framework. `STRIPE_PORT_CONFORMANCE` is a list of cases, each with a `name` and a
`run` that throws. From another test file:

```ts
import { STRIPE_PORT_CONFORMANCE } from "../stripe/conformance-kit.js";

it.each(STRIPE_PORT_CONFORMANCE)("$name", ({ run }) => run(openStore), 120_000);
```

`openStore` returns a new, empty `StripeStore`. Every case opens at least one and closes it. The ones
that let a worker die at every step open one per step, so make it quick: truncate the tables instead of
creating a database. The included slow adapters advance the store clock by five or nine seconds before
every port call. They exercise lease timing without sleeping.

**A case never hangs.** If nothing happens for 10 seconds, neither a step nor the end of a call, it fails and
names the calls that did not end. That is as long as the processor waits for one call. The limit is the same
for `openStore` and `close`. If a single statement takes longer on your database, pass another one:
`run(openStore, { deadlineMs: 30_000 })`. The processor that some cases run still gives each call its own 10
seconds. A case also fails if it needs more than 5,000 calls on one store, because then the same event is
handed out again and again. When a case is over, every worker that it held up gets an error where it waits,
so that `close` can end.

**Two workers at once.** The kit holds one up at a step and gives the other its turn, until that one is
through or makes no more steps because it waits for the first. What counts as no more steps goes by the
pace that the second one showed when nobody was in its way. So a database that is always slow only takes
longer. **But the kit cannot tell a worker that waits from one that is slow only while two of them compete.**
It then lets the first one go too early, and a mistake that needs both at that very moment can slip through.

## What the store has to offer

| Member | On Postgres |
|---|---|
| `worker(atStep)` | The ports as a new process has them: a pool of its own and no shared process memory. Return the full `OrderCommands` port, including `getCheckoutOrder` |
| `addOrder` | Insert an order that waits for its payment and has not been through checkout |
| `closeOrder(orderId, why)` | What cancels an order, or starts its deletion. The order can be paid or not |
| `elapse(ms)` | `update <inbox> set due_at = due_at - ms`. No test sleeps, and the database clock stays as it is |
| `inboxRow` | Select lane, status, attempt, note, hold and `dueAtMs` (the stored deadline in epoch milliseconds) |
| `holds(payment, stage)` | Select the kinds of restriction that name the payment intent or the charge |
| `losePending(eventId)` | Delete the pending restriction of that event, as a bug or a repair by hand could |
| `close` | End every pool that `worker` opened |

**`atStep` is what makes the kit worth running.** Await it before every statement goes out and again when
its reply is in, `begin` and `commit` included. The kit uses it to stop a worker at each of those points
in turn, to hold it up there, and to look at the store from outside. If it throws, the connection broke:
send nothing more on it, not even `rollback`, close it and let the error through. A process that died
keeps throwing. If only one statement failed, the next call goes through on a new connection.

```ts
async function query(client: PoolClient, text: string, values?: unknown[]) {
  await atStep(); // it breaks before the statement is sent
  const result = await client.query(text, values);
  await atStep(); // it is done, and the reply is lost
  return result;
}
// Around the whole unit of work: if atStep threw, client.release(true) and no more statements.
```

An adapter that never calls it fails, so the cases cannot pass by accident.

**"Not yet" is a fair answer.** An adapter may throw where it would have to wait for another worker, and the
kit then tries again, as Stripe and the processor do. That goes for deliveries, claims, handovers and
may-play reads too, also for a delivery that has stored its event by then. These may not wait or be put off:

- a withdrawal, by a payment or a may-play read,
- the delivery and the claim of a refund, by a payment,
- a may-play read, by a delivery.

## What it checks

- **Storing.** The event and its pending restriction appear together or not at all, wherever the worker
  dies and whichever statement fails. A repeat changes nothing that the kit can read, in any state, also
  when it arrives in the middle of the first one. Redelivering a finished `needs_review` event keeps
  its status, reason and hold. The kit compares `dueAtMs` immediately before and after redelivery
  in each lane while the event awaits its first claim there, during a lease, after the lease expires
  and during a retry delay. The accounting lane gets its events by handover, so only standard and
  restricting events start at attempt zero. The kit also checks which events a worker can claim.
- **Repairing.** If the restriction was lost, the next delivery sets it again, and if that fails at any
  one statement, the one after it does, also if there is a permanent one of another event or for another
  payment. The event as stored says for which payment. A repeat with the same id that names another
  payment, none, or another type moves nothing, before the handover or after it, and holds no other card.
  Only if the stored event names no payment does a later delivery decide, and then its restriction stays,
  also once the event is finished. An event that is not stored cannot be repaired.
- **Claiming.** Lanes, due times, order, limits, leases and retry delays. A claim may hand out fewer events
  than its limit, but none only if nothing is due. Two workers never get one event. A worker that lost its
  lease can change nothing, not even after the event has moved on. An event is never given up, however often
  it fails.
- **Restricting.** Any one id is enough, and a missing id matches nothing. A refund that has the intent of
  one payment and the charge of another holds both cards. Every event holds on its own, for as long as it
  takes. A withdrawal is never turned away, and says so if it failed. A dispute that was won or a refund
  that failed does not bring the card back. A lone `charge.dispute.updated` with status `won` or
  `under_review` blocks playback on receipt with a pending dispute hold. After processing, the permanent
  hold is a dispute and the pending hold is gone. A win needs review for `dispute_closed_in_our_favour`
  with a dispute hold. An update under review finishes as `processed`.
  The card is off at every moment of the handover, also for a read
  that the handover happens in the middle of. A read that fails is never a yes.
- **Handing over.** An event moves on only if its own permanent restriction is in, for the same payment
  intent and the same charge as in the stored event, whatever the worker hands in. A later withdrawal does
  not take the place of the first. No pending restriction is left behind, even if a repeat and the handover
  meet. If the handover dies or fails at any one statement, the card stays off and the next one finishes it.
- **Arriving in any order.** All 24 orders of a payment, two refund events and a lost dispute end the
  same. A card refunded before it was paid never plays. If a payment and a withdrawal meet, the
  withdrawal does not wait and wins, whichever of them is held up.
- **Sessions.** With or without a saved request, an unsaved session cannot pay or fail the order.
  After `unknown_session` the order stays payable, keeps any saved request and can take its own session.
  If another order owns the session, the open order without a session may also get
  `session_bound_to_another_order`. After either rejection, and after `order_bound_to_another_session`,
  both open orders stay payable and keep their requests and session ids. A failure naming another
  order's session on a closed order without one must report that ownership conflict. A failure on a
  closed order with no conflict is a duplicate.
- **Checkout.** Two workers race requests differing only in `cancelUrl`, then requests with different
  lines, quantities above one, return URLs and expiry times. The kit compares the contract fields with
  independent copies of the inputs. Both workers and a later attempt must agree on one whole request.
  Another worker reads it back with the saved session. A retry with a different request must then
  return the same request and session id and leave both unchanged in the store.
- **Paying.** An order takes only its own chargeable price. A late failure does not undo a payment,
  even when they meet. An order, payment intent, charge and session stay bound to one another.
  Repeating a payment with different facts is a conflict. Closing an order prevents payment and
  playback, including when closing and payment race.
- **Crossed references.** A successful refund, a pending refund, a charge total and a dispute each
  name one payment by intent and another by charge. If either payment is known, the command and
  its repeat are rejected with `payment_reference_conflict`. Otherwise the command waits and both
  payments report that review on application and replay, whichever payment arrives first. The kit
  checks the other payment answers too, then uses refunds of known amounts to check both balances.
- **Booking.** Refunds that do not fit are reported and the good ones still count. A later status wins
  even when it ranks lower. After a pending refund succeeds or fails, a report from between those
  two times cannot change the result. For ties the kit exercises pairs and the sequence `pending`, `canceled`,
  `succeeded` in both directions, before and after payment. None of these status changes calls for
  an excess refund review. Full and partial charge totals must not count on top of the same refunds.
  The kit checks the outcome and review on replay. True excess refunds stay on record and trigger
  review, including before payment and on closed orders. It also races a payment against a refund
  and two refunds against each other, including when the references differ.
- **Crashing.** A payment, a refund and a dispute are stored as the intake does it, and the real
  processor works them off. At every step in turn the process dies, or that one statement fails. What
  Stripe saw no 2xx for is delivered again. In the end every event is finished, the card is off, each
  restriction is there once, and the refund is in the books. If the dispute is in the books cannot be seen.

## What it does not check

- **What is in the books.** The ports have no way to read them, so the kit only sees that a refund counts
  towards the sum. An adapter that loses the bookkeeping of a dispute passes, in a crash too, and so does
  one that turns away a dispute that names two payments and books it all the same. Of a total of
  `charge.refunded`, the kit sees that it does not count on top of the refunds, and not if it is on record.
  The Postgres adapter needs its own tests of the stored entries.
- **Every checkout field or status sequence.** The kit checks that `payable` stays true after the session
  refusals above on open orders and is false after payment, failure, cancellation or the start of deletion.
  It reads the saved request and session id. It does not establish pricing or creation time. The refund
  cases sample the status ordering rules and infer the result through later refunds.
- **Two later deliveries that name different payments, for an event that was stored without one.** The
  first one counts, and the kit checks that it stays. It does not say if the card of the second goes off
  too. With one restriction for each event it does not. Stripe does not send one id for two payments.
- **A payment for an order whose payment failed before.** The adapter may take it or turn it away with a
  reason. If it says that it took it, the card has to play.
- **A statement that the database refuses while the connection lives**, such as after a lock timeout. The
  kit can only break the connection. Let every error out of the unit of work. If an adapter catches one and
  commits, Postgres rolls back and reports no error, so it would say `applied` for a withdrawal that is gone.
  Test that with a lock timeout.
- **The exact instant a claim becomes possible.** The kit compares stored deadlines at millisecond
  precision and samples actual claims on either side. It cannot freeze the database clock.
- **Order inside one batch.** `claim` has to pick the right events. The processor works on them side by side.
- **Timeouts, pool sizes and a separate pool for withdrawals.** See the table in the [README](README.md).
- **The ledger.** `withdraw_playback` counts as applied once the permanent restriction is in the database. The ledger gets
  each card [after that](../db/cards.md#withdrawn-cards), and the kit does not look there.
- **How long rows are kept.** An event whose row was deleted is a new one to every adapter.
- **One refund or dispute id that comes back with another payment.** Stripe does not send that. The database
  should have a unique key on those ids.
