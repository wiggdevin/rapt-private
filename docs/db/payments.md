# Payments, refunds, disputes and restrictions

`drizzle/0006_payments.sql` adds the payment tables. `drizzle/0008_stripe_commands.sql` adds command and checkout storage. What Stripe's events mean is in [the Stripe contract](../stripe/README.md).

| Table | Class | Holds |
|---|---|---|
| `payments` | `append_only` | The one payment of an order: session, payment intent, charge, amount and currency |
| `pending_restrictions` | `deletable` | What takes a card off from the moment an event is stored |
| `payment_restrictions` | `append_only` | The same for good |
| `refunds`, `disputes` | `keep_rows` | One row per refund or dispute of Stripe, with its latest status |
| `refund_totals` | `append_only` | How much of a charge has come back, one row per `charge.refunded` event. The highest counts |

## Order commands and checkout

`PostgresOrderCommands` in `src/db/stripe-orders.ts` runs each operation under `READ COMMITTED` with a six-second
statement limit. Use the [inbox pool limits](stripe-inbox.md#the-adapter) for these workers too.

| Table | Class | Holds |
|---|---|---|
| `stripe_commands` | `append_only` | The command id, kind, event id, first review and, for a payment, the full facts needed to check a repeat |
| `kept_stripe_commands` | `deletable` | Each early accounting command by event id, indexed by both payment ids, with its own identity sequence |
| `order_checkouts` | `keep_rows` | One request and one session per order. Either may arrive first. Each can be set only once |

A transaction locks its command id before checking for a repeat. Withdrawals use a separate advisory lock namespace.
The effect and its command row commit together. A duplicate repeats the original review. A rejection writes nothing,
so a corrected command can still succeed. A failed order is terminal under the [order rules](orders.md).
A later payment on it gets `order_closed`, so a person can check the money.

Checkout uses names made from the SKUs (`snow-globe` is shown as `Snow Globe`) and server prices in line order, with separate shipping and tax when present.
An order-wide discount or more than 100 lines calls for one inclusive line at the server total. The first request
survives concurrent retries. Saving the session sets `orders.stripe_checkout_session_id` in the same transaction.
The unique order index settles races for one session. A conflict rolls both writes back. Keep checkout URLs private
and never put recipient or gift data in a request.

## A payment

Inserting the payment makes the order `paid`, in the same statement. There is no other way: a direct update to `paid` is
refused with `orders_paid_needs_payment`. So the two are always stored together.

| Refused with | When |
|---|---|
| `payments_order_waits` | The order is not there or not `pending_payment`: it is paid, `payment_failed` or canceled |
| `payments_match_order` | The session, the amount or the currency is not that of the order, or no session was saved |
| `payments_intent_idx`, `payments_charge_idx` | The payment intent or the charge belongs to another order |
| `order_not_active`, `orders_paid_needs_lines`, `orders_paid_check` | As for every order that becomes `paid`, see [orders](orders.md) |

Under `payments_order_waits`, look at the stored payment first: the same one is a repeat. Everything else here has to become
a review, not another try, because a person has to see the money. A payment never changes and is
never deleted. An order that became `paid` before this migration has no payment row, so it may not play or print.

## Restrictions

- Each table is unique on the event id and on nothing else. Write with `on conflict (event_id) do nothing`, always with
  the column. A second event of the same refund gets a row of its own.
- A restriction names a payment intent, a charge or both. There is no foreign key, because it can come before the
  payment. Nor does it take a lock that a payment, a refund or an order takes.
- `hold` is `refund`, `inquiry` or `dispute`. A permanent restriction that we ask for ourselves has no event id.
- A pending restriction can be deleted only when the permanent one of its event, with the same two ids, is there.
  Otherwise `pending_restrictions_handover`.
- [The inbox](stripe-inbox.md) stores an event and its pending restriction together.

## May this order play or print?

`select rapt_orders_may_play_or_print($1)` says yes when the order has its payment, is neither `canceled` nor `refunded`,
is ACTIVE, and no restriction of either table names its payment intent or its charge. It is no for an unknown order. It
reads everything in one statement, takes no lock and stores nothing. Ask again each time, and right before a step that
cannot be undone. The answer can be out of date a moment later. Ask under `READ COMMITTED`: a `REPEATABLE READ`
transaction gets the answer from when it began, and nothing refuses that.

## Refunds and disputes

The tables accept reports even without a payment. The command adapter checks each report before writing it. A status and a reason are always there, because `planEvent` makes no
command without them. Nothing here changes the order, and no refund or dispute
writes or removes a restriction.

- **A newer report** updates the row. `occurred_at` is when Stripe created the
  event. For two reports of the same second, compare with `refundSupersedes` or `disputeSupersedes` first, in the steps
  below.
- **An older report** counts for its ids only. One that was missing is added, and everything else stays as it was. If it
  adds none, nothing changes and the update counts 0 rows.
- **An id that a report leaves out** stays as it was. One that was missing can be added. Another one is refused with
  `write_once`, also in an older report: the same refund now names another payment, which is for a person to look at.
- **What the count says.** 0 rows: the report was older, does not contradict the stored ids and brought no new one. A plain
  `update` also counts 0 when there is no such row.
  1 row does not say that its status was taken, because an older report may have added an id. For that, compare with
  `refundSupersedes` or `disputeSupersedes`, or read the row again.
- **Set aside** are the rows whose payment is not there, or that contradict it. The tables take such rows, but an
  application that follows the rule below writes none. Look for the payment by
  `stripe_payment_intent_id = … or stripe_charge_id = …`. The row is in its books only if neither id differs from that of
  the payment, where a null does not differ, and if `refundFits` agrees.
- **A row holds only the latest report.** The ones before it are gone, and an older one cannot take its place again. So
  once a report of 901 has replaced one of 600, a payment of 900 finds nothing that fits, although 600 did. The database
  does not check that. The rule for the application:
  - **While the payment is not there,** keep each report by its event id and write no row here. Whoever stores the payment
    then takes the kept reports one by one, in the order in which they were stored, checks each, and lets the latest of
    those that fit win, as `memory.ts` does. Of two with the same time and status but different amounts, the first one
    accepted counts. Replay follows `kept_stripe_commands.id` ascending. A contradictory reference stays for the other
    payment to find. The remaining commands leave the queue, including refunds that did not fit. The payment reports a
    reference conflict first, then an invalid refund, then an excess computed from the final successful refunds.
  - **Once it is there,** check the ids (`contradicts`) and `refundFits` before writing the row, also for an older report.
    One that fails goes to a review and not into the row.
  - `refund_totals` has a row per event, so nothing is replaced there.

## Two connections at once

A write to `payments`, `refunds`, `disputes` or `refund_totals` locks the payment, until the end of the transaction.
So of two writers for the same payment the second one waits, whichever id each of them names, and what it reads **in a
later statement** includes the first. While no stored payment has an id, the id itself is locked. So a refund waits for
its payment that is being written, and the payment for its refund. These writes need `READ COMMITTED`.

The lock of the payment is not enough for two reports of one refund: while no payment is stored, one can name the payment
intent and the other one the charge. So a write to `refunds` or `disputes` locks the id of the refund or dispute first.
This holds for every write to the two tables, also for one that comes before the payment against the rule above.

- **Read after the lock.** To decide before writing, call `rapt_payments_lock(…)` as a statement of its own at the start of
  the transaction. It takes any number of ids and skips nulls.
- **A refund or dispute** takes these steps, each in a statement of its own:
  1. `rapt_payments_lock(refund id)`, or the dispute id, alone.
  2. Read the stored row. Nobody else changes it until the end of the transaction.
  3. `rapt_payments_lock(…)` in one call with the payment intent and the charge of the report and of the stored row.
  4. Read the payment. If there is none, keep the report and stop here. Otherwise check the report against it, as above.
  5. Compare with the stored row by `refundSupersedes` or `disputeSupersedes`. The winner writes everything. The loser
     writes only the two ids, also one from the same second: it may bring the id that is missing.
- **A sum that can be trusted** takes three statements: the lock, the payment row by `stripe_payment_intent_id = … or
  stripe_charge_id = …`, and the rows with the payment intent **or** the charge of that payment row. One id is enough for
  the lock once the payment is stored. It is never enough for the sum: a refund that names only the other id would be
  missing. If there is no payment row, there is no sum yet. Whoever stores the payment locks both ids, takes the
  kept reports and adds up then.
- **The order of locks** is refund or dispute, payment ids, payment, order, fence. Whoever takes them in another order can
  deadlock:
  - A transaction that locks an order first and then writes here.
  - A plain `update` of a refund or dispute without the steps above. It locks the row before everything else.
  - An `on conflict do update` without them, when the row has an id that the report leaves out and no stored payment has
    both. It locks that id only after the row, so two refunds of one payment can wait for each other.
  - One that locks a payment first and then writes refunds or disputes, such as the one that stores the payment and takes
    the kept reports. It locks the ids of those reports first, all in one call.

  After locking the payment ids, `mark_paid` reads the queue again. If another report id appeared, it rolls back and
  starts over with the complete set. A concurrent writer that arrives after the locks waits and then sees the payment.

  `rapt_payments_lock` takes sorted advisory locks on unknown ids and then on matching payments. It also locks the
  matching rows in `order_id` order with `FOR NO KEY UPDATE`. The function runs as its owner with a fixed search
  path. The application can call it without gaining any right to update payments. It never holds an individual id
  of an already known payment while waiting on that payment, so the current writer can still use both ids.
- A restriction and a payment can commit at the same moment without seeing each other. Both are then stored, and the next
  question gets a no.

## What leaves a trace

Every change to the six payment tables leaves an audit row in the same transaction, by `system` / `database`. An update that
changes nothing leaves none.

| Action | Target |
|---|---|
| `payment.add` | The payment intent |
| `payment.add_pending_restriction`, `.remove_pending_restriction`, `.add_restriction`, `.add_refund_total` | The payment intent, otherwise the charge |
| `refund.add`, `.change` | The refund |
| `dispute.add`, `.change` | The dispute |

`details` holds what there is of `order_id`, `event_id`, `payment_id`, `kind` (the `hold`), `status`, `from_status`, `reason`,
`amount_cents` and `currency`. A value that the audit log does not take, such as an id of more than 128 characters, is
left out, so that the log never stops a restriction or a refund. `payment_id` is the payment intent, otherwise the charge.
So a report that only adds the charge leaves a `.change` that does not show it. The row does.

## Other operations

Rejected payment events go to inbox review. Merchant-initiated refunds still need a request record.
Reinstatement and the external withdrawal ledger are separate from these database commands.
Print workers must check eligibility again immediately before handoff.

## After a refund

People make refunds at Stripe. The webhook turns the cards off at once. The worker's `orders-refunded` does the rest, every minute
(`PostgresRefundStore`):

- **The mail.** `refund_issued`, once for each refund that succeeded, also for a part of the price. It waits 15 minutes, because a
  refund that was clicked by mistake can still be taken back. Orders that are being deleted and erased buyers get none. If the
  refund no longer stands when the mail is sent, the mail ends as `refund_gone`. A mail that is refused counts as `notTold` and is tried
  again with the next run. It stops neither the other mails nor the status. A blocked address
  is looked at once an hour.
- **The status.** `refunded`, once the refunds that succeeded add up to exactly the payment, no refund of it was reported for a day
  and no report waits in the inbox, in either lane. The day counts from when the report was stored, so a backlog after an outage cannot hide a
  newer one. The last look is under `rapt_payments_lock`, like the books. `refunded` is final.

Only refunds that fit the payment count: neither id names another payment, the currency is the same and it is no more than was paid.
`refund_totals` does not count here, because it says that a refund was issued, not that it succeeded. A lost dispute ends no order: that
is for a person. A refund that fails after the day goes to a person too, as `refund.failed` does, and the order stays `refunded`.
