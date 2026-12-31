import { lt, lte, notLike, or, and, sql } from "drizzle-orm";
import type { PlaneCDatabase } from "../db/client.js";
import { authEnrollmentInvites, authRateLimits, authSessions, authVerifications } from "../db/schema.js";
import { DEFAULT_IDLE_MINUTES } from "./config.js";
import { closeRefusalWindows } from "./guard.js";

/**
 * Whether a session has been used recently enough, noting this use at most once a minute. An idle one
 * is removed. One statement on the database clock, so no second request can revive what one found idle.
 */
export async function useSession(database: PlaneCDatabase, sessionId: string, idleMinutes: number): Promise<boolean> {
  const idleSince = sql`statement_timestamp() - make_interval(mins => ${idleMinutes})`;
  // SKIP LOCKED: noting the use never makes a good request wait or fail.
  const { rows } = await database.db.execute<{ live: boolean }>(sql`
    with removed as (delete from auth_sessions where id = ${sessionId} and last_seen_at <= ${idleSince}),
    noted as (
      update auth_sessions set last_seen_at = statement_timestamp() where id in (
        select id from auth_sessions
        where id = ${sessionId} and last_seen_at > ${idleSince} and last_seen_at <= statement_timestamp() - interval '1 minute'
        for no key update skip locked))
    select exists (select 1 from auth_sessions where id = ${sessionId} and last_seen_at > ${idleSince}) as live`);
  return rows[0]?.live === true;
}

/**
 * Deletes expired and idle sessions, expired challenges, invites and counters. For the scheduler to
 * run hourly, with the same idle limit as sign-in.
 */
export async function pruneExpiredAuthRows(database: PlaneCDatabase, idleMinutes: number = DEFAULT_IDLE_MINUTES): Promise<void> {
  const now = sql`clock_timestamp()`;
  const idleSince = sql`clock_timestamp() - make_interval(mins => ${idleMinutes})`;
  await database.db.delete(authSessions).where(or(lt(authSessions.expiresAt, now), lte(authSessions.lastSeenAt, idleSince)));
  await database.db.delete(authVerifications).where(lt(authVerifications.expiresAt, now));
  await database.db.delete(authEnrollmentInvites).where(lt(authEnrollmentInvites.expiresAt, now));
  await closeRefusalWindows(database);
  // Refusal counters are left to the line above, which records them as it drops them.
  await database.db.delete(authRateLimits).where(and(lt(authRateLimits.windowEndsAt, now), notLike(authRateLimits.key, "audit:denials:%")));
}
