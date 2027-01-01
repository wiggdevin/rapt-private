# Orders

`drizzle/0005_orders.sql` adds four tables. `0015_storefront_orders.sql` lets an order wait for its customer.

| Table | Class | Holds |
|---|---|---|
| `customers` | `keep_rows` | A buyer: email and name, which are personal data, and the Stripe customer |
| `orders` | `keep_rows` | What was sold to whom, the amounts and the status |
| `order_items` | `deletable` | The lines: SKU, edition, quantity and unit price |
| `order_recipients` | `deletable` | Where the card goes, and the gift message. All of it is personal data |

## Making an order

1. `createActiveOrder(id)` of the deletion store. An order without a row in `order_fences`, or with one that is not
   ACTIVE, is refused with `order_not_active`. A fence without an order does no harm.
2. Insert the order. It starts as `pending_payment`, without amounts for the subtotal and the total.
3. Insert the lines, then set `discount_cents`. The discount may never be more than the rest adds up to.
4. Set `stripe_checkout_session_id` once the checkout page is there. From then on nothing that has a price changes.

An order id has 1 to 64 letters, digits, `-` and `_`, and starts with a letter or a digit: what the fence, the audit
log and Stripe all take. `newId("ord")` gives one.

### An order of the shop

`PostgresStorefrontOrders` makes it from a cart, before anybody knows who buys. Stripe's page asks for the email and the
address, and the order gets both together with its payment.

1. `place(key, cart)` derives the order id from the `Idempotency-Key`. So the primary key allows one order for each key,
   also for two requests at the same moment. Only a hash of the key is stored, because the key opens the page again.
2. It reads the price of each SKU, and refuses the whole cart with `product_unavailable` if one is unknown, inactive, not
   in USD, without a price or out of stock. This reserves no stock.
3. It inserts fence, order and lines in one transaction, and `CheckoutService.start` opens the page. Shipping and tax are 0.
4. `mark_paid` stores the payment, finds or adds the customer by email, and adds the recipient, in one transaction. A
   customer we have keeps their name, because anybody can type an address. Nobody has proved that the address is theirs,
   so two people who type the same one are one customer, and erasing it takes the address off the open orders of both.
5. If Stripe has no email or address that we can use, or the database refuses them, the order is `paid` all the same and
   the event goes to a person: `buyer_email_unusable` or `shipping_address_unusable`. The same happens with an address
   that was erased, before or after the order was made: it does not come back. Without a customer the order cannot
   get a recipient or go further than `paid`.

`cancelAbandoned()` cancels shop orders that nobody has paid for 15 days after they were made. The worker calls it every
hour. A payment that still arrives goes to a person as `order_closed`.

## Amounts

- `subtotal_cents` is the sum of the lines, and `total_cents` is subtotal − discount + shipping + tax. The database works
  both out at every write of the order or of a line. The application cannot update them, and an insert that brings
  one is refused with `orders_totals_derived`.
- Amounts that are negative or do not fit an integer are refused with `orders_money_check`.
- An order has one currency for good. A line has no currency column, because its price is in that of its order. A SKU
  that is sold in another currency is refused with `order_items_currency`, and a SKU that is not there before the line,
  also when the same statement adds it, with `order_items_sku_first`. This is looked at only when the line is added. A
  change of the SKU's currency later, or at the same moment, goes unnoticed: a lock on the SKU against it would let two
  checkouts that go on to reserve the same SKU block each other.
- The database does not compare the unit price with the price of the SKU, and does not ask whether the SKU is active.

## What changes when

| What | While |
|---|---|
| Lines | `pending_payment`, no checkout page yet, ACTIVE. Otherwise `order_items_frozen` or `order_not_active` |
| Discount, shipping, tax, fulfilment mode, checkout session | The same. Otherwise `orders_frozen` or `order_not_active` |
| The recipient | `pending_payment`, `paid`, `generating`, `qa_flagged` and `printing`, and ACTIVE with a live customer. Otherwise `order_recipients_closed`, `order_not_active` or `customer_erased` |
| Removing the recipient | `delivered`, `payment_failed`, `canceled` and `refunded`, during deletion or after customer erasure. Otherwise `order_recipients_needed` |
| The customer | Once, from none to one, while ACTIVE and with a live customer. Otherwise `write_once`, `order_not_active` or `customer_erased` |
| Currency, id and `created_at` of an order; order, number and SKU of a line; order of a recipient | Never. Remove a line and add another one instead |

| Status | Leads to |
|---|---|
| `pending_payment` | `paid`, `payment_failed`, `canceled` |
| `paid` | `generating`, `qa_flagged`, `printing`, `shipped`, `canceled`, `refunded` |
| `generating` | `qa_flagged`, `printing`, `canceled`, `refunded` |
| `qa_flagged` | `generating`, `printing`, `canceled`, `refunded` |
| `printing` | `qa_flagged`, `shipped`, `canceled`, `refunded` |
| `shipped` | `delivered`, `canceled`, `refunded` |
| `delivered` | `canceled`, `refunded` |
| `canceled` | `refunded`, if it was paid |
| `payment_failed`, `refunded` | Nothing. A new attempt is a new order |

Every other step is refused with `orders_status_transition`. An order without a customer can only be `pending_payment`,
`payment_failed`, `paid`, `canceled` or `refunded` (`orders_customer_check`), and takes no recipient
(`order_recipients_customer`). An order becomes `paid` only when its payment is stored
(`orders_paid_needs_payment`). That needs a line (`orders_paid_needs_lines`) and a total above 0 (`orders_paid_check`), and
the database sets `paid_at`. An order that is not ACTIVE cannot become `paid`, `generating`, `qa_flagged` or `printing`. It
can still be stopped, shipped and delivered.

When the order becomes DELETED, a trigger on `order_fences` deletes its recipient in the same transaction. The order and
its lines stay, and so does the customer. [Customer erasure](crm-content.md) also removes recipients from every
order of that buyer, including active orders. Adding or changing a recipient takes a shared lock on the buyer
after the order and fence locks. Retry the transaction on `40001`.

## Two connections at once

A write to a line or to an amount locks the order and then its fence, and so does adding or changing a recipient. So
two writers of the same order take turns, and a payment or the start of a deletion comes either before a change or after
it, never in between. These writes need `READ COMMITTED`. Removing a recipient locks only its own row: an order that has
come far enough for that does not go back.

- **Paying:** insert the payment, see [payments](payments.md). It compares the amount with the total after it has locked
  the order. The lines cannot change by then, because the checkout page is open.
- **Several rows of one order in one transaction:** lock the order first, with
  `select from orders where id = $1 for no key update`. An update or delete of a line or of a recipient locks that row
  before the order. Without the first lock, two such transactions can deadlock.
- PostgreSQL ends one side of a deadlock with `40P01`. `PlaneCDatabase.withTransaction` repeats it.

## What leaves a trace

Every write of the application that changes something leaves an audit row in the same transaction, by `system` /
`database`. An update that changes nothing leaves none. The application has to record who it was.

| Action | Target | `details` |
|---|---|---|
| `customer.add`, `.change` | `customer` | Nothing |
| `order.add`, `.change` | `order` | `customer_id` if it has one, `status`, `from_status` if it changed, `kind` (the fulfilment mode), `amount_cents` (the total), `currency` |
| `order.add_line`, `.change_line`, `.remove_line` | `order_item` | `order_id`, `line_number`, `sku`, `edition_id`, `quantity`, `amount_cents` (the unit price), `personalized` |
| `order.add_recipient`, `.change_recipient`, `.remove_recipient` | `order` | Nothing |

A total that follows from a line leaves no row of its own. The recipient that goes when the order becomes DELETED leaves
`order.remove_recipient`.

No audit row holds an email, a name, an address or a message, and neither does a refusal by a rule or a constraint.
PostgreSQL can add the refused row to a check that fails, and leaves it out for `rapt_app` because of row security. It
does show that to the owner of the tables, so do not write these tables as the owner. A value of the wrong type, such as
an email where a time belongs, is repeated in PostgreSQL's own error. `PlaneCDatabase` takes it out, so log only the
errors that it throws, never those of the driver.

## Left to later slices

- **Shipping and tax** of a shop order, and a reservation of its stock.
- **Fulfilment.** It has to wait for orders that are `paid` and have a customer and a recipient. The database refuses only
  an empty or blank email, recipient name or first address line, and knows ASCII white space only. The full check is in
  `src/stripe/buyer.ts`. City and postal code may be empty, because not every country has them.
- **The Stripe adapter.** It stores the request that was sent to Stripe, and turns shipping, tax and discount into the
  lines of the checkout page, which add up to the total there. A `mark_paid` that comes late, for an order that is
  `payment_failed` or final in another way, must become a reason for a review, so that a person sees the money. It must
  not be tried again and again against `payments_order_waits`.
- **Print jobs.** While a vendor works on an order, its address must not change. Until then `printing` allows it.
- **Editions.** `edition_id` refers to the edition of the SKU, not to a table of editions.
