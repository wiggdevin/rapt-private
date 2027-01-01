import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { writeAudit } from "../db/audit.js";
import type { PlaneCDatabase, PlaneCQueryable, PlaneCTransaction } from "../db/client.js";
import { DatabaseUsageError, violatesConstraint } from "../db/errors.js";
import { newId } from "../db/ids.js";
import { auditLog, authEnrollmentInvites, authPasskeys, authSessions, authUsers, consumedApprovals, publicationApprovals } from "../db/schema.js";
import { assertPrincipalCurrent, type ConsoleRole, type HumanPrincipal } from "./principal.js";

const INVITE_MINUTES = 30;

export interface EnrollmentInvite {
  userId: string;
  /** Shown once. Only its SHA-256 is stored. */
  token: string;
  expiresAt: Date;
}

export const inviteTokenDigest = (token: string): string => createHash("sha256").update(token).digest("hex");

/** Stores one invite for an enabled person. Returns when it expires. */
export async function storeInvite(tx: PlaneCTransaction, userId: string, tokenSha256: string, createdBy: string | null): Promise<Date> {
  // The insert trigger locks both people and cancels earlier open or spent invites.
  const [row] = await tx
    .insert(authEnrollmentInvites)
    .values({ id: newId("inv"), tokenSha256, userId, createdBy, expiresAt: sql`clock_timestamp() + make_interval(mins => ${INVITE_MINUTES})` })
    .returning({ expiresAt: authEnrollmentInvites.expiresAt });
  return row!.expiresAt;
}

async function issueInvite(tx: PlaneCTransaction, userId: string, createdBy: string | null): Promise<EnrollmentInvite> {
  const token = randomBytes(32).toString("base64url");
  return { userId, token, expiresAt: await storeInvite(tx, userId, inviteTokenDigest(token), createdBy) };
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
        isNull(authEnrollmentInvites.cancelledAt),
        gt(authEnrollmentInvites.expiresAt, sql`clock_timestamp()`),
        eq(authUsers.principalKind, "human"),
        isNull(authUsers.disabledAt),
      ),
    );
  return row ?? null;
}

/** Cancellation survives expiry or deletion of the replacement invite. */
export async function isInviteReplaced(db: PlaneCQueryable, token: string, userId: string): Promise<boolean> {
  const [cancelled] = await db
    .select({ id: authEnrollmentInvites.id })
    .from(authEnrollmentInvites)
    .where(and(
      eq(authEnrollmentInvites.userId, userId),
      eq(authEnrollmentInvites.tokenSha256, inviteTokenDigest(token)),
      isNotNull(authEnrollmentInvites.cancelledAt),
    ));
  return !!cancelled;
}

/**
 * Spends an invite. One UPDATE, so exactly one of several concurrent attempts gets true.
 * Assumes a standalone queryable (`database.db`), not an outer transaction without a savepoint.
 */
export async function consumeInvite(db: PlaneCQueryable, token: string, userId: string, credentialID: string): Promise<boolean> {
  const rows = await db
    .update(authEnrollmentInvites)
    .set({ consumedAt: sql`clock_timestamp()`, credentialID })
    .where(
      and(
        eq(authEnrollmentInvites.tokenSha256, inviteTokenDigest(token)),
        eq(authEnrollmentInvites.userId, userId),
        isNull(authEnrollmentInvites.consumedAt),
        isNull(authEnrollmentInvites.cancelledAt),
        gt(authEnrollmentInvites.expiresAt, sql`clock_timestamp()`),
      ),
    )
    .returning({ id: authEnrollmentInvites.id })
    .catch((error: unknown) => {
      // Better Auth maps a refused invite to a 4xx, but an unhandled database error to 500.
      if (violatesConstraint(error, "auth_enrollment_invites_credential_exists")) return [];
      throw error;
    });
  return rows.length === 1;
}

/** Only the same enabled owner can replace a first invite, and only before enrolment or recovery. */
export function bootstrapFirstOwner(database: PlaneCDatabase, owner: { name: string; email: string }): Promise<EnrollmentInvite> {
  const email = owner.email.trim().toLowerCase();
  return database.withTransaction(async (tx) => {
    await lockPeople(tx);
    // The passkey trigger locks the user too. Check history in a new statement after taking that lock.
    const people = await tx
      .select({ id: authUsers.id, email: authUsers.email, role: authUsers.role, disabledAt: authUsers.disabledAt })
      .from(authUsers)
      .where(or(eq(authUsers.email, email), and(eq(authUsers.role, "owner"), isNull(authUsers.disabledAt))))
      .orderBy(authUsers.id)
      .for("no key update");
    if (people.some((person) => person.email !== email)) throw new Error("Another owner is already enabled");
    const existing = people[0];
    if (existing && existing.role !== "owner") throw new Error("That address belongs to a different role");
    if (existing?.disabledAt) throw new Error("No such enabled user");
    const userId = existing?.id ?? newId("usr");
    if (existing) {
      const [key] = await tx.select({ id: authPasskeys.id }).from(authPasskeys).where(eq(authPasskeys.userId, userId)).limit(1);
      const [history] = await tx.select({ id: auditLog.id }).from(auditLog).where(or(
        and(eq(auditLog.action, "auth.enroll_passkey"), eq(auditLog.outcome, "allowed"), eq(auditLog.actorId, userId)),
        and(eq(auditLog.action, "auth.recover_owner"), eq(auditLog.targetId, userId)),
      )).limit(1);
      if (key || history) throw new Error("Owner already enrolled or entered recovery. Use owner recovery");
    } else {
      await tx.insert(authUsers).values({ id: userId, name: owner.name, email, role: "owner" });
    }
    const invite = await issueInvite(tx, userId, null);
    await writeAudit(tx, { actor: { id: "bootstrap", kind: "system" }, action: "auth.bootstrap_owner", outcome: "allowed", target: { type: "user", id: userId } });
    return invite;
  });
}

/** Serialize bootstrap, recovery and removal of owner passkeys. */
export const lockPeople = (tx: PlaneCTransaction) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('rapt.auth.bootstrap'))`);

type IdleLimit = { idleMinutes?: number };
type Freshness = IdleLimit & { maxSessionMinutes?: number };

/** Only restrictions may opt out of sign-in freshness, including for untyped callers. */
function wideningOptions({ maxSessionMinutes, idleMinutes }: Freshness = {}): Freshness {
  if (maxSessionMinutes === null) throw new DatabaseUsageError("maxSessionMinutes cannot be null when adding access");
  return { maxSessionMinutes, idleMinutes };
}

// Match the invite trigger, including when two owners act on each other.
function lockActorAndTarget(tx: PlaneCTransaction, actorId: string, userId: string) {
  return tx.select({ id: authUsers.id, disabledAt: authUsers.disabledAt }).from(authUsers)
    .where(inArray(authUsers.id, [actorId, userId])).orderBy(authUsers.id).for("no key update");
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

/** Include spent invites whose passkeys have yet to be stored. */
export async function cancelInvitesFrom(tx: PlaneCTransaction, userId: string): Promise<void> {
  await tx
    .update(authEnrollmentInvites)
    .set({ cancelledAt: sql`clock_timestamp()` })
    .where(and(eq(authEnrollmentInvites.createdBy, userId), isNull(authEnrollmentInvites.cancelledAt), isNull(authEnrollmentInvites.enrolledAt)));
}

const auditActor = (actor: HumanPrincipal) => ({ id: actor.userId, kind: "human" as const, role: actor.role });

/** Adds a person. They cannot sign in until they use an invite. */
export function createConsoleUser(
  database: PlaneCDatabase,
  actor: HumanPrincipal,
  user: { name: string; email: string; role: ConsoleRole },
  options?: Freshness,
): Promise<string> {
  return createUser(database, actor, user, options);
}

/** Adds an agent identity, used only as the proposer of approvals. Postgres refuses it any sign-in. */
export function createAgentIdentity(database: PlaneCDatabase, actor: HumanPrincipal, agent: { name: string; email: string }, options?: Freshness): Promise<string> {
  return createUser(database, actor, { ...agent, role: "agent" }, options);
}

async function createUser(
  database: PlaneCDatabase,
  actor: HumanPrincipal,
  user: { name: string; email: string; role: ConsoleRole | "agent" },
  options?: Freshness,
): Promise<string> {
  const freshness = wideningOptions(options);
  return database.withTransaction(async (tx) => {
    await assertPrincipalCurrent(tx, actor, ["owner"], freshness);
    const id = newId("usr");
    await tx.insert(authUsers).values({ id, name: user.name, email: user.email.trim().toLowerCase(), role: user.role });
    await writeAudit(tx, { actor: auditActor(actor), action: "auth.create_user", outcome: "allowed", target: { type: "user", id }, details: { role: user.role } });
    return id;
  });
}

/** Invite for a new person, or for a second passkey on an existing account. */
export async function createEnrollmentInvite(database: PlaneCDatabase, actor: HumanPrincipal, userId: string, options?: Freshness): Promise<EnrollmentInvite> {
  const freshness = wideningOptions(options);
  return database.withTransaction(async (tx) => {
    const people = await lockActorAndTarget(tx, actor.userId, userId);
    await assertPrincipalCurrent(tx, actor, ["owner"], freshness);
    if (!people.some((person) => person.id === userId && person.disabledAt === null)) throw new Error("No such enabled user");
    // Inserting a replacement cancels unfinished invites. Respect a recovery already in progress.
    const [recovery] = await tx.select({ id: authEnrollmentInvites.id }).from(authEnrollmentInvites)
      .where(and(
        eq(authEnrollmentInvites.userId, userId),
        isNull(authEnrollmentInvites.createdBy),
        isNull(authEnrollmentInvites.consumedAt),
        isNull(authEnrollmentInvites.cancelledAt),
        gt(authEnrollmentInvites.expiresAt, sql`clock_timestamp()`),
      )).limit(1);
    if (recovery) throw new Error("An active recovery invite cannot be replaced by a console owner");
    const invite = await issueInvite(tx, userId, actor.userId);
    await writeAudit(tx, { actor: auditActor(actor), action: "auth.create_invite", outcome: "allowed", target: { type: "user", id: userId } });
    return invite;
  });
}

// The caller already holds the user lock. This fresh statement sees any spend that won.
// Never lock proposed rows here. An approving transaction may hold one while waiting on the user.
export async function withdrawUnspentApprovals(tx: PlaneCTransaction, revokedBy: string, approverId: string, credentialId?: string): Promise<number> {
  const withdrawn = await tx
    .update(publicationApprovals)
    .set({ status: "revoked", revokedBy })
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

/** End all sessions and passkeys and cancel unfinished invitations in both directions. */
export function disableUser(database: PlaneCDatabase, actor: HumanPrincipal, userId: string, options: IdleLimit = {}): Promise<void> {
  return database.withTransaction(async (tx) => {
    await lockPeople(tx);
    await lockActorAndTarget(tx, actor.userId, userId);
    await assertPrincipalCurrent(tx, actor, ["owner"], { maxSessionMinutes: null, idleMinutes: options.idleMinutes });
    if (actor.userId === userId) throw new Error("An owner cannot disable their own account");
    const disabled = await tx.update(authUsers).set({ disabledAt: sql`now()` })
      .where(and(eq(authUsers.id, userId), isNull(authUsers.disabledAt)))
      .returning({ id: authUsers.id });
    if (!disabled.length) throw new Error("No such enabled user");
    await tx.delete(authSessions).where(eq(authSessions.userId, userId));
    await tx.delete(authPasskeys).where(eq(authPasskeys.userId, userId));
    await tx.update(authEnrollmentInvites).set({ cancelledAt: sql`clock_timestamp()` })
      .where(and(eq(authEnrollmentInvites.userId, userId), isNull(authEnrollmentInvites.cancelledAt), isNull(authEnrollmentInvites.enrolledAt)));
    await cancelInvitesFrom(tx, userId);
    await requireOwnerPasskeyLeft(tx);
    const withdrawn = await withdrawUnspentApprovals(tx, actor.userId, userId);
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
 * Removes a lost or stolen passkey, ends its owner's sessions, and cancels the invites they issued.
 * Refuses to remove the last owner passkey.
 */
export function revokePasskey(database: PlaneCDatabase, actor: HumanPrincipal, passkeyId: string, options: IdleLimit = {}): Promise<void> {
  return database.withTransaction(async (tx) => {
    await lockPeople(tx);
    const [key] = await tx
      .select({ userId: authPasskeys.userId, credentialId: authPasskeys.credentialID })
      .from(authPasskeys)
      .where(eq(authPasskeys.id, passkeyId));
    await lockActorAndTarget(tx, actor.userId, key?.userId ?? actor.userId);
    await assertPrincipalCurrent(tx, actor, ["owner"], { maxSessionMinutes: null, idleMinutes: options.idleMinutes });
    if (!key) throw new Error("No such passkey");
    await tx.delete(authSessions).where(eq(authSessions.userId, key.userId));
    const removed = await tx.delete(authPasskeys)
      .where(and(eq(authPasskeys.id, passkeyId), eq(authPasskeys.userId, key.userId), eq(authPasskeys.credentialID, key.credentialId)))
      .returning({ id: authPasskeys.id });
    if (!removed.length) throw new Error("No such passkey");
    await requireOwnerPasskeyLeft(tx);
    await cancelInvitesFrom(tx, key.userId);
    const withdrawn = await withdrawUnspentApprovals(tx, actor.userId, key.userId, key.credentialId);
    await writeAudit(tx, {
      actor: auditActor(actor),
      action: "auth.revoke_passkey",
      outcome: "allowed",
      target: { type: "user", id: key.userId },
      details: { passkey_id: passkeyId, withdrawn_approvals: withdrawn },
    });
  });
}
