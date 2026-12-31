import { verifyAuthenticationResponse } from "@simplewebauthn/server";
import pg from "pg";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, expect, it } from "vitest";
import {
  consumeApproval,
  createAgentIdentity,
  createConsoleUser,
  createEnrollmentInvite,
  createPlaneCAuth,
  disableUser,
  proposePublication,
  revokePasskey,
  type HumanPrincipal,
  type PlaneCAuth,
  type PublicationEnvelope,
} from "../../src/auth/index.js";
import { approvalDigest } from "../../src/auth/approvals.js";
import { CEREMONY_LIMITS } from "../../src/auth/handler.js";
import { publicationApprovals } from "../../src/db/schema.js";
import { sha256, uid } from "../db/fixtures.js";
import { describeWithDatabase } from "../db/support.js";
import { bootstrap, Browser, ORIGIN, RP_ID, testConfig } from "./support.js";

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
    await owner.enroll(await bootstrap(test));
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

  it.each(["-test", "_test", "a".repeat(101)])("rejects malformed approval id %s before auditing", async (approvalId) => {
    for (const route of ["options", "approve", "deny", "withdraw"]) {
      expect((await owner.send("POST", `/approvals/${route}`, { approvalId })).status).toBe(400);
    }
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

  it("can be withdrawn by an owner until it is spent", async () => {
    const approvalId = await propose();
    expect((await owner.send("POST", "/approvals/withdraw", { approvalId })).body).toEqual({ error: "not_approved" });
    await approve(approvalId);
    expect((await operator.send("POST", "/approvals/withdraw", { approvalId })).status).toBe(403);
    expect((await owner.send("POST", "/approvals/withdraw", { approvalId })).body).toEqual({ approvalId, status: "revoked" });
    await expect(consume(approvalId)).rejects.toMatchObject({ code: "not_approved" });
    const audit = await test.sql.query("select action, outcome from audit_log where target_id = $1 order by id desc limit 1", [approvalId]);
    expect(audit.rows).toEqual([{ action: "publication.withdraw", outcome: "allowed" }]);

    const spent = await propose();
    await approve(spent);
    await consume(spent);
    expect(await owner.send("POST", "/approvals/withdraw", { approvalId: spent })).toMatchObject({ status: 409, body: { error: "already_consumed" } });
  });

  it("takes an approval back with the approver's access", async () => {
    const second = async () => {
      const userId = await createConsoleUser(test.database, ownerPrincipal, { name: "Second", email: `${uid("o")}@example.test`, role: "owner" });
      const browser = new Browser(auth.handler);
      await browser.enroll(await createEnrollmentInvite(test.database, ownerPrincipal, userId));
      await browser.signIn();
      const approvalId = await propose();
      const { options } = (await browser.send("POST", "/approvals/options", { approvalId })).body;
      const response = browser.authenticator.authenticate({ challenge: options.challenge, origin: ORIGIN, rpId: RP_ID });
      expect((await browser.send("POST", "/approvals/approve", { approvalId, response })).status).toBe(200);
      return { userId, approvalId };
    };
    const status = async (approvalId: string) => (await test.sql.query("select status from publication_approvals where approval_id = $1", [approvalId])).rows[0].status;
    const disabled = await second();
    await disableUser(test.database, ownerPrincipal, disabled.userId);
    const lost = await second();
    const key = await test.sql.query("select id from auth_passkeys where user_id = $1", [lost.userId]);
    await revokePasskey(test.database, ownerPrincipal, key.rows[0].id);
    for (const { approvalId } of [disabled, lost]) {
      expect(await status(approvalId)).toBe("revoked");
      await expect(consume(approvalId)).rejects.toMatchObject({ code: "not_approved" });
    }
  });

  it("limits each person's requests, so the audit log cannot be flooded", async () => {
    for (let i = 0; i < CEREMONY_LIMITS.client.max; i++) expect((await operator.send("POST", "/approvals/deny", { approvalId: "apr_none" })).status).toBe(404);
    expect((await operator.send("POST", "/approvals/deny", { approvalId: "apr_none" })).status).toBe(429);
    expect((await owner.send("POST", "/approvals/deny", { approvalId: "apr_none" })).status).toBe(404);
  });

  it("records a rate-limited approval request under its own action and person", async () => {
    const routes = { options: "publication.approve", approve: "publication.approve", deny: "publication.deny", withdraw: "publication.withdraw" };
    for (const [route, action] of Object.entries(routes)) {
      await test.sql.query("delete from auth_rate_limits");
      for (let i = 0; i < CEREMONY_LIMITS.client.max; i++) await owner.send("POST", `/approvals/${route}`, { approvalId: "apr_none" });
      expect((await owner.send("POST", `/approvals/${route}`, { approvalId: "apr_none" })).status, route).toBe(429);
      const { rows } = await test.sql.query("select action, actor_id, reason_code from audit_log order by id desc limit 1");
      expect(rows, route).toEqual([{ action, actor_id: ownerPrincipal.userId, reason_code: "rate_limited" }]);
    }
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
    // Use a short-lived fixture so the trigger stamps the decision normally.
    await test.sql.query(`update publication_approvals set status = 'approved', approver_id = $2,
      envelope_digest = $3, signature = jsonb_build_object('credentialId', $4::text),
      expires_at = clock_timestamp() + interval '500 milliseconds' where approval_id = $1`,
      [approvalId, ownerPrincipal.userId, sha256("expired"), owner.authenticator.credentialId.toString("base64url")]);
    await expect.poll(async () => (await test.sql.query(
      "select expires_at <= clock_timestamp() as expired from publication_approvals where approval_id = $1", [approvalId])).rows[0].expired,
      { interval: 20, timeout: 5_000 }).toBe(true);
    await expect(consume(approvalId)).rejects.toMatchObject({ code: "expired" });
  });

  it.each(["nonce", "approver", "expiry"])("signs a different digest for another %s", async (part) => {
    const approvalId = await propose();
    const rows = await test.database.db.select().from(publicationApprovals).where(eq(publicationApprovals.approvalId, approvalId));
    const row = rows[0]!;
    const digest = approvalDigest(row, "usr_a", 1000);
    const other = {
      nonce: () => approvalDigest({ ...row, nonce: "other" }, "usr_a", 1000),
      approver: () => approvalDigest(row, "usr_b", 1000),
      expiry: () => approvalDigest(row, "usr_a", 2000),
    }[part]!();
    expect(other.equals(digest)).toBe(false);
  });

  it("is finished only by the session that began it", async () => {
    const approvalId = await propose();
    const { options } = (await owner.send("POST", "/approvals/options", { approvalId })).body;
    const elsewhere = new Browser(auth.handler);
    const { challenge } = (await elsewhere.send("GET", "/passkey/generate-authenticate-options")).body;
    expect((await elsewhere.send("POST", "/passkey/verify-authentication", { response: sign(challenge) })).status).toBe(200);
    const response = sign(options.challenge);
    expect((await elsewhere.send("POST", "/approvals/approve", { approvalId, response })).body).toEqual({ error: "step_up_failed" });
  });

  it("is not finished after the five-minute ceremony", async () => {
    const approvalId = await propose();
    const { options } = (await owner.send("POST", "/approvals/options", { approvalId })).body;
    await test.sql.query("update auth_verifications set expires_at = now() - interval '1 second' where identifier like $1", [`approval:${approvalId}:%`]);
    expect((await owner.send("POST", "/approvals/approve", { approvalId, response: sign(options.challenge) })).body).toEqual({ error: "step_up_failed" });
  });

  it("is not proposed by a disabled identity", async () => {
    const gone = await createAgentIdentity(test.database, ownerPrincipal, { name: "Gone", email: `${uid("a")}@example.test` });
    await disableUser(test.database, ownerPrincipal, gone);
    await expect(propose(gone)).rejects.toMatchObject({ code: "not_found" });
  });

  it("records the consumption against the same approval", async () => {
    const approvalId = await propose();
    await approve(approvalId);
    await consume(approvalId);
    const { rows } = await test.sql.query("select action from audit_log where target_id = $1 and outcome = 'allowed' order by id", [approvalId]);
    expect(rows.map((r) => r.action)).toEqual(["publication.propose", "publication.approve", "publication.consume_approval"]);
  });

  /** Another owner, whose authenticator counter a test can drive. */
  const counting = async (initialCounter?: number) => {
    const userId = await createConsoleUser(test.database, ownerPrincipal, { name: "Counting", email: `${uid("c")}@example.test`, role: "owner" });
    const browser = new Browser(auth.handler);
    await browser.enroll(await createEnrollmentInvite(test.database, ownerPrincipal, userId));
    browser.authenticator.counter = initialCounter;
    await browser.signIn();
    const stored = async () => Number((await test.sql.query("select counter from auth_passkeys where user_id = $1", [userId])).rows[0].counter);
    const begin = async (counter: number) => {
      const approvalId = await propose();
      const { options } = (await browser.send("POST", "/approvals/options", { approvalId })).body;
      browser.authenticator.counter = counter;
      const response = browser.authenticator.authenticate({ challenge: options.challenge, origin: ORIGIN, rpId: RP_ID });
      return () => browser.send("POST", "/approvals/approve", { approvalId, response });
    };
    return { userId, browser, stored, begin };
  };

  it("stores the counter an approval signed, and refuses one that does not increase", async () => {
    const { browser, stored, begin } = await counting();
    expect((await (await begin(7))()).status).toBe(200);
    expect(await stored()).toBe(7);
    expect((await (await begin(7))()).body).toEqual({ error: "step_up_failed" });
    expect((await (await begin(6))()).body).toEqual({ error: "step_up_failed" });
    expect((await browser.signIn()).status).toBe(401); // still signing 6
    expect(await stored()).toBe(7);
  });

  it("accepts a synced passkey, whose counter stays at zero", async () => {
    const { stored, begin } = await counting(0);
    for (let i = 0; i < 2; i++) expect((await (await begin(0))()).status).toBe(200);
    expect(await stored()).toBe(0);
  });

  it("never moves the counter back when a sign-in and an approval finish out of order", async () => {
    const { userId, stored, begin } = await counting();
    const finish = await begin(6);
    const signingIn = new pg.Client(test.connection());
    await signingIn.connect();
    try {
      // A sign-in with a later counter, stored but not yet committed.
      await signingIn.query("begin");
      await signingIn.query("update auth_passkeys set counter = 10 where user_id = $1", [userId]);
      const running = finish();
      for (let i = 0; i < 200; i++) {
        const { rows } = await test.sql.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'");
        if (rows.length > 0) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      await signingIn.query("commit");
      expect((await running).body).toEqual({ error: "step_up_failed" });
      // The other order: a sign-in that read the counter earlier writes its lower one last.
      await signingIn.query("update auth_passkeys set counter = 3 where user_id = $1", [userId]);
    } finally {
      await signingIn.end();
    }
    expect(await stored()).toBe(10);
  });
});
