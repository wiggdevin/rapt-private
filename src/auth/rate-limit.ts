import { createHmac } from "node:crypto";
import { sql } from "drizzle-orm";
import type { PlaneCQueryable } from "../db/client.js";
import { authRateLimits } from "../db/schema.js";

export interface RateLimit {
  max: number;
  windowSeconds: number;
}

/** Counts one use of `key` in a fixed window. One atomic statement, so parallel callers cannot slip past. */
export async function withinRateLimit(db: PlaneCQueryable, key: string, limit: RateLimit): Promise<boolean> {
  const windowEnd = sql`clock_timestamp() + make_interval(secs => ${limit.windowSeconds})`;
  const [row] = await db
    .insert(authRateLimits)
    .values({ key, count: 1, windowEndsAt: windowEnd })
    .onConflictDoUpdate({
      target: authRateLimits.key,
      set: {
        count: sql`case when ${authRateLimits.windowEndsAt} <= clock_timestamp() then 1 else ${authRateLimits.count} + 1 end`,
        windowEndsAt: sql`case when ${authRateLimits.windowEndsAt} <= clock_timestamp() then ${windowEnd} else ${authRateLimits.windowEndsAt} end`,
      },
    })
    .returning({ count: authRateLimits.count });
  return row !== undefined && row.count <= limit.max;
}

/** Stable per-client key that does not store the address. */
export const clientKey = (secret: string, address: string): string =>
  createHmac("sha256", secret).update(`rate-limit:${address}`).digest("hex").slice(0, 32);
