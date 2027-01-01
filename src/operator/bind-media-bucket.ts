import { randomBytes } from "node:crypto";
import pg from "pg";
import { connectionConfigFromEnv } from "../db/config.js";
import { DatabaseConfigError, safeDbError } from "../db/errors.js";
import { BucketError, knownR2Bucket } from "../deletion/s3-bucket.js";
import { identitiesIn, identityKeyOf, isNamedOnly, type KnownBucket } from "../deletion/bucket-identity.js";
import { MEDIA_ROOTS } from "../deletion/keys.js";
import { loadMediaBucket } from "../edge/config.js";
import { EdgeStoreError } from "../edge/r2.js";
import { isDirectEntry } from "../server/entry.js";

/** Says what somebody has to look at. Names no key and no value. */
export class BindError extends Error {
  override readonly name = "BindError";
}

/**
 * Ties one bucket to one database, for good. Safe to run again: it finishes what was cut off and changes nothing after
 * that. Anything it does not expect ends it, because a wrong pair would let a deletion look finished.
 */
export async function bindMediaBucket(client: Pick<pg.Client, "query">, { media, files, sha256 }: KnownBucket): Promise<"bound" | "already"> {
  const readRow = async () => {
    const { rows } = await client.query<{ identity: string; bucket_sha256: string }>("select identity, bucket_sha256 from public.media_bucket_identity");
    return rows[0];
  };
  const before = await identitiesIn(media);
  let row = await readRow();
  if (!row) {
    if (before.length > 0) throw new BindError("This bucket belongs to another database");
    await refuseMedia(client, media);
    await client.query("insert into public.media_bucket_identity (identity, bucket_sha256) values ($1, $2) on conflict do nothing", [
      randomBytes(32).toString("hex"), sha256,
    ]);
    // Another run may have been first.
    row = (await readRow())!;
  }
  if (row.bucket_sha256 !== sha256) throw new BindError("This database belongs to another bucket");
  const key = identityKeyOf(row.identity);
  if (isNamedOnly(before, key)) return "already";
  if (before.length > 0) throw new BindError("This bucket carries another name, or more than one");
  // Also after an earlier run was cut off: nothing is stored before the bucket has its name.
  await refuseMedia(client, media);
  // Refused if another run was first. The listing decides.
  await files.put(key, Buffer.from("The media bucket of one database. Do not remove or copy this file.\n"), {
    contentType: "text/plain", cacheControl: "no-store", condition: { ifNoneMatch: "*" },
  });
  if (!isNamedOnly(await identitiesIn(media), key)) throw new BindError("The bucket was marked, and the listing does not show it");
  return "bound";
}

async function refuseMedia(client: Pick<pg.Client, "query">, media: KnownBucket["media"]): Promise<void> {
  for (const root of MEDIA_ROOTS) {
    for await (const _media of media.listMedia(root)) throw new BindError("This bucket already has media, so it is not clear whose it is");
  }
  const { rows: [stored] } = await client.query<{ media: boolean }>(`select exists (select 1 from public.media_promotions)
    or exists (select 1 from public.registered_media_copies) or exists (select 1 from public.print_artworks)
    or exists (select 1 from public.staging_grants) or exists (select 1 from public.staging_upload_grants) as media`);
  if (stored!.media) throw new BindError("This database already has media, and it is not in this bucket");
}

function bucketFromEnv(): KnownBucket {
  try {
    return knownR2Bucket(loadMediaBucket(process.env));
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
