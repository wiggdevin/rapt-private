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
creating a database. A throwaway adapter on a local Postgres 16 ran the whole list in about a minute and
a half, and the slowest case in 20 seconds.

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
| `worker(atStep)` | The ports as a new process has them: a pool of its own, and nothing shared in memory |
| `addOrder` | Insert an order that waits for its payment and has not been through checkout |
| `closeOrder(orderId, why)` | What cancels an order, or starts its deletion. The order can be paid or not |
| `elapse(ms)` | `update <inbox> set due_at = due_at - ms`. No test sleeps, and the database clock stays as it is |
| `inboxRow` | Select lane, status, attempt, note and hold |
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
  when it arrives in the middle of the first one. Every field comes back as it went in.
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
  that failed does not bring the card back. The card is off at every moment of the handover, also for a read
  that the handover happens in the middle of. A read that fails is never a yes.
- **Handing over.** An event moves on only if its own permanent restriction is in, for the same payment
  intent and the same charge as in the stored event, whatever the worker hands in. A later withdrawal does
  not take the place of the first. No pending restriction is left behind, even if a repeat and the handover
  meet. If the handover dies or fails at any one statement, the card stays off and the next one finishes it.
- **Arriving in any order.** All 24 orders of a payment, two refund events and a lost dispute end the
  same. A card refunded before it was paid never plays. If a payment and a withdrawal meet, the
  withdrawal does not wait and wins, whichever of them is held up.
- **Paying.** A session cannot pay or fail an order that another one was saved for. An order is paid only
  with its own price, if Stripe can charge it. A late failure does not undo a payment, not even one that it
  meets. A payment intent, a charge and a session each count for one order, and an order for one of each,
  also when two claims meet. A repeat with other facts is no repeat. An order that was canceled or is being
  deleted is not paid and does not play, not even if that happens in the middle of its payment. A failed
  payment for it is a duplicate: it does not open the order again and does not tie a session to it.
- **Booking.** A refund that cannot belong to its payment, and a total from a charge that was not for this
  payment, are left out, and a person is asked, again for a repeat. The refunds that do fit are booked all
  the same. Refunds are added up by refund id, by their latest status, while they are successful. If they
  come to more than the payment, they all stay on record and a person is asked, also when they came first,
  and also for an order that was closed. A payment that is turned away leaves them aside for the right one.
  A payment and its refund never miss each other, and neither do two refunds, even if each names the payment
  by another id. So the locks on the payment intent, on the charge and on the order all have to be there.
- **Crashing.** A payment, a refund and a dispute are stored as the intake does it, and the real
  processor works them off. At every step in turn the process dies, or that one statement fails. What
  Stripe saw no 2xx for is delivered again. In the end every event is finished, the card is off, each
  restriction is there once, and the refund is in the books. If the dispute is in the books cannot be seen.

## What it does not check

- **What is in the books.** The ports have no way to read them, so the kit only sees that a refund counts
  towards the sum. An adapter that loses the bookkeeping of a dispute passes, in a crash too. Disputes, the
  totals of `charge.refunded` and `getCheckoutOrder` are tested in `tests/stripe` on the in-memory ports
  only. The Postgres adapter needs its own tests for them.
- **Two later deliveries that name different payments, for an event that was stored without one.** The
  first one counts, and the kit checks that it stays. It does not say if the card of the second goes off
  too. With one restriction for each event it does not. Stripe does not send one id for two payments.
- **A payment for an order whose payment failed before.** The adapter may take it or turn it away with a
  reason. If it says that it took it, the card has to play.
- **A statement that the database refuses while the connection lives**, such as after a lock timeout. The
  kit can only break the connection. Let every error out of the unit of work. If an adapter catches one and
  commits, Postgres rolls back and reports no error, so it would say `applied` for a withdrawal that is gone.
  Test that with a lock timeout.
- **The exact millisecond a lease ends.** A database clock does not stand still for a test.
- **When a lease ends after a repeated delivery.** The delivery must not move that time. The kit does not
  see it if the lease ends later than it should.
- **Two reports about one refund from the same second.** Which status counts then is up to
  `refundSupersedes`, and the kit only compares reports from different seconds.
- **If the checkout request that was kept is one that was sent.** The kit sees that two requests at the same
  moment get the same answer. That does not prove that it is either of the two.
- **Order inside one batch.** `claim` has to pick the right events. The processor works on them side by side.
- **Timeouts, pool sizes and a separate pool for withdrawals.** See the table in the [README](README.md).
- **The ledger.** `withdraw_playback` counts as applied only once Log A, Witness B and the decision file
  have it. The kit asks the port, and does not look behind it.
- **How long rows are kept.** An event whose row was deleted is a new one to every adapter.
- **An order that no session was saved for, and the books of a refund that names two payments.** The rules
  for both are newer than the kit. Their cases still have to be added.
