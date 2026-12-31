import { readFile } from "node:fs/promises";
import { beforeAll, expect, it } from "vitest";
import {
  beginApproval,
  bootstrapFirstOwner,
  consumeApproval,
  createAgentIdentity,
  createConsoleUser,
  createEnrollmentInvite,
  createOwnerRecoveryInvite,
  createPlaneCAuth,
  disableUser,
  finishApproval,
  proposePublication,
  recoverOwner,
  type HumanPrincipal,
  type PlaneCAuth,
  type PublicationEnvelope,
} from "../../src/auth/index.js";
import type { PlaneCDatabase } from "../../src/db/client.js";
import { insert, sha256, uid } from "../db/fixtures.js";
import { describeWithDatabase, expectRefused } from "../db/support.js";
import { Browser, ORIGIN, RP_ID, testConfig } from "./support.js";

const envelope: PublicationEnvelope = {
  editionId: "edition",
  releaseEpoch: 3,
  gitSha: "a".repeat(40),
  deploymentId: "deployment",
  envConfigDigest: sha256("env"),
  bundleSha256: sha256("bundle"),
  releaseRev: 4,
  rightsRev: 2,
  receiptId: "receipt",
};

const email = "owner@example.test";
const reason = "lost_device:INC-12";

describeWithDatabase("recovering an owner who lost every passkey", (test) => {
  const config = testConfig();
  let auth: PlaneCAuth;
  let lost: Browser;
  let principal: HumanPrincipal;
  let approvalId: string;

  beforeAll(async () => {
    auth = createPlaneCAuth(test.database, config);
    lost = new Browser(auth.handler);
    await lost.enroll(await bootstrapFirstOwner(test.database, { name: "Owner", email }));
    await lost.signIn();
    principal = await lost.principal(auth);
    const proposerId = await createAgentIdentity(test.database, principal, { name: "Agent", email: "agent@example.test" });
    approvalId = await proposePublication(test.database, { proposerId, envelope });
    const { options } = await beginApproval(test.database, config, principal, approvalId);
    await finishApproval(test.database, config, principal, approvalId, lost.authenticator.authenticate({ challenge: options.challenge, origin: ORIGIN, rpId: RP_ID }));
  });

  /** A direct connection as the database owner, the way the procedure is run. */
  const asDatabaseOwner = async <T>(work: (database: PlaneCDatabase) => Promise<T>): Promise<T> => {
    const database = test.open({});
    try {
      return await work(database);
    } finally {
      await database.close(1_000);
    }
  };
  const held = async () =>
    (
      await test.sql.query(
        `select (select count(*)::int from auth_passkeys where user_id = $1) as passkeys,
                (select count(*)::int from auth_sessions where user_id = $1) as sessions,
                (select count(*)::int from auth_enrollment_invites where consumed_at is null) as invites,
                (select status from publication_approvals where approval_id = $2) as approval,
                (select count(*)::int from audit_log where action = 'auth.recover_owner') as recoveries`,
        [principal.userId, approvalId],
      )
    ).rows[0];
  const untouched = { passkeys: 1, sessions: 1, invites: 0, approval: "approved", recoveries: 0 };

  it("has no HTTP route", async () => {
    expect(await readFile(new URL("../../src/auth/handler.ts", import.meta.url), "utf8")).not.toMatch(/recover/i);
  });

  it("refuses the application role, a token, an unusable reason and anyone but an enabled owner", async () => {
    const { token, tokenSha256 } = createOwnerRecoveryInvite();
    expect(tokenSha256).toBe(sha256(token));
    const request = { ownerEmail: email, inviteTokenSha256: tokenSha256, reason };
    await expect(recoverOwner(test.database, request)).rejects.toThrow(/never as the application role/);

    const operatorId = await createConsoleUser(test.database, principal, { name: "Operator", email: "op@example.test", role: "operator" });
    const gone = await createConsoleUser(test.database, principal, { name: "Gone", email: "gone@example.test", role: "owner" });
    await disableUser(test.database, principal, gone);
    await asDatabaseOwner(async (database) => {
      const passed = recoverOwner(database, { ...request, inviteTokenSha256: token });
      await expect(passed).rejects.toThrow(/Never pass the token/);
      await expect(passed).rejects.not.toThrow(token);
      await expect(recoverOwner(database, { ...request, reason: "lost my phone" })).rejects.toThrow(/reason must be a code/);
      for (const ownerId of [operatorId, gone, "usr_none"]) {
        await expect(recoverOwner(database, { ownerId, inviteTokenSha256: tokenSha256, reason })).rejects.toThrow(/Only an enabled owner/);
      }
    });
    expect(await held()).toEqual(untouched);
  });

  it("takes everything away and lets the person enrol and sign in again", async () => {
    const second = await createConsoleUser(test.database, principal, { name: "Invitee", email: `${uid("i")}@example.test`, role: "operator" });
    await createEnrollmentInvite(test.database, principal, second); // issued by them
    await createEnrollmentInvite(test.database, principal, principal.userId); // issued to them

    const { token, tokenSha256 } = createOwnerRecoveryInvite();
    const result = await asDatabaseOwner((database) => recoverOwner(database, { ownerEmail: ` ${email.toUpperCase()} `, inviteTokenSha256: tokenSha256, reason }));
    expect(result).toMatchObject({ userId: principal.userId, removedPasskeys: 1, endedSessions: 1, withdrawnApprovals: 1 });
    expect(await held()).toEqual({ passkeys: 0, sessions: 0, invites: 1, approval: "revoked", recoveries: 1 });

    // Somebody who had just spent the older invite is still storing their passkey.
    const late = { id: uid("pk"), user_id: principal.userId, public_key: "x", credential_id: uid("cred"), counter: 0, device_type: "singleDevice", backed_up: false };
    await expectRefused(insert(test.sql, "auth_passkeys", late), "auth_passkeys_superseded");

    const revoked = await test.sql.query("select revoked_by from publication_approvals where approval_id = $1", [approvalId]);
    expect(revoked.rows).toEqual([{ revoked_by: principal.userId }]);
    await expect(test.database.withTransaction((tx) => consumeApproval(tx, { approvalId, envelope, consumedBy: "publisher" }))).rejects.toMatchObject({ code: "not_approved" });
    const invite = await test.sql.query(
      "select round(extract(epoch from expires_at - created_at))::int as life, created_by from auth_enrollment_invites where token_sha256 = $1",
      [tokenSha256],
    );
    expect(invite.rows).toEqual([{ life: 1800, created_by: null }]);
    const audit = await test.sql.query("select actor_id, actor_kind, target_id, outcome, reason_code, details from audit_log where action = 'auth.recover_owner'");
    expect(audit.rows).toEqual([
      {
        actor_id: "recovery",
        actor_kind: "system",
        target_id: principal.userId,
        outcome: "allowed",
        reason_code: reason,
        details: { removed_passkeys: 1, ended_sessions: 1, withdrawn_approvals: 1 },
      },
    ]);

    expect((await lost.send("GET", "/session")).status).toBe(401);
    expect((await lost.signIn()).status).toBe(401);
    const found = new Browser(auth.handler);
    const enrolment = { userId: result.userId, token, expiresAt: result.expiresAt };
    expect((await found.enroll(enrolment)).status).toBe(200);
    expect((await found.signIn()).status).toBe(200);
    expect((await new Browser(auth.handler).enroll(enrolment)).status).toBe(403);
    expect((await lost.signIn()).status).toBe(401);
  });
});
