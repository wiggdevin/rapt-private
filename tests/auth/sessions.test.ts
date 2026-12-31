import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  bootstrapFirstOwner,
  createConsoleUser,
  createEnrollmentInvite,
  createPlaneCAuth,
  pruneExpiredAuthRows,
  type AuthConfig,
  type HumanPrincipal,
  type PlaneCAuth,
} from "../../src/auth/index.js";
import { createBetterAuth } from "../../src/auth/better-auth.js";
import { uid } from "../db/fixtures.js";
import { describeWithDatabase } from "../db/support.js";
import { Browser, ORIGIN, RP_ID, testConfig } from "./support.js";

describeWithDatabase("sessions and enrolment", (test) => {
  let config: AuthConfig;
  let auth: PlaneCAuth;
  let ownerPrincipal: HumanPrincipal;

  const person = async () => {
    const userId = await createConsoleUser(test.database, ownerPrincipal, { name: "Person", email: `${uid("p")}@example.test`, role: "operator" });
    const invite = await createEnrollmentInvite(test.database, ownerPrincipal, userId);
    return { userId, invite, browser: new Browser(auth.handler), headers: { "x-enrollment-token": invite.token } };
  };
  const signedIn = async () => {
    const someone = await person();
    await someone.browser.enroll(someone.invite);
    expect((await someone.browser.signIn()).status).toBe(200);
    return someone;
  };
  const count = async (table: string, userId: string) => (await test.sql.query(`select 1 from ${table} where user_id = $1`, [userId])).rowCount;
  const status = async (browser: Browser) => (await browser.send("GET", "/session")).status;
  const unusedFor = (userId: string, age: string) => test.sql.query("update auth_sessions set last_seen_at = now() - $2::interval where user_id = $1", [userId, age]);
  const lastSeenSeconds = async (userId: string): Promise<number> =>
    (await test.sql.query("select extract(epoch from now() - last_seen_at)::int as s from auth_sessions where user_id = $1", [userId])).rows[0].s;
  /** Runs `work` while the database refuses or changes something, then removes what did it. */
  const during = async <T>(setUp: string, tearDown: string, work: () => Promise<T>): Promise<T> => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await test.sql.query(setUp);
    try {
      return await work();
    } finally {
      await test.sql.query(tearDown);
      log.mockRestore();
    }
  };
  const blockAudit = <T>(action: string, work: () => Promise<T>) =>
    during(`alter table audit_log add constraint test_block check (action <> '${action}') not valid`, "alter table audit_log drop constraint test_block", work);

  beforeAll(async () => {
    config = testConfig();
    auth = createPlaneCAuth(test.database, config);
    const owner = new Browser(auth.handler);
    await owner.enroll(await bootstrapFirstOwner(test.database, { name: "Owner", email: "owner@example.test" }));
    await owner.signIn();
    ownerPrincipal = await owner.principal(auth);
  });
  beforeEach(() => test.sql.query("delete from auth_rate_limits"));

  it("ends a session left unused for 30 minutes and removes it", async () => {
    const { userId, browser } = await signedIn();
    await unusedFor(userId, "29 minutes");
    expect(await status(browser)).toBe(200);
    await unusedFor(userId, "31 minutes");
    const together = await Promise.all(Array.from({ length: 5 }, () => status(browser)));
    expect(together).toEqual([401, 401, 401, 401, 401]);
    expect(await count("auth_sessions", userId)).toBe(0);
  });

  it("takes the idle limit from the configuration", async () => {
    const { userId, browser } = await signedIn();
    const strict = new Browser(createPlaneCAuth(test.database, { ...config, sessionIdleMinutes: 5 }).handler);
    for (const [name, value] of browser.cookies) strict.cookies.set(name, value);
    await unusedFor(userId, "6 minutes");
    expect(await status(strict)).toBe(401);
    expect(await count("auth_sessions", userId)).toBe(0);
  });

  it("notes that a session is in use at most once a minute", async () => {
    const { userId, browser } = await signedIn();
    await unusedFor(userId, "40 seconds");
    await status(browser);
    expect(await lastSeenSeconds(userId)).toBeGreaterThanOrEqual(40);
    await unusedFor(userId, "2 minutes");
    await status(browser);
    expect(await lastSeenSeconds(userId)).toBeLessThan(10);
  });

  it.each([
    ["a change that holds the session is under way, and still notes the use", "for key share", 0],
    ["the session row is locked, and leaves the note for later", "for update", 120],
  ])("answers at once while %s", async (_when, lock, age) => {
    const { userId, browser } = await signedIn();
    await unusedFor(userId, "2 minutes");
    await test.sql.query("begin");
    try {
      await test.sql.query(`select 1 from auth_sessions where user_id = $1 ${lock}`, [userId]);
      expect(await status(browser)).toBe(200);
    } finally {
      await test.sql.query("commit");
    }
    expect(Math.abs((await lastSeenSeconds(userId)) - age)).toBeLessThan(10);
  });

  it("ends a session after 12 hours however busy it is", async () => {
    const { userId, browser } = await signedIn();
    const { rows } = await test.sql.query("select extract(epoch from expires_at - created_at)::int as s from auth_sessions where user_id = $1", [userId]);
    expect(rows).toEqual([{ s: 12 * 3600 }]);
    await test.sql.query("update auth_sessions set expires_at = now() - interval '1 second' where user_id = $1", [userId]);
    expect(await status(browser)).toBe(401);
  });

  it("never extends or caches a session", async () => {
    expect(createBetterAuth(test.database, config).options.session).toMatchObject({ disableSessionRefresh: true, cookieCache: { enabled: false } });
    const { browser } = await signedIn();
    expect(browser.lastSetCookie.join()).not.toContain("session_data");
  });

  it("has better-auth itself refuse another origin", async () => {
    const { browser } = await signedIn();
    const request = browser.request("POST", "/sign-out", {}, { origin: "https://evil.example" });
    expect((await createBetterAuth(test.database, config).handler(request)).status).toBe(403);
  });

  it("names every cookie with the __Host- prefix on https", async () => {
    const { invite, browser } = await person();
    await browser.enroll(invite);
    await browser.send("GET", "/passkey/generate-authenticate-options");
    const challenge = browser.lastSetCookie;
    await browser.signIn();
    const cookies = [...challenge, ...browser.lastSetCookie];
    expect(cookies.some((c) => c.startsWith("__Host-rapt.session_token="))).toBe(true);
    for (const cookie of cookies) {
      expect(cookie).toMatch(/^__Host-rapt\./);
      for (const attribute of ["Secure", "Path=/"]) expect(cookie).toContain(attribute);
      expect(cookie).not.toContain("Domain=");
    }
    expect(await status(browser)).toBe(200);
    // A browser drops a clearing cookie for a __Host- name unless it carries the same attributes.
    await browser.send("POST", "/sign-out", {});
    const cleared = browser.lastSetCookie.find((c) => c.startsWith("__Host-rapt.session_token="));
    for (const attribute of ["Max-Age=0", "Secure", "Path=/"]) expect(cleared).toContain(attribute);
  });

  it("uses no prefix on a local http origin", async () => {
    const local = createBetterAuth(test.database, { ...config, origin: "http://localhost:3000", rpId: "localhost" });
    expect((await local.$context).authCookies.sessionToken.name).toBe("rapt.session_token");
  });

  it("gives no session to a person disabled with their passkey still in place", async () => {
    const { userId, invite, browser } = await person();
    await browser.enroll(invite);
    await test.sql.query("update auth_users set disabled_at = now() where id = $1", [userId]);
    expect((await browser.signIn()).status).toBe(401);
    expect(await count("auth_sessions", userId)).toBe(0);
  });

  it("asks for a discoverable, verified passkey and keeps challenges for five minutes", async () => {
    const { browser, headers } = await person();
    const register = await browser.send("GET", "/passkey/generate-register-options", undefined, headers);
    expect(register.body.rp.id).toBe(RP_ID);
    expect(register.body.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required" });
    const signIn = await browser.send("GET", "/passkey/generate-authenticate-options");
    expect(signIn.body).toMatchObject({ rpId: RP_ID, userVerification: "required" });
    const { rows } = await test.sql.query(
      "select extract(epoch from expires_at - created_at)::int as s from auth_verifications where value::jsonb ->> 'expectedChallenge' = any($1)",
      [[register.body.challenge, signIn.body.challenge]],
    );
    expect(rows).toEqual([{ s: 300 }, { s: 300 }]);
  });

  it("drops the registration data once enrolment is done", async () => {
    const { browser, headers } = await person();
    const { body } = await browser.send("GET", "/passkey/generate-register-options", undefined, headers);
    const stored = async () => (await test.sql.query("select 1 from auth_verifications where value::jsonb ->> 'expectedChallenge' = $1", [body.challenge])).rowCount;
    expect(await stored()).toBe(1);
    const response = browser.authenticator.register({ challenge: body.challenge, origin: ORIGIN, rpId: RP_ID });
    expect((await browser.send("POST", "/passkey/verify-registration", { response }, headers)).status).toBe(200);
    expect(await stored()).toBe(0);
  });

  it("starts no session at enrolment, even when asked to", async () => {
    const { userId, browser, headers } = await person();
    const { body } = await browser.send("GET", "/passkey/generate-register-options", undefined, headers);
    const response = browser.authenticator.register({ challenge: body.challenge, origin: ORIGIN, rpId: RP_ID });
    expect((await browser.send("POST", "/passkey/verify-registration", { response, createSession: true }, headers)).status).toBe(200);
    expect(browser.lastSetCookie.join()).not.toContain("session_token");
    expect(await count("auth_sessions", userId)).toBe(0);
  });

  it("lists nobody's passkeys in the sign-in options, also to someone signed in", async () => {
    const { browser } = await signedIn();
    const { body } = await browser.send("GET", "/passkey/generate-authenticate-options");
    expect(body.allowCredentials ?? []).toEqual([]);
  });

  it("records one enrolment row, with the role", async () => {
    const { userId, invite, browser } = await person();
    await browser.enroll(invite);
    const { rows } = await test.sql.query("select actor_role, outcome, target_type from audit_log where action = 'auth.enroll_passkey' and actor_id = $1", [userId]);
    expect(rows).toEqual([{ actor_role: "operator", outcome: "allowed", target_type: "passkey" }]);
  });

  it("stores no passkey when its audit row cannot be written", async () => {
    const { userId, invite, browser } = await person();
    const result = await blockAudit("auth.enroll_passkey", () => browser.enroll(invite));
    expect(result).toMatchObject({ status: 500, body: { error: "internal" } });
    expect(await count("auth_passkeys", userId)).toBe(0);
  });

  it("refuses a person disabled while their passkey was being checked", async () => {
    const { userId, invite, browser } = await person();
    const result = await during(
      `create function test_disable() returns trigger language plpgsql as $$ begin update auth_users set disabled_at = now() where id = new.user_id; return new; end $$;
       create trigger test_disable after update on auth_enrollment_invites for each row execute function test_disable()`,
      "drop function test_disable() cascade",
      () => browser.enroll(invite),
    );
    expect(result).toMatchObject({ status: 403, body: { error: "account_disabled" } });
    expect(await count("auth_passkeys", userId)).toBe(0);
  });

  it("refuses a passkey when a recovery replaced its invite while it was being checked", async () => {
    const { userId, invite, browser } = await person();
    const result = await during(
      `create function test_recover() returns trigger language plpgsql as $$ begin
         insert into auth_enrollment_invites (id, token_sha256, user_id, expires_at) values ('inv_recovery', repeat('a', 64), new.user_id, now() + interval '30 minutes');
         return new; end $$;
       create trigger test_recover after update on auth_enrollment_invites for each row execute function test_recover()`,
      "drop function test_recover() cascade; delete from auth_enrollment_invites where id = 'inv_recovery'",
      () => browser.enroll(invite),
    );
    expect(result).toMatchObject({ status: 403, body: { error: "invite_invalid" } });
    expect(await count("auth_passkeys", userId)).toBe(0);
    const { rows } = await test.sql.query("select outcome, reason_code from audit_log where action = 'auth.enroll_passkey' order by id desc limit 1");
    expect(rows).toEqual([{ outcome: "denied", reason_code: "invite_invalid" }]);
  });

  it("reports a sign-out as failed when the session survives it", async () => {
    const { userId, browser } = await signedIn();
    const result = await during(
      `create function test_keep() returns trigger language plpgsql as $$ begin return null; end $$;
       create trigger test_keep before delete on auth_sessions for each row execute function test_keep()`,
      "drop function test_keep() cascade",
      () => browser.send("POST", "/sign-out", {}),
    );
    expect(result).toMatchObject({ status: 500, body: { error: "internal" } });
    expect(browser.lastSetCookie).toEqual([]);
    expect(await count("auth_sessions", userId)).toBe(1);
    expect((await test.sql.query("select 1 from audit_log where action = 'auth.sign_out' and actor_id = $1", [userId])).rowCount).toBe(0);
  });

  it("signs out even when it cannot be recorded", async () => {
    const { userId, browser } = await signedIn();
    const result = await blockAudit("auth.sign_out", () => browser.send("POST", "/sign-out", {}));
    expect(result.status).toBe(200);
    expect(await count("auth_sessions", userId)).toBe(0);
    expect([...browser.cookies.keys()]).not.toContain("__Host-rapt.session_token");
  });

  it("lets an owner whose session has expired manage nobody", async () => {
    const owner = new Browser(auth.handler);
    await owner.enroll(await createEnrollmentInvite(test.database, ownerPrincipal, ownerPrincipal.userId));
    await owner.signIn();
    const stale = await owner.principal(auth);
    await test.sql.query("update auth_sessions set expires_at = now() - interval '1 second' where id = $1", [stale.sessionId]);
    await expect(createEnrollmentInvite(test.database, stale, stale.userId)).rejects.toMatchObject({ reason: "not_signed_in" });
  });

  it("keeps sign-in records to ids and codes", async () => {
    const { userId, browser } = await signedIn();
    await browser.send("POST", "/sign-out", {});
    const { rows } = await test.sql.query("select action, outcome, reason_code, request_id, details from audit_log where actor_id = $1 order by id", [userId]);
    expect(rows).toEqual(
      ["auth.enroll_passkey", "auth.sign_in", "auth.sign_out"].map((action) => ({ action, outcome: "allowed", reason_code: null, request_id: null, details: {} })),
    );
  });

  it.each(["signing out", "being disabled"])("leaves a request already admitted with its snapshot after %s", async (change) => {
    const { userId, browser } = await signedIn();
    const read = auth.guard.protect("auth.session", async (_request, admitted) => {
      if (change === "signing out") await browser.send("POST", "/sign-out", {});
      else await test.sql.query("update auth_users set disabled_at = now() where id = $1", [userId]);
      return new Response(admitted.role);
    });
    const request = browser.request("GET", "/session");
    expect(await (await read(request.clone())).text()).toBe("operator");
    expect((await read(request)).status).not.toBe(200);
  });

  it("leaves a request already admitted with its snapshot after losing the role", async () => {
    const { userId, browser } = await signedIn();
    const setRole = (role: string) => test.sql.query("update auth_users set role = $2 where id = $1", [userId, role]);
    await setRole("owner");
    const read = auth.guard.protect("auth.create_user", async (_request, admitted) => {
      await setRole("operator");
      return new Response(admitted.role);
    });
    const request = browser.request("GET", "/session");
    expect(await (await read(request.clone())).text()).toBe("owner");
    expect((await read(request)).status).toBe(403);
  });

  it("prunes what has expired or gone idle, and nothing else", async () => {
    const [idle, busy] = [await signedIn(), await signedIn()];
    await unusedFor(idle.userId, "45 minutes");
    await test.sql.query(`insert into auth_verifications (id, identifier, value, expires_at) values
      ('old', 'old', 'x', now() - interval '1 minute'), ('live', 'live', 'x', now() + interval '1 minute')`);
    await test.sql.query("insert into auth_rate_limits values ('old', 1, now() - interval '1 minute'), ('live', 1, now() + interval '1 minute')");
    const [expired, open] = [await person(), await person()];
    await test.sql.query("update auth_enrollment_invites set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' where user_id = $1", [expired.userId]);

    await pruneExpiredAuthRows(test.database, 60);
    expect(await count("auth_sessions", idle.userId)).toBe(1);
    await pruneExpiredAuthRows(test.database);
    expect(await count("auth_sessions", idle.userId)).toBe(0);
    expect(await count("auth_sessions", busy.userId)).toBe(1);
    expect(await count("auth_enrollment_invites", expired.userId)).toBe(0);
    expect(await count("auth_enrollment_invites", open.userId)).toBe(1);
    expect((await test.sql.query("select id from auth_verifications where id in ('old', 'live')")).rows).toEqual([{ id: "live" }]);
    expect((await test.sql.query("select key from auth_rate_limits where key in ('old', 'live')")).rows).toEqual([{ key: "live" }]);
  });
});
