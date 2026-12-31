import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { eq } from "drizzle-orm";
import { writeAudit } from "../db/audit.js";
import type { PlaneCDatabase } from "../db/client.js";
import { authSessions, authUsers } from "../db/schema.js";
import { ApprovalError, beginApproval, denyPublication, finishApproval, withdrawApproval, type ApprovalErrorCode } from "./approvals.js";
import { AUTH_BASE_PATH, ENROLLMENT_HEADER, type BetterAuthInstance } from "./better-auth.js";
import type { AuthConfig } from "./config.js";
import { findInviteUser, isInviteReplaced } from "./enrollment.js";
import { assertConsoleBrowser, auditDenial, type Guard } from "./guard.js";
import { AccessDeniedError, assertPrincipalCurrent, CONSOLE_ROLES, deniedResponse, json, type Handler, type HumanPrincipal } from "./principal.js";
import { clientKey, clientNetwork, isExhausted, withinRateLimit, type RateLimit } from "./rate-limit.js";

const MAX_BODY_BYTES = 64 * 1024;
/** Per route and minute. */
export const CEREMONY_LIMITS = {
  /** One client address, one valid invite, or one signed-in person. */
  client: { max: 20, windowSeconds: 60 },
  /** All strangers together, when the host cannot tell their addresses apart. */
  shared: { max: 120, windowSeconds: 60 },
  /**
   * All strangers together, when it can. High, so that a few addresses cannot lock everybody out;
   * it only bounds how many challenge rows can be stored.
   */
  backstop: { max: 6_000, windowSeconds: 60 },
};

class BadRequestError extends Error {}

const APPROVAL_STATUS: Partial<Record<ApprovalErrorCode, number>> = { not_found: 404, already_decided: 409, already_consumed: 409, not_approved: 409, step_up_failed: 401 };

export interface AuthHandlerDeps {
  database: PlaneCDatabase;
  config: AuthConfig;
  auth: BetterAuthInstance;
  guard: Guard;
  /** Client address from a proxy the host trusts. Without it strangers share one limit. */
  clientAddress?: (request: Request) => string | null;
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) throw new BadRequestError();
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new BadRequestError();
    }
    chunks.push(value);
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof body === "object" && body !== null && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    // Reported as a bad request below.
  }
  throw new BadRequestError();
}

/** Deletes the row itself, because better-auth reports a sign-out even when its delete failed. */
function endSession(database: PlaneCDatabase, principal: HumanPrincipal, idleMinutes: number): Promise<void> {
  return database.withTransaction(async (tx) => {
    await assertPrincipalCurrent(tx, principal, CONSOLE_ROLES, { maxSessionMinutes: null, idleMinutes, endingSession: true });
    const { sessionId } = principal;
    await tx.delete(authSessions).where(eq(authSessions.id, sessionId));
    const left = await tx.select({ id: authSessions.id }).from(authSessions).where(eq(authSessions.id, sessionId));
    if (left.length > 0) throw new Error("the session survived sign-out");
  });
}

function approvalIdFrom(body: Record<string, unknown>): string {
  const approvalId = body["approvalId"];
  if (typeof approvalId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(approvalId)) throw new BadRequestError();
  return approvalId;
}

/** Every route under /api/auth. Anything not listed is 404, including the rest of better-auth. */
export function createAuthHandler(deps: AuthHandlerDeps): Handler {
  const { database, config, auth, guard } = deps;

  /** Calls better-auth with only the headers and cookies the route needs. */
  async function forward(request: Request, path: string, options: { body?: unknown; dropSession?: boolean } = {}): Promise<Response> {
    const headers = new Headers();
    for (const name of ["origin", ENROLLMENT_HEADER]) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    const cookies = (request.headers.get("cookie") ?? "")
      .split(";")
      .map((c) => c.trim())
      .filter((c) => c !== "" && !(options.dropSession && /^[^=]*\.session_/.test(c)));
    if (cookies.length > 0) headers.set("cookie", cookies.join("; "));
    if (request.method === "POST") headers.set("content-type", "application/json");
    return auth.handler(
      new Request(`${config.origin}${AUTH_BASE_PATH}${path}`, {
        method: request.method,
        headers,
        ...(request.method === "POST" ? { body: JSON.stringify(options.body ?? {}) } : {}),
      }),
    );
  }

  /** Replaces better-auth's body, which can hold the session token, and keeps its cookies. */
  function reply(upstream: Response, body: unknown): Response {
    const response = json(body);
    for (const cookie of upstream.headers.getSetCookie()) response.headers.append("set-cookie", cookie);
    return response;
  }

  const count = async (key: string, limit: RateLimit) => {
    if (!(await withinRateLimit(database.db, key, limit))) throw new AccessDeniedError("rate_limited");
  };
  async function limitStranger(request: Request, route: string): Promise<void> {
    const address = deps.clientAddress?.(request)?.trim();
    if (address && clientNetwork(address) !== "") {
      // Looked at first: once it is used up, no further address may add a row.
      if (await isExhausted(database.db, `${route}:backstop`, CEREMONY_LIMITS.backstop)) throw new AccessDeniedError("rate_limited");
      await count(`${route}:client:${clientKey(config.secret, address)}`, CEREMONY_LIMITS.client);
      await count(`${route}:backstop`, CEREMONY_LIMITS.backstop);
    } else {
      await count(`${route}:shared`, CEREMONY_LIMITS.shared);
    }
  }
  const limitPerson = (principal: HumanPrincipal, route: string) =>
    count(`${route}:person:${principal.userId}`, CEREMONY_LIMITS.client);

  /** A valid invite has its own limit, so strangers cannot use up the one its holder needs. */
  const checkInvite = async (request: Request, route: string) => {
    const user = await findInviteUser(database.db, request.headers.get(ENROLLMENT_HEADER) ?? "");
    if (user) {
      await count(`${route}:invite:${user.id}`, CEREMONY_LIMITS.client);
      return user;
    }
    await limitStranger(request, route);
    throw new AccessDeniedError("invite_invalid");
  };

  const routes: Record<string, { action: string; run: Handler }> = {
    "GET /passkey/generate-authenticate-options": {
      action: "auth.sign_in",
      run: async (request) => {
        await limitStranger(request, "sign-in-options");
        // Without the session, so the answer never lists anyone's passkeys.
        const upstream = await forward(request, "/passkey/generate-authenticate-options", { dropSession: true });
        if (!upstream.ok) throw new AccessDeniedError("ceremony_failed");
        return reply(upstream, await upstream.json());
      },
    },
    "POST /passkey/verify-authentication": {
      action: "auth.sign_in",
      run: async (request) => {
        await limitStranger(request, "sign-in");
        const { response } = await readJson(request);
        const upstream = await forward(request, "/passkey/verify-authentication", { body: { response }, dropSession: true });
        if (!upstream.ok) throw new AccessDeniedError("ceremony_failed");
        const { user } = (await upstream.json()) as { user: { id: string; role: string } };
        const role = CONSOLE_ROLES.find((role) => role === user.role);
        if (!role) throw new AccessDeniedError("not_human");
        // If this write fails, the cookie is never sent: nobody is signed in without a record.
        await writeAudit(database.db, { actor: { id: user.id, kind: "human", role }, action: "auth.sign_in", outcome: "allowed" });
        return reply(upstream, { user: { id: user.id, role: user.role } });
      },
    },
    "GET /passkey/generate-register-options": {
      action: "auth.enroll_passkey",
      run: async (request) => {
        await checkInvite(request, "enroll-options");
        const upstream = await forward(request, "/passkey/generate-register-options", { dropSession: true });
        if (!upstream.ok) throw new AccessDeniedError("ceremony_failed");
        return reply(upstream, await upstream.json());
      },
    },
    "POST /passkey/verify-registration": {
      action: "auth.enroll_passkey",
      run: async (request) => {
        const user = await checkInvite(request, "enroll");
        // Only these two fields: better-auth would also accept `createSession`.
        const { response, name } = await readJson(request);
        const body = { response, ...(typeof name === "string" ? { name: name.slice(0, 80) } : {}) };
        const upstream = await forward(request, "/passkey/verify-registration", { body, dropSession: true });
        // The database stores the passkey together with its audit row, and only for an enabled person.
        if (!upstream.ok) {
          const [now] = await database.db.select({ disabledAt: authUsers.disabledAt }).from(authUsers).where(eq(authUsers.id, user.id));
          if (now?.disabledAt) throw new AccessDeniedError("account_disabled");
          if (await isInviteReplaced(database.db, request.headers.get(ENROLLMENT_HEADER) ?? "", user.id)) throw new AccessDeniedError("invite_invalid");
          if (upstream.status >= 500) throw new Error("the passkey was not stored");
          throw new AccessDeniedError("ceremony_failed");
        }
        return reply(upstream, { enrolled: true });
      },
    },
    "GET /session": {
      action: "auth.session",
      run: guard.protect("auth.session", async (_request, principal) =>
        json({ user: { id: principal.userId, role: principal.role }, signedInAt: principal.signedInAt }),
      ),
    },
    "POST /sign-out": {
      action: "auth.sign_out",
      run: guard.protect("auth.sign_out", async (request, principal) => {
        await endSession(database, principal, config.sessionIdleMinutes);
        const upstream = await forward(request, "/sign-out");
        if (!upstream.ok) throw new Error("sign-out failed");
        // The session is already gone, so a record that cannot be written does not undo the sign-out.
        await writeAudit(database.db, { actor: { id: principal.userId, kind: "human", role: principal.role }, action: "auth.sign_out", outcome: "allowed" }).catch(
          () => console.error("auth: a sign-out was not recorded"),
        );
        return reply(upstream, { signedOut: true });
      }),
    },
    "POST /approvals/options": {
      action: "publication.approve",
      run: guard.protect("publication.approve", async (request, principal) => {
        await limitPerson(principal, "approval-options");
        return json(await beginApproval(database, config, principal, approvalIdFrom(await readJson(request))));
      }),
    },
    "POST /approvals/approve": {
      action: "publication.approve",
      run: guard.protect("publication.approve", async (request, principal) => {
        await limitPerson(principal, "approval");
        const body = await readJson(request);
        const response = body["response"] as AuthenticationResponseJSON;
        return json(await finishApproval(database, config, principal, approvalIdFrom(body), response));
      }),
    },
    "POST /approvals/deny": {
      action: "publication.deny",
      run: guard.protect("publication.deny", async (request, principal) => {
        await limitPerson(principal, "approval-deny");
        const approvalId = approvalIdFrom(await readJson(request));
        await denyPublication(database, principal, approvalId, { idleMinutes: config.sessionIdleMinutes });
        return json({ approvalId, status: "denied" });
      }),
    },
    "POST /approvals/withdraw": {
      action: "publication.withdraw",
      run: guard.protect("publication.withdraw", async (request, principal) => {
        await limitPerson(principal, "approval-withdraw");
        const approvalId = approvalIdFrom(await readJson(request));
        await withdrawApproval(database, principal, approvalId, { idleMinutes: config.sessionIdleMinutes });
        return json({ approvalId, status: "revoked" });
      }),
    },
  };

  return async (request) => {
    const { pathname } = new URL(request.url);
    const route = pathname.startsWith(`${AUTH_BASE_PATH}/`) ? pathname.slice(AUTH_BASE_PATH.length) : "";
    const match = Object.hasOwn(routes, `${request.method} ${route}`) ? routes[`${request.method} ${route}`] : undefined;
    if (!match) return json({ error: "not_found" }, 404);
    try {
      assertConsoleBrowser(request, config.origin);
      return await match.run(request);
    } catch (error) {
      if (error instanceof AccessDeniedError) {
        await auditDenial(database, error, { action: match.action });
        return deniedResponse(error);
      }
      if (error instanceof ApprovalError) return json({ error: error.code }, APPROVAL_STATUS[error.code] ?? 403);
      if (error instanceof BadRequestError) return json({ error: "bad_request" }, 400);
      console.error(`auth: ${match.action} failed (${error instanceof Error ? error.name : "unknown"})`);
      return json({ error: "internal" }, 500);
    }
  };
}
