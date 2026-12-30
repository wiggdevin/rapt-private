import type { PlaneCQueryable } from "./client.js";
import { auditLog } from "./schema.js";

export interface AuditEntry {
  actor: { id: string; kind: "human" | "agent" | "system"; role?: string } | null;
  /** Dotted verb: `order.refund`, `auth.sign_in`. */
  action: string;
  outcome: "allowed" | "denied" | "failed";
  target?: { type: string; id: string };
  reasonCode?: string;
  requestId?: string;
  /** Ids and codes only. Values containing `@` are refused by the database. */
  details?: Record<string, string | number | boolean | null>;
}

/**
 * Writes one audit row. Pass the transaction handle so the record commits with the change it
 * describes; pass `database.db` for denials, which have no change to join.
 */
export async function writeAudit(db: PlaneCQueryable, entry: AuditEntry): Promise<void> {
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
