import type { BucketIdentity } from "../deletion/bucket-identity.js";
import type { PlaneCDatabase } from "./client.js";
import { mediaBucketIdentity } from "./schema.js";

/** The media bucket of this database, or null if none was bound yet. */
export async function mediaBucketIdentityOf({ db }: PlaneCDatabase): Promise<BucketIdentity | null> {
  const [row] = await db.select({ identity: mediaBucketIdentity.identity, bucketSha256: mediaBucketIdentity.bucketSha256 }).from(mediaBucketIdentity);
  return row ?? null;
}
