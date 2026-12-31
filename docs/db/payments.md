# Payments, refunds, disputes and restrictions

`drizzle/0006_payments.sql` adds six tables. What Stripe's events mean is in [the Stripe contract](../stripe/README.md).

| Table | Class | Holds |
|---|---|---|
| `payments` | `append_only` | The one payment of an order: session, payment intent, charge, amount and currency |
| `pending_restrictions` | `deletable` | What takes a card off from the moment an event is stored |
| `payment_restrictions` | `append_only` | The same for good |
| `refunds`, `disputes` | `keep_rows` | One row per refund or dispute of Stripe, with its latest status |
| `refund_totals` | `append_only` | How much of a charge has come back, one row per `charge.refunded` event. The highest counts |

They hold Stripe's ids, amounts and words, and no personal data.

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

No rule compares them with a payment: a sum above what was paid, another currency, a status that goes back, an unknown
status and a payment that is not there are all stored. A status and a reason are always there, because `planEvent` makes no
command without them. Nothing here changes the order, and no refund or dispute
writes or removes a restriction.

- **A newer report** updates the row, `on conflict (stripe_refund_id) do update`. `occurred_at` is when Stripe created the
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
    stored counts. The place where they are kept comes with [the order commands](#left-to-later-slices).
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

  `PlaneCDatabase.withTransaction` repeats a deadlock.
- A restriction and a payment can commit at the same moment without seeing each other. Both are then stored, and the next
  question gets a no.

## What leaves a trace

Every write of the application leaves an audit row in the same transaction, by `system` / `database`. An update that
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

## Left to later slices

- **The order commands.** The ids of applied commands with their reviews, and the request that was sent to Stripe
  (`saveCheckoutRequest`). Also every refund and dispute report that came before its payment, by event id and in the order
  in which it was stored, until `mark_paid` has checked it.
- **A second payment for an order** and one for an order that has ended are not stored here. The review has to name them.
- **A refund that we ask for ourselves.** There is no table for the request yet, only its restriction.
- **Turning a card back on,** with a record that names the restrictions it lifts, and the ledger entry of a withdrawal.
- **Print jobs,** which have to ask `rapt_orders_may_play_or_print` when they are claimed and before the handoff.
