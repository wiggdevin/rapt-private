import { afterAll, beforeAll, expect, it } from "vitest";
import { consumeInvite, findInviteUser, isInviteReplaced, storeInvite } from "../../src/auth/enrollment.js";
import {
  assertPrincipalCurrent,
  bootstrapFirstOwner,
  createAgentIdentity,
  createConsoleUser,
  createEnrollmentInvite,
  disableUser,
  revokePasskey,
  type HumanPrincipal,
} from "../../src/auth/index.js";
import type { PlaneCDatabase } from "../../src/db/client.js";
import { insert, passkeyRow, sha256, uid } from "../db/fixtures.js";
import { describeWithDatabase, expectRefused } from "../db/support.js";
import { enroll, signIn } from "./fixtures.js";

const address = () => `${uid("p")}@example.test`;

describeWithDatabase("managing people", (test) => {
  let ownerPrincipal: HumanPrincipal;
  beforeAll(async () => {
    ownerPrincipal = await signIn(test);
  });

  const add = (role: "owner" | "operator" = "operator") => createConsoleUser(test.database, ownerPrincipal, { name: "Person", email: address(), role });
  const signedIn = async (userId: string) => {
    const { rows } = await test.sql.query("select role from auth_users where id = $1", [userId]);
    const invite = await createEnrollmentInvite(test.database, ownerPrincipal, userId);
    return { userId, principal: await signIn(test, rows[0].role, invite) };
  };
  const passkeyOf = async (userId: string): Promise<string> => (await test.sql.query("select id from auth_passkeys where user_id = $1 order by created_at limit 1", [userId])).rows[0].id;

  it("refuses anyone but an owner by rejecting, never by throwing", async () => {
    const operator = await signedIn(await add());
    const target = await add();
    const calls = [
      () => createConsoleUser(test.database, operator.principal, { name: "x", email: address(), role: "owner" }),
      () => createAgentIdentity(test.database, operator.principal, { name: "x", email: address() }),
      () => createEnrollmentInvite(test.database, operator.principal, target),
      () => disableUser(test.database, operator.principal, target),
      () => revokePasskey(test.database, operator.principal, "pk_none"),
    ];
    for (const call of calls) await expect(call()).rejects.toMatchObject({ name: "AccessDeniedError", reason: "role_not_allowed" });
  });

  it("creates people, agents and invites while another connection holds the people lock", async () => {
    await test.sql.query("begin");
    try {
      await test.sql.query("select pg_advisory_xact_lock(hashtext('rapt.auth.bootstrap'))");
      const person = await add();
      await createAgentIdentity(test.database, ownerPrincipal, { name: "Agent", email: address() });
      const invite = await createEnrollmentInvite(test.database, ownerPrincipal, person);
      expect(invite.userId).toBe(person);
    } finally {
      await test.sql.query("rollback");
    }
  });

  it("asks for a recent sign-in to add access, never to take it away", async () => {
    const stale = await signedIn(await add("owner"));
    const [target, other] = [await add(), await signedIn(await add())];
    await test.sql.query("update auth_sessions set created_at = now() - interval '16 minutes' where id = $1", [stale.principal.sessionId]);
    const user = () => ({ name: "x", email: address(), role: "operator" as const });
    const refused = { reason: "reauthentication_required" };
    await expect(createConsoleUser(test.database, stale.principal, user())).rejects.toMatchObject(refused);
    await expect(createAgentIdentity(test.database, stale.principal, user())).rejects.toMatchObject(refused);
    await expect(createEnrollmentInvite(test.database, stale.principal, target)).rejects.toMatchObject(refused);
    const longer = { maxSessionMinutes: 20 };
    await createConsoleUser(test.database, stale.principal, user(), longer);
    await createAgentIdentity(test.database, stale.principal, user(), longer);
    await createEnrollmentInvite(test.database, stale.principal, target, longer);

    await revokePasskey(test.database, stale.principal, await passkeyOf(other.userId));
    await disableUser(test.database, stale.principal, target);
  });

  it.each([
    ["a role that changed since sign-in", "update auth_users set role = 'operator' where id = $1", "role_not_allowed"],
    ["an expired session", "update auth_sessions set expires_at = now() - interval '1 second' where user_id = $1", "not_signed_in"],
  ])("refuses %s", async (_title, change, reason) => {
    const second = await signedIn(await add("owner"));
    const target = await add();
    await test.sql.query(change, [second.userId]);
    await expect(createEnrollmentInvite(test.database, second.principal, target)).rejects.toMatchObject({ reason });
    await expect(disableUser(test.database, second.principal, target)).rejects.toMatchObject({ reason });
  });

  it("does not let an owner disable themselves, even with another owner", async () => {
    await signedIn(await add("owner"));
    await expect(disableUser(test.database, ownerPrincipal, ownerPrincipal.userId)).rejects.toThrow(/cannot disable their own account/);
  });

  it("ends every session of a person when one of their passkeys is removed", async () => {
    const userId = await add("owner");
    await signedIn(userId);
    const second = await signedIn(userId);
    await revokePasskey(test.database, ownerPrincipal, await passkeyOf(userId));
    expect((await test.sql.query("select 1 from auth_sessions where user_id = $1", [second.userId])).rowCount).toBe(0);
  });

  it("reports account_disabled even after disable removed the session", async () => {
    const { principal } = await signedIn(await add("owner"));
    await disableUser(test.database, ownerPrincipal, principal.userId);
    await expect(test.database.withTransaction((tx) => assertPrincipalCurrent(tx, principal, ["owner"])))
      .rejects.toMatchObject({ reason: "account_disabled" });
  });

  it("never records a successful disable for a missing or already disabled user", async () => {
    const id = await add();
    await disableUser(test.database, ownerPrincipal, id);
    const targets = [id, uid("missing")];
    for (const target of targets) {
      await expect(disableUser(test.database, ownerPrincipal, target)).rejects.toThrow("No such enabled user");
    }
    const { rows } = await test.sql.query(
      "select target_id from audit_log where action = 'auth.disable_user' and outcome = 'allowed' and target_id = any($1)", [targets]);
    expect(rows).toEqual([{ target_id: id }]);
  });

  it("issues no invite for a disabled person", async () => {
    const userId = await add();
    await disableUser(test.database, ownerPrincipal, userId);
    await expect(createEnrollmentInvite(test.database, ownerPrincipal, userId)).rejects.toThrow(/No such enabled user/);
    expect((await test.sql.query("select 1 from auth_enrollment_invites where user_id = $1", [userId])).rowCount).toBe(0);
  });

  it("does not honour an invite held by a person disabled since", async () => {
    const userId = await add();
    const invite = await createEnrollmentInvite(test.database, ownerPrincipal, userId);
    await test.sql.query("update auth_users set disabled_at = now() where id = $1", [userId]);
    expect(await findInviteUser(test.database.db, invite.token)).toBeNull();
  });

  it("gives an invite 30 minutes and spends it once on one credential", async () => {
    const userId = await add();
    const invite = await createEnrollmentInvite(test.database, ownerPrincipal, userId);
    const life = await test.sql.query("select extract(epoch from expires_at - created_at)::int as s from auth_enrollment_invites where user_id = $1", [userId]);
    expect(life.rows[0].s).toBeGreaterThanOrEqual(1795);
    expect(life.rows[0].s).toBeLessThanOrEqual(1800);
    const spend = () => consumeInvite(test.database.db, invite.token, userId, uid("cred"));
    expect((await Promise.all([spend(), spend()])).sort()).toEqual([false, true]);
    expect(await findInviteUser(test.database.db, invite.token)).toBeNull();
  });

  it("uses the insert trigger to cancel open and spent invites without changing their spend state", async () => {
    const userId = await add();
    const issue = () => createEnrollmentInvite(test.database, ownerPrincipal, userId);
    const first = await issue();
    const second = await issue();
    const credential = uid("cred");
    expect(await isInviteReplaced(test.database.db, first.token, userId)).toBe(true);
    expect(await findInviteUser(test.database.db, first.token)).toBeNull();
    expect(await consumeInvite(test.database.db, first.token, userId, credential)).toBe(false);
    expect(await consumeInvite(test.database.db, second.token, userId, credential)).toBe(true);
    const third = await issue();
    const { rows } = await test.sql.query(
      `select cancelled_at is not null as cancelled, consumed_at is not null as spent, credential_id
       from auth_enrollment_invites where user_id = $1 order by created_at`, [userId]);
    expect(rows).toEqual([
      { cancelled: true, spent: false, credential_id: null },
      { cancelled: true, spent: true, credential_id: credential },
      { cancelled: false, spent: false, credential_id: null },
    ]);
    await expectRefused(insert(test.sql, "auth_passkeys", passkeyRow(userId, credential)), "auth_passkeys_invite_required");
    await enroll(test, third);
    expect(await isInviteReplaced(test.database.db, second.token, userId)).toBe(true);
    expect(await isInviteReplaced(test.database.db, third.token, userId)).toBe(false);
  });

  it("refuses duplicate digests and leaves the current invite open", async () => {
    const userId = await add();
    const old = await createEnrollmentInvite(test.database, ownerPrincipal, userId);
    const current = await createEnrollmentInvite(test.database, ownerPrincipal, userId);
    await expectRefused(test.database.withTransaction((tx) =>
      storeInvite(tx, userId, sha256(old.token), ownerPrincipal.userId)), "auth_enrollment_invites_token_idx");
    expect(await findInviteUser(test.database.db, current.token)).toMatchObject({ id: userId });
  });

  it("records each management change against the person's id", async () => {
    const userId = await add();
    await createEnrollmentInvite(test.database, ownerPrincipal, userId);
    await disableUser(test.database, ownerPrincipal, userId);
    const { rows } = await test.sql.query("select action, actor_id from audit_log where target_id = $1 and outcome = 'allowed' and actor_kind = 'human' order by id", [userId]);
    const by = (action: string) => ({ action, actor_id: ownerPrincipal.userId });
    expect(rows).toEqual([by("auth.create_user"), by("auth.create_invite"), by("auth.disable_user")]);
  });
});

describeWithDatabase("first owner", (test) => {
  const first = { name: "Owner", email: "owner@example.test" };
  const other = { name: "Next", email: "other@example.test" };
  let owner: PlaneCDatabase;
  beforeAll(() => { owner = test.open({}); });
  afterAll(async () => { await owner?.close(); });

  it("refuses the application role and rolls back the new person", async () => {
    await expectRefused(bootstrapFirstOwner(test.database, first), "auth_enrollment_invites_operator_only");
    expect((await test.sql.query("select 1 from auth_users")).rowCount).toBe(0);
  });

  it("allows only a normalized match to replace a first invite and closes bootstrap permanently on enrollment", async () => {
    const initial = await bootstrapFirstOwner(owner, first);
    await expect(bootstrapFirstOwner(owner, other)).rejects.toThrow(/already enabled/);
    const replacement = await bootstrapFirstOwner(owner, { ...first, email: " OWNER@example.test " });
    expect(replacement.userId).toBe(initial.userId);
    expect(await isInviteReplaced(owner.db, initial.token, initial.userId)).toBe(true);
    const principal = await signIn(test, "owner", replacement);
    const key = (await test.sql.query("select passkey_id from auth_sessions where id = $1", [principal.sessionId])).rows[0].passkey_id;
    const audit = await test.sql.query(
      "select actor_id, outcome from audit_log where action = 'auth.enroll_passkey' and target_id = $1", [key]);
    expect(audit.rows).toEqual([{ actor_id: initial.userId, outcome: "allowed" }]);
    await expect(bootstrapFirstOwner(owner, first)).rejects.toThrow(/already enrolled/);
    await expect(revokePasskey(test.database, principal, key)).rejects.toThrow(/last owner passkey/);
    await test.sql.query("delete from auth_passkeys");
    await test.sql.query("delete from auth_enrollment_invites");
    await expect(bootstrapFirstOwner(owner, first)).rejects.toThrow(/already enrolled/);
    await expect(bootstrapFirstOwner(owner, other)).rejects.toThrow(/already enabled/);
  });
});

describeWithDatabase("concurrent first owners", (test) => {
  it("lets only one address initialize and never invites a disabled address", async () => {
    const owner = test.open({});
    try {
      const attempts = await Promise.allSettled(["one", "two"].map((name) =>
        bootstrapFirstOwner(owner, { name, email: name + "@example.test" })));
      expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
      const { rows } = await test.sql.query("update auth_users set disabled_at = now() returning email");
      expect(rows).toHaveLength(1);
      await expect(bootstrapFirstOwner(owner, { name: "Owner", email: rows[0].email })).rejects.toThrow(/No such enabled user/);
      await bootstrapFirstOwner(owner, { name: "Next", email: address() });
    } finally {
      await owner.close();
    }
  });
});
