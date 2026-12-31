import { randomBytes } from "node:crypto";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { PlaneCDatabase } from "../db/client.js";
import { newId } from "../db/ids.js";
import { auditLog, authEnrollmentInvites, authPasskeys, authRateLimits, authSessions, authUsers } from "../db/schema.js";
import { rolesFor, type ActionName } from "./actions.js";
import { DEFAULT_IDLE_MINUTES } from "./config.js";
import { consumeInvite, inviteTokenDigest, storeInvite } from "./enrollment.js";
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
 * users checks them. Use a table-owner connection for fixture setup on a disposable database.
 * The drill disables its users and leaves audit rows, shared anonymous counters and handler writes.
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

  const signInPerson = async (role: string): Promise<string> => {
    const userId = await addUser(role);
    const [passkeyId, sessionId] = [newId("pk"), newId("ses")];
    const token = randomBytes(32).toString("base64url");
    await database.withTransaction((tx) => storeInvite(tx, userId, inviteTokenDigest(token), null));
    if (!(await consumeInvite(database.db, token, userId, passkeyId))) throw new Error("Drill invite refused");
    await database.db
      .insert(authPasskeys)
      .values({ id: passkeyId, userId: userId, publicKey: "drill", credentialID: passkeyId, counter: 0, deviceType: "singleDevice", backedUp: false });
    await database.db
      .insert(authSessions)
      .values({ id: sessionId, token: randomBytes(32).toString("hex"), userId: userId, passkeyId, expiresAt: sql`now() + interval '10 minutes'` });
    return signIn(userId, sessionId);
  };

  try {
    const role = roles[0]!;
    const human = await signInPerson(role);
    const agentId = await addUser("agent");
    const agent = signIn(agentId);
    const disabled = signIn(await addUser(role, true));
    const wrongRole = CONSOLE_ROLES.find((r) => !roles.includes(r));
    const outsider = wrongRole ? await signInPerson(wrongRole) : null;

    const handler = options.createHandler(
      createGuard({
        database,
        idleMinutes: DEFAULT_IDLE_MINUTES,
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
    // Users are retained by design. Passkey deletion cascades to the control session.
    await database.db.update(authUsers).set({ disabledAt: sql`clock_timestamp()` }).where(inArray(authUsers.id, users));
    await database.db.delete(authEnrollmentInvites).where(or(inArray(authEnrollmentInvites.createdBy, users), inArray(authEnrollmentInvites.userId, users)));
    await database.db.delete(authPasskeys).where(inArray(authPasskeys.userId, users));
    const counters = users.flatMap((id) => [refusalCounterKey({ id, kind: "human" }), refusalCounterKey({ id, kind: "agent" })]);
    await database.db.delete(authRateLimits).where(inArray(authRateLimits.key, counters));
  }
}
