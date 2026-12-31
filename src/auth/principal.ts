import { and, eq, gt, sql } from "drizzle-orm";
import type { PlaneCTransaction } from "../db/client.js";
import { DatabaseUsageError } from "../db/errors.js";
import { authSessions, authUsers } from "../db/schema.js";
import { checkIdleMinutes, DEFAULT_IDLE_MINUTES } from "./config.js";

export const CONSOLE_ROLES = Object.freeze(["owner", "operator"] as const);
export type ConsoleRole = (typeof CONSOLE_ROLES)[number];

/**
 * A signed-in human. Only the guard creates one, from rows it has just read. It is a snapshot for one
 * request: do not keep it. Anything that matters calls `assertPrincipalCurrent` in its transaction.
 */
export interface HumanPrincipal {
  readonly kind: "human";
  readonly userId: string;
  readonly role: ConsoleRole;
  readonly sessionId: string;
  readonly signedInAt: Date;
}

export type DenialReason =
  | "not_signed_in"
  | "non_browser_credentials"
  | "cross_origin"
  | "not_human"
  | "account_disabled"
  | "role_not_allowed"
  | "unknown_action"
  | "reauthentication_required"
  | "rate_limited"
  | "invite_invalid"
  | "ceremony_failed";

const STATUS: Record<DenialReason, number> = {
  not_signed_in: 401,
  non_browser_credentials: 403,
  cross_origin: 403,
  not_human: 403,
  account_disabled: 403,
  role_not_allowed: 403,
  unknown_action: 403,
  reauthentication_required: 401,
  rate_limited: 429,
  invite_invalid: 403,
  ceremony_failed: 401,
};

/** Thrown by the guard and turned into a response by `guard.protect` and the auth handler. */
export class AccessDeniedError extends Error {
  override readonly name = "AccessDeniedError";
  readonly status: number;
  constructor(readonly reason: DenialReason) {
    super(`access denied: ${reason}`);
    this.status = STATUS[reason];
  }
}

export interface CurrentPrincipalOptions {
  /**
   * How long ago the person may have signed in, 1 to 60 minutes. Null means it does not matter, and is
   * right only for an action that restricts: stopping something is never made harder.
   */
  maxSessionMinutes?: number | null;
  /** Use the configured session idle limit, even for a restriction. */
  idleMinutes?: number;
  /** Take the deletion lock immediately when signing out, avoiding concurrent lock upgrades. */
  endingSession?: boolean;
}

/** For actions that widen access or spend money: sign in again after this long. */
export const FRESH_SESSION_MINUTES = 15;

/**
 * Checks, inside the transaction that makes a change, that the person may still make it. The locks
 * make signing out, disabling the person or changing their role wait for this transaction, or this
 * one see it. Call it before any other write.
 */
export async function assertPrincipalCurrent(
  tx: PlaneCTransaction,
  principal: HumanPrincipal,
  roles: readonly ConsoleRole[],
  options: CurrentPrincipalOptions = {},
): Promise<void> {
  const { maxSessionMinutes: minutes = FRESH_SESSION_MINUTES, idleMinutes = DEFAULT_IDLE_MINUTES } = options;
  checkIdleMinutes(idleMinutes);
  if (minutes !== null && !(Number.isInteger(minutes) && minutes >= 1 && minutes <= 60)) {
    throw new DatabaseUsageError("maxSessionMinutes must be null or a whole number from 1 to 60");
  }
  const [user] = await tx
    .select({ role: authUsers.role, kind: authUsers.principalKind, disabledAt: authUsers.disabledAt })
    .from(authUsers)
    .where(eq(authUsers.id, principal.userId))
    .for("share");
  if (!user) throw new AccessDeniedError("not_signed_in");
  if (user.kind !== "human") throw new AccessDeniedError("not_human");
  if (user.disabledAt !== null) throw new AccessDeniedError("account_disabled");
  // Ordinary checks allow activity updates and block deletions. Sign-out itself needs the deletion lock.
  const [session] = await tx
    .select({ fresh: minutes === null ? sql<boolean>`true` : sql<boolean>`${authSessions.createdAt} > clock_timestamp() - make_interval(mins => ${minutes})` })
    .from(authSessions)
    .where(and(
      eq(authSessions.id, principal.sessionId),
      eq(authSessions.userId, principal.userId),
      gt(authSessions.expiresAt, sql`clock_timestamp()`),
      gt(authSessions.lastSeenAt, sql`clock_timestamp() - make_interval(mins => ${idleMinutes})`),
    ))
    .for(options.endingSession ? "update" : "key share");
  if (!session) throw new AccessDeniedError("not_signed_in");
  if (!roles.some((role) => role === user.role)) throw new AccessDeniedError("role_not_allowed");
  if (!session.fresh) throw new AccessDeniedError("reauthentication_required");
}

export type Handler = (request: Request) => Promise<Response>;

/** JSON response that no cache may keep. */
export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers },
  });
}

export const deniedResponse = (error: AccessDeniedError): Response =>
  json({ error: error.reason }, error.status, error.reason === "rate_limited" ? { "retry-after": "60" } : {});
