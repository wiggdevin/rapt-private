import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { writeAudit } from "../db/audit.js";
import type { PlaneCDatabase, PlaneCQueryable, PlaneCTransaction } from "../db/client.js";
import { newId } from "../db/ids.js";
import { authEnrollmentInvites, authPasskeys, authSessions, authUsers, consumedApprovals, publicationApprovals } from "../db/schema.js";
import { AccessDeniedError, type ConsoleRole, type HumanPrincipal } from "./principal.js";

const INVITE_MINUTES = 30;

export interface EnrollmentInvite {
  userId: string;
  /** Shown once. Only its SHA-256 is stored. */
  token: string;
  expiresAt: Date;
}

export const inviteTokenDigest = (token: string): string => createHash("sha256").update(token).digest("hex");

async function issueInvite(tx: PlaneCTransaction, userId: string, createdBy: string | null): Promise<EnrollmentInvite> {
  const token = randomBytes(32).toString("base64url");
  // Only the newest invite for a person works.
  await tx
    .update(authEnrollmentInvites)
    .set({ consumedAt: sql`now()` })
    .where(and(eq(authEnrollmentInvites.userId, userId), isNull(authEnrollmentInvites.consumedAt)));
  const [row] = await tx
    .insert(authEnrollmentInvites)
    .values({
      id: newId("inv"),
      tokenSha256: inviteTokenDigest(token),
      userId,
      createdBy,
      expiresAt: sql`now() + make_interval(mins => ${INVITE_MINUTES})`,
    })
    .returning({ expiresAt: authEnrollmentInvites.expiresAt });
  return { userId, token, expiresAt: row!.expiresAt };
}

/** The live invite for a token, or null. Does not spend it. */
export async function findInviteUser(db: PlaneCQueryable, token: string): Promise<{ id: string; name: string; email: string } | null> {
  const [row] = await db
    .select({ id: authUsers.id, name: authUsers.name, email: authUsers.email })
    .from(authEnrollmentInvites)
    .innerJoin(authUsers, eq(authUsers.id, authEnrollmentInvites.userId))
    .where(
      and(
        eq(authEnrollmentInvites.tokenSha256, inviteTokenDigest(token)),
        isNull(authEnrollmentInvites.consumedAt),
        gt(authEnrollmentInvites.expiresAt, sql`clock_timestamp()`),
        eq(authUsers.principalKind, "human"),
        isNull(authUsers.disabledAt),
      ),
    );
  return row ?? null;
}

/** Spends an invite. One UPDATE, so exactly one of several concurrent attempts gets true. */
export async function consumeInvite(db: PlaneCQueryable, token: string, userId: string): Promise<boolean> {
  const rows = await db
    .update(authEnrollmentInvites)
    .set({ consumedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(authEnrollmentInvites.tokenSha256, inviteTokenDigest(token)),
        eq(authEnrollmentInvites.userId, userId),
        isNull(authEnrollmentInvites.consumedAt),
        gt(authEnrollmentInvites.expiresAt, sql`clock_timestamp()`),
      ),
    )
    .returning({ id: authEnrollmentInvites.id });
  return rows.length === 1;
}

/**
 * Creates the first owner and an invite for their first passkey. Refused as soon as any owner has
 * a passkey, so it cannot be used later to take over. Can be re-run while nobody has enrolled.
 */
export function bootstrapFirstOwner(database: PlaneCDatabase, owner: { name: string; email: string }): Promise<EnrollmentInvite> {
  return database.withTransaction(async (tx) => {
    await lockPeople(tx);
    const enrolled = await tx
      .select({ id: authPasskeys.id })
      .from(authPasskeys)
      .innerJoin(authUsers, eq(authUsers.id, authPasskeys.userId))
      .where(eq(authUsers.role, "owner"))
      .limit(1);
    if (enrolled.length > 0) throw new Error("An owner is already enrolled; ask them for an invite");
    const email = owner.email.trim().toLowerCase();
    const [existing] = await tx.select({ id: authUsers.id, role: authUsers.role }).from(authUsers).where(eq(authUsers.email, email));
    if (existing && existing.role !== "owner") throw new Error("That address already belongs to a user who is not an owner");
    const userId = existing?.id ?? newId("usr");
    if (!existing) await tx.insert(authUsers).values({ id: userId, name: owner.name, email, role: "owner" });
    const invite = await issueInvite(tx, userId, null);
    await writeAudit(tx, { actor: { id: "bootstrap", kind: "system" }, action: "auth.bootstrap_owner", outcome: "allowed", target: { type: "user", id: userId } });
    return invite;
  });
}

/** Changes to people take turns, so that two owners removing each other cannot both succeed. */
const lockPeople = (tx: PlaneCTransaction) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('rapt.auth.bootstrap'))`);

/**
 * Runs `work` for an owner, checking again under the lock that they still are one and that their
 * session still exists: a request already on its way when their passkey was revoked must not count.
 */
function asOwner<T>(database: PlaneCDatabase, actor: HumanPrincipal, work: (tx: PlaneCTransaction) => Promise<T>): Promise<T> {
  if (actor.role !== "owner") throw new Error("Only an owner can manage users");
  return database.withTransaction(async (tx) => {
    await lockPeople(tx);
    const [current] = await tx.select({ role: authUsers.role, disabledAt: authUsers.disabledAt }).from(authUsers).where(eq(authUsers.id, actor.userId));
    if (!current || current.disabledAt !== null) throw new AccessDeniedError("account_disabled");
    if (current.role !== "owner") throw new AccessDeniedError("role_not_allowed");
    const [session] = await tx
      .select({ id: authSessions.id })
      .from(authSessions)
      .where(and(eq(authSessions.id, actor.sessionId), eq(authSessions.userId, actor.userId), gt(authSessions.expiresAt, sql`clock_timestamp()`)));
    if (!session) throw new AccessDeniedError("not_signed_in");
    return work(tx);
  });
}

/** There is no way in without an owner passkey, so the last one stays. */
async function requireOwnerPasskeyLeft(tx: PlaneCTransaction): Promise<void> {
  const [left] = await tx
    .select({ id: authPasskeys.id })
    .from(authPasskeys)
    .innerJoin(authUsers, eq(authUsers.id, authPasskeys.userId))
    .where(and(eq(authUsers.role, "owner"), isNull(authUsers.disabledAt)))
    .limit(1);
  if (!left) throw new Error("This is the last owner passkey; enrol another one first");
}

/** Spends the open invites a person has issued: whoever was using their session may hold the tokens. */
const cancelInvitesFrom = (tx: PlaneCTransaction, userId: string) =>
  tx
    .update(authEnrollmentInvites)
    .set({ consumedAt: sql`now()` })
    .where(and(eq(authEnrollmentInvites.createdBy, userId), isNull(authEnrollmentInvites.consumedAt)));

const auditActor = (actor: HumanPrincipal) => ({ id: actor.userId, kind: "human" as const, role: actor.role });

/** Adds a person. They cannot sign in until they use an invite. */
export function createConsoleUser(database: PlaneCDatabase, actor: HumanPrincipal, user: { name: string; email: string; role: ConsoleRole }): Promise<string> {
  return createUser(database, actor, user);
}

/** Adds an agent identity, used only as the proposer of approvals. Postgres refuses it any sign-in. */
export function createAgentIdentity(database: PlaneCDatabase, actor: HumanPrincipal, agent: { name: string; email: string }): Promise<string> {
  return createUser(database, actor, { ...agent, role: "agent" });
}

function createUser(database: PlaneCDatabase, actor: HumanPrincipal, user: { name: string; email: string; role: ConsoleRole | "agent" }): Promise<string> {
  return asOwner(database, actor, async (tx) => {
    const id = newId("usr");
    await tx.insert(authUsers).values({ id, name: user.name, email: user.email.trim().toLowerCase(), role: user.role });
    await writeAudit(tx, { actor: auditActor(actor), action: "auth.create_user", outcome: "allowed", target: { type: "user", id }, details: { role: user.role } });
    return id;
  });
}

/** Invite for a new person, or for a second passkey on an existing account. */
export function createEnrollmentInvite(database: PlaneCDatabase, actor: HumanPrincipal, userId: string): Promise<EnrollmentInvite> {
  return asOwner(database, actor, async (tx) => {
    const invite = await issueInvite(tx, userId, actor.userId);
    await writeAudit(tx, { actor: auditActor(actor), action: "auth.create_invite", outcome: "allowed", target: { type: "user", id: userId } });
    return invite;
  });
}

/** Withdraws a person's approvals that nobody has spent yet. `credentialId` limits it to one passkey. */
async function withdrawUnspentApprovals(tx: PlaneCTransaction, actor: HumanPrincipal, approverId: string, credentialId?: string): Promise<number> {
  const withdrawn = await tx
    .update(publicationApprovals)
    .set({ status: "revoked", revokedAt: sql`clock_timestamp()`, revokedBy: actor.userId })
    .where(
      and(
        eq(publicationApprovals.approverId, approverId),
        eq(publicationApprovals.status, "approved"),
        sql`not exists (select 1 from ${consumedApprovals} where ${consumedApprovals.approvalId} = ${publicationApprovals.approvalId})`,
        ...(credentialId === undefined ? [] : [sql`${publicationApprovals.signature} ->> 'credentialId' = ${credentialId}`]),
      ),
    )
    .returning({ id: publicationApprovals.approvalId });
  return withdrawn.length;
}

/**
 * Ends every session, removes every passkey, cancels open invites to and from the person, and
 * withdraws their unspent approvals. Takes effect on the next request.
 */
export function disableUser(database: PlaneCDatabase, actor: HumanPrincipal, userId: string): Promise<void> {
  if (actor.userId === userId) throw new Error("An owner cannot disable their own account");
  return asOwner(database, actor, async (tx) => {
    await tx.update(authUsers).set({ disabledAt: sql`now()` }).where(eq(authUsers.id, userId));
    await tx.delete(authSessions).where(eq(authSessions.userId, userId));
    await tx.delete(authPasskeys).where(eq(authPasskeys.userId, userId));
    await tx.delete(authEnrollmentInvites).where(eq(authEnrollmentInvites.userId, userId));
    await cancelInvitesFrom(tx, userId);
    await requireOwnerPasskeyLeft(tx);
    const withdrawn = await withdrawUnspentApprovals(tx, actor, userId);
    await writeAudit(tx, {
      actor: auditActor(actor),
      action: "auth.disable_user",
      outcome: "allowed",
      target: { type: "user", id: userId },
      details: { withdrawn_approvals: withdrawn },
    });
  });
}

/**
 * Removes a lost or stolen passkey, ends its owner's sessions, cancels the invites they issued and
 * withdraws the unspent approvals it signed. Refuses to remove the last owner passkey.
 */
export function revokePasskey(database: PlaneCDatabase, actor: HumanPrincipal, passkeyId: string): Promise<void> {
  return asOwner(database, actor, async (tx) => {
    const [removed] = await tx.delete(authPasskeys).where(eq(authPasskeys.id, passkeyId)).returning({ userId: authPasskeys.userId, credentialId: authPasskeys.credentialID });
    if (!removed) throw new Error("No such passkey");
    await requireOwnerPasskeyLeft(tx);
    await cancelInvitesFrom(tx, removed.userId);
    await tx.delete(authSessions).where(eq(authSessions.userId, removed.userId));
    const withdrawn = await withdrawUnspentApprovals(tx, actor, removed.userId, removed.credentialId);
    await writeAudit(tx, {
      actor: auditActor(actor),
      action: "auth.revoke_passkey",
      outcome: "allowed",
      target: { type: "user", id: removed.userId },
      details: { passkey_id: passkeyId, withdrawn_approvals: withdrawn },
    });
  });
}
