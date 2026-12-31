import { beforeAll, beforeEach, expect, it } from "vitest";
import { consumeInvite, findInviteUser } from "../../src/auth/enrollment.js";
import {
  bootstrapFirstOwner,
  createAgentIdentity,
  createConsoleUser,
  createEnrollmentInvite,
  createPlaneCAuth,
  disableUser,
  revokePasskey,
  type HumanPrincipal,
  type PlaneCAuth,
} from "../../src/auth/index.js";
import { uid } from "../db/fixtures.js";
import { describeWithDatabase } from "../db/support.js";
import { Browser, testConfig } from "./support.js";

const address = () => `${uid("p")}@example.test`;

describeWithDatabase("managing people", (test) => {
  let auth: PlaneCAuth;
  let ownerPrincipal: HumanPrincipal;

  beforeAll(async () => {
    auth = createPlaneCAuth(test.database, testConfig());
    const owner = new Browser(auth.handler);
    await owner.enroll(await bootstrapFirstOwner(test.database, { name: "Owner", email: "owner@example.test" }));
    await owner.signIn();
    ownerPrincipal = await owner.principal(auth);
  });
  beforeEach(() => test.sql.query("delete from auth_rate_limits"));

  const add = (role: "owner" | "operator" = "operator") => createConsoleUser(test.database, ownerPrincipal, { name: "Person", email: address(), role });
  const signedIn = async (userId: string) => {
    const browser = new Browser(auth.handler);
    await browser.enroll(await createEnrollmentInvite(test.database, ownerPrincipal, userId));
    await browser.signIn();
    return { userId, browser, principal: await browser.principal(auth) };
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
    expect((await second.browser.send("GET", "/session")).status).toBe(401);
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

  it("gives an invite 30 minutes and will not spend it afterwards", async () => {
    const userId = await add();
    const invite = await createEnrollmentInvite(test.database, ownerPrincipal, userId);
    const life = await test.sql.query("select extract(epoch from expires_at - created_at)::int as s from auth_enrollment_invites where user_id = $1", [userId]);
    expect(life.rows).toEqual([{ s: 1800 }]);
    await test.sql.query("update auth_enrollment_invites set created_at = now() - interval '1 hour', expires_at = now() - interval '1 second' where user_id = $1", [userId]);
    expect(await consumeInvite(test.database.db, invite.token, userId)).toBe(false);
  });

  it("records each management change against the person's id", async () => {
    const userId = await add();
    await createEnrollmentInvite(test.database, ownerPrincipal, userId);
    await disableUser(test.database, ownerPrincipal, userId);
    const { rows } = await test.sql.query("select action, actor_id from audit_log where target_id = $1 and outcome = 'allowed' order by id", [userId]);
    const by = (action: string) => ({ action, actor_id: ownerPrincipal.userId });
    expect(rows).toEqual([by("auth.create_user"), by("auth.create_invite"), by("auth.disable_user")]);
  });
});

describeWithDatabase("bootstrapping when owners are disabled", (test) => {
  const first = { name: "Owner", email: "owner@example.test" };
  const disable = () => test.sql.query("update auth_users set disabled_at = now() where email = $1", [first.email]);
  beforeEach(() => test.sql.query("delete from auth_enrollment_invites; delete from auth_passkeys; delete from auth_users"));

  it("never invites a disabled address", async () => {
    await bootstrapFirstOwner(test.database, first);
    await disable();
    await test.sql.query("delete from auth_enrollment_invites");
    await expect(bootstrapFirstOwner(test.database, first)).rejects.toThrow(/No such enabled user/);
    expect((await test.sql.query("select 1 from auth_enrollment_invites")).rowCount).toBe(0);
  });

  it("does not count a disabled owner's passkey, so somebody can still get in", async () => {
    const auth = createPlaneCAuth(test.database, testConfig());
    await new Browser(auth.handler).enroll(await bootstrapFirstOwner(test.database, first));
    await expect(bootstrapFirstOwner(test.database, { name: "Next", email: "next@example.test" })).rejects.toThrow(/already enrolled/);
    await disable();
    await expect(bootstrapFirstOwner(test.database, first)).rejects.toThrow(/No such enabled user/);
    const invite = await bootstrapFirstOwner(test.database, { name: "Next", email: "next@example.test" });
    expect((await new Browser(auth.handler).enroll(invite)).status).toBe(200);
  });
});
