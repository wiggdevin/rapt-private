import { expect, it } from "vitest";
import { createGuard } from "../../src/auth/guard.js";
import { createEnrollmentInvite } from "../../src/auth/enrollment.js";
import { json } from "../../src/auth/principal.js";
import { seedUser } from "../db/fixtures.js";
import { describeWithDatabase } from "../db/support.js";
import { DatabaseUsageError } from "../../src/db/errors.js";
import type { PlaneCDatabase } from "../../src/db/client.js";
import { signIn } from "./fixtures.js";
import { ORIGIN } from "./support.js";

it.each([NaN, Infinity, -1, null, "60"])("rejects maxSessionAgeSeconds = %s before any lookup", async (value) => {
  const guard = createGuard({ database: {} as PlaneCDatabase, origin: ORIGIN, idleMinutes: 5, sessions: { read: async () => null } });
  await expect(guard.requireRole(new Request(ORIGIN), "auth.session", { maxSessionAgeSeconds: value as number }))
    .rejects.toBeInstanceOf(DatabaseUsageError);
});

describeWithDatabase("console guard", (test) => {
  const guardFor = (userId: string | null, sessionId = "s", createdAt = new Date()) =>
    createGuard({ database: test.database, origin: ORIGIN, idleMinutes: 5, sessions: { read: async () => (userId ? { sessionId, userId, createdAt } : null) } });
  const get = () => new Request(`${ORIGIN}/orders`);

  it("returns the person and their current role", async () => {
    const { userId, sessionId } = await signIn(test, "operator");
    const guard = guardFor(userId, sessionId);
    expect(await guard.requireRole(get(), "auth.session")).toMatchObject({ kind: "human", userId, role: "operator" });
    await expect(guard.requireRole(get(), "auth.create_user")).rejects.toMatchObject({ reason: "role_not_allowed", status: 403 });
    await test.sql.query("update auth_users set role = 'owner' where id = $1", [userId]);
    expect((await guard.requireRole(get(), "auth.create_user")).role).toBe("owner");
  });

  it("records who was refused and why", async () => {
    const userId = await seedUser(test.sql, "agent");
    await expect(guardFor(userId).requireRole(get(), "auth.session")).rejects.toMatchObject({ reason: "not_human" });
    const { rows } = await test.sql.query("select actor_kind, outcome, reason_code from audit_log where actor_id = $1", [userId]);
    expect(rows).toEqual([{ actor_kind: "agent", outcome: "denied", reason_code: "not_human" }]);
  });

  it("answers and records a denial that happens inside the handler, and passes other errors on", async () => {
    // The guard accepts this owner, but their session row is gone by the time the invite is made.
    const { userId, sessionId } = await signIn(test);
    const guard = guardFor(userId, sessionId);
    const invite = guard.protect("auth.create_invite", async (_request, person) => {
      await test.sql.query("delete from auth_sessions where id = $1", [sessionId]);
      return json(await createEnrollmentInvite(test.database, person, userId));
    });
    await expect(guard.protect("auth.create_invite", () => Promise.reject(new Error("bug")))(get())).rejects.toThrow("bug");
    const response = await invite(get());
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "not_signed_in" });
    const { rows } = await test.sql.query("select action, actor_kind, outcome, reason_code from audit_log where actor_id = $1 and outcome = 'denied'", [userId]);
    expect(rows).toEqual([{ action: "auth.create_invite", actor_kind: "human", outcome: "denied", reason_code: "not_signed_in" }]);
  });

  it("caps denial rows for all strangers together and for each person", async () => {
    await Promise.all(Array.from({ length: 80 }, () => guardFor(null).requireRole(get(), "auth.session").catch(() => null)));
    const { rows } = await test.sql.query("select count(*)::int as n from audit_log where actor_kind = 'anonymous'");
    expect(rows[0].n).toBe(60);
    // The cap is per person, so a noisy one hides nobody else.
    const [noisy, other] = [await seedUser(test.sql, "agent"), await seedUser(test.sql, "agent")];
    await Promise.all(Array.from({ length: 80 }, () => guardFor(noisy).requireRole(get(), "auth.session").catch(() => null)));
    await guardFor(other).requireRole(get(), "auth.session").catch(() => null);
    const counts = await test.sql.query("select actor_id as id, count(*)::int as n from audit_log where actor_id = any($1) group by 1", [[noisy, other]]);
    expect(Object.fromEntries(counts.rows.map((r) => [r.id, r.n]))).toEqual({ [noisy]: 60, [other]: 1 });
  });

  it("rechecks the configured idle limit even if the session reader returns an id", async () => {
    const { userId, sessionId } = await signIn(test);
    await test.sql.query("update auth_sessions set last_seen_at = now() - interval '6 minutes' where id = $1", [sessionId]);
    await expect(guardFor(userId, sessionId).requireRole(get(), "auth.session")).rejects.toMatchObject({ reason: "not_signed_in" });
  });

  it("can ask for a recent sign-in", async () => {
    const { userId, sessionId } = await signIn(test);
    const old = guardFor(userId, sessionId, new Date(Date.now() - 3_600_000));
    await expect(old.requireRole(get(), "auth.session", { maxSessionAgeSeconds: 600 })).rejects.toMatchObject({ reason: "reauthentication_required" });
    expect((await old.requireRole(get(), "auth.session")).userId).toBe(userId);
  });
});
