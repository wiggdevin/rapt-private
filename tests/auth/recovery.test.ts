import { expect, it } from "vitest";
import { consumeInvite, findInviteUser, isInviteReplaced } from "../../src/auth/enrollment.js";
import {
  bootstrapFirstOwner, createConsoleUser, createEnrollmentInvite, createOwnerRecoveryInvite,
  disableUser, recoverOwner,
} from "../../src/auth/index.js";
import { PlaneCDatabase } from "../../src/db/client.js";
import { insert, passkeyRow, sha256, uid } from "../db/fixtures.js";
import { describeWithDatabase, expectRefused } from "../db/support.js";
import { signIn } from "./fixtures.js";

const owner = { name: "Owner", email: "owner@example.test" };
const reason = "lost_device";

describeWithDatabase("owner recovery", (test) => {
  it("refuses the application role, malformed requests and anyone except an enabled owner", async () => {
    const principal = await signIn(test);
    const { token, tokenSha256 } = createOwnerRecoveryInvite();
    expect(tokenSha256 === sha256(token)).toBe(true);
    const request = { ownerId: principal.userId, inviteTokenSha256: tokenSha256, reason };
    await expect(recoverOwner(test.database, request)).rejects.toThrow(/never as the application role/);
    const operator = await createConsoleUser(test.database, principal, { name: "Operator", email: "op@example.test", role: "operator" });
    const gone = await createConsoleUser(test.database, principal, { name: "Gone", email: "gone@example.test", role: "owner" });
    await disableUser(test.database, principal, gone);
    const direct = test.open({});
    try {
      await expect(recoverOwner(direct, { ...request, inviteTokenSha256: token })).rejects.toThrow(/Never pass the token/);
      await expect(recoverOwner(direct, { ...request, reason: "free text" })).rejects.toThrow(/reason must be a code/);
      for (const ownerId of [operator, gone, "usr_none"]) {
        await expect(recoverOwner(direct, { ...request, ownerId })).rejects.toThrow(/Only an enabled owner/);
      }
      expect((await test.sql.query("select 1 from auth_sessions where id = $1", [principal.sessionId])).rowCount).toBe(1);
    } finally {
      await direct.close();
    }
  });

  it("prevents another owner from replacing an active recovery invite", async () => {
    const actor = await signIn(test);
    const { userId } = await signIn(test);
    const { token, tokenSha256 } = createOwnerRecoveryInvite();
    const direct = test.open({});
    try {
      const { expiresAt } = await recoverOwner(direct, { ownerId: userId, inviteTokenSha256: tokenSha256, reason });
      await expect(createEnrollmentInvite(test.database, actor, userId)).rejects.toThrow(/active recovery invite/);
      expect(await findInviteUser(test.database.db, token)).toMatchObject({ id: userId });
      await signIn(test, "owner", { userId, token, expiresAt });
      expect((await createEnrollmentInvite(test.database, actor, userId)).userId).toBe(userId);
    } finally {
      await direct.close();
    }
  });

  it("waits for the people lock held on a different connection", async () => {
    const { userId } = await signIn(test);
    const direct = test.open({});
    try {
      await test.sql.query("begin");
      await test.sql.query("select pg_advisory_xact_lock(hashtext('rapt.auth.bootstrap'))");
      const pending = recoverOwner(direct, { ownerId: userId, inviteTokenSha256: createOwnerRecoveryInvite().tokenSha256, reason });
      try {
        await expect.poll(async () => (await test.sql.query(
          `select 1 from pg_locks where locktype = 'advisory' and not granted
           and pg_backend_pid() = any(pg_blocking_pids(pid))`)).rowCount, { interval: 10, timeout: 5_000 }).toBe(1);
      } finally {
        await test.sql.query("rollback");
        await expect(pending).resolves.toMatchObject({ userId, removedPasskeys: 1, endedSessions: 1 });
      }
    } finally {
      await direct.close();
    }
  });
});

describeWithDatabase("recovery before first enrollment", (test) => {
  it("closes bootstrap during recovery and after the invite is gone, even without any enrollment audit", async () => {
    const direct = test.open({});
    try {
      const first = await bootstrapFirstOwner(direct, owner);
      const request = { ownerId: first.userId, inviteTokenSha256: createOwnerRecoveryInvite().tokenSha256, reason };
      await recoverOwner(direct, request);
      expect(await isInviteReplaced(direct.db, first.token, first.userId)).toBe(true);
      await expect(bootstrapFirstOwner(direct, owner)).rejects.toThrow(/recovery/);
      await test.sql.query("delete from auth_enrollment_invites");
      await expect(bootstrapFirstOwner(direct, owner)).rejects.toThrow(/recovery/);
      await expect(bootstrapFirstOwner(direct, { ...owner, email: "another@example.test" })).rejects.toThrow(/already enabled/);
    } finally {
      await direct.close();
    }
  });
});

describeWithDatabase("recovery as a non-superuser owner", (test) => {
  it("removes sessions and passkeys, cancels spent invites in both directions and permits one new enrollment", async () => {
    const role = uid("recovery");
    // Give this disposable database and its sign-in tables a dedicated owner with no superuser rights.
    await test.sql.query(`create role ${role} nosuperuser in role rapt_app`);
    const direct = new PlaneCDatabase({ ...test.connection(), options: `-c role=${role}` });
    try {
      await test.sql.query(`alter database ${test.name} owner to ${role}`);
      for (const table of ["auth_users", "auth_passkeys", "auth_sessions", "auth_enrollment_invites"]) {
        await test.sql.query(`alter table ${table} owner to ${role}`);
      }
      const first = await bootstrapFirstOwner(direct, owner);
      const actor = await signIn(test, "owner", first);
      const other = await createConsoleUser(test.database, actor, { name: "Other", email: "other@example.test", role: "operator" });
      const issued = await createEnrollmentInvite(test.database, actor, other);
      const held = await createEnrollmentInvite(test.database, actor, actor.userId);
      const credential = uid("cred");
      expect(await consumeInvite(test.database.db, issued.token, other, uid("cred"))).toBe(true);
      expect(await consumeInvite(test.database.db, held.token, actor.userId, credential)).toBe(true);

      const { token, tokenSha256 } = createOwnerRecoveryInvite();
      const result = await recoverOwner(direct, { ownerEmail: " OWNER@example.test ", inviteTokenSha256: tokenSha256, reason });
      expect(result).toMatchObject({ userId: actor.userId, removedPasskeys: 1, endedSessions: 1 });
      for (const invite of [issued, held]) expect(await isInviteReplaced(direct.db, invite.token, invite.userId)).toBe(true);
      await expectRefused(insert(test.sql, "auth_passkeys", passkeyRow(actor.userId, credential)), "auth_passkeys_invite_required");
      expect((await test.sql.query("select 1 from auth_sessions")).rowCount).toBe(0);
      expect((await test.sql.query("select 1 from auth_passkeys")).rowCount).toBe(0);
      const audit = await test.sql.query("select target_id, reason_code, details from audit_log where action = 'auth.recover_owner'");
      expect(audit.rows).toEqual([{ target_id: actor.userId, reason_code: reason, details: { removed_passkeys: 1, ended_sessions: 1, withdrawn_approvals: 0 } }]);
      await expect(bootstrapFirstOwner(direct, owner)).rejects.toThrow(/recovery/);
      await signIn(test, "owner", { userId: actor.userId, expiresAt: result.expiresAt, token });
      expect(await findInviteUser(direct.db, token)).toBeNull();
      await expect(bootstrapFirstOwner(direct, owner)).rejects.toThrow(/recovery/);
    } finally {
      await direct.close();
      await test.sql.query(`reassign owned by ${role} to current_user`);
      await test.sql.query(`drop role ${role}`);
    }
  }, 15_000);
});
