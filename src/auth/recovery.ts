import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { writeAudit } from "../db/audit.js";
import type { PlaneCDatabase } from "../db/client.js";
import { authPasskeys, authSessions, authUsers } from "../db/schema.js";
import { cancelInvitesFrom, inviteTokenDigest, lockPeople, storeInvite, withdrawUnspentApprovals } from "./enrollment.js";

/*
 * For an owner who has lost every passkey. There is no HTTP route: it is run over a direct connection
 * as the database owner, and refuses the application role. The person keeps the token; only its
 * digest is handed over, so no secret passes through logs or workflow inputs.
 */

export interface OwnerRecovery {
  userId: string;
  /** When the invite for the new passkey stops working. */
  expiresAt: Date;
  removedPasskeys: number;
  endedSessions: number;
  withdrawnApprovals: number;
}

/** Run by the person being recovered, on their own machine. They pass on only `tokenSha256`. */
export function createOwnerRecoveryInvite(): { token: string; tokenSha256: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenSha256: inviteTokenDigest(token) };
}

export async function recoverOwner(
  database: PlaneCDatabase,
  request: ({ ownerEmail: string } | { ownerId: string }) & {
    inviteTokenSha256: string;
    /** A reason code for the audit log, such as `lost_device:INC-12`. */
    reason: string;
  },
): Promise<OwnerRecovery> {
  const { inviteTokenSha256, reason } = request;
  // Neither message repeats the value: it may be the token itself.
  if (!/^[0-9a-f]{64}$/.test(inviteTokenSha256)) {
    throw new Error("inviteTokenSha256 must be the SHA-256 of the invite token, as 64 hex characters. Never pass the token");
  }
  if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(reason)) {
    throw new Error("reason must be a code of letters, digits and _ . : - such as lost_device:INC-12");
  }

  return database.withTransaction(async (tx) => {
    // The application role has the grants to do all of this, so this check is what keeps it out.
    // Row security has a policy only for that role; the table owner is not subject to it.
    const role = await tx.execute<{ owns: boolean }>(
      sql`select pg_has_role(current_user, relowner, 'usage') as owns from pg_class where oid = 'public.auth_users'::regclass`,
    );
    if (!role.rows[0]?.owns) throw new Error("Owner recovery runs only as the database owner, never as the application role");
    await lockPeople(tx);

    const [owner] = await tx
      .select({ id: authUsers.id, role: authUsers.role, disabledAt: authUsers.disabledAt })
      .from(authUsers)
      .where("ownerId" in request ? eq(authUsers.id, request.ownerId) : eq(authUsers.email, request.ownerEmail.trim().toLowerCase()))
      .for("no key update");
    if (!owner || owner.role !== "owner" || owner.disabledAt !== null) throw new Error("Only an enabled owner can be recovered");

    const sessions = await tx.delete(authSessions).where(eq(authSessions.userId, owner.id)).returning({ id: authSessions.id });
    const passkeys = await tx.delete(authPasskeys).where(eq(authPasskeys.userId, owner.id)).returning({ id: authPasskeys.id });
    await cancelInvitesFrom(tx, owner.id);
    const withdrawnApprovals = await withdrawUnspentApprovals(tx, owner.id, owner.id);
    // Also spends every other open invite for this person.
    const expiresAt = await storeInvite(tx, owner.id, inviteTokenSha256, null);
    const counts = { removedPasskeys: passkeys.length, endedSessions: sessions.length, withdrawnApprovals };
    await writeAudit(tx, {
      actor: { id: "recovery", kind: "system" },
      action: "auth.recover_owner",
      outcome: "allowed",
      target: { type: "user", id: owner.id },
      reasonCode: reason,
      details: { removed_passkeys: counts.removedPasskeys, ended_sessions: counts.endedSessions, withdrawn_approvals: withdrawnApprovals },
    });
    return { userId: owner.id, expiresAt, ...counts };
  });
}
