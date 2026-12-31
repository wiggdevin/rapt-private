import { randomUUID } from "node:crypto";
import type { MediaBucket, StoredMedia, SweepableBucket } from "./bucket.js";
import { effectiveHorizonMs, resolveHorizonLimits, type DeletionHorizonLimits } from "./horizon.js";
import {
  finalPrefixFor,
  isExactEtag,
  isFencedOrderId,
  isFinalFilename,
  isStagingKeyOf,
  MEDIA_ROOTS,
  mediaPrefixesFor,
  stagingKeyFor,
} from "./keys.js";
import type {
  DeletionReceiptRecord,
  DurableDeletionStore,
  ExternalCopyConfirmation,
  FencedOrderRecord,
  FenceRefusal,
  IdRefusal,
  SweepKind,
  SweepRefusal,
  SweepResultRefusal,
  SweepTicket,
} from "./ports.js";

export * from "./bucket.js";
export * from "./horizon.js";
export { finalPrefixFor, mediaPrefixesFor, stagingKeyFor, stagingPrefixFor, temporaryPrefixFor } from "./keys.js";
export * from "./memory.js";
export * from "./memory-bucket.js";
export * from "./ports.js";
export { isSendableDeletionReceipt, type SendableDeletionReceipt } from "./receipts.js";

export interface FenceBuckets {
  /** Where uploads arrive and finished files are kept. */
  media: MediaBucket;
  /** Every other bucket that can hold media of an order, such as a backup. One that is missing here is never swept. */
  others: readonly SweepableBucket[];
}

/** Best effort. The fence never waits for it and never relies on it. */
export interface DeletionJobCanceller {
  cancelJobs(orderId: string): Promise<void>;
}

export interface DeletionFenceOptions {
  /** What the horizon is computed from. See `DEFAULT_DELETION_HORIZON_LIMITS`. */
  limits?: Partial<DeletionHorizonLimits>;
  /** Can only lengthen the computed horizon. */
  maxGrantHorizonMs?: number;
  jobs?: DeletionJobCanceller;
  /** Told about a failed cancellation. The deletion goes on without it, also if this throws. */
  onCancelFailure?: (error: unknown) => void;
  /** Waits before the release of a promotion is tried again. `failures` counts from 1. For tests. */
  pauseAfter?: (failures: number) => Promise<void>;
}

const RELEASE_TRIES = 3;

export type PromotionRefusal =
  | FenceRefusal
  | IdRefusal
  | "wrong_staging_key"
  | "invalid_filename"
  | "unverified_source"
  | "source_changed"
  | "source_missing";
export type PromotionResult = { promoted: true } | { promoted: false; reason: PromotionRefusal };

export type DeletionNotReadyCode = SweepRefusal | SweepResultRefusal | "media_remains";

/** The deletion is not finished. Call the same method again: at `retryAtMs` for `horizon_not_passed`. */
export class DeletionNotReadyError extends Error {
  constructor(
    readonly code: DeletionNotReadyCode,
    orderId: string,
    readonly retryAtMs?: number,
    options?: ErrorOptions,
  ) {
    super(`The deletion of order ${orderId} cannot go on yet: ${code}`, options);
    this.name = "DeletionNotReadyError";
  }
}

/**
 * The store did not confirm the release of a promotion, so it may still hold the second sweep back. Another promotion does
 * not release it: call `store.releasePromotion(orderId, promotionId)` once the store answers again.
 */
export class PromotionReleaseError extends Error {
  constructor(
    readonly orderId: string,
    readonly promotionId: string,
    /** Whether the file was copied. Null if storage gave no answer. */
    readonly copied: boolean | null,
    /** What failed before the release: the registration or the copy. Undefined if neither did. */
    readonly operationError: unknown,
    options: ErrorOptions,
  ) {
    const copy = copied === null ? "may have been copied" : copied ? "was copied" : "was not copied";
    super(`The release of promotion ${promotionId} of order ${orderId} failed. The file ${copy}.`, options);
    this.name = "PromotionReleaseError";
  }
}

/** Media turned up after our storage had been proven empty. The finding is recorded. */
export class OrphanedMediaError extends Error {
  constructor(
    orderId: string,
    /** Whether all of it is gone now. */
    readonly removed: boolean,
  ) {
    super(`Orphaned media found for deleted order ${orderId}`);
    this.name = "OrphanedMediaError";
  }
}

/** Every id in one of the first three lists is an alert. Do not log the ids. */
export interface FenceOrphanScan {
  /** DELETED orders that had media again. It is recorded and removed: a limit of the horizon did not hold. */
  cleaned: string[];
  /** DELETED orders whose media could not be recorded or removed. Scan again. */
  failed: string[];
  /** DELETED orders with media in the first listing and none in the second. Either proves nothing. Scan again. */
  unclear: string[];
  /** First path segments that belong to no known order. Never deleted here. */
  unknownOrders: string[];
}

/**
 * Race-free deletion of an order's media: `docs/deletion/fence.md`.
 *
 * All state and all time decisions are in the store, one atomic step each. This class only orders those steps and the
 * storage calls between them, so a crash at any point is repaired by calling the same method again.
 */
export class RaceFreeDeletionFence {
  /** Whoever mints upload links must use this same object. */
  readonly limits: Readonly<DeletionHorizonLimits>;
  readonly deletionHorizonMs: number;
  /** Copies, read once. If the caller's objects changed, a promotion could write where no sweep looks. */
  private readonly media: MediaBucket;
  private readonly allBuckets: readonly SweepableBucket[];
  private readonly cancellation: Readonly<Pick<DeletionFenceOptions, "jobs" | "onCancelFailure">>;
  private readonly pauseAfter: (failures: number) => Promise<void>;

  constructor(
    { media, others }: FenceBuckets,
    private readonly store: DurableDeletionStore,
    { limits, maxGrantHorizonMs, pauseAfter, ...cancellation }: DeletionFenceOptions = {},
  ) {
    this.limits = resolveHorizonLimits(limits);
    this.deletionHorizonMs = effectiveHorizonMs(this.limits, maxGrantHorizonMs);
    this.media = media;
    this.allBuckets = Object.freeze([media, ...others]);
    this.cancellation = Object.freeze(cancellation);
    this.pauseAfter = pauseAfter ?? ((failures) => new Promise((resolve) => setTimeout(resolve, failures * 200)));
  }

  async registerActiveOrder(orderId: string): Promise<FencedOrderRecord> {
    const order = await this.store.createActiveOrder(orderId);
    if (order.deletionState !== "ACTIVE") {
      throw new Error(`Order ${orderId} is terminal (${order.deletionState}) and cannot reopen; create a new orderId.`);
    }
    return order;
  }

  /** Permission for one key. Storage must enforce `expiresAtMs`. */
  async issueSingleKeyStagingGrant(
    orderId: string,
    attempt: number,
  ): Promise<{ key: string; generation: number; expiresAtMs: number }> {
    stagingKeyFor(orderId, 1, attempt); // Throws for a bad id or attempt before the store records a grant for it.
    const grant = await this.store.authorizeStagingGrant({ orderId, limits: this.limits });
    if (!grant.ok) throw new Error(`Order ${orderId} is not ACTIVE; refusing staging upload grant (${grant.reason})`);
    const { generation, expiresAtMs } = grant;
    return { key: stagingKeyFor(orderId, generation, attempt), generation, expiresAtMs };
  }

  /**
   * The only way from staging to final. `verifiedEtag` is the ETag of the object that was checked: if the object was
   * replaced since, storage refuses the copy. Throws `PromotionReleaseError` if the promotion could not be released.
   */
  async promoteStagingToFinal(request: {
    orderId: string;
    jobGeneration: number;
    stagingKey: string;
    verifiedEtag: string;
    finalFilename: string;
  }): Promise<PromotionResult> {
    const { orderId, jobGeneration: generation, stagingKey, verifiedEtag, finalFilename } = request;
    if (!isStagingKeyOf(stagingKey, orderId, generation)) return { promoted: false, reason: "wrong_staging_key" };
    if (!isFinalFilename(finalFilename)) return { promoted: false, reason: "invalid_filename" };
    if (!isExactEtag(verifiedEtag)) return { promoted: false, reason: "unverified_source" };

    const finalKey = `${finalPrefixFor(orderId)}${finalFilename}`;
    const promotionId = randomUUID();
    let copied: boolean | null = false;
    let operationError: unknown;
    // Inside the `try`: if the answer to the registration is lost, it may still have been stored.
    try {
      const registered = await this.store.registerPromotion({ orderId, generation, promotionId, finalKey });
      if (!registered.ok) return { promoted: false, reason: registered.reason };
      copied = null;
      const copy = await this.media.copyObject(stagingKey, finalKey, { sourceEtag: verifiedEtag });
      copied = copy.copied;
      return copy.copied ? { promoted: true } : { promoted: false, reason: copy.reason };
    } catch (error) {
      operationError = error;
      throw error;
    } finally {
      await this.release(orderId, promotionId, copied, operationError);
    }
  }

  /** The same id each time, so it does not matter whether a try that failed was stored. */
  private async release(orderId: string, promotionId: string, copied: boolean | null, operationError: unknown): Promise<void> {
    for (let failures = 1; ; failures++) {
      try {
        return await this.store.releasePromotion(orderId, promotionId);
      } catch (cause) {
        if (failures === RELEASE_TRIES) {
          throw new PromotionReleaseError(orderId, promotionId, copied, operationError, { cause });
        }
      }
      await this.pauseAfter(failures);
    }
  }

  /**
   * Makes the order terminal, makes DELETE_ORDER durable and runs the first sweep. The PROVISIONAL receipt exists from
   * the first of those steps. If a later one fails this throws, and calling it again finishes the rest.
   */
  async initiateDeletion(orderId: string): Promise<FencedOrderRecord> {
    const order = await this.store.beginDeletion({ orderId, horizonMs: this.deletionHorizonMs });
    if (order.deletionState === "DELETING") void this.cancelJobs(orderId);
    if (!order.durableDeleteRecorded) {
      await this.store.recordDurableDeleteOrder(orderId, order.orderGeneration);
      await this.store.markDurableDeleteRecorded(orderId);
    }
    if (order.firstSweepDoneAtMs === undefined) {
      await this.sweep(orderId, "first").catch((error: unknown) => {
        // Another call finished it in the meantime.
        if (!(error instanceof DeletionNotReadyError && error.code === "first_sweep_done")) throw error;
      });
    }
    return (await this.store.getOrder(orderId)) ?? order;
  }

  /**
   * The second sweep. It finishes a deletion that was initiated and never starts one: an ACTIVE order is refused.
   *
   * It needs `closeExternalCopies` of the store first, because only the caller knows which copies exist elsewhere. It
   * throws `DeletionNotReadyError` until then, until the horizon has passed and every promotion is released, and when
   * the sweep leaves anything behind. The receipt is FINAL only if no external copy is outstanding.
   *
   * If the receipt is already FINAL, this returns it and does not look at storage again. Media that arrives after that is
   * found by `scanForOrphans`. It makes the receipt PROVISIONAL, and then this is the call that writes the corrected one.
   * Find the cause first.
   */
  async finalizeSweepAndIssueReceipt({ orderId }: { orderId: string }): Promise<DeletionReceiptRecord> {
    const known = await this.store.getOrder(orderId);
    if (!known || known.deletionState === "ACTIVE") throw new Error(`Order ${orderId} is not being deleted`);
    const { deletionState } = await this.initiateDeletion(orderId);
    const receipt = await this.store.getReceipt(orderId);
    if (receipt?.status === "FINAL") return receipt;
    return deletionState === "DELETED" ? this.checkAgain(orderId) : this.sweep(orderId, "second");
  }

  /**
   * Records that one external copy is gone, then checks our own storage again. The last confirmation makes the receipt
   * FINAL, in whatever order they arrive. If it is already FINAL, storage is not looked at again. Null for an ACTIVE
   * order: it has no receipt yet.
   */
  async confirmExternalDeletion(
    request: ExternalCopyConfirmation & { orderId: string; copyId: string },
  ): Promise<DeletionReceiptRecord | null> {
    const { orderId, copyId, confirmedBy, evidenceRef } = request;
    await this.store.confirmExternalCopy({ orderId, copyId, confirmedBy, evidenceRef });
    const order = await this.store.getOrder(orderId);
    const receipt = await this.store.getReceipt(orderId);
    // Before the second sweep there is nothing to check again. That sweep will see this confirmation.
    if (order?.deletionState !== "DELETED" || receipt?.status === "FINAL") return receipt;
    // Media was found after the end of the deletion. Its corrected receipt is not written as a side effect.
    if (receipt?.internalPrefixEmptyVerifiedAt === null) return receipt;
    return this.checkAgain(orderId);
  }

  /**
   * The recurring scan behind the two sweeps. It looks at all media in every bucket, and records and removes what belongs
   * to a DELETED order. An order that is ACTIVE or still DELETING is left alone. It never makes a receipt FINAL.
   */
  async scanForOrphans(): Promise<FenceOrphanScan> {
    const orderIds = new Set<string>();
    for (const bucket of this.allBuckets) {
      for (const root of MEDIA_ROOTS) {
        for await (const { key } of listUnder(bucket, root)) orderIds.add(key.slice(root.length).split("/")[0] ?? "");
      }
    }
    const scan: FenceOrphanScan = { cleaned: [], failed: [], unclear: [], unknownOrders: [] };
    for (const orderId of [...orderIds].sort()) {
      const found = await this.scanOrder(orderId).catch(() => "failed" as const); // The others still get their turn.
      if (found) scan[found].push(orderId);
    }
    return scan;
  }

  private async scanOrder(orderId: string): Promise<keyof FenceOrphanScan | null> {
    const order = isFencedOrderId(orderId) ? await this.store.getOrder(orderId) : null;
    if (!order) return "unknownOrders";
    if (order.deletionState !== "DELETED") return null;
    // Listed again, because the order may have become DELETED since the first listing. Then this was no orphan.
    const ticket = await this.beginSweep(orderId, "second");
    const found = await this.listOrder(orderId);
    if (countOf(found) === 0) return "unclear"; // An empty listing that disagrees with another one. Not recorded.
    return (await this.recordOrphans(orderId, ticket, found)) ? "cleaned" : "failed";
  }

  /** For an order that was already proven empty: it looks before it removes, so that a finding is never lost. */
  private async checkAgain(orderId: string, begun?: SweepTicket): Promise<DeletionReceiptRecord> {
    const ticket = begun ?? (await this.beginSweep(orderId, "second"));
    const found = await this.listOrder(orderId);
    if (countOf(found) > 0) throw new OrphanedMediaError(orderId, await this.recordOrphans(orderId, ticket, found));
    return this.recordClean(orderId, ticket);
  }

  /** Removes only what it recorded. Anything that came after that stays for the next scan, which records it. */
  private async recordOrphans(orderId: string, { seq }: SweepTicket, found: readonly FoundMedia[]): Promise<boolean> {
    await this.store.recordSweep({ orderId, seq, leftovers: countOf(found) });
    return (await this.empty(orderId, found)).leftovers === 0;
  }

  /** Removes everything, lists again and records what is left. */
  private async sweep(orderId: string, kind: SweepKind): Promise<DeletionReceiptRecord> {
    const ticket = await this.beginSweep(orderId, kind);
    const found = await this.listOrder(orderId);
    // Another call can have finished the deletion since this one began. Then what is there came late, or is gone by now.
    if ((await this.store.getOrder(orderId))?.deletionState === "DELETED") return this.checkAgain(orderId, ticket);
    const { leftovers, cause } = await this.empty(orderId, found);
    if (leftovers === 0) return this.recordClean(orderId, ticket);
    await this.store.recordSweep({ orderId, seq: ticket.seq, leftovers });
    throw new DeletionNotReadyError("media_remains", orderId, undefined, { cause });
  }

  private async beginSweep(orderId: string, kind: SweepKind): Promise<SweepTicket> {
    const decision = await this.store.beginSweep({ orderId, kind });
    if (decision.ok) return decision.ticket;
    const waits = decision.reason === "horizon_not_passed" ? await this.store.getOrder(orderId) : null;
    throw new DeletionNotReadyError(decision.reason, orderId, waits?.horizonExpiresAtMs);
  }

  private async recordClean(orderId: string, { seq }: SweepTicket): Promise<DeletionReceiptRecord> {
    const result = await this.store.recordSweep({ orderId, seq, leftovers: 0 });
    if (!result.ok) throw new DeletionNotReadyError(result.reason, orderId);
    return result.receipt;
  }

  /** A bucket that fails does not keep the others. What counts in the end is the listing, not the answers. */
  private async empty(orderId: string, found: readonly FoundMedia[]): Promise<{ leftovers: number; cause?: unknown }> {
    let cause: unknown;
    for (const { bucket, media } of found) {
      if (media.length > 0) await bucket.removeMedia(media).catch((error: unknown) => (cause ??= error));
    }
    return { leftovers: countOf(await this.listOrder(orderId)), cause };
  }

  /** Each file once per bucket, however often it was listed. */
  private async listOrder(orderId: string): Promise<FoundMedia[]> {
    const found: FoundMedia[] = [];
    for (const bucket of this.allBuckets) {
      const media = new Map<string, StoredMedia>();
      for (const prefix of mediaPrefixesFor(orderId)) {
        for await (const item of listUnder(bucket, prefix)) media.set(JSON.stringify(item), item);
      }
      found.push({ bucket, media: [...media.values()] });
    }
    return found;
  }

  private async cancelJobs(orderId: string): Promise<void> {
    try {
      await this.cancellation.jobs?.cancelJobs(orderId);
    } catch (error) {
      try {
        this.cancellation.onCancelFailure?.(error);
      } catch {
        // Nobody waits for this, so an error here would end the process.
      }
    }
  }
}

interface FoundMedia {
  bucket: SweepableBucket;
  media: StoredMedia[];
}

function countOf(found: readonly FoundMedia[]): number {
  return found.reduce((sum, { media }) => sum + media.length, 0);
}

/**
 * A key from somewhere else would be another order's file, and the next step may be to remove it. So this checks and
 * yields its own copy, with the fields always in the same order.
 */
async function* listUnder(bucket: SweepableBucket, prefix: string): AsyncIterable<StoredMedia> {
  for await (const listed of bucket.listMedia(prefix)) {
    const { kind, key, id = "" } = listed as { kind: StoredMedia["kind"]; key: string; id?: string };
    const media: StoredMedia = kind === "object" ? { kind, key } : { kind, key, id };
    if (!media.key.startsWith(prefix)) throw new Error("A bucket listed a key outside the prefix");
    yield media;
  }
}
