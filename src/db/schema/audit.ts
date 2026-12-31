import { sql } from "drizzle-orm";
import { bigint, check, index, jsonb, pgTable, text } from "drizzle-orm/pg-core";
import { oneOf, reasonCode, tstz } from "./columns.js";

const TARGET_TYPES = [
  "batch", "card", "contact", "content", "customer", "deletion_receipt", "dispute", "edition", "email", "invite",
  "media_copy", "mode_b_job", "order", "order_item", "passkey", "payment", "print_job", "publication_approval",
  "refund", "reinstatement", "reservation", "session", "sku", "upload_grant", "user",
] as const;

/**
 * Append-only. UPDATE, DELETE and TRUNCATE are refused by trigger for every role, and the
 * application role is not granted them. `occurred_at` is set by the database.
 * Holds ids and codes only: no names, emails, addresses or tokens. `target_type` is a closed list,
 * `target_id` has the shape of an id, and `details` takes only the keys and value types listed in
 * `rapt_typed_refs_ok` (trigger).
 */
export const auditLog = pgTable(
  "audit_log",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    occurredAt: tstz("occurred_at").notNull().defaultNow(),
    /** User or service id. Not a foreign key: the record must outlive the account. */
    actorId: text("actor_id"),
    actorKind: text("actor_kind").notNull(), // human | agent | system | anonymous
    actorRole: text("actor_role"),
    action: text("action").notNull(), // dotted verb, e.g. auth.sign_in
    outcome: text("outcome").notNull(), // allowed | denied | failed
    targetType: text("target_type"),
    targetId: text("target_id"),
    reasonCode: text("reason_code"),
    requestId: text("request_id"),
    details: jsonb("details").$type<Record<string, string | number | boolean | null>>().notNull().default({}),
  },
  (t) => [
    index("audit_log_occurred_idx").on(t.occurredAt),
    index("audit_log_actor_idx").on(t.actorId, t.occurredAt),
    index("audit_log_target_idx").on(t.targetType, t.targetId, t.occurredAt),
    index("audit_log_request_idx").on(t.requestId),
    check("audit_log_actor_kind_check", oneOf("actor_kind", ["human", "agent", "system", "anonymous"])),
    check("audit_log_actor_check", sql`(actor_kind = 'anonymous') = (actor_id is null)`),
    check("audit_log_action_check", sql`action ~ '^[a-z][a-z0-9_]*([.][a-z0-9_]+)+$'`),
    check("audit_log_outcome_check", oneOf("outcome", ["allowed", "denied", "failed"])),
    check("audit_log_target_type_check", sql`target_type is null or ${oneOf("target_type", TARGET_TYPES)}`),
    check("audit_log_target_id_check", sql`target_id is null or target_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'`),
    check("audit_log_reason_check", reasonCode("reason_code")),
    check(
      "audit_log_details_check",
      sql`jsonb_typeof(details) = 'object' and position('@' in details::text) = 0 and length(details::text) <= 4000`,
    ),
  ],
);
