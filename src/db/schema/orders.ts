import { sql } from "drizzle-orm";
import { boolean, check, foreignKey, index, integer, pgTable, text, unique, uniqueIndex } from "drizzle-orm/pg-core";
import { createdAtColumn, currencyCode, filled, oneOf, opaqueId, stripeId, tstz, updatedAtColumn, usableTimes } from "./columns.js";
import { orderFences } from "./deletion.js";
import { printInventory } from "./inventory.js";

/** An erased buyer retains an opaque address placeholder for the unique key. */
export const customers = pgTable(
  "customers",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    name: text("name"),
    stripeCustomerId: text("stripe_customer_id"),
    erasedAt: tstz("erased_at"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    uniqueIndex("customers_email_idx").on(t.email),
    uniqueIndex("customers_stripe_customer_idx").on(t.stripeCustomerId),
    check("customers_id_check", opaqueId("id")),
    check("customers_email_lowercase_check", sql`email = lower(email)`),
    check("customers_email_filled_check", filled("email")),
    check("customers_stripe_customer_check", stripeId("stripe_customer_id")),
    check("customers_erased_check", sql`(${usableTimes("erased_at")}) and
      case when erased_at is null then email !~ '@erased[.]invalid$'
      else email = 'erased-' || encode(convert_to(id, 'UTF8'), 'hex') || '@erased.invalid'
        and name is null and stripe_customer_id is null end`),
    check("customers_times_check", usableTimes("created_at", "updated_at")),
  ],
);

/**
 * What was sold, in one currency. A trigger works out `subtotal_cents` from the lines and `total_cents` from the
 * amounts, and sets `paid_at`. Where the order stands in its deletion is in `order_fences`, which has to know the
 * order first. A new purchase is always a new order.
 */
export const orders = pgTable(
  "orders",
  {
    id: text("id")
      .primaryKey()
      .references(() => orderFences.orderId, { onDelete: "restrict" }),
    /** None until the payment. A shop order is made before Stripe has asked the buyer who they are. */
    customerId: text("customer_id")
      .references(() => customers.id, { onDelete: "restrict" }),
    status: text("status").notNull().default("pending_payment"),
    /** Written once. From then on the buyer can pay, so nothing that has a price changes any more. */
    stripeCheckoutSessionId: text("stripe_checkout_session_id"),
    currency: text("currency").notNull().default("USD"),
    subtotalCents: integer("subtotal_cents").notNull().default(0),
    discountCents: integer("discount_cents").notNull().default(0),
    shippingCents: integer("shipping_cents").notNull().default(0),
    taxCents: integer("tax_cents").notNull().default(0),
    totalCents: integer("total_cents").notNull().default(0),
    fulfillmentMode: text("fulfillment_mode").notNull().default("ship_to_buyer_blank_envelope"),
    paidAt: tstz("paid_at"),
    /** When the customer's photos must be deleted even if nobody asks. */
    photoExpiresAt: tstz("photo_expires_at"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    uniqueIndex("orders_stripe_session_idx").on(t.stripeCheckoutSessionId),
    index("orders_customer_idx").on(t.customerId, t.createdAt),
    index("orders_status_idx").on(t.status, t.createdAt),
    index("orders_created_idx").on(t.createdAt),
    index("orders_abandoned_idx").on(t.createdAt).where(sql`status = 'pending_payment' and customer_id is null`),
    index("orders_photo_expiry_idx").on(t.photoExpiresAt).where(sql`photo_expires_at is not null`),
    // What both `order_fences` and the audit log take.
    check("orders_id_check", sql`id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'`),
    check(
      "orders_status_check",
      oneOf("status", ["pending_payment", "payment_failed", "paid", "generating", "qa_flagged", "printing", "shipped", "delivered", "refunded", "canceled"]),
    ),
    // Only a canceled order may have been paid or not. A free order is never paid.
    check(
      "orders_paid_check",
      sql`(status = 'canceled' or (status in ('pending_payment', 'payment_failed')) = (paid_at is null)) and (paid_at is null or total_cents > 0)`,
    ),
    // Without a customer an order cannot be made or sent.
    check(
      "orders_customer_check",
      sql`customer_id is not null or status in ('pending_payment', 'payment_failed', 'paid', 'canceled', 'refunded')`,
    ),
    check("orders_stripe_session_check", stripeId("stripe_checkout_session_id")),
    check("orders_currency_check", currencyCode("currency")),
    check(
      "orders_money_check",
      sql`least(subtotal_cents, discount_cents, shipping_cents, tax_cents, total_cents) >= 0 and total_cents = subtotal_cents::bigint - discount_cents + shipping_cents + tax_cents`,
    ),
    check("orders_fulfillment_mode_check", oneOf("fulfillment_mode", ["ship_to_buyer_blank_envelope", "direct_gift_mail"])),
    check("orders_times_check", usableTimes("paid_at", "photo_expires_at", "created_at", "updated_at")),
  ],
);

/** One line of an order. Its price is in the order's currency: there is no other one to give. */
export const orderItems = pgTable(
  "order_items",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "restrict" }),
    lineNumber: integer("line_number").notNull(),
    sku: text("sku").notNull(),
    editionId: text("edition_id").notNull(),
    quantity: integer("quantity").notNull(),
    unitPriceCents: integer("unit_price_cents").notNull(),
    personalized: boolean("personalized").notNull().default(false),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    unique("order_items_id_order_key").on(t.id, t.orderId),
    unique("order_items_id_order_edition_key").on(t.id, t.orderId, t.editionId),
    uniqueIndex("order_items_line_idx").on(t.orderId, t.lineNumber),
    index("order_items_sku_idx").on(t.sku, t.editionId),
    foreignKey({
      name: "order_items_sku_edition_fk",
      columns: [t.sku, t.editionId],
      foreignColumns: [printInventory.sku, printInventory.editionId],
    }).onDelete("restrict"),
    check("order_items_id_check", opaqueId("id")),
    // A checkout page takes at most 100 lines.
    check("order_items_quantity_check", sql`line_number between 1 and 100 and quantity between 1 and 100`),
    check("order_items_price_check", sql`unit_price_cents >= 0`),
    check("order_items_times_check", usableTimes("created_at", "updated_at")),
  ],
);

/**
 * Where the card goes: all of an order's address and gift data, in one row. A trigger deletes it when the order
 * becomes DELETED, so it cannot outlive the order's media.
 */
export const orderRecipients = pgTable(
  "order_recipients",
  {
    orderId: text("order_id")
      .primaryKey()
      .references(() => orders.id, { onDelete: "restrict" }),
    recipientName: text("recipient_name").notNull(),
    addressLine1: text("address_line1").notNull(),
    addressLine2: text("address_line2"),
    city: text("city").notNull(),
    state: text("state"),
    postalCode: text("postal_code").notNull(),
    countryCode: text("country_code").notNull(),
    recipientEmail: text("recipient_email"),
    recipientPhone: text("recipient_phone"),
    giftFromName: text("gift_from_name"),
    giftMessage: text("gift_message"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  () => [
    check("order_recipients_country_check", sql`country_code ~ '^[A-Z]{2}$'`),
    // City and postal code may be empty: not every country has them.
    check("order_recipients_filled_check", filled("recipient_name", "address_line1")),
    check("order_recipients_message_length_check", sql`length(gift_message) <= 1000`),
    check("order_recipients_times_check", usableTimes("created_at", "updated_at")),
  ],
);
