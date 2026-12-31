import { sql } from "drizzle-orm";
import { boolean, check, foreignKey, index, integer, pgTable, text, unique, uniqueIndex } from "drizzle-orm/pg-core";
import { createdAtColumn, currencyCode, oneOf, pathSafeId, tstz, updatedAtColumn } from "./columns.js";
import { printInventory } from "./inventory.js";

/** A buyer. `email` and `name` are the only personal data; both are null once `erased_at` is set. */
export const customers = pgTable(
  "customers",
  {
    id: text("id").primaryKey(),
    email: text("email"),
    name: text("name"),
    stripeCustomerId: text("stripe_customer_id"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
    erasedAt: tstz("erased_at"),
  },
  (t) => [
    uniqueIndex("customers_email_idx").on(t.email),
    uniqueIndex("customers_stripe_customer_idx").on(t.stripeCustomerId),
    check("customers_email_lowercase_check", sql`email = lower(email)`),
    check(
      "customers_erasure_check",
      sql`(erased_at is null and email is not null) or (erased_at is not null and email is null and name is null)`,
    ),
  ],
);

/**
 * An order. `status` is the commercial state and moves along a fixed table (trigger): `refunded`,
 * `canceled` and `payment_failed` never lead back to printing. `deletion_state` is the separate, terminal media
 * deletion fence (ACTIVE -> DELETING -> DELETED, enforced by trigger). A repurchase is always a
 * new order id.
 */
export const orders = pgTable(
  "orders",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id),
    status: text("status").notNull().default("pending_payment"),
    stripeCheckoutSessionId: text("stripe_checkout_session_id"),
    currency: text("currency").notNull().default("USD"),
    subtotalCents: integer("subtotal_cents").notNull(),
    discountCents: integer("discount_cents").notNull().default(0),
    shippingCents: integer("shipping_cents").notNull().default(0),
    taxCents: integer("tax_cents").notNull().default(0),
    totalCents: integer("total_cents").notNull(),
    fulfillmentMode: text("fulfillment_mode").notNull().default("ship_to_buyer_blank_envelope"),
    paidAt: tstz("paid_at"),
    /** When customer photos must be deleted even if nobody asks. */
    photoExpiresAt: tstz("photo_expires_at"),
    // --- deletion fence (DurableDeletionStore) ---
    deletionState: text("deletion_state").notNull().default("ACTIVE"), // ACTIVE | DELETING | DELETED
    orderGeneration: integer("order_generation").notNull().default(1),
    inFlightPromotions: integer("in_flight_promotions").notNull().default(0),
    durableDeleteRecordedAt: tstz("durable_delete_recorded_at"),
    deletionStartedAt: tstz("deletion_started_at"),
    deletionHorizonExpiresAt: tstz("deletion_horizon_expires_at"),
    deletedAt: tstz("deleted_at"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    uniqueIndex("orders_stripe_session_idx").on(t.stripeCheckoutSessionId),
    index("orders_customer_idx").on(t.customerId, t.createdAt),
    index("orders_status_idx").on(t.status, t.createdAt),
    index("orders_created_idx").on(t.createdAt),
    index("orders_deleting_idx").on(t.deletionHorizonExpiresAt).where(sql`deletion_state = 'DELETING'`),
    index("orders_photo_expiry_idx")
      .on(t.photoExpiresAt)
      .where(sql`deletion_state = 'ACTIVE' and photo_expires_at is not null`),
    check("orders_id_check", pathSafeId("id")),
    check(
      "orders_status_check",
      oneOf("status", [
        "pending_payment",
        "payment_failed",
        "paid",
        "generating",
        "qa_flagged",
        "printing",
        "shipped",
        "delivered",
        "refunded",
        "canceled",
      ]),
    ),
    check("orders_paid_check", sql`status in ('pending_payment', 'payment_failed', 'canceled') or paid_at is not null`),
    check("orders_currency_check", currencyCode("currency")),
    check(
      "orders_money_check",
      sql`subtotal_cents >= 0 and discount_cents >= 0 and shipping_cents >= 0 and tax_cents >= 0 and total_cents >= 0 and total_cents = subtotal_cents - discount_cents + shipping_cents + tax_cents`,
    ),
    check(
      "orders_fulfillment_mode_check",
      oneOf("fulfillment_mode", ["ship_to_buyer_blank_envelope", "direct_gift_mail"]),
    ),
    check("orders_generation_check", sql`order_generation >= 1 and in_flight_promotions >= 0`),
    check(
      "orders_deletion_shape_check",
      sql`case deletion_state
        when 'ACTIVE' then deletion_started_at is null and deletion_horizon_expires_at is null and durable_delete_recorded_at is null and deleted_at is null
        when 'DELETING' then deletion_started_at is not null and deletion_horizon_expires_at is not null and deleted_at is null
        when 'DELETED' then deletion_started_at is not null and deletion_horizon_expires_at is not null and durable_delete_recorded_at is not null and deleted_at is not null and in_flight_promotions = 0
        else false
      end`,
    ),
  ],
);

export const orderItems = pgTable(
  "order_items",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id),
    lineNumber: integer("line_number").notNull(),
    sku: text("sku").notNull(),
    editionId: text("edition_id").notNull(),
    quantity: integer("quantity").notNull(),
    unitPriceCents: integer("unit_price_cents").notNull(),
    personalized: boolean("personalized").notNull().default(false),
    createdAt: createdAtColumn(),
  },
  (t) => [
    uniqueIndex("order_items_line_idx").on(t.orderId, t.lineNumber),
    unique("order_items_id_order_key").on(t.id, t.orderId),
    index("order_items_sku_idx").on(t.sku),
    foreignKey({
      name: "order_items_sku_edition_fk",
      columns: [t.sku, t.editionId],
      foreignColumns: [printInventory.sku, printInventory.editionId],
    }),
    check("order_items_quantity_check", sql`line_number >= 1 and quantity between 1 and 100`),
    check("order_items_price_check", sql`unit_price_cents >= 0`),
  ],
);

/**
 * Where the card goes: all of an order's address and gift personal data, in one row. Deleted by
 * trigger the moment the order becomes DELETED, so it cannot outlive the order's media.
 */
export const orderRecipients = pgTable(
  "order_recipients",
  {
    orderId: text("order_id")
      .primaryKey()
      .references(() => orders.id),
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
    check("order_recipients_message_length_check", sql`gift_message is null or length(gift_message) <= 1000`),
  ],
);
