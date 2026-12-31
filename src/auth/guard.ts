import { eq, like, lt, and, sql } from "drizzle-orm";
import { writeAudit } from "../db/audit.js";
import type { PlaneCDatabase, PlaneCTransaction } from "../db/client.js";
import { DatabaseUsageError } from "../db/errors.js";
import { authRateLimits, authUsers } from "../db/schema.js";
import { rolesFor, type ActionName } from "./actions.js";
import { AccessDeniedError, assertPrincipalCurrent, CONSOLE_ROLES, deniedResponse, type ConsoleRole, type Handler, type HumanPrincipal } from "./principal.js";

/** Resolves a request's session cookie. The guard never trusts more than the ids it returns. */
export interface SessionReader {
  read(headers: Headers): Promise<{ sessionId: string; userId: string; createdAt: Date } | null>;
}

export interface GuardOptions {
  /** Refuse a session older than this, for actions that need the person at the keyboard now. */
  maxSessionAgeSeconds?: number;
}

/**
 * The one gate in front of every Plane C console and data endpoint. Handlers call
 * `requireRole`, or are wrapped with `protect`, before reading or writing. The action says who may
 * pass, and is what a refusal is recorded under.
 */
export interface Guard {
  requireRole(request: Request, action: ActionName, options?: GuardOptions): Promise<HumanPrincipal>;
  /** Runs `handler` only for who may take the action and turns a denial into its response. */
  protect(action: ActionName, handler: (request: Request, principal: HumanPrincipal) => Promise<Response>, options?: GuardOptions): Handler;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const MACHINE_HEADERS = ["authorization", "proxy-authorization", "x-api-key"];
/**
 * The audit log cannot be pruned, so one person, or all strangers together for one reason, may add
 * this many refusals a minute. The rest are counted, and the count is recorded.
 */
const DENIAL_AUDIT_LIMIT = { max: 60, windowSeconds: 60 };
const DENIAL_KEY = "audit:denials:";
export const refusalCounterKey = (actor: { id: string; kind: "human" | "agent" }): string => `${DENIAL_KEY}${actor.kind}:${actor.id}`;

/** People use a browser with cookies on the console's own origin. Anything else is refused. */
export function assertConsoleBrowser(request: Request, origin: string): void {
  if (MACHINE_HEADERS.some((name) => request.headers.has(name))) throw new AccessDeniedError("non_browser_credentials");
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") throw new AccessDeniedError("cross_origin");
  if (!SAFE_METHODS.has(request.method) && request.headers.get("origin") !== origin) {
    throw new AccessDeniedError("cross_origin");
  }
}

type Actor = { id: string; kind: "human" | "agent"; role: ConsoleRole | "agent" };

export function createGuard(deps: { database: PlaneCDatabase; sessions: SessionReader; origin: string; idleMinutes: number }): Guard {
  const { database, sessions, origin } = deps;

  async function check(
    request: Request,
    roles: readonly ConsoleRole[],
    options: GuardOptions,
    seen: { user?: Actor },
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
    const role = CONSOLE_ROLES.find((r) => r === user.role);
    seen.user = { id: user.id, kind: user.kind === "human" ? "human" : "agent", role: role ?? "agent" };
    if (user.kind !== "human" || !role) throw new AccessDeniedError("not_human");
    if (user.disabledAt !== null) throw new AccessDeniedError("account_disabled");
    if (!roles.includes(role)) throw new AccessDeniedError("role_not_allowed");
    if (options.maxSessionAgeSeconds !== undefined && Date.now() - session.createdAt.getTime() > options.maxSessionAgeSeconds * 1000) {
      throw new AccessDeniedError("reauthentication_required");
    }
    const principal: HumanPrincipal = { kind: "human", userId: user.id, role, sessionId: session.sessionId, signedInAt: session.createdAt };
    // A session can end between the cookie lookup and this read. Recheck both rows together.
    await database.withTransaction((tx) =>
      assertPrincipalCurrent(tx, principal, [role], { maxSessionMinutes: null, idleMinutes: deps.idleMinutes }));
    return principal;
  }

  async function requireRole(request: Request, action: ActionName, options: GuardOptions = {}): Promise<HumanPrincipal> {
    if (options.maxSessionAgeSeconds !== undefined &&
        !(Number.isFinite(options.maxSessionAgeSeconds) && options.maxSessionAgeSeconds >= 0)) {
      throw new DatabaseUsageError("maxSessionAgeSeconds must be finite and nonnegative");
    }
    const seen: Parameters<typeof check>[3] = {};
    const roles = rolesFor(action);
    try {
      if (!roles) throw new AccessDeniedError("unknown_action");
      return await check(request, roles, options, seen);
    } catch (error) {
      // A name that is not in the table is the caller's own string, so it is not recorded.
      const entry = { action: roles ? action : "access.check", ...(seen.user ? { actor: seen.user } : {}) };
      if (error instanceof AccessDeniedError) await auditDenial(database, error, entry);
      throw error;
    }
  }

  return {
    requireRole,
    protect: (action, handler, options) => async (request) => {
      let principal: HumanPrincipal;
      try {
        principal = await requireRole(request, action, options);
      } catch (error) {
        if (error instanceof AccessDeniedError) return deniedResponse(error);
        throw error;
      }
      try {
        return await handler(request, principal);
      } catch (error) {
        // Access that ended while the request ran, such as a session revoked before it could manage users.
        if (!(error instanceof AccessDeniedError)) throw error;
        await auditDenial(database, error, { action, actor: { id: principal.userId, kind: "human", role: principal.role } });
        return deniedResponse(error);
      }
    },
  };
}

export async function auditDenial(
  database: PlaneCDatabase,
  error: AccessDeniedError,
  entry: { action: string; actor?: Actor },
): Promise<void> {
  const counter = entry.actor ? refusalCounterKey(entry.actor) : `${DENIAL_KEY}anonymous:${error.reason}`;
  if (!(await countRefusal(database, counter))) return;
  await writeAudit(database.db, { actor: entry.actor ?? null, action: entry.action, outcome: "denied", reasonCode: error.reason });
}

/** Counts one refusal and says whether it gets its own row. Also closes a window that has ended. */
function countRefusal(database: PlaneCDatabase, key: string): Promise<boolean> {
  const windowEnd = sql`clock_timestamp() + make_interval(secs => ${DENIAL_AUDIT_LIMIT.windowSeconds})`;
  return database.withTransaction(async (tx) => {
    // The update locks the counter until commit, so one caller alone sees that the window has ended.
    const [row] = await tx
      .insert(authRateLimits)
      .values({ key, count: 1, windowEndsAt: windowEnd })
      .onConflictDoUpdate({ target: authRateLimits.key, set: { count: sql`${authRateLimits.count} + 1` } })
      .returning({ count: authRateLimits.count, over: sql<boolean>`${authRateLimits.windowEndsAt} <= clock_timestamp()` });
    if (!row!.over) return row!.count <= DENIAL_AUDIT_LIMIT.max;
    await recordSuppressed(tx, key, row!.count - 1);
    await tx.update(authRateLimits).set({ count: 1, windowEndsAt: windowEnd }).where(eq(authRateLimits.key, key));
    return true;
  });
}

async function recordSuppressed(tx: PlaneCTransaction, key: string, count: number): Promise<void> {
  const suppressed = count - DENIAL_AUDIT_LIMIT.max;
  if (suppressed <= 0) return;
  const [kind, subject = ""] = key.slice(DENIAL_KEY.length).split(":");
  await writeAudit(tx, {
    actor: kind === "human" || kind === "agent" ? { id: subject, kind } : null,
    action: "access.refusals_suppressed",
    outcome: "denied",
    details: { suppressed, window_seconds: DENIAL_AUDIT_LIMIT.windowSeconds, ...(kind === "anonymous" ? { reason: subject } : {}) },
  });
}

/** Records and drops the refusal counters whose window ended with no later refusal to close it. */
export function closeRefusalWindows(database: PlaneCDatabase): Promise<void> {
  return database.withTransaction(async (tx) => {
    const ended = await tx
      .delete(authRateLimits)
      .where(and(like(authRateLimits.key, `${DENIAL_KEY}%`), lt(authRateLimits.windowEndsAt, sql`clock_timestamp()`)))
      .returning({ key: authRateLimits.key, count: authRateLimits.count });
    for (const { key, count } of ended) await recordSuppressed(tx, key, count);
  });
}
