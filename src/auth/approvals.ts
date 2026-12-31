import { createHash, randomBytes } from "node:crypto";
import { generateAuthenticationOptions, verifyAuthenticationResponse, type AuthenticationResponseJSON } from "@simplewebauthn/server";
import { and, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import { writeAudit } from "../db/audit.js";
import type { PlaneCDatabase, PlaneCTransaction } from "../db/client.js";
import { violatesConstraint } from "../db/errors.js";
import { newId } from "../db/ids.js";
import { authPasskeys, authUsers, authVerifications, consumedApprovals, publicationApprovals } from "../db/schema.js";
import { OPAQUE_ID } from "../db/schema/columns.js";
import type { AuthConfig } from "./config.js";
import { assertPrincipalCurrent, CONSOLE_ROLES, type HumanPrincipal } from "./principal.js";

const digest64 = z.string().regex(/^[0-9a-f]{64}$/);
const id = z.string().regex(OPAQUE_ID);
const revision = z.number().int().nonnegative().max(2_147_483_647);

/** The nine fields one approval is good for. Changing any of them needs a new approval. */
export const publicationEnvelopeSchema = z.strictObject({
  editionId: id,
  releaseEpoch: revision,
  gitSha: z.string().regex(/^[0-9a-f]{7,64}$/),
  deploymentId: id,
  envConfigDigest: digest64,
  bundleSha256: digest64,
  releaseRev: revision,
  rightsRev: revision,
  receiptId: id,
});
export type PublicationEnvelope = z.infer<typeof publicationEnvelopeSchema>;

const FIELDS = Object.keys(publicationEnvelopeSchema.shape) as (keyof PublicationEnvelope)[];
const APPROVAL_HOURS = 4;
const CEREMONY_MINUTES = 5;

export type ApprovalErrorCode =
  | "not_found"
  | "already_decided"
  | "same_person"
  | "no_passkey"
  | "step_up_failed"
  | "not_approved"
  | "expired"
  | "envelope_mismatch"
  | "already_consumed";

export class ApprovalError extends Error {
  override readonly name = "ApprovalError";
  constructor(readonly code: ApprovalErrorCode) {
    super(`approval refused: ${code}`);
  }
}

type ApprovalRow = typeof publicationApprovals.$inferSelect;

const envelopeOf = (row: ApprovalRow): PublicationEnvelope =>
  Object.fromEntries(FIELDS.map((field) => [field, row[field]])) as PublicationEnvelope;

/** What the approver's authenticator signs: every bound value, in a fixed order, under a version tag. */
export function approvalDigest(row: ApprovalRow, approverId: string, expiresAtMs: number): Buffer {
  const parts = [
    "rapt.publication-approval.v1",
    row.approvalId,
    ...FIELDS.map((field) => row[field]),
    row.preSignedRollbackTargets,
    row.nonce,
    row.proposerId,
    approverId,
    expiresAtMs,
  ];
  return createHash("sha256").update(JSON.stringify(parts)).digest();
}

/** Records a proposal by an agent or a person. It has no effect until an owner approves it. */
export async function proposePublication(
  database: PlaneCDatabase,
  proposal: { proposerId: string; envelope: PublicationEnvelope; preSignedRollbackTargets?: string[] },
): Promise<string> {
  const envelope = publicationEnvelopeSchema.parse(proposal.envelope);
  return database.withTransaction(async (tx) => {
    const [proposer] = await tx.select().from(authUsers).where(eq(authUsers.id, proposal.proposerId));
    if (!proposer || proposer.disabledAt !== null) throw new ApprovalError("not_found");
    const role = proposer.role === "agent" ? "agent" : CONSOLE_ROLES.find((r) => r === proposer.role);
    if (!role) throw new ApprovalError("not_found");
    const approvalId = newId("apr");
    await tx.insert(publicationApprovals).values({
      approvalId,
      ...envelope,
      preSignedRollbackTargets: proposal.preSignedRollbackTargets ?? [],
      nonce: randomBytes(32).toString("base64url"),
      proposerId: proposer.id,
    });
    await writeAudit(tx, {
      actor: { id: proposer.id, kind: role === "agent" ? "agent" : "human", role },
      action: "publication.propose",
      outcome: "allowed",
      target: { type: "publication_approval", id: approvalId },
    });
    return approvalId;
  });
}

async function openProposal(tx: PlaneCTransaction, approvalId: string, principal: HumanPrincipal): Promise<ApprovalRow> {
  const [row] = await tx.select().from(publicationApprovals).where(eq(publicationApprovals.approvalId, approvalId));
  if (!row) throw new ApprovalError("not_found");
  if (row.status !== "proposed") throw new ApprovalError("already_decided");
  if (row.proposerId === principal.userId) throw new ApprovalError("same_person");
  return row;
}

const auditEntry = (principal: HumanPrincipal, approvalId: string) => ({
  actor: { id: principal.userId, kind: "human" as const, role: principal.role },
  target: { type: "publication_approval", id: approvalId },
});

async function auditRefusal<T>(
  database: PlaneCDatabase,
  principal: HumanPrincipal,
  approvalId: string,
  work: () => Promise<T>,
  action = "publication.approve",
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ApprovalError) {
      await writeAudit(database.db, { ...auditEntry(principal, approvalId), action, outcome: "denied", reasonCode: error.code });
    }
    throw error;
  }
}

// Tied to the session, so another tab or person cannot finish someone else's ceremony.
const ceremonyKey = (approvalId: string, principal: HumanPrincipal) => `approval:${approvalId}:${principal.sessionId}`;

// Publication keeps its own signed step-up, and the other decisions only make things safer.
const currentSession = (idleMinutes: number) => ({ maxSessionMinutes: null, idleMinutes });

/** Step 1: WebAuthn options whose challenge is the digest of exactly this envelope. */
export function beginApproval(database: PlaneCDatabase, config: AuthConfig, principal: HumanPrincipal, approvalId: string) {
  return auditRefusal(database, principal, approvalId, async () => {
    const { row, passkeys, expiresAtMs } = await database.withTransaction(async (tx) => {
      await assertPrincipalCurrent(tx, principal, ["owner"], currentSession(config.sessionIdleMinutes));
      const row = await openProposal(tx, approvalId, principal);
      const passkeys = await tx.select().from(authPasskeys).where(eq(authPasskeys.userId, principal.userId));
      if (passkeys.length === 0) throw new ApprovalError("no_passkey");
      // The database clock sets the expiry, because the database is what enforces it.
      const clock = await tx.execute<{ ms: string }>(sql`select floor(extract(epoch from clock_timestamp()) * 1000)::text as ms`);
      const expiresAtMs = Number(clock.rows[0]!.ms) + APPROVAL_HOURS * 3_600_000;
      const identifier = ceremonyKey(approvalId, principal);
      await tx.delete(authVerifications).where(eq(authVerifications.identifier, identifier));
      await tx.insert(authVerifications).values({
        id: newId("cer"),
        identifier,
        value: String(expiresAtMs),
        expiresAt: sql`clock_timestamp() + make_interval(mins => ${CEREMONY_MINUTES})`,
      });
      return { row, passkeys, expiresAtMs };
    });
    const options = await generateAuthenticationOptions({
      rpID: config.rpId,
      challenge: new Uint8Array(approvalDigest(row, principal.userId, expiresAtMs)),
      userVerification: "required",
      timeout: CEREMONY_MINUTES * 60_000,
      allowCredentials: passkeys.map((key) => ({ id: key.credentialID })),
    });
    return { options, envelope: envelopeOf(row), preSignedRollbackTargets: row.preSignedRollbackTargets, expiresAt: new Date(expiresAtMs) };
  });
}

/** Step 2: checks the signature over that digest and records the approval. */
export function finishApproval(
  database: PlaneCDatabase,
  config: AuthConfig,
  principal: HumanPrincipal,
  approvalId: string,
  response: AuthenticationResponseJSON,
): Promise<{ approvalId: string; expiresAt: Date }> {
  return auditRefusal(database, principal, approvalId, async () => {
    // Deleting the ceremony is what makes it single-use. It commits on its own, so a failed attempt spends it too.
    const ceremonies = await database.db
      .delete(authVerifications)
      .where(and(eq(authVerifications.identifier, ceremonyKey(approvalId, principal)), gt(authVerifications.expiresAt, sql`clock_timestamp()`)))
      .returning({ value: authVerifications.value });

    return database.withTransaction(async (tx) => {
      // Locks are taken in the order user, session, passkey, approval.
      await assertPrincipalCurrent(tx, principal, ["owner"], currentSession(config.sessionIdleMinutes));
      if (ceremonies.length === 0) throw new ApprovalError("step_up_failed");
      const expiresAtMs = Math.max(...ceremonies.map((c) => Number(c.value)));
      const row = await openProposal(tx, approvalId, principal);

      // Locked, so the counter checked here is still the stored one when it is written.
      const [passkey] = await tx
        .select()
        .from(authPasskeys)
        .where(and(eq(authPasskeys.credentialID, String(response?.id)), eq(authPasskeys.userId, principal.userId)))
        .for("no key update");
      if (!passkey) throw new ApprovalError("step_up_failed");
      const digest = approvalDigest(row, principal.userId, expiresAtMs);
      const verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: digest.toString("base64url"),
        expectedOrigin: config.origin,
        expectedRPID: config.rpId,
        requireUserVerification: true,
        credential: { id: passkey.credentialID, publicKey: new Uint8Array(Buffer.from(passkey.publicKey, "base64")), counter: passkey.counter },
      }).catch(() => null);
      if (!verification?.verified) throw new ApprovalError("step_up_failed");

      const expiresAt = new Date(expiresAtMs);
      await tx
        .update(authPasskeys)
        .set({ counter: sql`greatest(${authPasskeys.counter}, ${verification.authenticationInfo.newCounter})` })
        .where(eq(authPasskeys.id, passkey.id));
      const decided = await tx
        .update(publicationApprovals)
        .set({
          status: "approved",
          approverId: principal.userId,
          expiresAt,
          envelopeDigest: digest.toString("hex"),
          // The public key is kept so the signature can still be checked after the passkey is removed.
          signature: {
            credentialId: passkey.credentialID,
            publicKey: passkey.publicKey,
            authenticatorData: response.response.authenticatorData,
            clientDataJSON: response.response.clientDataJSON,
            signature: response.response.signature,
          },
        })
        .where(and(eq(publicationApprovals.approvalId, approvalId), eq(publicationApprovals.status, "proposed")))
        .returning({ id: publicationApprovals.approvalId });
      if (decided.length === 0) throw new ApprovalError("already_decided");
      await writeAudit(tx, { ...auditEntry(principal, approvalId), action: "publication.approve", outcome: "allowed" });
      return { approvalId, expiresAt };
    });
  });
}

/** Refuses a proposal. Any person except its proposer can; no step-up, because it only makes things safer. */
export function denyPublication(database: PlaneCDatabase, principal: HumanPrincipal, approvalId: string, options: { idleMinutes: number }): Promise<void> {
  const deny = () =>
    database.withTransaction(async (tx) => {
      await assertPrincipalCurrent(tx, principal, CONSOLE_ROLES, currentSession(options.idleMinutes));
      await openProposal(tx, approvalId, principal);
      const denied = await tx
        .update(publicationApprovals)
        .set({ status: "denied", approverId: principal.userId })
        .where(and(eq(publicationApprovals.approvalId, approvalId), eq(publicationApprovals.status, "proposed")))
        .returning({ id: publicationApprovals.approvalId });
      if (denied.length === 0) throw new ApprovalError("already_decided");
      await writeAudit(tx, { ...auditEntry(principal, approvalId), action: "publication.deny", outcome: "allowed" });
    });
  return auditRefusal(database, principal, approvalId, deny, "publication.deny");
}

/** Takes back an approval nobody has spent yet. Any owner can; no step-up, because it only makes things safer. */
export function withdrawApproval(database: PlaneCDatabase, principal: HumanPrincipal, approvalId: string, options: { idleMinutes: number }): Promise<void> {
  const withdraw = () =>
    database
      .withTransaction(async (tx) => {
        await assertPrincipalCurrent(tx, principal, ["owner"], currentSession(options.idleMinutes));
        const [row] = await tx
          .select({ status: publicationApprovals.status })
          .from(publicationApprovals)
          .where(eq(publicationApprovals.approvalId, approvalId));
        if (!row) throw new ApprovalError("not_found");
        const withdrawn = await tx
          .update(publicationApprovals)
          .set({ status: "revoked", revokedBy: principal.userId })
          .where(and(eq(publicationApprovals.approvalId, approvalId), eq(publicationApprovals.status, "approved")))
          .returning({ id: publicationApprovals.approvalId });
        if (withdrawn.length === 0) throw new ApprovalError("not_approved");
        await writeAudit(tx, { ...auditEntry(principal, approvalId), action: "publication.withdraw", outcome: "allowed" });
      })
      .catch((error: unknown) => {
        throw violatesConstraint(error, "publication_approvals_consumed") ? new ApprovalError("already_consumed") : error;
      });
  return auditRefusal(database, principal, approvalId, withdraw, "publication.withdraw");
}

/**
 * Spends an approval for exactly `envelope`. Run it in the transaction that makes the change it
 * authorises: if either fails, both roll back, and a second use is refused by the primary key.
 */
export async function consumeApproval(
  tx: PlaneCTransaction,
  use: { approvalId: string; envelope: PublicationEnvelope; consumedBy: string },
): Promise<void> {
  const envelope = publicationEnvelopeSchema.parse(use.envelope);
  const [row] = await tx.select().from(publicationApprovals).where(eq(publicationApprovals.approvalId, use.approvalId));
  if (!row) throw new ApprovalError("not_found");
  if (FIELDS.some((field) => row[field] !== envelope[field])) throw new ApprovalError("envelope_mismatch");
  try {
    const spent = await tx
      .insert(consumedApprovals)
      .values({ approvalId: use.approvalId, ...envelope, nonce: row.nonce, consumedBy: use.consumedBy })
      .onConflictDoNothing()
      .returning({ id: consumedApprovals.approvalId });
    if (spent.length === 0) throw new ApprovalError("already_consumed");
  } catch (error) {
    if (violatesConstraint(error, "consumed_approvals_must_be_approved") || violatesConstraint(error, "consumed_approvals_approver_current")) {
      throw new ApprovalError("not_approved");
    }
    if (violatesConstraint(error, "consumed_approvals_not_expired")) throw new ApprovalError("expired");
    throw error;
  }
  await writeAudit(tx, {
    actor: { id: use.consumedBy, kind: "system" },
    action: "publication.consume_approval",
    outcome: "allowed",
    target: { type: "publication_approval", id: use.approvalId },
  });
}
