import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull, ne, sql } from "drizzle-orm";
import { writeAudit } from "../db/audit.js";
import type { PlaneCDatabase, PlaneCQueryable, PlaneCTransaction } from "../db/client.js";
import { newId } from "../db/ids.js";
import { authEnrollmentInvites, authPasskeys, authSessions, authUsers, consumedApprovals, publicationApprovals } from "../db/schema.js";
import { assertPrincipalCurrent, type ConsoleRole, type CurrentPrincipalOptions, type HumanPrincipal } from "./principal.js";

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
  const [user] = await tx.select({ disabledAt: authUsers.disabledAt }).from(authUsers).where(eq(authUsers.id, userId)).for("share");
  if (!user || user.disabledAt !== null) throw new Error("No such enabled user");
  // Only the newest invite for a person works.
  await tx
    .update(authEnrollmentInvites)
    .set({ consumedAt: sql`now()` })
    .where(and(eq(authEnrollmentInvites.userId, userId), isNull(authEnrollmentInvites.consumedAt)));
  const [row] = await tx
    .insert(authEnrollmentInvites)
    .values({ id: newId("inv"), tokenSha256, userId, createdBy, expiresAt: sql`now() + make_interval(mins => ${INVITE_MINUTES})` })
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
        gt(authEnrollmentInvites.expiresAt, sql`clock_timestamp()`),
        eq(authUsers.principalKind, "human"),
        isNull(authUsers.disabledAt),
      ),
    );
  return row ?? null;
}

/** True when a recovery or a new bootstrap has issued another invite, so that the database refuses passkeys from this one. */
export async function isInviteReplaced(db: PlaneCQueryable, token: string, userId: string): Promise<boolean> {
  const rows = await db
    .select({ id: authEnrollmentInvites.id })
    .from(authEnrollmentInvites)
    .where(
      and(
        eq(authEnrollmentInvites.userId, userId),
        ne(authEnrollmentInvites.tokenSha256, inviteTokenDigest(token)),
        isNull(authEnrollmentInvites.createdBy),
        isNull(authEnrollmentInvites.consumedAt),
      ),
    );
  return rows.length > 0;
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
 *
 * A disabled owner cannot sign in, so their passkey does not count: another address can still be
 * bootstrapped. A disabled address itself is never given an invite.
 */
export function bootstrapFirstOwner(database: PlaneCDatabase, owner: { name: string; email: string }): Promise<EnrollmentInvite> {
  return database.withTransaction(async (tx) => {
    await lockPeople(tx);
    const enrolled = await tx
      .select({ id: authPasskeys.id })
      .from(authPasskeys)
      .innerJoin(authUsers, eq(authUsers.id, authPasskeys.userId))
      .where(and(eq(authUsers.role, "owner"), isNull(authUsers.disabledAt)))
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
export const lockPeople = (tx: PlaneCTransaction) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('rapt.auth.bootstrap'))`);

/**
 * Runs `work` for an owner, checking again in the transaction that they may still do it: a request
 * already on its way when their access ended must not count.
 */
function asOwner<T>(database: PlaneCDatabase, actor: HumanPrincipal, work: (tx: PlaneCTransaction) => Promise<T>, options?: CurrentPrincipalOptions): Promise<T> {
  return database.withTransaction(async (tx) => {
    await lockPeople(tx);
    await assertPrincipalCurrent(tx, actor, ["owner"], options);
    return work(tx);
  });
}

/** Taking access away never asks for a fresh sign-in. */
const RESTRICTING: CurrentPrincipalOptions = { maxSessionMinutes: null };

/** For actions that add access: how recently the owner must have signed in. Default 15 minutes. */
type Freshness = { maxSessionMinutes?: number };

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
export const cancelInvitesFrom = (tx: PlaneCTransaction, userId: string) =>
  tx
    .update(authEnrollmentInvites)
    .set({ consumedAt: sql`now()` })
    .where(and(eq(authEnrollmentInvites.createdBy, userId), isNull(authEnrollmentInvites.consumedAt)));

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

function createUser(
  database: PlaneCDatabase,
  actor: HumanPrincipal,
  user: { name: string; email: string; role: ConsoleRole | "agent" },
  options?: Freshness,
): Promise<string> {
  return asOwner(database, actor, async (tx) => {
    const id = newId("usr");
    await tx.insert(authUsers).values({ id, name: user.name, email: user.email.trim().toLowerCase(), role: user.role });
    await writeAudit(tx, { actor: auditActor(actor), action: "auth.create_user", outcome: "allowed", target: { type: "user", id }, details: { role: user.role } });
    return id;
  }, options);
}

/** Invite for a new person, or for a second passkey on an existing account. */
export function createEnrollmentInvite(database: PlaneCDatabase, actor: HumanPrincipal, userId: string, options?: Freshness): Promise<EnrollmentInvite> {
  return asOwner(database, actor, async (tx) => {
    const invite = await issueInvite(tx, userId, actor.userId);
    await writeAudit(tx, { actor: auditActor(actor), action: "auth.create_invite", outcome: "allowed", target: { type: "user", id: userId } });
    return invite;
  }, options);
}

/** Withdraws a person's approvals that nobody has spent yet. `credentialId` limits it to one passkey. */
export async function withdrawUnspentApprovals(tx: PlaneCTransaction, revokedBy: string, approverId: string, credentialId?: string): Promise<number> {
  const withdrawn = await tx
    .update(publicationApprovals)
    .set({ status: "revoked", revokedAt: sql`clock_timestamp()`, revokedBy })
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
  return asOwner(database, actor, async (tx) => {
    if (actor.userId === userId) throw new Error("An owner cannot disable their own account");
    await tx.update(authUsers).set({ disabledAt: sql`now()` }).where(eq(authUsers.id, userId));
    await tx.delete(authSessions).where(eq(authSessions.userId, userId));
    await tx.delete(authPasskeys).where(eq(authPasskeys.userId, userId));
    await tx.delete(authEnrollmentInvites).where(eq(authEnrollmentInvites.userId, userId));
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
  }, RESTRICTING);
}

/**
 * Removes a lost or stolen passkey, ends its owner's sessions, cancels the invites they issued and
 * withdraws the unspent approvals it signed. Refuses to remove the last owner passkey.
 */
export function revokePasskey(database: PlaneCDatabase, actor: HumanPrincipal, passkeyId: string): Promise<void> {
  return asOwner(database, actor, async (tx) => {
    const [key] = await tx
      .select({ userId: authPasskeys.userId, credentialId: authPasskeys.credentialID })
      .from(authPasskeys)
      .where(eq(authPasskeys.id, passkeyId));
    if (!key) throw new Error("No such passkey");
    // User, then sessions, then passkey: the order finishing an approval takes them in.
    await tx.select({ id: authUsers.id }).from(authUsers).where(eq(authUsers.id, key.userId)).for("no key update");
    await tx.delete(authSessions).where(eq(authSessions.userId, key.userId));
    await tx.delete(authPasskeys).where(eq(authPasskeys.id, passkeyId));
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
  }, RESTRICTING);
}
