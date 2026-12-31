import { sql } from "drizzle-orm";
import { check, index, pgTable, primaryKey, text, uniqueIndex } from "drizzle-orm/pg-core";
import { authUsers } from "./auth.js";
import { createdAtColumn, oneOf, tstz, updatedAtColumn } from "./columns.js";
import { customers, orders } from "./orders.js";

/**
 * People and companies we talk to. A contact linked to a customer reads its email from
 * `customers` and may not keep a second copy. Deleting a contact removes its notes, tags and
 * interactions. Erasing a customer clears the contact's name, company, notes, tags and summaries
 * (trigger) and sets `erased_at`. Nothing new can then be written about those contacts. A new contact with
 * the same address is not recognised, because the address is no longer stored.
 */
export const crmContacts = pgTable(
  "crm_contacts",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id").references(() => customers.id),
    kind: text("kind").notNull(), // customer | retailer | press | partner | other
    displayName: text("display_name").notNull(),
    email: text("email"),
    company: text("company"),
    ownerId: text("owner_id").references(() => authUsers.id),
    erasedAt: tstz("erased_at"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    uniqueIndex("crm_contacts_customer_idx").on(t.customerId),
    uniqueIndex("crm_contacts_email_idx").on(t.email),
    index("crm_contacts_owner_idx").on(t.ownerId),
    index("crm_contacts_kind_idx").on(t.kind, t.updatedAt),
    index("crm_contacts_recent_idx").on(t.updatedAt, t.id), // read backwards for the newest first
    check("crm_contacts_kind_check", oneOf("kind", ["customer", "retailer", "press", "partner", "other"])),
    check(
      "crm_contacts_email_check",
      sql`email is null or (customer_id is null and email = lower(email))`,
    ),
    check("crm_contacts_erased_check", sql`erased_at is null or (display_name = 'Erased contact' and company is null and email is null)`),
  ],
);

const contactId = () =>
  text("contact_id")
    .notNull()
    .references(() => crmContacts.id, { onDelete: "cascade" });

export const crmNotes = pgTable(
  "crm_notes",
  {
    id: text("id").primaryKey(),
    contactId: contactId(),
    authorId: text("author_id")
      .notNull()
      .references(() => authUsers.id),
    body: text("body").notNull(),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    index("crm_notes_contact_idx").on(t.contactId, t.createdAt),
    index("crm_notes_author_idx").on(t.authorId),
    check("crm_notes_body_check", sql`length(body) between 1 and 10000`),
  ],
);

export const crmTags = pgTable(
  "crm_tags",
  { id: text("id").primaryKey(), name: text("name").notNull(), createdAt: createdAtColumn() },
  (t) => [
    uniqueIndex("crm_tags_name_idx").on(t.name),
    check("crm_tags_name_check", sql`name = lower(name) and length(name) between 1 and 60`),
  ],
);

export const crmContactTags = pgTable(
  "crm_contact_tags",
  {
    contactId: contactId(),
    tagId: text("tag_id")
      .notNull()
      .references(() => crmTags.id, { onDelete: "cascade" }),
    createdAt: createdAtColumn(),
  },
  (t) => [primaryKey({ columns: [t.contactId, t.tagId] }), index("crm_contact_tags_tag_idx").on(t.tagId)],
);

export const crmInteractions = pgTable(
  "crm_interactions",
  {
    id: text("id").primaryKey(),
    contactId: contactId(),
    orderId: text("order_id").references(() => orders.id),
    channel: text("channel").notNull(), // email | phone | meeting | social | support | other
    direction: text("direction").notNull(), // inbound | outbound | internal
    summary: text("summary").notNull(),
    actorId: text("actor_id").references(() => authUsers.id),
    occurredAt: tstz("occurred_at").notNull(),
    createdAt: createdAtColumn(),
  },
  (t) => [
    index("crm_interactions_contact_idx").on(t.contactId, t.occurredAt),
    index("crm_interactions_order_idx").on(t.orderId),
    check(
      "crm_interactions_channel_check",
      oneOf("channel", ["email", "phone", "meeting", "social", "support", "other"]),
    ),
    check("crm_interactions_direction_check", oneOf("direction", ["inbound", "outbound", "internal"])),
    check("crm_interactions_summary_check", sql`length(summary) between 1 and 2000`),
  ],
);
