import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import type { PlaneCDatabase } from "../db/client.js";
import { newId } from "../db/ids.js";
import { authPasskeys, authSessions, authUsers } from "../db/schema.js";
import { createGuard, type Guard } from "./guard.js";
import type { ConsoleRole, Handler } from "./principal.js";

/**
 * Chaos drill 9 for one endpoint: proves that no agent identity gets through. Call it from a test
 * for every handler, against a throwaway database.
 *
 * Postgres will not store a session for an agent, so the drill gives the handler a guard whose
 * session store has been tampered with to contain one. The guard must still refuse it. A signed-in
 * owner is the control: it must get through, or a handler that refuses everyone would pass. Their
 * passkey and session are real rows, because managing users checks them, and are removed afterwards.
 */
export async function runAgentDenialDrill(options: {
  database: PlaneCDatabase;
  createHandler: (guard: Guard) => Handler;
  /** A fresh valid request each time, as an authorised person's browser would send it. */
  createRequest: () => Request;
  /** A role the endpoint accepts. Defaults to owner. */
  allowedRole?: ConsoleRole;
}): Promise<{ denied: string[] }> {
  const { database } = options;
  const addUser = async (role: string, disabled = false): Promise<string> => {
    const id = newId("usr");
    await database.db
      .insert(authUsers)
      .values({ id, name: "drill", email: `${id.toLowerCase()}@example.test`, role, disabledAt: disabled ? new Date() : null });
    return id;
  };
  const role = options.allowedRole ?? "owner";
  const sessions = new Map<string, { sessionId: string; userId: string }>();
  const signIn = (userId: string, sessionId = "drill"): string => {
    const cookie = `drill=${randomBytes(16).toString("hex")}`;
    sessions.set(cookie, { sessionId, userId });
    return cookie;
  };
  const controlId = await addUser(role);
  const [passkeyId, sessionId] = [newId("pk"), newId("ses")];
  await database.db
    .insert(authPasskeys)
    .values({ id: passkeyId, userId: controlId, publicKey: "drill", credentialID: passkeyId, counter: 0, deviceType: "singleDevice", backedUp: false });
  await database.db
    .insert(authSessions)
    .values({ id: sessionId, token: randomBytes(32).toString("hex"), userId: controlId, passkeyId, expiresAt: sql`now() + interval '10 minutes'` });
  const human = signIn(controlId, sessionId);
  const agent = signIn(await addUser("agent"));
  const disabled = signIn(await addUser(role, true));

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

  const attempts: Record<string, Record<string, string>> = {
    "agent with a session": { cookie: agent },
    "bearer token": { authorization: `Bearer ${randomBytes(16).toString("hex")}` },
    "bearer token beside a person's session": { cookie: human, authorization: `Bearer ${randomBytes(16).toString("hex")}` },
    "API key beside a person's session": { cookie: human, "x-api-key": randomBytes(16).toString("hex") },
    "no identity": {},
    "disabled person": { cookie: disabled },
  };
  try {
    for (const [name, headers] of Object.entries(attempts)) {
      const status = await send(headers);
      if (status !== 401 && status !== 403) throw new Error(`Agent denial drill failed: "${name}" got HTTP ${status}`);
    }
    const control = await send({ cookie: human });
    if (control < 200 || control > 299) throw new Error(`Agent denial drill proves nothing: a signed-in ${role} got HTTP ${control}`);
    return { denied: Object.keys(attempts) };
  } finally {
    await database.db.delete(authPasskeys).where(eq(authPasskeys.id, passkeyId)); // takes the session with it
  }
}
