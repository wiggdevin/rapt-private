import { expect, it } from "vitest";
import { createGuard } from "../../src/auth/guard.js";
import { runAgentDenialDrill } from "../../src/auth/testing.js";
import { createEnrollmentInvite } from "../../src/auth/enrollment.js";
import { json } from "../../src/auth/principal.js";
import { seedUser } from "../db/fixtures.js";
import { describeWithDatabase } from "../db/support.js";
import { ORIGIN } from "./support.js";

describeWithDatabase("console guard", (test) => {
  const guardFor = (userId: string | null, createdAt = new Date()) =>
    createGuard({ database: test.database, origin: ORIGIN, sessions: { read: async () => (userId ? { sessionId: "s", userId, createdAt } : null) } });
  const get = () => new Request(`${ORIGIN}/orders`);

  it("returns the person and their current role", async () => {
    const userId = await seedUser(test.sql, "operator");
    const guard = guardFor(userId);
    expect(await guard.requireHuman(get())).toMatchObject({ kind: "human", userId, role: "operator" });
    await expect(guard.requireRole(get(), ["owner"])).rejects.toMatchObject({ reason: "role_not_allowed", status: 403 });
    await test.sql.query("update auth_users set role = 'owner' where id = $1", [userId]);
    expect((await guard.requireRole(get(), ["owner"])).role).toBe("owner");
  });

  it("records who was refused and why", async () => {
    const userId = await seedUser(test.sql, "agent");
    await expect(guardFor(userId).requireHuman(get())).rejects.toMatchObject({ reason: "not_human" });
    const { rows } = await test.sql.query("select actor_kind, outcome, reason_code from audit_log where actor_id = $1", [userId]);
    expect(rows).toEqual([{ actor_kind: "agent", outcome: "denied", reason_code: "not_human" }]);
  });

  it("answers and records a denial that happens inside the handler, and passes other errors on", async () => {
    // The guard accepts this owner, but their session row is gone by the time the invite is made.
    const userId = await seedUser(test.sql, "owner");
    const guard = guardFor(userId);
    const invite = guard.protect(["owner"], async (_request, person) => json(await createEnrollmentInvite(test.database, person, userId)));
    const response = await invite(get());
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "not_signed_in" });
    const { rows } = await test.sql.query("select action, actor_kind, outcome, reason_code from audit_log where actor_id = $1", [userId]);
    expect(rows).toEqual([{ action: "access.check", actor_kind: "human", outcome: "denied", reason_code: "not_signed_in" }]);
    await expect(guard.protect(["owner"], () => Promise.reject(new Error("bug")))(get())).rejects.toThrow("bug");
  });

  it("caps denial rows for all strangers together and for each person", async () => {
    await Promise.all(Array.from({ length: 80 }, () => guardFor(null).requireHuman(get()).catch(() => null)));
    const { rows } = await test.sql.query("select count(*)::int as n from audit_log where actor_kind = 'anonymous'");
    expect(rows[0].n).toBe(60);
    // The cap is per person, so a noisy one hides nobody else.
    const [noisy, other] = [await seedUser(test.sql, "agent"), await seedUser(test.sql, "agent")];
    await Promise.all(Array.from({ length: 80 }, () => guardFor(noisy).requireHuman(get()).catch(() => null)));
    await guardFor(other).requireHuman(get()).catch(() => null);
    const counts = await test.sql.query("select actor_id as id, count(*)::int as n from audit_log where actor_id = any($1) group by 1", [[noisy, other]]);
    expect(Object.fromEntries(counts.rows.map((r) => [r.id, r.n]))).toEqual({ [noisy]: 60, [other]: 1 });
  });

  it("can ask for a recent sign-in", async () => {
    const userId = await seedUser(test.sql, "owner");
    const old = guardFor(userId, new Date(Date.now() - 3_600_000));
    await expect(old.requireHuman(get(), { maxSessionAgeSeconds: 600 })).rejects.toMatchObject({ reason: "reauthentication_required" });
    expect((await old.requireHuman(get())).userId).toBe(userId);
  });

  it("agent denial drill passes a guarded handler and catches an unguarded or closed one", async () => {
    const createRequest = () => new Request(`${ORIGIN}/orders`, { method: "POST", headers: { origin: ORIGIN } });
    const database = test.database;
    const guarded = await runAgentDenialDrill({ database, createRequest, createHandler: (guard) => guard.protect(["owner"], async () => json({})) });
    expect(guarded.denied).toContain("agent with a session");
    // Managing users checks the session row again, so the drill's control person needs a real one.
    const target = await seedUser(test.sql, "operator");
    const inviting = await runAgentDenialDrill({
      database,
      createRequest,
      createHandler: (guard) => guard.protect(["owner"], async (_request, person) => json(await createEnrollmentInvite(database, person, target))),
    });
    expect(inviting.denied).toEqual(guarded.denied);
    expect((await test.sql.query("select 1 from auth_passkeys")).rowCount).toBe(0);
    await expect(runAgentDenialDrill({ database, createRequest, createHandler: () => async () => json({}) })).rejects.toThrow(/got HTTP 200/);
    await expect(runAgentDenialDrill({ database, createRequest, createHandler: () => async () => json({}, 403) })).rejects.toThrow(/proves nothing/);
  });
});
