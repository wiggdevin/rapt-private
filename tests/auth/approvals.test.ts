import { verifyAuthenticationResponse } from "@simplewebauthn/server";
import { beforeAll, beforeEach, expect, it } from "vitest";
import {
  bootstrapFirstOwner,
  consumeApproval,
  createAgentIdentity,
  createConsoleUser,
  createEnrollmentInvite,
  createPlaneCAuth,
  proposePublication,
  type HumanPrincipal,
  type PlaneCAuth,
  type PublicationEnvelope,
} from "../../src/auth/index.js";
import { sha256, uid } from "../db/fixtures.js";
import { describeWithDatabase } from "../db/support.js";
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

describeWithDatabase("publication approvals", (test) => {
  let auth: PlaneCAuth;
  let owner: Browser;
  let operator: Browser;
  let ownerPrincipal: HumanPrincipal;
  let agentId: string;

  beforeAll(async () => {
    auth = createPlaneCAuth(test.database, testConfig());
    owner = new Browser(auth.handler);
    operator = new Browser(auth.handler);
    await owner.enroll(await bootstrapFirstOwner(test.database, { name: "Owner", email: "owner@example.test" }));
    await owner.signIn();
    ownerPrincipal = await owner.principal(auth);
    agentId = await createAgentIdentity(test.database, ownerPrincipal, { name: "Agent", email: "agent@example.test" });
    const operatorId = await createConsoleUser(test.database, ownerPrincipal, { name: "Operator", email: "op@example.test", role: "operator" });
    await operator.enroll(await createEnrollmentInvite(test.database, ownerPrincipal, operatorId));
    await operator.signIn();
  });
  beforeEach(() => test.sql.query("delete from auth_rate_limits"));

  const propose = (proposerId = agentId) => proposePublication(test.database, { proposerId, envelope });
  const sign = (challenge: string, extra: { userVerified?: boolean } = {}) => owner.authenticator.authenticate({ challenge, origin: ORIGIN, rpId: RP_ID, ...extra });
  const approve = async (approvalId: string) => {
    const begun = await owner.send("POST", "/approvals/options", { approvalId });
    expect(begun.status).toBe(200);
    return owner.send("POST", "/approvals/approve", { approvalId, response: sign(begun.body.options.challenge) });
  };
  const consume = (approvalId: string, use: PublicationEnvelope = envelope) =>
    test.database.withTransaction((tx) => consumeApproval(tx, { approvalId, envelope: use, consumedBy: "publisher" }));

  it("records a passkey signature over the exact envelope, valid for four hours", async () => {
    const approvalId = await propose();
    const begun = await owner.send("POST", "/approvals/options", { approvalId });
    expect(begun.body.envelope).toEqual(envelope);
    expect((await owner.send("POST", "/approvals/approve", { approvalId, response: sign(begun.body.options.challenge) })).status).toBe(200);

    const { rows } = await test.sql.query("select *, extract(epoch from expires_at - decided_at)::float8 as seconds from publication_approvals where approval_id = $1", [approvalId]);
    const row = rows[0];
    expect(row).toMatchObject({ status: "approved", proposer_id: agentId, approver_id: ownerPrincipal.userId });
    expect(row.seconds).toBeGreaterThan(4 * 3600 - 60);
    expect(row.seconds).toBeLessThanOrEqual(4 * 3600);
    // The stored evidence can be checked on its own.
    const { credentialId, publicKey, ...response } = row.signature;
    const evidence = await verifyAuthenticationResponse({
      response: { id: credentialId, rawId: credentialId, type: "public-key", clientExtensionResults: {}, response },
      expectedChallenge: Buffer.from(row.envelope_digest, "hex").toString("base64url"),
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
      credential: { id: credentialId, publicKey: new Uint8Array(Buffer.from(publicKey, "base64")), counter: 0 },
    });
    expect(evidence.verified).toBe(true);
    const audit = await test.sql.query("select action from audit_log where target_id = $1 and outcome = 'allowed' order by id", [approvalId]);
    expect(audit.rows.map((r) => r.action)).toEqual(["publication.propose", "publication.approve"]);
  });

  it("refuses the proposer, an operator and a missing proposal", async () => {
    const own = await propose(ownerPrincipal.userId);
    expect((await owner.send("POST", "/approvals/options", { approvalId: own })).body).toEqual({ error: "same_person" });
    expect((await operator.send("POST", "/approvals/options", { approvalId: await propose() })).body).toEqual({ error: "role_not_allowed" });
    expect((await owner.send("POST", "/approvals/options", { approvalId: "apr_none" })).status).toBe(404);
    const { rows } = await test.sql.query("select reason_code from audit_log where target_id = $1 and outcome = 'denied'", [own]);
    expect(rows).toEqual([{ reason_code: "same_person" }]);
  });

  it("refuses a signature for another envelope, without verification, by another person, or used twice", async () => {
    const a = await propose();
    const b = await propose();
    const optionsA = (await owner.send("POST", "/approvals/options", { approvalId: a })).body.options;
    await owner.send("POST", "/approvals/options", { approvalId: b });
    const response = sign(optionsA.challenge);
    expect((await owner.send("POST", "/approvals/approve", { approvalId: b, response })).body).toEqual({ error: "step_up_failed" });

    expect((await owner.send("POST", "/approvals/approve", { approvalId: a, response: sign(optionsA.challenge, { userVerified: false }) })).status).toBe(401);
    // That failed attempt spent the ceremony, so even a good signature needs a new one.
    expect((await owner.send("POST", "/approvals/approve", { approvalId: a, response })).status).toBe(401);

    const again = (await owner.send("POST", "/approvals/options", { approvalId: a })).body.options;
    const stranger = operator.authenticator.authenticate({ challenge: again.challenge, origin: ORIGIN, rpId: RP_ID });
    expect((await owner.send("POST", "/approvals/approve", { approvalId: a, response: stranger })).status).toBe(401);
    expect((await approve(a)).status).toBe(200);
    expect((await owner.send("POST", "/approvals/options", { approvalId: a })).status).toBe(409);
  });

  it("does not accept a sign-in signature as an approval", async () => {
    const approvalId = await propose();
    await owner.send("POST", "/approvals/options", { approvalId });
    const signInChallenge = (await owner.send("GET", "/passkey/generate-authenticate-options")).body.challenge;
    expect((await owner.send("POST", "/approvals/approve", { approvalId, response: sign(signInChallenge) })).status).toBe(401);
  });

  it("denies a proposal for good", async () => {
    const approvalId = await propose();
    expect((await operator.send("POST", "/approvals/deny", { approvalId })).body).toEqual({ approvalId, status: "denied" });
    expect((await owner.send("POST", "/approvals/options", { approvalId })).body).toEqual({ error: "already_decided" });
    await expect(consume(approvalId)).rejects.toMatchObject({ code: "not_approved" });
  });

  it("is consumed exactly once by 25 concurrent publishers", async () => {
    const approvalId = await propose();
    await approve(approvalId);
    const results = await Promise.allSettled(Array.from({ length: 25 }, () => consume(approvalId)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "already_consumed" });
    expect((await test.sql.query("select 1 from consumed_approvals where approval_id = $1", [approvalId])).rowCount).toBe(1);
  });

  it("is not spent when the publication it authorised fails", async () => {
    const approvalId = await propose();
    await approve(approvalId);
    const failed = test.database.withTransaction(async (tx) => {
      await consumeApproval(tx, { approvalId, envelope, consumedBy: "publisher" });
      throw new Error("publish failed");
    });
    await expect(failed).rejects.toThrow("publish failed");
    await consume(approvalId);
  });

  it.each(Object.keys(envelope) as (keyof PublicationEnvelope)[])("refuses to be spent when %s differs", async (field) => {
    const approvalId = await propose();
    await approve(approvalId);
    const value = envelope[field];
    const changed = { ...envelope, [field]: typeof value === "number" ? value + 1 : value.replace(/^./, (c) => (c === "b" ? "c" : "b")) };
    await expect(consume(approvalId, changed)).rejects.toMatchObject({ code: "envelope_mismatch" });
  });

  it("refuses an unapproved or expired approval", async () => {
    await expect(consume(await propose())).rejects.toMatchObject({ code: "not_approved" });
    const approvalId = await propose();
    await approve(approvalId);
    await test.sql.query("alter table publication_approvals disable trigger publication_approvals_guard");
    await test.sql.query("update publication_approvals set decided_at = now() - interval '5 hours', expires_at = now() - interval '1 hour' where approval_id = $1", [approvalId]);
    await test.sql.query("alter table publication_approvals enable trigger publication_approvals_guard");
    await expect(consume(approvalId)).rejects.toMatchObject({ code: "expired" });
  });
});
