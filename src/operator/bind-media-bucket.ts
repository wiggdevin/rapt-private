import { createHash, randomBytes } from "node:crypto";
import pg from "pg";
import { connectionConfigFromEnv } from "../db/config.js";
import { DatabaseConfigError, safeDbError } from "../db/errors.js";
import { BucketError, r2MediaBucket } from "../deletion/s3-bucket.js";
import type { SweepableBucket } from "../deletion/bucket.js";
import { identitiesIn, identityKeyOf } from "../deletion/bucket-identity.js";
import { MEDIA_ROOTS } from "../deletion/keys.js";
import { loadMediaBucket } from "../edge/config.js";
import { EdgeStoreError, r2Host, R2ObjectStore, type EdgeObjectStore } from "../edge/r2.js";
import { isDirectEntry } from "../server/entry.js";

/** Says what somebody has to look at. Names no key and no value. */
export class BindError extends Error {
  override readonly name = "BindError";
}

export interface BucketToBind {
  /** What the sweeps use, and what writes. Both must reach the same bucket. */
  listing: Pick<SweepableBucket, "listMedia">;
  files: EdgeObjectStore;
  /** Its full address. Only the hash is stored. */
  address: string;
}

/**
 * Ties one bucket to one database, for good. Safe to run again: it finishes what was cut off and changes nothing after
 * that. Anything it does not expect ends it, because a wrong pair would let a deletion look finished.
 */
export async function bindMediaBucket(client: Pick<pg.Client, "query">, { listing, files, address }: BucketToBind): Promise<"bound" | "already"> {
  const bucketSha256 = createHash("sha256").update(address).digest("hex");
  const readRow = async () => {
    const { rows } = await client.query<{ identity: string; bucket_sha256: string }>("select identity, bucket_sha256 from public.media_bucket_identity");
    return rows[0];
  };
  const before = await identitiesIn(listing);
  let row = await readRow();
  if (!row) {
    if (before.length > 0) throw new BindError("This bucket belongs to another database");
    for (const root of MEDIA_ROOTS) {
      for await (const _media of listing.listMedia(root)) throw new BindError("This bucket already has media, so it is not clear whose it is");
    }
    await client.query("insert into public.media_bucket_identity (identity, bucket_sha256) values ($1, $2) on conflict do nothing", [
      randomBytes(32).toString("hex"), bucketSha256,
    ]);
    // Another run may have been first.
    row = (await readRow())!;
  }
  if (row.bucket_sha256 !== bucketSha256) throw new BindError("This database belongs to another bucket");
  const key = identityKeyOf(row.identity);
  const isBound = (found: typeof before) => found.length === 1 && found[0]!.key === key && (found[0]!.kind === "object" || found[0]!.kind === "version");
  if (isBound(before)) return "already";
  if (before.length > 0) throw new BindError("This bucket carries another name, or more than one");
  // Refused if another run was first. The listing decides.
  await files.put(key, Buffer.from("The media bucket of one database. Do not remove or copy this file.\n"), {
    contentType: "text/plain", cacheControl: "no-store", condition: { ifNoneMatch: "*" },
  });
  if (!isBound(await identitiesIn(listing))) throw new BindError("The bucket was marked, and the listing does not show it");
  return "bound";
}

function bucketFromEnv(): BucketToBind {
  try {
    const location = loadMediaBucket(process.env);
    return {
      listing: r2MediaBucket(location), files: new R2ObjectStore(location), address: `https://${r2Host(location.accountId)}/${location.bucket}/`,
    };
  } catch (error) {
    // These name a setting and never its value.
    throw new BindError((error as Error).message);
  }
}

async function main(): Promise<void> {
  const bucket = bucketFromEnv();
  const client = new pg.Client({ ...connectionConfigFromEnv("DATABASE_DIRECT_URL"), application_name: "rapt-bind-media-bucket", connectionTimeoutMillis: 10_000, statement_timeout: 10_000 });
  // An idle disconnect would otherwise crash the process; the next query reports it.
  client.on("error", () => {});
  await client.connect();
  try {
    const result = await bindMediaBucket(client, bucket);
    console.log(result === "bound" ? "The media bucket now belongs to this database" : "The media bucket belongs to this database already");
  } finally {
    await client.end().catch(() => {});
  }
}

if (isDirectEntry(import.meta.url)) {
  main().catch((error: unknown) => {
    const safe = [BindError, DatabaseConfigError, BucketError, EdgeStoreError].some((known) => error instanceof known);
    console.error(safe ? (error as Error).message : `The bucket could not be bound (SQLSTATE ${safeDbError(error).sqlState ?? "none"})`);
    process.exitCode = 1;
  });
}
