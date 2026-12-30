import { lt, sql } from "drizzle-orm";
import type { PlaneCDatabase } from "../db/client.js";
import { authEnrollmentInvites, authRateLimits, authSessions, authVerifications } from "../db/schema.js";

/** Deletes expired sessions, challenges, invites and counters. For the scheduler to run hourly. */
export async function pruneExpiredAuthRows(database: PlaneCDatabase): Promise<void> {
  const now = sql`clock_timestamp()`;
  await database.db.delete(authSessions).where(lt(authSessions.expiresAt, now));
  await database.db.delete(authVerifications).where(lt(authVerifications.expiresAt, now));
  await database.db.delete(authEnrollmentInvites).where(lt(authEnrollmentInvites.expiresAt, now));
  await database.db.delete(authRateLimits).where(lt(authRateLimits.windowEndsAt, now));
}
