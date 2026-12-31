import { and, lte, notLike, or, sql } from "drizzle-orm";
import type { PlaneCDatabase } from "../db/client.js";
import { authEnrollmentInvites, authRateLimits, authSessions, authVerifications } from "../db/schema.js";
import { checkIdleMinutes, DEFAULT_IDLE_MINUTES } from "./config.js";
import { closeRefusalWindows } from "./guard.js";

/**
 * Whether a session has been used recently enough, noting this use at most once a minute. An idle one
 * is removed. One statement on the database clock, so no second request can revive what one found idle.
 */
export async function useSession(database: PlaneCDatabase, sessionId: string, idleMinutes: number): Promise<boolean> {
  checkIdleMinutes(idleMinutes);
  const idleSince = sql`statement_timestamp() - make_interval(mins => ${idleMinutes})`;
  const live = sql`expires_at > statement_timestamp() and last_seen_at > ${idleSince}`;
  // SKIP LOCKED: noting the use never makes a good request wait or fail.
  const { rows } = await database.db.execute<{ live: boolean }>(sql`
    with removed as (
      delete from auth_sessions where id = ${sessionId} and not (${live})),
    noted as (
      update auth_sessions set last_seen_at = statement_timestamp() where id in (
        select id from auth_sessions
        where id = ${sessionId} and ${live} and last_seen_at <= statement_timestamp() - interval '1 minute'
        for no key update skip locked))
    select exists (select 1 from auth_sessions where id = ${sessionId} and ${live}) as live`);
  return rows[0]?.live === true;
}

/**
 * Deletes expired and idle sessions, expired challenges, invites and counters. For the scheduler to
 * run hourly, with the same idle limit as sign-in.
 */
export async function pruneExpiredAuthRows(database: PlaneCDatabase, idleMinutes: number = DEFAULT_IDLE_MINUTES): Promise<void> {
  checkIdleMinutes(idleMinutes);
  const now = sql`clock_timestamp()`;
  const idleSince = sql`clock_timestamp() - make_interval(mins => ${idleMinutes})`;
  await database.db.delete(authSessions).where(or(lte(authSessions.expiresAt, now), lte(authSessions.lastSeenAt, idleSince)));
  await database.db.delete(authVerifications).where(lte(authVerifications.expiresAt, now));
  await database.db.delete(authEnrollmentInvites).where(lte(authEnrollmentInvites.expiresAt, now));
  await closeRefusalWindows(database);
  await database.db.delete(authRateLimits).where(and(lte(authRateLimits.windowEndsAt, now), notLike(authRateLimits.key, "audit:denials:%")));
}
