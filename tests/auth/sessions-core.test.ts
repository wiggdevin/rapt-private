import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createBetterAuth, ENROLLMENT_HEADER, sessionReader } from "../../src/auth/better-auth.js";
import {
  assertPrincipalCurrent, bootstrapFirstOwner, createAgentIdentity, createConsoleUser,
  createEnrollmentInvite, isExhausted, pruneExpiredAuthRows, withinRateLimit,
  type CurrentPrincipalOptions, type HumanPrincipal,
} from "../../src/auth/index.js";
import { useSession } from "../../src/auth/maintenance.js";
import type { PlaneCDatabase, PlaneCTransaction } from "../../src/db/client.js";
import { DatabaseUsageError } from "../../src/db/errors.js";
import { seedUser } from "../db/fixtures.js";
import { describeWithDatabase } from "../db/support.js";
import { SoftwareAuthenticator } from "./authenticator.js";
import { ORIGIN, RP_ID, testConfig } from "./support.js";
import { signIn } from "./fixtures.js";

describe("runtime limits before any database access", () => {
  const database = {} as PlaneCDatabase;
  const tx = {} as PlaneCTransaction;
  const actor: HumanPrincipal = { kind: "human", userId: "owner", role: "owner", sessionId: "session", signedInAt: new Date() };

  it.each([0, -1, 1.5, 61, NaN])("rejects maxSessionMinutes = %s", async (maxSessionMinutes) => {
    await expect(assertPrincipalCurrent(tx, actor, ["owner"], { maxSessionMinutes })).rejects.toBeInstanceOf(DatabaseUsageError);
  });

  it.each([0, -1, 4, 5.5, 61, NaN, Infinity, null, "30"])("rejects idleMinutes = %s", async (value) => {
    const idleMinutes = value as number;
    await expect(assertPrincipalCurrent(tx, actor, ["owner"], { idleMinutes })).rejects.toBeInstanceOf(DatabaseUsageError);
    expect(() => sessionReader({} as ReturnType<typeof createBetterAuth>, database, idleMinutes)).toThrow(DatabaseUsageError);
    await expect(useSession(database, actor.sessionId, idleMinutes)).rejects.toBeInstanceOf(DatabaseUsageError);
    await expect(pruneExpiredAuthRows(database, idleMinutes)).rejects.toBeInstanceOf(DatabaseUsageError);
  });

  it("rejects a runtime null freshness override on every operation that adds access", async () => {
    const options = { maxSessionMinutes: null as unknown as number };
    const person = { name: "New", email: "new@example.test", role: "operator" as const };
    await expect(createConsoleUser(database, actor, person, options)).rejects.toBeInstanceOf(DatabaseUsageError);
    await expect(createAgentIdentity(database, actor, person, options)).rejects.toBeInstanceOf(DatabaseUsageError);
    await expect(createEnrollmentInvite(database, actor, actor.userId, options)).rejects.toBeInstanceOf(DatabaseUsageError);
  });
});

describeWithDatabase("current principals and sessions", (test) => {
  const current = (actor: HumanPrincipal, options?: CurrentPrincipalOptions) =>
    test.database.withTransaction((tx) => assertPrincipalCurrent(tx, actor, ["owner"], options));
  const idle = (actor: HumanPrincipal, seconds: number) =>
    test.sql.query("update auth_sessions set last_seen_at = clock_timestamp() - make_interval(secs => $2) where id = $1", [actor.sessionId, seconds]);

  it.each([1, 60])("allows a fresh session with a %i minute freshness requirement", async (maxSessionMinutes) => {
    await current(await signIn(test), { maxSessionMinutes });
  });

  it.each([undefined, 5, 60])("refuses idle sessions at the cutoff even for restrictions (idleMinutes = %s)", async (idleMinutes) => {
    const actor = await signIn(test);
    const seconds = (idleMinutes ?? 30) * 60;
    const options = { idleMinutes, maxSessionMinutes: null };
    await idle(actor, seconds - 10);
    await current(actor, options);
    await idle(actor, seconds);
    await expect(current(actor, options)).rejects.toMatchObject({ name: "AccessDeniedError", reason: "not_signed_in" });
    expect(await useSession(test.database, actor.sessionId, idleMinutes ?? 30)).toBe(false);
    expect((await test.sql.query("select 1 from auth_sessions where id = $1", [actor.sessionId])).rowCount).toBe(0);
  });

  it("checks the session owner and the stored principal kind", async () => {
    const first = await signIn(test);
    const second = await signIn(test);
    await expect(current({ ...first, sessionId: second.sessionId })).rejects.toMatchObject({ reason: "not_signed_in" });
    const agent = await seedUser(test.sql, "agent");
    await expect(current({ ...first, userId: agent })).rejects.toMatchObject({ reason: "not_human" });
  });

  it("notes usage at most once per minute and refuses absolute expiry", async () => {
    const actor = await signIn(test);
    const use = () => useSession(test.database, actor.sessionId, 30);
    const age = async () => (await test.sql.query(
      "select extract(epoch from clock_timestamp() - last_seen_at)::int as age from auth_sessions where id = $1", [actor.sessionId])).rows[0].age;
    await idle(actor, 90);
    expect(await use()).toBe(true);
    expect(await age()).toBeLessThan(10);
    await idle(actor, 20);
    expect(await use()).toBe(true);
    expect(await age()).toBeGreaterThanOrEqual(20);
    await test.sql.query("update auth_sessions set expires_at = now() where id = $1", [actor.sessionId]);
    await expect(current(actor)).rejects.toMatchObject({ reason: "not_signed_in" });
    expect(await use()).toBe(false);
  });

  it("prunes expired rows and respects the selected idle limit", async () => {
    const old = await signIn(test);
    const live = await signIn(test);
    await idle(old, 2700);
    await test.sql.query(`insert into auth_verifications (id, identifier, value, expires_at) values
      ('old', 'old', 'x', now() - interval '1 minute'), ('live', 'live', 'x', now() + interval '1 minute')`);
    await test.sql.query("insert into auth_rate_limits values ('old', 1, now() - interval '1 minute'), ('live', 1, now() + interval '1 minute')");
    await pruneExpiredAuthRows(test.database, 60);
    await current(old, { idleMinutes: 60 });
    await pruneExpiredAuthRows(test.database);
    await expect(current(old, { idleMinutes: 60 })).rejects.toMatchObject({ reason: "not_signed_in" });
    await current(live);
    expect((await test.sql.query("select id from auth_verifications")).rows).toEqual([{ id: "live" }]);
    expect((await test.sql.query("select key from auth_rate_limits where key in ('old','live')")).rows).toEqual([{ key: "live" }]);
  });

  it("counts parallel attempts against one rate limit", async () => {
    const limit = { max: 2, windowSeconds: 60 };
    const exhausted = () => isExhausted(test.database.db, "parallel", limit);
    expect(await exhausted()).toBe(false);
    const attempts = await Promise.all(Array.from({ length: 5 }, () => withinRateLimit(test.database.db, "parallel", limit)));
    expect(attempts.filter(Boolean)).toHaveLength(2);
    expect(await exhausted()).toBe(true);
  });
});

describeWithDatabase("Better Auth adapter", (test) => {
  it("binds the verified credential, lets the trigger finish enrollment and stores the session token verbatim", async () => {
    const direct = test.open({});
    const invite = await bootstrapFirstOwner(direct, { name: "Owner", email: "owner@example.test" }).finally(() => direct.close());
    const origin = "https://console.example.test";
    const rpId = "console.example.test";
    const auth = createBetterAuth(test.database, {
      origin, rpId, rpName: "Console", secret: randomBytes(32).toString("hex"), sessionIdleMinutes: 30,
    });
    const authenticator = new SoftwareAuthenticator();
    const cookies = (headers: Headers) => headers.getSetCookie().map((line) => line.split(";")[0]).join("; ");
    const headers = new Headers({ origin, [ENROLLMENT_HEADER]: invite.token });
    const registration = await auth.api.generatePasskeyRegistrationOptions({ headers, returnHeaders: true });
    headers.set("cookie", cookies(registration.headers));
    const key = await auth.api.verifyPasskeyRegistration({
      headers, body: { response: authenticator.register({ origin, rpId, challenge: registration.response.challenge }) },
    });
    const { rows } = await test.sql.query(
      `select i.enrolled_at is not null as enrolled, a.actor_id from auth_enrollment_invites i
       join audit_log a on a.details->>'invite_id' = i.id
       where i.credential_id = $1 and a.action = 'auth.enroll_passkey' and a.target_id = $2`,
      [authenticator.credentialId.toString("base64url"), key.id]);
    expect(rows).toEqual([{ enrolled: true, actor_id: invite.userId }]);
    expect((await test.sql.query("select 1 from auth_sessions")).rowCount).toBe(0);

    const options = await auth.api.generatePasskeyAuthenticationOptions({ headers: new Headers({ origin }), returnHeaders: true });
    const result = await auth.api.verifyPasskeyAuthentication({
      headers: new Headers({ origin, cookie: cookies(options.headers) }),
      body: { response: authenticator.authenticate({ origin, rpId, challenge: options.response.challenge }) },
      returnHeaders: true,
    });
    const { session } = result.response;
    const stored = await test.sql.query("select passkey_id, token = $2 as matches from auth_sessions where id = $1", [session.id, session.token]);
    expect(stored.rows).toEqual([{ passkey_id: key.id, matches: true }]);
    const reader = sessionReader(auth, test.database, 30);
    expect(await reader.read(new Headers({ cookie: cookies(result.headers) }))).toMatchObject({ sessionId: session.id, userId: invite.userId });
  });
});

describeWithDatabase("session.create.before", (test) => {
  it.each(["disabled", "registration"])("rejects session creation for %s", async (scenario) => {
    const owner = await signIn(test);
    const userId = await createConsoleUser(test.database, owner, { name: "Person", email: scenario + "@example.test", role: "operator" });
    const invite = await createEnrollmentInvite(test.database, owner, userId);
    const auth = createBetterAuth(test.database, testConfig());
    const device = new SoftwareAuthenticator();
    const cookies = (headers: Headers) => headers.getSetCookie().map((line) => line.split(";")[0]).join("; ");
    const headers = new Headers({ origin: ORIGIN, [ENROLLMENT_HEADER]: invite.token });
    const options = await auth.api.generatePasskeyRegistrationOptions({ headers, returnHeaders: true });
    headers.set("cookie", cookies(options.headers));
    const response = device.register({ origin: ORIGIN, rpId: RP_ID, challenge: options.response.challenge });
    const refused = { status: "FORBIDDEN", body: { message: "account_not_allowed" } };
    if (scenario === "registration") {
      await expect(auth.api.verifyPasskeyRegistration({ headers, body: { response, createSession: true } })).rejects.toMatchObject(refused);
    } else {
      await auth.api.verifyPasskeyRegistration({ headers, body: { response } });
      // Keep the key so a valid assertion reaches the session hook.
      await test.sql.query("update auth_users set disabled_at = now() where id = $1", [userId]);
      const challenge = await auth.api.generatePasskeyAuthenticationOptions({ headers: new Headers({ origin: ORIGIN }), returnHeaders: true });
      await expect(auth.api.verifyPasskeyAuthentication({
        headers: new Headers({ origin: ORIGIN, cookie: cookies(challenge.headers) }),
        body: { response: device.authenticate({ origin: ORIGIN, rpId: RP_ID, challenge: challenge.response.challenge }) },
      })).rejects.toMatchObject(refused);
    }
    expect((await test.sql.query("select 1 from auth_sessions where user_id = $1", [userId])).rowCount).toBe(0);
  });
});
