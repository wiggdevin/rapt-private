import { sql } from "drizzle-orm";
import pg from "pg";
import { beforeAll, beforeEach, expect, it } from "vitest";
import {
  beginApproval,
  consumeApproval,
  createAgentIdentity,
  createConsoleUser,
  createEnrollmentInvite,
  createOwnerRecoveryInvite,
  createPlaneCAuth,
  denyPublication,
  disableUser,
  finishApproval,
  proposePublication,
  recoverOwner,
  revokePasskey,
  withdrawApproval,
  type HumanPrincipal,
  type PlaneCAuth,
  type PublicationEnvelope,
} from "../../src/auth/index.js";
import { PlaneCDatabase, type PlaneCTransaction, type TransactionOptions } from "../../src/db/client.js";
import { sha256, uid } from "../db/fixtures.js";
import { describeWithDatabase, expectRefused } from "../db/support.js";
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

/** A request that was admitted while the person had access, finishing after it ended. */
describeWithDatabase("access that ends while a request runs", (test) => {
  const config = { ...testConfig(), sessionIdleMinutes: 5 };
  const idle = { idleMinutes: config.sessionIdleMinutes };
  let auth: PlaneCAuth;
  let ownerPrincipal: HumanPrincipal;
  let agentId: string;

  beforeAll(async () => {
    auth = createPlaneCAuth(test.database, config);
    const owner = new Browser(auth.handler);
    await owner.enroll(await bootstrap(test));
    await owner.signIn();
    ownerPrincipal = await owner.principal(auth);
    agentId = await createAgentIdentity(test.database, ownerPrincipal, { name: "Agent", email: "agent@example.test" });
  });
  beforeEach(() => test.sql.query("delete from auth_rate_limits"));

  const signedIn = async (userId: string) => {
    const browser = new Browser(auth.handler);
    await browser.enroll(await createEnrollmentInvite(test.database, ownerPrincipal, userId));
    await browser.signIn();
    return { userId, browser, principal: await browser.principal(auth) };
  };
  const person = async (role: "owner" | "operator" = "owner") =>
    signedIn(await createConsoleUser(test.database, ownerPrincipal, { name: "Person", email: `${uid("p")}@example.test`, role }));
  const propose = () => proposePublication(test.database, { proposerId: agentId, envelope });
  /** Begins an approval and signs it, ready to be finished. */
  const signedApproval = async (who: { browser: Browser; principal: HumanPrincipal }) => {
    const approvalId = await propose();
    const { options } = await beginApproval(test.database, config, who.principal, approvalId);
    const response = who.browser.authenticator.authenticate({ challenge: options.challenge, origin: ORIGIN, rpId: RP_ID });
    return { approvalId, finish: () => finishApproval(test.database, config, who.principal, approvalId, response) };
  };
  const approved = async () => {
    const { approvalId, finish } = await signedApproval(await person());
    await finish();
    return approvalId;
  };
  const statusOf = async (approvalId: string) => (await test.sql.query("select status from publication_approvals where approval_id = $1", [approvalId])).rows[0].status;
  const ceremonies = async (approvalId: string) => (await test.sql.query("select 1 from auth_verifications where identifier like $1", [`approval:${approvalId}:%`])).rowCount;

  /** Runs `change` in another connection, and commits it once `work` is waiting for it or has finished without it. */
  async function whileUncommitted<T>(change: (client: pg.Client) => Promise<unknown>, work: () => Promise<T>): Promise<{ running: Promise<T> }> {
    const other = new pg.Client(test.connection());
    await other.connect();
    try {
      await other.query("begin");
      const beforeCommit = await change(other);
      let settled = false;
      const running = work();
      running.then(
        () => (settled = true),
        () => (settled = true),
      );
      for (let i = 0; i < 200 && !settled; i++) {
        const { rows } = await test.sql.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'");
        if (rows.length > 0) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      if (typeof beforeCommit === "function") await beforeCommit();
      await other.query("commit");
      return { running }; // wrapped, so that awaiting this does not await the work
    } finally {
      await other.end();
    }
  }

  it("uses the configured idle limit for every decision, including a pending step-up", async () => {
    const who = await person();
    const { approvalId, finish } = await signedApproval(who);
    const done = await approved();
    await test.sql.query("update auth_sessions set last_seen_at = now() - interval '6 minutes' where id = $1", [who.principal.sessionId]);
    const refused = { reason: "not_signed_in" };
    await expect(finish()).rejects.toMatchObject(refused);
    await expect(beginApproval(test.database, config, who.principal, approvalId)).rejects.toMatchObject(refused);
    await expect(denyPublication(test.database, who.principal, approvalId, idle)).rejects.toMatchObject(refused);
    await expect(withdrawApproval(test.database, who.principal, done, idle)).rejects.toMatchObject(refused);
    expect([await statusOf(approvalId), await statusOf(done)]).toEqual(["proposed", "approved"]);
  });

  it("withdraws only approvals signed with the removed credential", async () => {
    const first = await person();
    const second = await signedIn(first.userId);
    const lost = await signedApproval(first);
    const kept = await signedApproval(second);
    await lost.finish();
    await kept.finish();
    const { rows } = await test.sql.query("select passkey_id from auth_sessions where id = $1", [first.principal.sessionId]);
    await revokePasskey(test.database, ownerPrincipal, rows[0].passkey_id);
    expect([await statusOf(lost.approvalId), await statusOf(kept.approvalId)]).toEqual(["revoked", "approved"]);
  });

  it("recovers an owner with both spent and unused approvals and audits only the withdrawal", async () => {
    const who = await person();
    const spent = await signedApproval(who);
    const unused = await signedApproval(who);
    await spent.finish();
    await unused.finish();
    await test.database.withTransaction((tx) =>
      consumeApproval(tx, { approvalId: spent.approvalId, envelope, consumedBy: "publisher" }));
    const direct = test.open({});
    try {
      const result = await recoverOwner(direct, {
        ownerId: who.userId, inviteTokenSha256: createOwnerRecoveryInvite().tokenSha256, reason: "lost_device",
      });
      expect(result.withdrawnApprovals).toBe(1);
      expect([await statusOf(spent.approvalId), await statusOf(unused.approvalId)]).toEqual(["approved", "revoked"]);
      const { rows } = await test.sql.query("select details from audit_log where action = 'auth.recover_owner' and target_id = $1", [who.userId]);
      expect(rows).toMatchObject([{ details: { withdrawn_approvals: 1 } }]);
    } finally {
      await direct.close();
    }
  });

  // A retry would hide a deadlock. Require both connections to finish on their first attempt.
  class SingleAttempt extends PlaneCDatabase {
    override withTransaction<T>(work: (tx: PlaneCTransaction) => Promise<T>, options?: TransactionOptions) {
      return super.withTransaction(work, { ...options, maxAttempts: 1 });
    }
  }

  for (const operation of ["disableUser", "revokePasskey", "recoverOwner"] as const) {
    it.each(["consume", "restrict"])(operation + " vs consumeApproval when %s locks the owner first", async (first) => {
      const who = await person();
      const racing = await signedApproval(who);
      const unused = await signedApproval(who);
      await racing.finish();
      await unused.finish();
      const open = await propose();
      const { rows } = await test.sql.query("select passkey_id from auth_sessions where id = $1", [who.principal.sessionId]);
      const app = { ...test.connection(), options: "-c role=rapt_app" };
      const manager = new SingleAttempt(operation === "recoverOwner" ? test.connection() : app, { applicationName: "restrict" });
      const publisher = new SingleAttempt(app, { applicationName: "consume" });
      const restrict = () => {
        if (operation === "disableUser") return disableUser(manager, ownerPrincipal, who.userId);
        if (operation === "revokePasskey") return revokePasskey(manager, ownerPrincipal, rows[0].passkey_id);
        return recoverOwner(manager, { ownerId: who.userId, inviteTokenSha256: createOwnerRecoveryInvite().tokenSha256, reason: "lost_device" });
      };
      const spend = (tx: PlaneCTransaction) => consumeApproval(tx, { approvalId: racing.approvalId, envelope, consumedBy: "publisher" });
      const waiting = (name: string) => expect.poll(async () => (await test.sql.query(
        `select 1 from pg_stat_activity where datname = current_database() and application_name = $1
           and cardinality(pg_blocking_pids(pid)) > 0`, [name])).rowCount, { interval: 10, timeout: 3_000 }).toBe(1);

      let restriction: Promise<unknown>;
      try {
        if (first === "consume") {
          await publisher.withTransaction(async (tx) => {
            await spend(tx);
            restriction = restrict();
            await waiting("restrict");
          });
          await restriction!;
        } else {
          // Pause removal after the user lock, before the passkey and approval are touched.
          let consumption: Promise<void>;
          await test.database.withTransaction(async (tx) => {
            await tx.execute(sql`select 1 from auth_sessions where id = ${who.principal.sessionId} for update`);
            restriction = restrict();
            await waiting("restrict");
            consumption = publisher.withTransaction(spend);
            await waiting("consume");
          }, { maxAttempts: 1 });
          await Promise.all([restriction!, expect(consumption!).rejects.toMatchObject({ code: "not_approved" })]);
        }
        const spent = first === "consume";
        expect(await statusOf(racing.approvalId)).toBe(spent ? "approved" : "revoked");
        expect(await statusOf(unused.approvalId)).toBe("revoked");
        expect(await statusOf(open)).toBe("proposed");
        expect((await test.sql.query("select 1 from consumed_approvals where approval_id = $1", [racing.approvalId])).rowCount).toBe(spent ? 1 : 0);
        expect((await test.sql.query("select 1 from auth_passkeys where user_id = $1", [who.userId])).rowCount).toBe(0);
      } finally {
        await Promise.all([manager.close(), publisher.close()]);
      }
    }, 15_000);
  }

  it("does not approve after another of the person's passkeys was removed", async () => {
    const first = await person();
    const second = await signedIn(first.userId);
    const { approvalId, finish } = await signedApproval(second);
    const [key] = (await test.sql.query("select id from auth_passkeys where user_id = $1 order by created_at limit 1", [first.userId])).rows;
    await revokePasskey(test.database, ownerPrincipal, key.id);
    await expect(finish()).rejects.toMatchObject({ reason: "not_signed_in" });
    expect(await statusOf(approvalId)).toBe("proposed");
    expect(await ceremonies(approvalId)).toBe(0);
  });

  it("does not approve after sign-out", async () => {
    const who = await person();
    const { approvalId, finish } = await signedApproval(who);
    expect((await who.browser.send("POST", "/sign-out", {})).status).toBe(200);
    await expect(finish()).rejects.toMatchObject({ reason: "not_signed_in" });
    expect(await statusOf(approvalId)).toBe("proposed");
  });

  it("does not approve on an expired session, and the failed attempt still spends the ceremony", async () => {
    const who = await person();
    const { approvalId, finish } = await signedApproval(who);
    await test.sql.query("update auth_sessions set expires_at = now() - interval '1 second' where id = $1", [who.principal.sessionId]);
    await expect(finish()).rejects.toMatchObject({ reason: "not_signed_in" });
    expect(await ceremonies(approvalId)).toBe(0);
    await expect(beginApproval(test.database, config, who.principal, approvalId)).rejects.toMatchObject({ reason: "not_signed_in" });
    expect(await ceremonies(approvalId)).toBe(0);
  });

  it.each([
    ["role = 'operator'", "role_not_allowed"],
    ["disabled_at = now()", "account_disabled"],
  ])("neither begins nor finishes an approval after %s", async (change, reason) => {
    const who = await person();
    const { approvalId, finish } = await signedApproval(who);
    const next = await propose();
    await test.sql.query(`update auth_users set ${change} where id = $1`, [who.userId]);
    await expect(beginApproval(test.database, config, who.principal, next)).rejects.toMatchObject({ reason });
    expect(await ceremonies(next)).toBe(0);
    await expect(finish()).rejects.toMatchObject({ reason });
    expect(await statusOf(approvalId)).toBe("proposed");
  });

  it("waits for a sign-out in progress and then refuses", async () => {
    const who = await person();
    const { approvalId, finish } = await signedApproval(who);
    const { running } = await whileUncommitted((other) => other.query("delete from auth_sessions where id = $1", [who.principal.sessionId]), finish);
    await expect(running).rejects.toMatchObject({ reason: "not_signed_in" });
    expect(await statusOf(approvalId)).toBe("proposed");
  });

  it("does not let a disabled owner withdraw or deny", async () => {
    const [done, open] = [await approved(), await propose()];
    const gone = await person();
    await disableUser(test.database, ownerPrincipal, gone.userId);
    await expect(withdrawApproval(test.database, gone.principal, done, idle)).rejects.toMatchObject({ reason: "account_disabled" });
    await expect(denyPublication(test.database, gone.principal, open, idle)).rejects.toMatchObject({ reason: "account_disabled" });
    expect([await statusOf(done), await statusOf(open)]).toEqual(["approved", "proposed"]);
  });

  it("lets a demoted owner deny, as any person may, but not withdraw", async () => {
    const [done, open] = [await approved(), await propose()];
    const demoted = await person();
    await test.sql.query("update auth_users set role = 'operator' where id = $1", [demoted.userId]);
    await expect(withdrawApproval(test.database, demoted.principal, done, idle)).rejects.toMatchObject({ reason: "role_not_allowed" });
    await denyPublication(test.database, demoted.principal, open, idle);
    expect([await statusOf(done), await statusOf(open)]).toEqual(["approved", "denied"]);
  });

  it("does not let a signed-out session withdraw or deny", async () => {
    const [done, open] = [await approved(), await propose()];
    const who = await person();
    await who.browser.send("POST", "/sign-out", {});
    await expect(withdrawApproval(test.database, who.principal, done, idle)).rejects.toMatchObject({ reason: "not_signed_in" });
    await expect(denyPublication(test.database, who.principal, open, idle)).rejects.toMatchObject({ reason: "not_signed_in" });
  });

  it("never asks for a fresh sign-in to withdraw or deny", async () => {
    const [done, open] = [await approved(), await propose()];
    const who = await person();
    await test.sql.query("update auth_sessions set created_at = now() - interval '11 hours' where id = $1", [who.principal.sessionId]);
    await withdrawApproval(test.database, who.principal, done, idle);
    await denyPublication(test.database, who.principal, open, idle);
    expect([await statusOf(done), await statusOf(open)]).toEqual(["revoked", "denied"]);
  });

  it("never records an agent as the one who withdrew or denied", async () => {
    const [done, open] = [await approved(), await propose()];
    const as = (query: ReturnType<typeof sql>) => test.database.withTransaction((tx) => tx.execute(query));
    await expectRefused(
      as(sql`update publication_approvals set status = 'revoked', revoked_by = ${agentId} where approval_id = ${done}`),
      "publication_approvals_human_revoker_fk",
    );
    const other = await createAgentIdentity(test.database, ownerPrincipal, { name: "Agent 2", email: `${uid("a")}@example.test` });
    await expectRefused(
      as(sql`update publication_approvals set status = 'denied', approver_id = ${other} where approval_id = ${open}`),
      "publication_approvals_human_approver_fk",
    );
  });

  it("waits for a demotion or sign-out in progress before managing users", async () => {
    for (const [change, reason] of [
      ["update auth_users set role = 'operator' where id = $1", "role_not_allowed"],
      ["delete from auth_sessions where user_id = $1", "not_signed_in"],
    ] as const) {
      const who = await person();
      const target = await createConsoleUser(test.database, ownerPrincipal, { name: "Target", email: `${uid("t")}@example.test`, role: "operator" });
      const { running } = await whileUncommitted(
        (other) => other.query(change, [who.userId]),
        () => createEnrollmentInvite(test.database, who.principal, target),
      );
      await expect(running).rejects.toMatchObject({ reason });
    }
  });

  it("locks the person before removing their passkey, in the order an approval takes them", async () => {
    const who = await person();
    const [key] = (await test.sql.query("select id from auth_passkeys where user_id = $1", [who.userId])).rows;
    const { running } = await whileUncommitted(
      // What an approval in progress holds on its approver; it takes the passkey afterwards.
      async (other) => {
        await other.query("select 1 from auth_users where id = $1 for share", [who.userId]);
        // Still there and unlocked while the removal waits for the person.
        return async () => expect((await other.query("select 1 from auth_passkeys where id = $1 for no key update nowait", [key.id])).rowCount).toBe(1);
      },
      () => revokePasskey(test.database, ownerPrincipal, key.id),
    );
    await running;
  });
});
