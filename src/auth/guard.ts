import { eq } from "drizzle-orm";
import { writeAudit } from "../db/audit.js";
import type { PlaneCDatabase } from "../db/client.js";
import { authUsers } from "../db/schema.js";
import { AccessDeniedError, CONSOLE_ROLES, deniedResponse, type ConsoleRole, type Handler, type HumanPrincipal } from "./principal.js";
import { withinRateLimit } from "./rate-limit.js";

/** Resolves a request's session cookie. The guard never trusts more than the ids it returns. */
export interface SessionReader {
  read(headers: Headers): Promise<{ sessionId: string; userId: string; createdAt: Date } | null>;
}

export interface GuardOptions {
  /** Refuse a session older than this, for actions that need the person at the keyboard now. */
  maxSessionAgeSeconds?: number;
  /** With `protect`: the audit log's name for a refusal raised inside the handler. */
  action?: string;
}

/**
 * The one gate in front of every Plane C console and data endpoint. Handlers call
 * `requireRole` / `requireHuman`, or are wrapped with `protect`, before reading or writing.
 */
export interface Guard {
  requireHuman(request: Request, options?: GuardOptions): Promise<HumanPrincipal>;
  requireRole(request: Request, roles: readonly ConsoleRole[], options?: GuardOptions): Promise<HumanPrincipal>;
  /** Runs `handler` only for the given roles and turns a denial into its response. */
  protect(roles: readonly ConsoleRole[], handler: (request: Request, principal: HumanPrincipal) => Promise<Response>, options?: GuardOptions): Handler;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const MACHINE_HEADERS = ["authorization", "proxy-authorization", "x-api-key"];
/** The audit log cannot be pruned, so one person, or all strangers together, may add this many a minute. */
const DENIAL_AUDIT_LIMIT = { max: 60, windowSeconds: 60 };

/** People use a browser with cookies on the console's own origin. Anything else is refused. */
export function assertConsoleBrowser(request: Request, origin: string): void {
  if (MACHINE_HEADERS.some((name) => request.headers.has(name))) throw new AccessDeniedError("non_browser_credentials");
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") throw new AccessDeniedError("cross_origin");
  if (!SAFE_METHODS.has(request.method) && request.headers.get("origin") !== origin) {
    throw new AccessDeniedError("cross_origin");
  }
}

export function createGuard(deps: { database: PlaneCDatabase; sessions: SessionReader; origin: string }): Guard {
  const { database, sessions, origin } = deps;

  async function check(
    request: Request,
    roles: readonly ConsoleRole[],
    options: GuardOptions,
    seen: { user?: { id: string; kind: "human" | "agent"; role: string } },
  ): Promise<HumanPrincipal> {
    assertConsoleBrowser(request, origin);

    const session = await sessions.read(request.headers);
    if (!session) throw new AccessDeniedError("not_signed_in");

    // Read again on every request, so a role change or disabled account applies immediately.
    const [user] = await database.db
      .select({ id: authUsers.id, role: authUsers.role, kind: authUsers.principalKind, disabledAt: authUsers.disabledAt })
      .from(authUsers)
      .where(eq(authUsers.id, session.userId));
    if (!user) throw new AccessDeniedError("not_signed_in");
    seen.user = { id: user.id, kind: user.kind === "human" ? "human" : "agent", role: user.role };

    const role = CONSOLE_ROLES.find((r) => r === user.role);
    if (user.kind !== "human" || !role) throw new AccessDeniedError("not_human");
    if (user.disabledAt !== null) throw new AccessDeniedError("account_disabled");
    if (!roles.includes(role)) throw new AccessDeniedError("role_not_allowed");
    if (options.maxSessionAgeSeconds !== undefined && Date.now() - session.createdAt.getTime() > options.maxSessionAgeSeconds * 1000) {
      throw new AccessDeniedError("reauthentication_required");
    }
    return { kind: "human", userId: user.id, role, sessionId: session.sessionId, signedInAt: session.createdAt };
  }

  async function requireRole(request: Request, roles: readonly ConsoleRole[], options: GuardOptions = {}): Promise<HumanPrincipal> {
    const seen: Parameters<typeof check>[3] = {};
    try {
      return await check(request, roles, options, seen);
    } catch (error) {
      if (error instanceof AccessDeniedError) await auditDenial(database, error, { action: "access.check", ...(seen.user ? { actor: seen.user } : {}) });
      throw error;
    }
  }

  return {
    requireRole,
    requireHuman: (request, options) => requireRole(request, CONSOLE_ROLES, options),
    protect: (roles, handler, options) => async (request) => {
      let principal: HumanPrincipal;
      try {
        principal = await requireRole(request, roles, options);
      } catch (error) {
        if (error instanceof AccessDeniedError) return deniedResponse(error);
        throw error;
      }
      try {
        return await handler(request, principal);
      } catch (error) {
        // Access that ended while the request ran, such as a session revoked before it could manage users.
        if (!(error instanceof AccessDeniedError)) throw error;
        await auditDenial(database, error, { action: options?.action ?? "access.check", actor: { id: principal.userId, kind: "human", role: principal.role } });
        return deniedResponse(error);
      }
    },
  };
}

export async function auditDenial(
  database: PlaneCDatabase,
  error: AccessDeniedError,
  entry: { action: string; actor?: { id: string; kind: "human" | "agent"; role: string } },
): Promise<void> {
  if (!(await withinRateLimit(database.db, `audit:denials:${entry.actor?.id ?? "anonymous"}`, DENIAL_AUDIT_LIMIT))) return;
  await writeAudit(database.db, { actor: entry.actor ?? null, action: entry.action, outcome: "denied", reasonCode: error.reason });
}
