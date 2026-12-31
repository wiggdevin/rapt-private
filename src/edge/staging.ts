import { stagingPrefixFor, type MediaBucketAdapter, type RaceFreeDeletionFence } from "../deletion/fence.js";
import { isMediaFilename, UPLOAD_GRANT_MAX_SECONDS, type OrderAccessPort, type UploadGrant } from "./presign.js";
import type { ObjectInfoPort } from "./r2.js";

/**
 * How long a deletion must wait after the order left ACTIVE before its second sweep: the longest life of an upload URL,
 * plus the longest job, plus the longest upload, plus the clock difference between the parties.
 *
 * The store checks a signed URL when the request STARTS. An upload that began one second before expiry may finish long
 * after it, so the life of the URL alone is never enough. The first two limits have no default because this module
 * cannot know them: whoever runs the jobs must also enforce them.
 */
export function deletionHorizonSeconds(limits: {
  maxJobRuntimeSeconds: number;
  maxUploadTransferSeconds: number;
  clockSkewSeconds: number;
}): number {
  const { maxJobRuntimeSeconds, maxUploadTransferSeconds, clockSkewSeconds } = limits;
  for (const [name, value] of Object.entries({ maxJobRuntimeSeconds, maxUploadTransferSeconds, clockSkewSeconds })) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a whole number of seconds`);
  }
  if (maxUploadTransferSeconds === 0) throw new Error("maxUploadTransferSeconds must be above zero");
  return UPLOAD_GRANT_MAX_SECONDS + maxJobRuntimeSeconds + maxUploadTransferSeconds + clockSkewSeconds;
}

export type StagedObjectProblem = "missing" | "size_mismatch" | "content_type_mismatch" | "late_upload";

export type StagedObjectCheck = { ok: true; etag: string } | { ok: false; reason: StagedObjectProblem };

/**
 * Compares what the store holds with what was granted. Required before any promotion: a signed length and type are
 * only as good as the store's enforcement of them. Storage errors are thrown, never read as "fine".
 */
export async function verifyStagedObject(
  objects: ObjectInfoPort,
  grant: Pick<UploadGrant, "key" | "headers" | "contentLength" | "expiresAtMs">,
): Promise<StagedObjectCheck> {
  const found = await objects.head(grant.key);
  if (!found) return { ok: false, reason: "missing" };
  if (found.size !== grant.contentLength) return { ok: false, reason: "size_mismatch" };
  if (found.contentType !== grant.headers["content-type"]) return { ok: false, reason: "content_type_mismatch" };
  if (!(found.lastModifiedMs < grant.expiresAtMs)) return { ok: false, reason: "late_upload" };
  return { ok: true, etag: found.etag };
}

/** The one way from `staging/` to `orders/`: the check above, then the fence's own ACTIVE and generation check. */
export async function promoteStagedUpload(options: {
  objects: ObjectInfoPort;
  fence: Pick<RaceFreeDeletionFence, "promoteStagingToFinal">;
  orderId: string;
  generation: number;
  grant: Pick<UploadGrant, "key" | "headers" | "contentLength" | "expiresAtMs">;
  finalFilename: string;
}): Promise<{ promoted: boolean; reason?: string }> {
  const { objects, fence, orderId, generation, grant, finalFilename } = options;
  const prefix = `${stagingPrefixFor(orderId)}${generation}/`;
  if (!grant.key.startsWith(prefix) || !/^[1-9]\d*$/.test(grant.key.slice(prefix.length))) {
    return { promoted: false, reason: "wrong_order" };
  }
  // Under any other name `mintRead` could never serve the file.
  if (!isMediaFilename(finalFilename)) return { promoted: false, reason: "invalid_filename" };
  const check = await verifyStagedObject(objects, grant);
  if (!check.ok) return { promoted: false, reason: check.reason };
  return fence.promoteStagingToFinal({ orderId, jobGeneration: generation, stagingKey: grant.key, finalFilename });
}

export interface OrphanSweep {
  /** Orders already DELETED that still had files, versions or unfinished uploads. Now removed. Any entry is an alert. */
  cleaned: string[];
  /** Files under an order id that has no record. Never deleted here: look first. */
  unknownOrders: string[];
}

/**
 * The recurring scan behind the two sweeps of a deletion. It finds what arrived after both. Run it at least daily, and
 * do not log the ids it returns. Orders that are ACTIVE or still DELETING are left alone.
 */
export async function sweepMediaOrphans(options: {
  bucket: Pick<MediaBucketAdapter, "listPrefix" | "listVersions" | "listMultipartUploads" | "deleteAllUnderPrefix">;
  orders: OrderAccessPort;
}): Promise<OrphanSweep> {
  const { bucket, orders } = options;
  const prefixes = new Map<string, Set<string>>();
  for (const root of ["staging/", "orders/"]) {
    const keys = [
      ...(await bucket.listPrefix(root)),
      ...(await bucket.listVersions(root)),
      ...(await bucket.listMultipartUploads(root)),
    ];
    for (const key of keys) {
      const orderId = key.slice(root.length).split("/")[0] ?? "";
      prefixes.set(orderId, (prefixes.get(orderId) ?? new Set<string>()).add(`${root}${orderId}/`));
    }
  }
  const result: OrphanSweep = { cleaned: [], unknownOrders: [] };
  for (const [orderId, found] of prefixes) {
    const order = orderId === "" ? null : await orders.getOrder(orderId);
    if (!order) result.unknownOrders.push(orderId);
    else if (order.deletionState === "DELETED") {
      for (const prefix of found) await bucket.deleteAllUnderPrefix(prefix);
      result.cleaned.push(orderId);
    }
  }
  return result;
}
