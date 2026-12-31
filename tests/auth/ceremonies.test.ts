import { sql } from "drizzle-orm";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  createAgentIdentity,
  createConsoleUser,
  createEnrollmentInvite,
  createPlaneCAuth,
  disableUser,
  pruneExpiredAuthRows,
  revokePasskey,
  type AuthConfig,
  type HumanPrincipal,
  type PlaneCAuth,
} from "../../src/auth/index.js";
import { CEREMONY_LIMITS } from "../../src/auth/handler.js";
import { clientNetwork } from "../../src/auth/rate-limit.js";
import { describeWithDatabase, expectRefused } from "../db/support.js";
import { seedInvite, uid } from "../db/fixtures.js";
import { bootstrap, Browser, ORIGIN, RP_ID, testConfig } from "./support.js";

describeWithDatabase("passkey enrolment and sign-in", (test) => {
  let config: AuthConfig;
  let auth: PlaneCAuth;
  let owner: Browser;
  let ownerPrincipal: HumanPrincipal;

  const person = async (role: "owner" | "operator" = "operator") => {
    const userId = await createConsoleUser(test.database, ownerPrincipal, { name: "Person", email: `${uid("p")}@example.test`, role });
    const invite = await createEnrollmentInvite(test.database, ownerPrincipal, userId);
    return { userId, invite, browser: new Browser(auth.handler) };
  };
  const audit = async (action: string, actorId: string | null) =>
    (await test.sql.query("select outcome, reason_code from audit_log where action = $1 and actor_id is not distinct from $2 order by id", [action, actorId])).rows;

  beforeAll(async () => {
    config = testConfig();
    auth = createPlaneCAuth(test.database, config);
    owner = new Browser(auth.handler);
    const first = await bootstrap(test, "Owner@example.test");
    const second = await bootstrap(test);
    expect(second.userId).toBe(first.userId);
    expect((await owner.enroll(first)).status).toBe(403); // replaced by the second invite
    expect((await owner.enroll(second)).body).toEqual({ enrolled: true });
    expect((await owner.signIn()).status).toBe(200);
    ownerPrincipal = await owner.principal(auth);
  });
  beforeEach(() => test.sql.query("delete from auth_rate_limits"));

  it("cannot bootstrap a second time", async () => {
    await expect(bootstrap(test, "intruder@example.test")).rejects.toThrow(/already enabled/);
  });

  it("signs in with a secure cookie, no token in the body and an audit row", async () => {
    const { userId, invite, browser } = await person();
    expect((await browser.enroll(invite)).status).toBe(200);
    expect((await browser.send("GET", "/session")).status).toBe(401); // enrolling is not signing in
    const signedIn = await browser.signIn();
    expect(signedIn.body).toEqual({ user: { id: userId, role: "operator" } });

    const cookie = browser.lastSetCookie.find((c) => c.includes("session_token"))!;
    expect(cookie).toMatch(/^__Host-rapt\./);
    for (const attribute of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) expect(cookie).toContain(attribute);
    const { rows } = await test.sql.query("select s.token, s.ip_address, p.user_id as passkey_owner from auth_sessions s join auth_passkeys p on p.id = s.passkey_id where s.user_id = $1", [userId]);
    expect(rows[0].passkey_owner).toBe(userId);
    expect(signedIn.text).not.toContain(rows[0].token);
    expect(rows[0].ip_address || null).toBeNull();

    expect((await browser.send("GET", "/session")).body.user).toEqual({ id: userId, role: "operator" });
    expect(await audit("auth.sign_in", userId)).toEqual([{ outcome: "allowed", reason_code: null }]);
    expect(await audit("auth.enroll_passkey", userId)).toEqual([{ outcome: "allowed", reason_code: null }]);
  });

  it("ends the session on sign-out", async () => {
    const { invite, browser } = await person();
    await browser.enroll(invite);
    await browser.signIn();
    const stolen = new Map(browser.cookies);
    expect((await browser.send("POST", "/sign-out", {})).status).toBe(200);
    for (const [name, value] of stolen) browser.cookies.set(name, value);
    expect((await browser.send("GET", "/session")).status).toBe(401);
  });

  it("ends a session once when two tabs sign out together", async () => {
    const { userId, invite, browser } = await person();
    await browser.enroll(invite);
    await browser.signIn();
    const requests = [browser.request("POST", "/sign-out", {}), browser.request("POST", "/sign-out", {})];
    const responses = await Promise.all(requests.map(auth.handler));
    expect(responses.map((response) => response.status).sort()).toEqual([200, 401]);
    expect((await test.sql.query("select 1 from auth_sessions where user_id = $1", [userId])).rowCount).toBe(0);
  });

  it("keeps the session deleted even if the sign-out audit fails", async () => {
    const { userId, invite, browser } = await person();
    await browser.enroll(invite);
    await browser.signIn();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await test.sql.query("alter table audit_log add constraint test_signout check (action <> 'auth.sign_out') not valid");
    try {
      expect((await browser.send("POST", "/sign-out", {})).status).toBe(200);
      expect((await test.sql.query("select 1 from auth_sessions where user_id = $1", [userId])).rowCount).toBe(0);
      expect(log).toHaveBeenCalledWith("auth: a sign-out was not recorded");
    } finally {
      await test.sql.query("alter table audit_log drop constraint test_signout");
      log.mockRestore();
    }
  });

  it("uses an invite once, even when six devices race", async () => {
    const { userId, invite } = await person();
    const results = await Promise.all(Array.from({ length: 6 }, () => new Browser(auth.handler).enroll(invite)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect((await test.sql.query("select 1 from auth_passkeys where user_id = $1", [userId])).rowCount).toBe(1);
  });

  it("does not let a session add a passkey without an invite", async () => {
    const before = (await test.sql.query("select 1 from auth_passkeys")).rowCount;
    expect((await owner.send("GET", "/passkey/generate-register-options")).status).toBe(403);
    expect((await owner.send("POST", "/passkey/verify-registration", { response: {}, createSession: true })).status).toBe(403);
    expect((await test.sql.query("select 1 from auth_passkeys")).rowCount).toBe(before);
  });

  it("does not let one person's invite finish another person's registration", async () => {
    const a = await person();
    const b = await person();
    const options = await a.browser.send("GET", "/passkey/generate-register-options", undefined, { "x-enrollment-token": a.invite.token });
    const response = a.browser.authenticator.register({ challenge: options.body.challenge, origin: ORIGIN, rpId: RP_ID });
    const result = await a.browser.send("POST", "/passkey/verify-registration", { response }, { "x-enrollment-token": b.invite.token });
    expect(result.status).toBe(401);
    expect((await test.sql.query("select 1 from auth_passkeys where user_id = any($1)", [[a.userId, b.userId]])).rowCount).toBe(0);
  });

  it("refuses an expired invite", async () => {
    const { userId, invite, browser } = await person();
    const token = await seedInvite(test.sql, userId, { expires_at: new Date(Date.now() + 500) });
    await expect.poll(async () => (await test.sql.query(
      "select expires_at <= clock_timestamp() as expired from auth_enrollment_invites where id = $1", [token])).rows[0].expired,
      { interval: 20, timeout: 5_000 }).toBe(true);
    expect((await browser.enroll({ ...invite, token })).body).toEqual({ error: "invite_invalid" });
  });

  it("refuses an unknown passkey, another site's signature, no user verification and a replay", async () => {
    const { invite, browser } = await person();
    expect((await browser.signIn()).status).toBe(401); // not enrolled
    await browser.enroll(invite);
    expect((await browser.signIn({ origin: "https://phish.example.test" })).status).toBe(401);
    expect((await browser.signIn({ userVerified: false })).status).toBe(401);

    const options = await browser.send("GET", "/passkey/generate-authenticate-options");
    const response = browser.authenticator.authenticate({ challenge: options.body.challenge, origin: ORIGIN, rpId: RP_ID });
    const challengeCookies = new Map(browser.cookies);
    expect((await browser.send("POST", "/passkey/verify-authentication", { response })).status).toBe(200);
    const replayer = new Browser(auth.handler);
    for (const [name, value] of challengeCookies) replayer.cookies.set(name, value);
    expect((await replayer.send("POST", "/passkey/verify-authentication", { response })).status).toBe(401);
    expect((await audit("auth.sign_in", null)).some((r) => r.outcome === "denied" && r.reason_code === "ceremony_failed")).toBe(true);
  });

  it("applies a disabled account and a revoked passkey to the very next request", async () => {
    const disabled = await person();
    await disabled.browser.enroll(disabled.invite);
    await disabled.browser.signIn();
    await disableUser(test.database, ownerPrincipal, disabled.userId);
    expect((await disabled.browser.send("GET", "/session")).status).toBe(401);
    expect((await disabled.browser.signIn()).status).toBe(401);

    const lost = await person();
    await lost.browser.enroll(lost.invite);
    await lost.browser.signIn();
    const key = async (userId: string) => (await test.sql.query("select id from auth_passkeys where user_id = $1", [userId])).rows[0].id as string;
    await revokePasskey(test.database, ownerPrincipal, await key(lost.userId));
    expect((await lost.browser.send("GET", "/session")).status).toBe(401);
    expect((await lost.browser.signIn()).status).toBe(401);
    await expect(revokePasskey(test.database, ownerPrincipal, await key(ownerPrincipal.userId))).rejects.toThrow(/last owner passkey/);
    expect((await owner.send("GET", "/session")).status).toBe(200);
  });

  const enrolledOwner = async () => {
    const { userId, invite, browser } = await person("owner");
    await browser.enroll(invite);
    await browser.signIn();
    const passkeyId: string = (await test.sql.query("select id from auth_passkeys where user_id = $1", [userId])).rows[0].id;
    return { userId, passkeyId, principal: await browser.principal(auth) };
  };

  it("cancels the invites a removed owner had issued", async () => {
    for (const remove of ["disable", "revoke"] as const) {
      const other = await enrolledOwner();
      const planted = await createEnrollmentInvite(test.database, other.principal, ownerPrincipal.userId);
      if (remove === "disable") await disableUser(test.database, ownerPrincipal, other.userId);
      else await revokePasskey(test.database, ownerPrincipal, other.passkeyId);
      expect((await new Browser(auth.handler).enroll(planted)).body, remove).toEqual({ error: "invite_invalid" });
    }
  });

  it("gives a revoked session nothing, even for requests that were already waiting", async () => {
    const [thief, target] = [await enrolledOwner(), await enrolledOwner()];
    // Hold the session so removal locks the people first, then waits to delete it.
    const holder = test.open({});
    const waiting = (count: number) => expect.poll(async () => (await test.sql.query(
      "select 1 from pg_stat_activity where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0"
    )).rowCount, { interval: 10, timeout: 3_000 }).toBe(count);
    let results: Promise<PromiseSettledResult<unknown>[]>;
    try {
      await holder.withTransaction(async (tx) => {
        await tx.execute(sql`select 1 from auth_sessions where id = ${thief.principal.sessionId} for update`);
        const revocation = revokePasskey(test.database, ownerPrincipal, thief.passkeyId);
        await waiting(1);
        results = Promise.allSettled([
          revocation,
          createEnrollmentInvite(test.database, thief.principal, target.userId),
          disableUser(test.database, thief.principal, target.userId),
          revokePasskey(test.database, thief.principal, target.passkeyId),
        ]);
        await waiting(4);
      }, { maxAttempts: 1 });
    } finally {
      await holder.close();
    }
    const [revoked, ...late] = await results!;
    expect(revoked).toMatchObject({ status: "fulfilled" });
    for (const result of late) expect(result).toMatchObject({ status: "rejected", reason: { reason: "not_signed_in" } });
    const { rows } = await test.sql.query("select 1 from auth_enrollment_invites where user_id = $1 and consumed_at is null", [target.userId]);
    expect(rows).toEqual([]);
  }, 15_000);

  it("lets only one of two owners removing each other succeed", async () => {
    const [a, b] = [await enrolledOwner(), await enrolledOwner()];
    const results = await Promise.allSettled([disableUser(test.database, a.principal, b.userId), disableUser(test.database, b.principal, a.userId)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const loser = results[0]!.status === "rejected" ? a : b;
    // Their old principal is worth nothing any more, whatever they try.
    await expect(createEnrollmentInvite(test.database, loser.principal, loser.userId)).rejects.toMatchObject({ reason: "account_disabled" });
  });

  it("never removes the last owner passkey, also when it belongs to the owner doing the removing", async () => {
    // Left over by the tests above: every other owner is put out of the way for a moment.
    const keep = await enrolledOwner();
    const last = await enrolledOwner();
    await test.sql.query("create temp table parked as select id from auth_users where role = 'owner' and disabled_at is null and id <> all($1)", [[keep.userId, last.userId]]);
    await test.sql.query("update auth_users set disabled_at = now() where id in (select id from parked)");
    try {
      await test.sql.query("delete from auth_passkeys where user_id = $1", [keep.userId]);
      await expect(disableUser(test.database, keep.principal, last.userId)).rejects.toMatchObject({ reason: "not_signed_in" });
      await expect(revokePasskey(test.database, last.principal, last.passkeyId)).rejects.toThrow(/last owner passkey/);
    } finally {
      await test.sql.query("update auth_users set disabled_at = null where id in (select id from parked)");
    }
  });

  it("leaves no session when the passkey is removed while it is signing in", async () => {
    const { userId, invite, browser } = await person();
    await browser.enroll(invite);
    const options = await browser.send("GET", "/passkey/generate-authenticate-options");
    const response = browser.authenticator.authenticate({ challenge: options.body.challenge, origin: ORIGIN, rpId: RP_ID });
    await test.sql.query("begin");
    await test.sql.query("delete from auth_passkeys where user_id = $1", [userId]);
    const signingIn = browser.send("POST", "/passkey/verify-authentication", { response });
    await new Promise((r) => setTimeout(r, 150));
    await test.sql.query("commit");
    expect((await signingIn).status).toBe(401);
    expect((await test.sql.query("select 1 from auth_sessions where user_id = $1", [userId])).rowCount).toBe(0);
  });

  it("gives an agent identity no way to enrol, and only owners manage people", async () => {
    const agentId = await createAgentIdentity(test.database, ownerPrincipal, { name: "Agent", email: `${uid("a")}@example.test` });
    await expectRefused(createEnrollmentInvite(test.database, ownerPrincipal, agentId), "auth_enrollment_invites_human_user_fk");
    const { invite, browser } = await person();
    await browser.enroll(invite);
    await browser.signIn();
    const operator = await browser.principal(auth);
    await expect(createEnrollmentInvite(test.database, operator, agentId)).rejects.toMatchObject({ reason: "role_not_allowed" });
    await expect(createConsoleUser(test.database, operator, { name: "x", email: "x@example.test", role: "owner" })).rejects.toMatchObject({ reason: "role_not_allowed" });
  });

  it("refuses cross-site and machine requests on every route", async () => {
    const browser = new Browser(auth.handler);
    const headers: Record<string, string>[] = [{ origin: "https://evil.example" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { authorization: "Bearer x" }, { "x-api-key": "x" }];
    for (const path of ["/passkey/verify-authentication", "/passkey/verify-registration", "/sign-out", "/approvals/approve"]) {
      for (const header of headers) expect((await browser.send("POST", path, {}, header)).status, path).toBe(403);
      const request = browser.request("POST", path, {});
      request.headers.delete("origin");
      expect((await auth.handler(request)).status).toBe(403);
    }
  });

  it("does not expose the rest of better-auth", async () => {
    for (const path of ["/sign-in/email", "/sign-up/email", "/sign-in/social", "/request-password-reset", "/update-user", "/change-email", "/delete-user", "/passkey/delete-passkey", "/passkey/update-passkey", "/revoke-sessions", "/__proto__"]) {
      expect((await owner.send("POST", path, { email: "x@example.test", password: "x" })).status, path).toBe(404);
    }
    for (const path of ["/get-session", "/list-sessions", "/ok", "/error", "/passkey/list-user-passkeys", "/passkey/../get-session", "//get-session"]) {
      expect((await owner.send("GET", path)).status, path).toBe(404);
    }
  });

  it("limits sign-in attempts per client and overall, and stores no address", async () => {
    let address = "203.0.113.7";
    const limited = new Browser(createPlaneCAuth(test.database, config, { clientAddress: () => address }).handler);
    const attempt = async () => (await limited.send("POST", "/passkey/verify-authentication", { response: {} })).status;
    for (let i = 0; i < CEREMONY_LIMITS.client.max; i++) expect(await attempt()).toBe(401);
    expect(await attempt()).toBe(429);
    address = "203.0.113.8";
    expect(await attempt()).toBe(401);
    const { rows } = await test.sql.query("select key from auth_rate_limits");
    expect(JSON.stringify(rows)).not.toContain("203.0.113");

    await test.sql.query("update auth_rate_limits set count = $1 where key = 'sign-in:backstop'", [CEREMONY_LIMITS.backstop.max]);
    expect(await attempt()).toBe(429);
    await test.sql.query("update auth_rate_limits set window_ends_at = now() - interval '1 second'");
    expect(await attempt()).toBe(401);
  });

  it("shares one limit between strangers without an address, which cannot block a valid invite", async () => {
    const stranger = new Browser(auth.handler);
    const { invite, browser } = await person();
    for (let i = 0; i < CEREMONY_LIMITS.shared.max; i++) await stranger.enroll({ ...invite, token: "wrong" });
    expect((await stranger.enroll({ ...invite, token: "wrong" })).status).toBe(429);
    expect((await browser.enroll(invite)).status).toBe(200);
    expect((await browser.signIn()).status).toBe(200); // another route, another limit
  });

  it("treats one IPv6 network as one client", () => {
    expect(clientNetwork("2001:db8:1:2:aaaa::1")).toBe(clientNetwork("2001:DB8:1:2:bbbb:cccc::9"));
    expect(clientNetwork("2001:db8:1:2::1")).not.toBe(clientNetwork("2001:db8:1:3::1"));
    expect(clientNetwork("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(clientNetwork("fe80::1%en0")).toBe(clientNetwork("fe80::2"));
  });

  it("refuses oversized and malformed bodies", async () => {
    const browser = new Browser(auth.handler);
    expect((await browser.send("POST", "/passkey/verify-authentication", { response: "x".repeat(70_000) })).status).toBe(400);
    expect((await browser.send("POST", "/passkey/verify-authentication", [])).status).toBe(400);
  });

  it("sends no session when the audit row cannot be written, and logs no detail", async () => {
    const { userId, invite, browser } = await person();
    await browser.enroll(invite);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await test.sql.query("alter table audit_log add constraint test_block check (action <> 'auth.sign_in') not valid");
    try {
      const result = await browser.signIn();
      expect(result).toMatchObject({ status: 500, body: { error: "internal" } });
      expect(browser.lastSetCookie).toEqual([]);
      expect(JSON.stringify(log.mock.calls)).not.toContain(userId);
    } finally {
      await test.sql.query("alter table audit_log drop constraint test_block");
      log.mockRestore();
    }
  });

  it("prunes only expired rows", async () => {
    const { userId, invite, browser } = await person();
    await browser.enroll(invite);
    await browser.signIn();
    await test.sql.query("update auth_sessions set expires_at = now() - interval '1 second' where user_id = $1", [userId]);
    await pruneExpiredAuthRows(test.database);
    expect((await test.sql.query("select 1 from auth_sessions where user_id = $1", [userId])).rowCount).toBe(0);
    expect((await owner.send("GET", "/session")).status).toBe(200);
  });
});
