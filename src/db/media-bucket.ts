import type { PlaneCDatabase } from "./client.js";
import { mediaBucketIdentity } from "./schema.js";

/** The name that the media bucket of this database carries, or null if none was bound yet. */
export async function mediaBucketIdentityOf({ db }: PlaneCDatabase): Promise<string | null> {
  const [row] = await db.select({ identity: mediaBucketIdentity.identity }).from(mediaBucketIdentity);
  return row?.identity ?? null;
}
