import { afterAll, beforeAll, expect, it } from "vitest";
import { proposePublication } from "../../src/auth/approvals.js";
import { createEnrollmentInvite } from "../../src/auth/enrollment.js";
import { json } from "../../src/auth/principal.js";
import { runAgentDenialDrill } from "../../src/auth/testing.js";
import type { PlaneCDatabase } from "../../src/db/client.js";
import { seedUser } from "../db/fixtures.js";
import { describeWithDatabase } from "../db/support.js";
import { ORIGIN } from "./support.js";

describeWithDatabase("agent denial drill", (test) => {
  let direct: PlaneCDatabase;
  beforeAll(() => { direct = test.open({}); });
  afterAll(async () => { await direct?.close(); });
  const createRequest = () => new Request(`${ORIGIN}/orders`, { method: "POST", headers: { origin: ORIGIN } });
  const drill = (createHandler: Parameters<typeof runAgentDenialDrill>[0]["createHandler"]) =>
    runAgentDenialDrill({ database: direct, createRequest, createHandler, action: "auth.create_invite" });
  const envelope = {
    editionId: "edition", releaseEpoch: 1, gitSha: "abcdef0", deploymentId: "deployment", envConfigDigest: "a".repeat(64),
    bundleSha256: "b".repeat(64), releaseRev: 1, rightsRev: 1, receiptId: "receipt",
  };
  const left = async () =>
    (await test.sql.query(`select (select count(*)::int from auth_passkeys) as passkeys, (select count(*)::int from auth_sessions) as sessions,
      (select count(*)::int from auth_users where disabled_at is null) as enabled,
      (select count(*)::int from auth_enrollment_invites) as invites,
      (select count(*)::int from auth_rate_limits where key not like 'audit:denials:anonymous:%') as counters`)).rows[0];

  it("passes a guarded handler and removes credentials, invites and personal counters", async () => {
    const target = await seedUser(test.sql, "operator");
    const before = await left();
    const result = await drill((guard) => guard.protect("auth.create_invite", async (_request, person) => json(await createEnrollmentInvite(test.database, person, target))));
    expect(result.denied).toEqual(expect.arrayContaining([
      "agent with a session",
      "proxy credentials beside a person's session",
      "another site using a person's session",
      "person without the role",
    ]));
    expect(await left()).toEqual(before);
  });

  it("tries no other role for an action every role may take", async () => {
    const result = await runAgentDenialDrill({ database: direct, createRequest, action: "auth.session", createHandler: (guard) => guard.protect("auth.session", async () => json({})) });
    expect(result.denied).not.toContain("person without the role");
  });

  it("catches an open handler, a closed one, a role that is too wide and a guard under another name", async () => {
    await expect(drill(() => async () => json({}))).rejects.toThrow(/got HTTP 200/);
    await expect(drill(() => async () => json({}, 403))).rejects.toThrow(/proves nothing/);
    await expect(drill((guard) => guard.protect("auth.session", async () => json({})))).rejects.toThrow(/"person without the role" got HTTP 200/);
    // Guarded, but under another name than the one the drill was told.
    await expect(drill((guard) => guard.protect("auth.create_user", async () => json({})))).rejects.toThrow(/not recorded under auth.create_invite/);
  });

  it("leaves no access behind when the handler cannot be built", async () => {
    const before = await left();
    await expect(drill(() => { throw new Error("setup"); })).rejects.toThrow("setup");
    expect(await left()).toEqual(before);
  });

  it("disables a drill person that the handler's own writes still name", async () => {
    await drill((guard) =>
      guard.protect("auth.create_invite", async (_request, person) =>
        json(await proposePublication(test.database, { proposerId: person.userId, envelope })),
      ),
    );
    const { rows } = await test.sql.query("select count(*)::int as n from auth_users where name = 'drill' and disabled_at is null");
    expect(rows[0].n).toBe(0);
    expect(await left()).toMatchObject({ passkeys: 0, sessions: 0 });
  });
});
