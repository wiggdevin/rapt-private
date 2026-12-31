import { createHmac } from "node:crypto";
import { isIPv6 } from "node:net";
import { and, eq, gt, gte, sql } from "drizzle-orm";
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

/** Whether `key` has nothing left in its current window. Counts nothing and stores nothing. */
export async function isExhausted(db: PlaneCQueryable, key: string, limit: RateLimit): Promise<boolean> {
  const rows = await db
    .select({ key: authRateLimits.key })
    .from(authRateLimits)
    .where(and(eq(authRateLimits.key, key), gt(authRateLimits.windowEndsAt, sql`clock_timestamp()`), gte(authRateLimits.count, limit.max)));
  return rows.length > 0;
}

/** One customer connection usually gets a whole IPv6 /64, so that is what counts as one client. */
export function clientNetwork(address: string): string {
  // Only bracketed IPv6 has an unambiguous port. A bare final group is part of the address.
  const host = address.trim().toLowerCase()
    .replace(/^\[([^\]]*)\](?::\d+)?$/, "$1")
    .replace(/^([^:]+):\d+$/, "$1")
    .replace(/%.*$/, "");
  const plain = host.replace(/(^|:)(\d+\.\d+\.\d+\.\d+)$/, (_, prefix: string, dotted: string) =>
    prefix + dotted.split(".").map((part) => part.replace(/^0+(?=\d)/, "")).join("."));
  if (!isIPv6(plain)) return plain;
  const canonical = new URL(`http://[${plain}]`).hostname.slice(1, -1); // hex groups, "::" at most once
  const [head = "", tail] = canonical.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  if (groups.slice(0, 5).every((g) => g === "0") && groups[5] === "ffff") {
    // An IPv4 client seen through an IPv6 socket.
    return groups.slice(6).flatMap((g) => [parseInt(g, 16) >> 8, parseInt(g, 16) & 255]).join(".");
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}

/** Stable per-client key that does not store the address. */
export const clientKey = (secret: string, address: string): string =>
  createHmac("sha256", secret).update(`rate-limit:${clientNetwork(address)}`).digest("hex").slice(0, 32);
