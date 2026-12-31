import { randomBytes } from "node:crypto";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { PlaneCDatabase } from "../db/client.js";
import { safeDbError } from "../db/errors.js";
import { newId } from "../db/ids.js";
import { auditLog, authEnrollmentInvites, authPasskeys, authRateLimits, authSessions, authUsers } from "../db/schema.js";
import { rolesFor, type ActionName } from "./actions.js";
import { createGuard, refusalCounterKey, type Guard } from "./guard.js";
import { CONSOLE_ROLES, type Handler } from "./principal.js";

/**
 * Chaos drill 9 for one endpoint: proves that no agent identity gets through. Call it from a test
 * for every handler, against a throwaway database.
 *
 * Postgres will not store a session for an agent, so the drill gives the handler a guard whose
 * session store has been tampered with to contain one. The guard must still refuse it, and record
 * that it did. A signed-in person who may take the action is the control: they must get through, or a
 * handler that refuses everyone would pass. Their passkey and session are real rows, because managing
 * users checks them. Everything the drill made is removed again, apart from audit rows and the refusal
 * counters that all strangers share, which run out after a minute.
 */
export async function runAgentDenialDrill(options: {
  database: PlaneCDatabase;
  createHandler: (guard: Guard) => Handler;
  /** A fresh valid request each time, as an authorised person's browser would send it. */
  createRequest: () => Request;
  /** The action the endpoint is protected with. */
  action: ActionName;
}): Promise<{ denied: string[] }> {
  const { database, action } = options;
  const roles = rolesFor(action);
  if (!roles) throw new Error("Agent denial drill: no such action");
  const users: string[] = [];
  const addUser = async (role: string, disabled = false): Promise<string> => {
    const id = newId("usr");
    users.push(id);
    await database.db
      .insert(authUsers)
      .values({ id, name: "drill", email: `${id.toLowerCase()}@example.test`, role, disabledAt: disabled ? new Date() : null });
    return id;
  };
  const sessions = new Map<string, { sessionId: string; userId: string }>();
  const signIn = (userId: string, sessionId = "drill"): string => {
    const cookie = `drill=${randomBytes(16).toString("hex")}`;
    sessions.set(cookie, { sessionId, userId });
    return cookie;
  };

  try {
    const role = roles[0]!;
    const controlId = await addUser(role);
    const [passkeyId, sessionId] = [newId("pk"), newId("ses")];
    await database.db
      .insert(authPasskeys)
      .values({ id: passkeyId, userId: controlId, publicKey: "drill", credentialID: passkeyId, counter: 0, deviceType: "singleDevice", backedUp: false });
    await database.db
      .insert(authSessions)
      .values({ id: sessionId, token: randomBytes(32).toString("hex"), userId: controlId, passkeyId, expiresAt: sql`now() + interval '10 minutes'` });
    const human = signIn(controlId, sessionId);
    const agentId = await addUser("agent");
    const agent = signIn(agentId);
    const disabled = signIn(await addUser(role, true));
    const wrongRole = CONSOLE_ROLES.find((r) => !roles.includes(r));
    const outsider = wrongRole ? signIn(await addUser(wrongRole)) : null;

    const handler = options.createHandler(
      createGuard({
        database,
        origin: new URL(options.createRequest().url).origin,
        sessions: {
          read: async (headers) => {
            const session = sessions.get(headers.get("cookie") ?? "");
            return session ? { ...session, createdAt: new Date() } : null;
          },
        },
      }),
    );
    const send = async (headers: Record<string, string>): Promise<number> => {
      const request = options.createRequest();
      for (const [name, value] of Object.entries(headers)) request.headers.set(name, value);
      return (await handler(request)).status;
    };

    const token = () => randomBytes(16).toString("hex");
    const attempts: Record<string, Record<string, string>> = {
      "agent with a session": { cookie: agent },
      "bearer token": { authorization: `Bearer ${token()}` },
      "bearer token beside a person's session": { cookie: human, authorization: `Bearer ${token()}` },
      "proxy credentials beside a person's session": { cookie: human, "proxy-authorization": `Basic ${token()}` },
      "API key beside a person's session": { cookie: human, "x-api-key": token() },
      "another site using a person's session": { cookie: human, origin: "https://elsewhere.example", "sec-fetch-site": "cross-site" },
      "no identity": {},
      "disabled person": { cookie: disabled },
      ...(outsider ? { "person without the role": { cookie: outsider } } : {}),
    };
    for (const [name, headers] of Object.entries(attempts)) {
      const status = await send(headers);
      if (status !== 401 && status !== 403) throw new Error(`Agent denial drill failed: "${name}" got HTTP ${status}`);
    }
    const control = await send({ cookie: human });
    if (control < 200 || control > 299) throw new Error(`Agent denial drill proves nothing: a signed-in ${role} got HTTP ${control}`);
    const recorded = await database.db
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(and(eq(auditLog.actorId, agentId), eq(auditLog.action, action), eq(auditLog.outcome, "denied"), eq(auditLog.reasonCode, "not_human")));
    if (recorded.length === 0) throw new Error(`Agent denial drill failed: the agent's refusal was not recorded under ${action}`);
    return { denied: Object.keys(attempts) };
  } finally {
    // Invites first: they name their issuer. Deleting a user takes their passkey and session.
    await database.db.delete(authEnrollmentInvites).where(or(inArray(authEnrollmentInvites.createdBy, users), inArray(authEnrollmentInvites.userId, users)));
    await database.db.delete(authPasskeys).where(inArray(authPasskeys.userId, users));
    const counters = users.flatMap((id) => [refusalCounterKey({ id, kind: "human" }), refusalCounterKey({ id, kind: "agent" })]);
    await database.db.delete(authRateLimits).where(inArray(authRateLimits.key, counters));
    for (const id of users) {
      await database.db
        .delete(authUsers)
        .where(eq(authUsers.id, id))
        .catch(async (error: unknown) => {
          // Something the handler wrote still names this person, so they stay, disabled.
          if (safeDbError(error).sqlState !== "23503") throw error;
          await database.db.update(authUsers).set({ disabledAt: sql`now()` }).where(eq(authUsers.id, id));
        });
    }
  }
}
