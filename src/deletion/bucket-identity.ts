import type { EdgeObjectStore } from "../edge/r2.js";
import type { CopyObjectResult, MediaBucket, StoredMedia, SweepableBucket } from "./bucket.js";

/** Outside the roots that hold media, so no sweep removes it and no order can have it. */
export const IDENTITY_ROOT = "identity/";
export const identityKeyOf = (identity: string): string => IDENTITY_ROOT + identity;

/** What a bucket must carry. Null if none was bound. Read each time: it costs little, and a restart is easily forgotten. */
export type ReadBucketIdentity = () => Promise<string | null>;

export type WrongBucketCode =
  /** The database names no bucket. */
  | "bucket_not_bound"
  /** This one does not carry the name that the database has, or carries another one as well. */
  | "wrong_bucket";

/** Nothing was listed, removed or written. */
export class WrongBucketError extends Error {
  override readonly name = "WrongBucketError";
  constructor(readonly code: WrongBucketCode) {
    super(`The media bucket cannot be used: ${code}`);
  }
}

/** Everything that names a bucket. Exactly one thing, unless somebody mixed two up. */
export async function identitiesIn(bucket: Pick<SweepableBucket, "listMedia">): Promise<StoredMedia[]> {
  const found: StoredMedia[] = [];
  for await (const item of bucket.listMedia(IDENTITY_ROOT)) found.push(item);
  return found;
}

/**
 * The media bucket, once it has shown that it is the right one. An empty listing is what a deletion is proven with, and
 * another bucket is empty too. The name is asked for through the same client, so it has the same account, bucket and folder.
 */
export class IdentifiedMediaBucket implements MediaBucket {
  constructor(private readonly bucket: MediaBucket, private readonly readIdentity: ReadBucketIdentity) {}

  async *listMedia(prefix: string): AsyncIterable<StoredMedia> {
    await this.check();
    yield* this.bucket.listMedia(prefix);
  }

  async removeMedia(media: readonly StoredMedia[]): Promise<void> {
    await this.check();
    await this.bucket.removeMedia(media);
  }

  async copyObject(sourceKey: string, targetKey: string, condition: { sourceEtag: string }): Promise<CopyObjectResult> {
    await this.check();
    return this.bucket.copyObject(sourceKey, targetKey, condition);
  }

  private async check(): Promise<void> {
    const identity = await this.readIdentity();
    if (identity === null) throw new WrongBucketError("bucket_not_bound");
    const [only, ...others] = await identitiesIn(this.bucket);
    const isStored = only?.kind === "object" || only?.kind === "version";
    if (!isStored || others.length > 0 || only.key !== identityKeyOf(identity)) throw new WrongBucketError("wrong_bucket");
  }
}

/** The same for what writes finished files: a file in another bucket would never be swept. */
export const identifiedFiles = (files: EdgeObjectStore, readIdentity: ReadBucketIdentity): EdgeObjectStore => ({
  get: (key) => files.get(key),
  async put(key, body, options) {
    const identity = await readIdentity();
    if (identity === null) throw new WrongBucketError("bucket_not_bound");
    if (!await files.get(identityKeyOf(identity))) throw new WrongBucketError("wrong_bucket");
    return files.put(key, body, options);
  },
});
