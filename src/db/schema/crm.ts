import { sql } from "drizzle-orm";
import { check, index, pgTable, primaryKey, text, uniqueIndex } from "drizzle-orm/pg-core";
import { authUsers } from "./auth.js";
import { createdAtColumn, filled, hex64, oneOf, opaqueId, tstz, updatedAtColumn, usableTimes } from "./columns.js";
import { customers, orders } from "./orders.js";

export const erasedEmailHashes = pgTable(
  "erased_email_hashes",
  {
    emailHmacHex: text("email_hmac_hex").primaryKey(),
    erasedAt: tstz("erased_at").notNull().defaultNow(),
  },
  () => [
    check("erased_email_hashes_hmac_check", hex64("email_hmac_hex")),
    check("erased_email_hashes_times_check", usableTimes("erased_at")),
  ],
);

const kinds = ["customer", "retailer", "press", "partner", "other"] as const;
export const crmContacts = pgTable(
  "crm_contacts",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id").references(() => customers.id),
    kind: text("kind", { enum: kinds }).notNull(),
    displayName: text("display_name"),
    email: text("email"),
    emailHmacHex: text("email_hmac_hex"),
    company: text("company"),
    ownerId: text("owner_id").references(() => authUsers.id),
    erasedAt: tstz("erased_at"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    uniqueIndex("crm_contacts_customer_idx").on(t.customerId),
    uniqueIndex("crm_contacts_email_idx").on(t.email),
    index("crm_contacts_hmac_idx").on(t.emailHmacHex),
    check("crm_contacts_id_check", opaqueId("id")),
    check("crm_contacts_kind_check", oneOf("kind", kinds)),
    check("crm_contacts_name_check", filled("display_name", "company")),
    check("crm_contacts_address_check", sql`(email is null) = (email_hmac_hex is null) and (email is null or customer_id is null)
      and length(email) <= 254 and email = lower(email) and email ~ '^[^@[:space:]]+@[^@[:space:]]+$'`),
    check("crm_contacts_hmac_check", hex64("email_hmac_hex")),
    check("crm_contacts_erased_check", sql`erased_at is null or num_nonnulls(display_name, company, email, email_hmac_hex) = 0`),
    check("crm_contacts_times_check", usableTimes("erased_at", "created_at", "updated_at")),
  ],
);

export const crmNotes = pgTable(
  "crm_notes",
  {
    id: text("id").primaryKey(),
    contactId: text("contact_id").notNull().references(() => crmContacts.id),
    authorId: text("author_id").references(() => authUsers.id),
    body: text("body").notNull(),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    index("crm_notes_contact_idx").on(t.contactId),
    check("crm_notes_id_check", opaqueId("id")),
    check("crm_notes_body_check", filled("body")),
    check("crm_notes_times_check", usableTimes("created_at", "updated_at")),
  ],
);

export const crmTags = pgTable(
  "crm_tags",
  { id: text("id").primaryKey(), name: text("name").notNull(), createdAt: createdAtColumn() },
  (t) => [
    uniqueIndex("crm_tags_name_idx").on(t.name),
    check("crm_tags_id_check", opaqueId("id")),
    check("crm_tags_name_check", sql`name = lower(name) and length(name) between 1 and 60 and ${filled("name")}`),
    check("crm_tags_times_check", usableTimes("created_at")),
  ],
);

export const crmContactTags = pgTable(
  "crm_contact_tags",
  {
    contactId: text("contact_id").notNull().references(() => crmContacts.id),
    tagId: text("tag_id").notNull().references(() => crmTags.id),
    createdAt: createdAtColumn(),
  },
  (t) => [
    primaryKey({ columns: [t.contactId, t.tagId] }),
    check("crm_contact_tags_times_check", usableTimes("created_at")),
  ],
);

const channels = ["email", "phone", "meeting", "social", "support", "other"] as const;
const directions = ["inbound", "outbound", "internal"] as const;
export const crmInteractions = pgTable(
  "crm_interactions",
  {
    id: text("id").primaryKey(),
    contactId: text("contact_id").notNull().references(() => crmContacts.id),
    orderId: text("order_id").references(() => orders.id),
    channel: text("channel", { enum: channels }).notNull(),
    direction: text("direction", { enum: directions }).notNull(),
    summary: text("summary").notNull(),
    actorId: text("actor_id").references(() => authUsers.id),
    occurredAt: tstz("occurred_at").notNull(),
    createdAt: createdAtColumn(),
  },
  (t) => [
    index("crm_interactions_contact_idx").on(t.contactId, t.occurredAt),
    index("crm_interactions_order_idx").on(t.orderId),
    check("crm_interactions_id_check", opaqueId("id")),
    check("crm_interactions_channel_check", oneOf("channel", channels)),
    check("crm_interactions_direction_check", oneOf("direction", directions)),
    check("crm_interactions_summary_check", sql`length(summary) between 1 and 2000 and ${filled("summary")}`),
    check("crm_interactions_times_check", usableTimes("occurred_at", "created_at")),
  ],
);
