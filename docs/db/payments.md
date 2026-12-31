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
- The inbox is not here yet. That it stores the event and the pending restriction together is up to the adapter.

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
  event. For two reports of the same second, compare with `refundSupersedes` or `disputeSupersedes` first.
- **An older report** counts for its ids only. One that was missing is added, and everything else stays as it was. If it
  adds none, nothing changes and the update counts 0 rows.
- **An id that a report leaves out** stays as it was. One that was missing can be added. Another one is refused with
  `write_once`, also in an older report: the same refund now names another payment, which is for a person to look at.
- **What the count says.** 0 rows: the report was older, does not contradict the stored ids and brought no new one. A plain
  `update` also counts 0 when there is no such row.
  1 row does not say that its status was taken, because an older report may have added an id. For that, compare with
  `refundSupersedes` or `disputeSupersedes`, or read the row again.
- **Set aside** are the rows whose payment is not there, or that contradict it. Look for the payment by
  `stripe_payment_intent_id = … or stripe_charge_id = …`. The row is in its books only if neither id differs from that of
  the payment, where a null does not differ, and if `refundFits` agrees.

## Two connections at once

A write to `payments`, `refunds`, `disputes` or `refund_totals` first locks the payment, until the end of the transaction.
So of two writers for the same payment the second one waits, whichever id each of them names, and what it reads **in a
later statement** includes the first. While no stored payment has an id, the id itself is locked. So a refund waits for
its payment that is being written, and the payment for its refund. These writes need `READ COMMITTED`.

- **Read after the lock.** To decide before writing, call `rapt_payments_lock(intent, charge)` as a statement of its own
  at the start of the transaction. It takes any number of ids and skips nulls. Name all of them in one call, also those
  that the stored row of the refund or dispute has.
- **A sum that can be trusted** takes three statements: the lock, the payment row by `stripe_payment_intent_id = … or
  stripe_charge_id = …`, and the rows with the payment intent **or** the charge of that payment row. One id is enough for
  the lock once the payment is stored. It is never enough for the sum: a refund that names only the other id would be
  missing. If there is no payment row, there is no sum yet. Whoever stores the payment locks both ids and adds up then.
- **The order of locks** is ids, payment, order, fence. A transaction that locks an order first and then writes here can
  deadlock. So can two reports of the same refund or dispute:
  - One by a plain `update`, which locks the row before the payment, and one by an insert.
  - Two by `on conflict do update` that name different ids of it, when no stored payment has both. Each locks the ids that
    it names, then the row, and then the ids that only the row has. Neither has to add an id for that.

  Calling `rapt_payments_lock` first, with every id of the report and of the stored row, avoids all of these.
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

- **The inbox and the adapter.** The inbox table, `ensurePending` and `moveToAccounting`, the ids of applied commands with
  their reviews, and the request that was sent to Stripe (`saveCheckoutRequest`).
- **A second payment for an order** and one for an order that has ended are not stored here. The review has to name them.
- **A refund that we ask for ourselves.** There is no table for the request yet, only its restriction.
- **Turning a card back on,** with a record that names the restrictions it lifts, and the ledger entry of a withdrawal.
- **Print jobs,** which have to ask `rapt_orders_may_play_or_print` when they are claimed and before the handoff.
