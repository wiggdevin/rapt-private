# Conformance kit for the Stripe ports

`src/stripe/conformance.ts` checks that an implementation of `WebhookInbox` and `OrderCommands` keeps the
promises in `ports.ts`. The in-memory ports pass it in `tests/stripe/conformance.test.ts`. The Postgres
adapter has to pass the same list before it goes live.

It needs no test framework. `STRIPE_PORT_CONFORMANCE` is a list of cases, each with a `name` and a
`run` that throws. It is not part of `index.ts`, so import it by its path.

```ts
import { STRIPE_PORT_CONFORMANCE } from "../../src/stripe/conformance.js";

it.each(STRIPE_PORT_CONFORMANCE)("$name", ({ run }) => run(openStore), 120_000);
```

`openStore` returns a new, empty `StripeStore`. Every case opens at least one and closes it. The ones
that let a worker die at every step open one per step, so make it quick: truncate the tables instead of
creating a database. A throwaway adapter on a local Postgres 16 ran the whole list in 70 seconds, and the
slowest case in 20.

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
kit then tries again, as Stripe and the processor do. Only a withdrawal may not be put off by a payment.

## What it checks

- **Storing.** The event and its pending restriction appear together or not at all, wherever the worker
  dies. A repeat changes nothing, in any state, also when it arrives in the middle of the first one. But
  if the restriction was lost, or the first delivery failed at any one statement, the next delivery makes
  it good. Every field comes back as it went in.
- **Claiming.** Lanes, due times, order, limits, leases and retry delays. Two workers never get one
  event. A worker that lost its lease can change nothing, not even after the event has moved on. An event
  is never given up, however often it fails.
- **Restricting.** Any one id is enough, and a missing id matches nothing. Every event holds on its own,
  for as long as it takes. A withdrawal is never turned away, and says so if it failed. A dispute that was
  won or a refund that failed does not bring the card back. The card is off at every moment of the
  handover, also for a read that the handover happens in the middle of. A read that fails is never a yes.
  An event does not move on without a permanent restriction of its own, and no pending one is left behind,
  even if a repeat and the handover meet.
- **Arriving in any order.** All 24 orders of a payment, two refund events and a lost dispute end the
  same. A card refunded before it was paid never plays. If a payment and a withdrawal meet, the
  withdrawal does not wait and wins, whichever of them is held up.
- **Paying.** Only the session that was saved for an order can pay or fail it, and only with the order's
  own price, if Stripe can charge it. A late failure does not undo a payment. A payment intent, a charge and a session each count for one order, and an order for one of
  each, also when two claims meet. A repeat with other facts is no repeat. An order that was canceled or is
  being deleted is not paid and does not play, not even if that happens in the middle of its payment.
- **Booking.** A refund that cannot belong to its payment, or that names two payments, is left out and a
  person is asked, again for a repeat. So it is if the refunds come to more than the payment, also when they
  came first. A payment and its refund never miss each other, and neither do two
  refunds, even if each names the payment by another id.
- **Crashing.** A payment, a refund and a dispute are stored as the intake does it, and the real
  processor works them off. At every step in turn the process dies, or that one statement fails. What
  Stripe saw no 2xx for is delivered again, and nothing is lost or done twice.

## What it does not check

- **What is in the books.** The ports have no way to read them, so the kit only sees that a refund counts
  towards the sum. Statuses, disputes, totals and `getCheckoutOrder` are tested in `tests/stripe` on the
  in-memory ports only. The Postgres adapter needs its own tests for them.
- **Two deliveries with one event id and different payments.** Stripe does not send them.
- **The exact millisecond a lease ends.** A database clock does not stand still for a test.
- **Order inside one batch.** `claim` has to pick the right events. The processor works on them side by side.
- **Timeouts, pool sizes and a separate pool for withdrawals.** See the table in the [README](README.md).
- **The ledger.** `withdraw_playback` counts as applied only once Log A, Witness B and the decision file
  have it. The kit asks the port, and does not look behind it.
- **How long rows are kept.** See [the sweep](sweep.md#keep-the-inbox-rows).
