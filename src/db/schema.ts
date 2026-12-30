import {
  boolean,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/**
 * Unified Plane C Postgres Schema (Orders + Customer CRM + Print Inventory + Entitlement & Withdrawal Ledger + Mode B Async Queue).
 * Single relational authority inside isolated Plane C — prevents CRM/Inventory/Order drift.
 */

export const customers = pgTable(
  "customers",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    name: text("name"),
    stripeCustomerId: text("stripe_customer_id"),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    lifetimeOrdersCount: integer("lifetime_orders_count").notNull().default(0),
    lifetimeSpendCents: integer("lifetime_spend_cents").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("customers_email_idx").on(t.email)],
);

export const printInventory = pgTable("print_inventory", {
  sku: text("sku").primaryKey(),
  editionId: text("edition_id").notNull(),
  vendor: text("vendor").notNull(), // prodigi | truesense | cardly | local_la
  stockMode: text("stock_mode").notNull().default("pod_unlimited"), // pod_unlimited | physical_stock
  onHandQty: integer("on_hand_qty").notNull().default(0),
  reservedQty: integer("reserved_qty").notNull().default(0),
  reorderThreshold: integer("reorder_threshold").notNull().default(50),
  unitCostCents: integer("unit_cost_cents").notNull(),
  retailPriceCents: integer("retail_price_cents").notNull(),
  active: boolean("active").notNull().default(true),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const editionPointers = pgTable("edition_pointers", {
  editionId: text("edition_id").primaryKey(),
  designId: text("design_id").notNull(),
  bundleSha256: text("bundle_sha256").notNull(),
  bundleUrl: text("bundle_url").notNull(),
  minShellVersion: text("min_shell_version").notNull(),
  genericPublic: boolean("generic_public").notNull().default(true),
  status: text("status").notNull().default("active"), // active | pending_durable | withdrawn
  publicationRev: integer("publication_rev").notNull().default(1),
  rightsRev: integer("rights_rev").notNull().default(1),
  releaseEpoch: integer("release_epoch").notNull().default(1),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const orders = pgTable(
  "orders",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id),
    editionId: text("edition_id")
      .notNull()
      .references(() => editionPointers.editionId),
    sku: text("sku")
      .notNull()
      .references(() => printInventory.sku),
    stripeCheckoutSessionId: text("stripe_checkout_session_id"),
    stripePaymentIntentId: text("stripe_payment_intent_id"),
    amountCents: integer("amount_cents").notNull(),
    currency: text("currency").notNull().default("USD"),
    fulfillmentMode: text("fulfillment_mode").notNull().default("ship_to_buyer_blank_envelope"),
    status: text("status").notNull().default("paid"), // paid | generating | qa_flagged | printing | shipped | delivered | refunded | deleting | deleted
    orderGeneration: integer("order_generation").notNull().default(1),
    deletionState: text("deletion_state").notNull().default("ACTIVE"), // ACTIVE | DELETING | DELETED
    vendorName: text("vendor_name"),
    vendorOrderId: text("vendor_order_id"),
    trackingNumber: text("tracking_number"),
    trackingUrl: text("tracking_url"),
    photoExpiresAt: timestamp("photo_expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("orders_stripe_session_idx").on(t.stripeCheckoutSessionId)],
);

export const cardEntitlements = pgTable(
  "card_entitlements",
  {
    copyId: text("copy_id").primaryKey(),
    orderId: text("order_id").references(() => orders.id),
    editionId: text("edition_id")
      .notNull()
      .references(() => editionPointers.editionId),
    batchId: text("batch_id").notNull(),
    keyId: text("key_id").notNull(),
    secretHmacHex: text("secret_hmac_hex").notNull(),
    status: text("status").notNull().default("active"), // active | pending_durable | withdrawn
    personalizedMediaPrefix: text("personalized_media_prefix"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("card_entitlements_hmac_idx").on(t.keyId, t.secretHmacHex)],
);

export const modeBJobs = pgTable("mode_b_jobs", {
  id: text("id").primaryKey(),
  orderId: text("order_id")
    .notNull()
    .references(() => orders.id),
  orderGeneration: integer("order_generation").notNull(),
  attempt: integer("attempt").notNull().default(1),
  stagingKey: text("staging_key").notNull(),
  status: text("status").notNull().default("queued"), // queued | running | qa_passed | qa_flagged | promoted | cancelled | rejected_stale
  qaScore: integer("qa_score"),
  qaReasons: jsonb("qa_reasons").$type<string[]>().notNull().default([]),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const deletionReceipts = pgTable("deletion_receipts", {
  receiptId: text("receipt_id").primaryKey(),
  orderId: text("order_id").notNull(),
  orderGeneration: integer("order_generation").notNull(),
  status: text("status").notNull(), // PROVISIONAL | FINAL
  internalPrefixEmptyVerifiedAt: timestamp("internal_prefix_empty_verified_at", { withTimezone: true }).notNull(),
  aiVendorStatus: text("ai_vendor_status").notNull(),
  downloadedCompositeStatus: text("downloaded_composite_status").notNull(),
  printVendorStatus: text("print_vendor_status").notNull(),
  issuedAt: timestamp("issued_at", { withTimezone: true }).notNull().defaultNow(),
  finalizedAt: timestamp("finalized_at", { withTimezone: true }),
});

export const consumedApprovals = pgTable("consumed_approvals", {
  approvalId: text("approval_id").primaryKey(),
  editionId: text("edition_id").notNull(),
  releaseEpoch: integer("release_epoch").notNull(),
  publicationRev: integer("publication_rev").notNull(),
  gitSha: text("git_sha").notNull(),
  deploymentId: text("deployment_id").notNull(),
  consumedAt: timestamp("consumed_at", { withTimezone: true }).notNull().defaultNow(),
});
