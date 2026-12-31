import { beforeEach, expect, it, vi } from "vitest";
import { createGuard } from "../../src/auth/guard.js";
import { createPlaneCAuth, pruneExpiredAuthRows, type ActionName } from "../../src/auth/index.js";
import { CEREMONY_LIMITS } from "../../src/auth/handler.js";
import { json } from "../../src/auth/principal.js";
import { clientNetwork } from "../../src/auth/rate-limit.js";
import { seedUser } from "../db/fixtures.js";
import { describeWithDatabase } from "../db/support.js";
import { signIn } from "./fixtures.js";
import { Browser, ORIGIN, testConfig } from "./support.js";

describeWithDatabase("refusals", (test) => {
  const guardFor = (userId: string | null, sessionId = "s") =>
    createGuard({ database: test.database, origin: ORIGIN, idleMinutes: 30, sessions: { read: async () => (userId ? { sessionId, userId, createdAt: new Date() } : null) } });
  const get = (headers: Record<string, string> = {}) => new Request(`${ORIGIN}/orders`, { headers });
  const refuse = (userId: string | null, times: number, headers: Record<string, string> = {}) =>
    Promise.all(Array.from({ length: times }, () => guardFor(userId).requireRole(get(headers), "auth.session").catch(() => null)));
  const rows = async (where: string, values: unknown[] = []) =>
    (await test.sql.query(`select actor_id, actor_kind, action, reason_code, details from audit_log where ${where} order by id`, values)).rows;
  const summaries = () => rows("action = 'access.refusals_suppressed'");
  const endWindows = () => test.sql.query("update auth_rate_limits set window_ends_at = now() - interval '1 second'");

  // The audit log cannot be cleared, so each test reads what it added itself.
  let start = 0;
  beforeEach(async () => {
    await test.sql.query("delete from auth_rate_limits");
    start = (await test.sql.query("select coalesce(max(id), 0)::int as id from audit_log")).rows[0].id;
  });
  const added = (where = "true") => rows(`id > $1 and ${where}`, [start]);

  it("records each refusal under the action that was refused", async () => {
    const auth = createPlaneCAuth(test.database, testConfig());
    const browser = new Browser(auth.handler);
    expect((await browser.send("GET", "/session")).status).toBe(401);
    expect((await browser.send("POST", "/sign-out", {})).status).toBe(401);
    expect((await browser.send("POST", "/approvals/withdraw", {})).status).toBe(401);
    expect((await added()).map((r) => r.action)).toEqual(["auth.session", "auth.sign_out", "publication.withdraw"]);

    const { userId: operator, sessionId } = await signIn(test, "operator");
    await expect(guardFor(operator, sessionId).requireRole(get(), "publication.approve")).rejects.toMatchObject({ reason: "role_not_allowed", status: 403 });
    expect(await added("actor_kind = 'human' and outcome = 'denied'")).toMatchObject([{ actor_id: operator, action: "publication.approve", reason_code: "role_not_allowed" }]);
    expect((await guardFor(operator, sessionId).requireRole(get(), "publication.deny")).role).toBe("operator");
  });

  it("refuses an action that is not in the table, before looking at the session", async () => {
    const read = vi.fn(async () => null);
    const guard = createGuard({ database: test.database, origin: ORIGIN, idleMinutes: 30, sessions: { read } });
    // @ts-expect-error an unknown name does not compile
    await expect(guard.requireRole(get(), "orders.delete_everything")).rejects.toMatchObject({ reason: "unknown_action", status: 403 });
    const handler = vi.fn(async () => json({}));
    expect((await guard.protect("toString" as ActionName, handler)(get())).status).toBe(403);
    expect(read).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect((await added()).map((r) => [r.action, r.reason_code])).toEqual([["access.check", "unknown_action"], ["access.check", "unknown_action"]]);
  });

  it.each(["authorization", "proxy-authorization", "x-api-key"])("refuses a request carrying %s on every route", async (header) => {
    const browser = new Browser(createPlaneCAuth(test.database, testConfig()).handler);
    for (const [method, path] of [["GET", "/session"], ["POST", "/passkey/verify-authentication"]] as const) {
      const result = await browser.send(method, path, method === "POST" ? {} : undefined, { [header]: "Basic x" });
      expect(result).toMatchObject({ status: 403, body: { error: "non_browser_credentials" } });
    }
  });

  it("counts what the cap leaves out and records it once when the window rolls over", async () => {
    await refuse(null, 80);
    // Another reason has its own room.
    await refuse(null, 1, { authorization: "Bearer x" });
    expect((await added("reason_code = 'not_signed_in'")).length).toBe(60);
    expect((await added("reason_code = 'non_browser_credentials'")).length).toBe(1);

    await endWindows();
    await refuse(null, 10);
    expect((await added("action = 'access.refusals_suppressed'"))).toEqual([
      { actor_id: null, actor_kind: "anonymous", action: "access.refusals_suppressed", reason_code: null, details: { suppressed: 20, window_seconds: 60, reason: "not_signed_in" } },
    ]);
    expect((await added("reason_code = 'not_signed_in'")).length).toBe(70);
  });

  it("records what was left out of a window nobody rolled over, once", async () => {
    const userId = await seedUser(test.sql, "agent");
    const before = (await summaries()).length;
    await refuse(userId, 63);
    await pruneExpiredAuthRows(test.database);
    expect((await summaries()).length).toBe(before); // the window is still open
    await endWindows();
    await Promise.all([pruneExpiredAuthRows(test.database), pruneExpiredAuthRows(test.database)]);
    expect((await summaries()).length).toBe(before + 1); // with no further refusal to close the window
    await refuse(userId, 1);
    expect((await added("action = 'access.refusals_suppressed'")).map(({ actor_id, actor_kind, details }) => ({ actor_id, actor_kind, details }))).toEqual([
      { actor_id: userId, actor_kind: "agent", details: { suppressed: 3, window_seconds: 60 } },
    ]);
  });

  it("records one summary when pruning and a new refusal close a window together", async () => {
    const userId = await seedUser(test.sql, "agent");
    await refuse(userId, 63);
    await endWindows();
    await Promise.all([pruneExpiredAuthRows(test.database), refuse(userId, 1)]);
    const { rows } = await test.sql.query("select details from audit_log where action = 'access.refusals_suppressed' and actor_id = $1", [userId]);
    expect(rows).toEqual([{ details: { suppressed: 3, window_seconds: 60 } }]);
  });

  it("adds no per-client row once the shared backstop is used up", async () => {
    let network = 0;
    const auth = createPlaneCAuth(test.database, testConfig(), { clientAddress: () => `2001:db8:0:${++network}::1` });
    await test.sql.query("insert into auth_rate_limits values ('sign-in:backstop', $1, now() + interval '1 minute')", [CEREMONY_LIMITS.backstop.max]);
    for (let i = 0; i < 25; i++) {
      expect((await new Browser(auth.handler).send("POST", "/passkey/verify-authentication", { response: {} })).status).toBe(429);
    }
    expect((await test.sql.query("select key from auth_rate_limits where key like 'sign-in:client:%'")).rowCount).toBe(0);
  });

  it("counts strangers without an address together", async () => {
    const auth = createPlaneCAuth(test.database, testConfig());
    for (let i = 0; i < 2; i++) await new Browser(auth.handler).send("GET", "/passkey/generate-authenticate-options");
    expect((await test.sql.query("select key, count from auth_rate_limits")).rows).toEqual([{ key: "sign-in-options:shared", count: 2 }]);
  });

  it.each(["   ", "[]", "%zone"])("shares the limit when %s normalizes to an empty address", async (address) => {
    const auth = createPlaneCAuth(test.database, testConfig(), { clientAddress: () => address });
    await new Browser(auth.handler).send("POST", "/passkey/verify-authentication", { response: {} });
    expect((await test.sql.query("select 1 from auth_rate_limits where key = 'sign-in:shared'")).rowCount).toBe(1);
    expect(clientNetwork(" [2001:db8:1:2::1] ")).toBe(clientNetwork("2001:db8:1:2::9"));
  });

  it("reads the content type whatever its case", async () => {
    const browser = new Browser(createPlaneCAuth(test.database, testConfig()).handler);
    const result = await browser.send("POST", "/passkey/verify-authentication", { response: {} }, { "content-type": "Application/JSON; charset=utf-8" });
    expect(result.status).toBe(401);
  });
});
