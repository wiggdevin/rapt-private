import type { EdgeObjectStore } from "../edge/r2.js";
import type { CopyObjectResult, MediaBucket, StoredMedia, SweepableBucket } from "./bucket.js";

/** Outside the roots that hold media, so no sweep removes it and no order can have it. */
export const IDENTITY_ROOT = "identity/";
export const identityKeyOf = (identity: string): string => IDENTITY_ROOT + identity;

export interface BucketIdentity {
  /** The name that the bucket carries. */
  identity: string;
  /** `bucketSha256Of` its address. A copy of the whole bucket carries the name too. */
  bucketSha256: string;
}

/** What the database knows. Null if no bucket was bound. Read each time: it costs little, and a restart is easily forgotten. */
export type ReadBucketIdentity = () => Promise<BucketIdentity | null>;

export type WrongBucketCode =
  /** The database names no bucket. */
  | "bucket_not_bound"
  /** This one has another address, does not carry the name that the database has, or carries another one as well. */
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

/** Everything here reaches one bucket, so it is made from one set of settings (`knownR2Bucket`). */
export interface KnownBucket {
  media: MediaBucket;
  files: EdgeObjectStore;
  /** `bucketSha256Of` the address that the settings give. */
  sha256: string;
}

async function checkedKey({ media, sha256 }: Pick<KnownBucket, "media" | "sha256">, readIdentity: ReadBucketIdentity): Promise<string> {
  const bound = await readIdentity();
  if (!bound) throw new WrongBucketError("bucket_not_bound");
  const key = identityKeyOf(bound.identity);
  if (bound.bucketSha256 !== sha256 || !isNamedOnly(await identitiesIn(media), key)) throw new WrongBucketError("wrong_bucket");
  return key;
}

/** An unfinished upload or a delete marker under that key is no name. */
export const isNamedOnly = (found: readonly StoredMedia[], key: string): boolean =>
  found.length === 1 && found[0]!.key === key && (found[0]!.kind === "object" || found[0]!.kind === "version");

/**
 * The media bucket, once it has shown that it is the right one. An empty listing is what a deletion is proven with, and
 * another bucket is empty too. The name is asked for through the same client, so it has the same account, bucket and folder.
 */
export class IdentifiedMediaBucket implements MediaBucket {
  constructor(private readonly bucket: Pick<KnownBucket, "media" | "sha256">, private readonly readIdentity: ReadBucketIdentity) {}

  async *listMedia(prefix: string): AsyncIterable<StoredMedia> {
    await this.check();
    yield* this.bucket.media.listMedia(prefix);
  }

  async removeMedia(media: readonly StoredMedia[]): Promise<void> {
    await this.check();
    await this.bucket.media.removeMedia(media);
  }

  async copyObject(sourceKey: string, targetKey: string, condition: { sourceEtag: string }): Promise<CopyObjectResult> {
    await this.check();
    return this.bucket.media.copyObject(sourceKey, targetKey, condition);
  }

  private async check(): Promise<void> {
    await checkedKey(this.bucket, this.readIdentity);
  }
}

/**
 * The same for what writes finished files: a file in another bucket would never be swept. It is another client than the one
 * that lists, so it has to find the name as well.
 */
export const identifiedFiles = (bucket: KnownBucket, readIdentity: ReadBucketIdentity): EdgeObjectStore => ({
  get: (key) => bucket.files.get(key),
  async put(key, body, options) {
    if (!await bucket.files.get(await checkedKey(bucket, readIdentity))) throw new WrongBucketError("wrong_bucket");
    return bucket.files.put(key, body, options);
  },
});
