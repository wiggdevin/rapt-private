import type { PlaneCQueryable } from "./client.js";
import { ACTOR_ROLES, auditLog } from "./schema/audit.js";
import { OPAQUE_ID } from "./schema/columns.js";

export interface AuditEntry {
  /** `id` is the id of a user, an agent or a system job, never an address or a name. */
  actor: { id: string; kind: "human" | "agent" | "system"; role?: (typeof ACTOR_ROLES)[number] } | null;
  /** Dotted verb: `order.refund`, `auth.sign_in`. */
  action: string;
  outcome: "allowed" | "denied" | "failed";
  target?: { type: string; id: string };
  reasonCode?: string;
  requestId?: string;
  /** Ids, codes and numbers under the keys `rapt_typed_refs_ok` lists. The database refuses any other key or shape. */
  details?: Record<string, string | number | boolean>;
}

/**
 * Writes one audit row. Pass the transaction handle so the record commits with the change it
 * describes; pass `database.db` for denials, which have no change to join.
 *
 * Throws before it sends anything if an id or the role has the wrong shape. The database refuses the same values.
 */
export async function writeAudit(db: PlaneCQueryable, entry: AuditEntry): Promise<void> {
  assertOpaque(entry.actor?.id, "actor id");
  assertOpaque(entry.target?.id, "target id");
  assertOpaque(entry.requestId, "request id");
  if (entry.actor?.role !== undefined && !ACTOR_ROLES.includes(entry.actor.role)) throw new Error("Invalid audit actor role");
  await db.insert(auditLog).values({
    actorId: entry.actor?.id ?? null,
    actorKind: entry.actor?.kind ?? "anonymous",
    actorRole: entry.actor?.role ?? null,
    action: entry.action,
    outcome: entry.outcome,
    targetType: entry.target?.type ?? null,
    targetId: entry.target?.id ?? null,
    reasonCode: entry.reasonCode ?? null,
    requestId: entry.requestId ?? null,
    details: entry.details ?? {},
  });
}

/** The value stays out of the message: it may be what must not be stored. */
function assertOpaque(value: string | undefined, name: string): void {
  if (value !== undefined && !(typeof value === "string" && OPAQUE_ID.test(value))) throw new Error(`Invalid audit ${name}`);
}
