import { randomUUID } from "node:crypto";
import { effectiveHorizonMs, resolveHorizonLimits, type DeletionHorizonLimits } from "./horizon.js";
import {
  assertFencedOrderId,
  finalPrefixFor,
  isExactEtag,
  isFinalFilename,
  isStagingKeyOf,
  MEDIA_ROOTS,
  mediaPrefixesFor,
  stagingKeyFor,
} from "./keys.js";
import {
  EXTERNAL_COPY_KINDS,
  isSendableDeletionReceipt,
  type DeletionJobCanceller,
  type DeletionReceiptRecord,
  type DurableDeletionStore,
  type ExternalCopiesState,
  type ExternalCopyKind,
  type FencedOrderRecord,
  type FenceRefusal,
  type MediaBucketAdapter,
  type SendableDeletionReceipt,
} from "./ports.js";

export * from "./horizon.js";
export { finalPrefixFor, mediaPrefixesFor, stagingKeyFor, stagingPrefixFor, temporaryPrefixFor } from "./keys.js";
export * from "./memory.js";
export * from "./ports.js";

export type PromotionRefusal =
  | FenceRefusal
  | "wrong_staging_key"
  | "invalid_filename"
  | "unverified_source"
  | "source_changed"
  | "source_missing";

export type PromotionResult = { promoted: true } | { promoted: false; reason: PromotionRefusal };

export type DeletionNotReadyCode = "horizon" | "draining" | "dirty";

/** Nothing is wrong with the deletion, it is only not finished. Call again: at `retryAtMs` for `horizon`. */
export class DeletionNotReadyError extends Error {
  constructor(
    readonly code: DeletionNotReadyCode,
    message: string,
    readonly retryAtMs?: number,
  ) {
    super(message);
    this.name = "DeletionNotReadyError";
  }
}

/** Media turned up after our storage had been proven empty. The confirmation itself was recorded. */
export class OrphanedMediaError extends Error {
  constructor(orderId: string) {
    super(`Orphaned internal objects/versions/multiparts found for ${orderId}; refusing FINAL receipt`);
    this.name = "OrphanedMediaError";
  }
}

export interface DeletionFenceOptions {
  /** What the horizon is computed from. See `DEFAULT_DELETION_HORIZON_LIMITS`. */
  limits?: Partial<DeletionHorizonLimits>;
  /** Can only lengthen the computed horizon. */
  maxGrantHorizonMs?: number;
  jobs?: DeletionJobCanceller;
  /** Told about a failed cancellation. The deletion goes on without it. */
  onCancelFailure?: (error: unknown) => void;
}

export interface FenceOrphanScan {
  /** DELETED orders that had media again. Now removed. Any entry is an alert: a limit of the horizon did not hold. */
  cleaned: string[];
  /** DELETED orders whose media could not be removed. Scan again. */
  failed: string[];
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
  readonly limits: Readonly<DeletionHorizonLimits>;
  readonly deletionHorizonMs: number;

  constructor(
    private readonly bucket: MediaBucketAdapter,
    private readonly store: DurableDeletionStore,
    private readonly options: DeletionFenceOptions = {},
  ) {
    this.limits = Object.freeze(resolveHorizonLimits(options.limits));
    this.deletionHorizonMs = effectiveHorizonMs(this.limits, options.maxGrantHorizonMs);
  }

  /** The horizon this fence really waits, for whoever mints upload grants. Whole seconds, never rounded up. */
  get deletionHorizonSeconds(): number {
    return Math.floor(this.deletionHorizonMs / 1000);
  }

  async registerActiveOrder(orderId: string): Promise<FencedOrderRecord> {
    assertFencedOrderId(orderId);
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
    if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error("attempt must be a positive integer");
    const lifeMs = this.limits.maxTokenLifeSeconds * 1000;
    const grant = await this.store.authorizeStagingGrant({ orderId, lifeMs });
    if (!grant.ok) throw new Error(`Order ${orderId} is not ACTIVE; refusing staging upload grant (${grant.reason})`);
    const { generation, expiresAtMs } = grant;
    return { key: stagingKeyFor(orderId, generation, attempt), generation, expiresAtMs };
  }

  /**
   * The only way from staging to final. `verifiedEtag` is the ETag of the object that was checked: if the object was
   * replaced since, storage refuses the copy.
   */
  async promoteStagingToFinal(params: {
    orderId: string;
    jobGeneration: number;
    stagingKey: string;
    verifiedEtag: string;
    finalFilename: string;
  }): Promise<PromotionResult> {
    const { orderId, jobGeneration: generation, stagingKey, verifiedEtag, finalFilename } = params;
    if (!isStagingKeyOf(stagingKey, orderId, generation)) return { promoted: false, reason: "wrong_staging_key" };
    if (!isFinalFilename(finalFilename)) return { promoted: false, reason: "invalid_filename" };
    if (!isExactEtag(verifiedEtag)) return { promoted: false, reason: "unverified_source" };

    const finalKey = `${finalPrefixFor(orderId)}${finalFilename}`;
    const copyId = randomUUID();
    // Inside the `try`: if the reply to the registration is lost, it may still have been stored.
    try {
      const registered = await this.store.registerCopy({ orderId, generation, copyId, finalKey });
      if (!registered.ok) return { promoted: false, reason: registered.reason };
      const copy = await this.bucket.copyObject(stagingKey, finalKey, { sourceEtag: verifiedEtag });
      return copy.copied ? { promoted: true } : { promoted: false, reason: copy.reason };
    } finally {
      await this.store.releaseCopy(orderId, copyId);
    }
  }

  /**
   * Frees a deletion that waits for a copy whose process died. Only for a copy that can no longer write: its process
   * is gone and the job runtime limit has passed since `registeredAtMs`.
   */
  async releaseAbandonedCopy(orderId: string, copyId: string): Promise<void> {
    await this.store.releaseCopy(orderId, copyId);
  }

  /** Ask this right before the media leaves our storage. Without `authorized: true` it must not be sent. */
  async authorizeExternalCopy(params: {
    orderId: string;
    generation: number;
    copy: ExternalCopyKind;
  }): Promise<{ authorized: true } | { authorized: false; reason: FenceRefusal }> {
    const decision = await this.store.authorizeExternalCopy(params);
    return decision.ok ? { authorized: true } : { authorized: false, reason: decision.reason };
  }

  /** Sending artwork to the print vendor. */
  async authorizePrint(params: { orderId: string; generation: number }) {
    return this.authorizeExternalCopy({ ...params, copy: "print_vendor" });
  }

  /**
   * Makes the order terminal, makes DELETE_ORDER durable and runs the initial sweep. The PROVISIONAL receipt exists
   * from the first of those steps. If a later one fails this throws, and calling it again finishes the rest.
   */
  async initiateDeletion(orderId: string): Promise<FencedOrderRecord> {
    let order = await this.store.beginDeletion({ orderId, horizonMs: this.deletionHorizonMs });
    if (order.deletionState === "DELETING") void this.cancelJobs(orderId);
    if (!order.durableDeleteRecorded) {
      await this.store.recordDurableDeleteOrder(orderId, order.orderGeneration);
      await this.store.markDurableDeleteRecorded(orderId);
      order = (await this.store.getOrder(orderId)) ?? order;
    }
    if (!order.lastSweep || order.lastSweep.leftovers > 0) {
      const { seq } = await this.store.beginSweep(orderId);
      await this.wipeAndRecord(orderId, seq);
      order = (await this.store.getOrder(orderId)) ?? order;
    }
    return order;
  }

  /**
   * The second sweep. It finishes a deletion that was initiated and never starts one: an ACTIVE order is refused.
   * Throws `DeletionNotReadyError` until the horizon has passed and every registered copy is released, and when the
   * sweep leaves anything behind.
   *
   * `externalCopies` adds what the store was never told. It cannot take back an outstanding copy: `not_applicable`
   * is ignored, `outstanding` never replaces `confirmed`.
   */
  async finalizeSweepAndIssueReceipt(params: {
    orderId: string;
    externalCopies?: Partial<ExternalCopiesState>;
  }): Promise<SendableDeletionReceipt> {
    const { orderId, externalCopies = {} } = params;
    const order = await this.store.getOrder(orderId);
    if (!order || order.deletionState === "ACTIVE") throw new Error(`Order ${orderId} is not being deleted`);
    // Before any sweep: a repeated initial sweep after the horizon can already make the receipt FINAL.
    for (const kind of EXTERNAL_COPY_KINDS) {
      const status = externalCopies[kind];
      if (status === "outstanding" || status === "confirmed") await this.store.updateExternalCopy(orderId, kind, status);
    }
    await this.initiateDeletion(orderId);
    const existing = await this.store.getReceipt(orderId);
    if (existing?.status === "FINAL" && isSendableDeletionReceipt(existing)) return existing;

    const ticket = await this.store.beginSweep(orderId);
    if (!ticket.horizonPassed) {
      throw new DeletionNotReadyError(
        "horizon",
        `Deletion horizon not yet elapsed for ${orderId}; no verified receipt before ${ticket.horizonExpiresAtMs}`,
        ticket.horizonExpiresAtMs,
      );
    }
    if (!ticket.qualifying) {
      throw new DeletionNotReadyError(
        "draining",
        `Order ${orderId} is still draining ${ticket.inFlightPromotions} promotions`,
      );
    }
    const receipt = await this.wipeAndRecord(orderId, ticket.seq);
    if (!isSendableDeletionReceipt(receipt)) {
      throw new DeletionNotReadyError("dirty", `Deletion verification failed: media of ${orderId} remains`);
    }
    return receipt;
  }

  /**
   * Records that one external party has deleted its copy, then checks our own storage again. The last confirmation
   * makes the receipt FINAL, in whatever order they arrive.
   */
  async confirmExternalDeletion(orderId: string, which: ExternalCopyKind): Promise<DeletionReceiptRecord> {
    const receipt = await this.store.updateExternalCopy(orderId, which, "confirmed");
    // Before the second sweep there is nothing to prove yet, and that sweep will see this confirmation.
    if (receipt.status === "FINAL" || !receipt.horizonSatisfied) return receipt;
    const { seq } = await this.store.beginSweep(orderId);
    const leftovers = await this.countMedia(orderId);
    const checked = await this.store.recordSweep({ orderId, seq, leftovers });
    if (leftovers > 0) throw new OrphanedMediaError(orderId);
    return checked;
  }

  async getReceipt(orderId: string): Promise<DeletionReceiptRecord | null> {
    return this.store.getReceipt(orderId);
  }

  /**
   * The recurring scan behind the two sweeps. It looks at all media and removes what belongs to a DELETED order. An
   * order that is ACTIVE or still DELETING is left alone. Do not log the returned ids.
   */
  async scanForOrphans(): Promise<FenceOrphanScan> {
    const orderIds = new Set<string>();
    for (const root of MEDIA_ROOTS) {
      for (const key of await this.listEverything(root)) orderIds.add(key.slice(root.length).split("/")[0] ?? "");
    }
    const result: FenceOrphanScan = { cleaned: [], failed: [], unknownOrders: [] };
    for (const orderId of [...orderIds].sort()) {
      const order = orderId === "" ? null : await this.store.getOrder(orderId);
      if (!order) {
        result.unknownOrders.push(orderId);
        continue;
      }
      if (order.deletionState !== "DELETED") continue;
      try {
        const { seq } = await this.store.beginSweep(orderId);
        const { leftovers } = await this.wipe(orderId);
        await this.store.recordSweep({ orderId, seq, leftovers });
        (leftovers > 0 ? result.failed : result.cleaned).push(orderId);
      } catch {
        // One order must not stop the scan of the others.
        result.failed.push(orderId);
      }
    }
    return result;
  }

  private async cancelJobs(orderId: string): Promise<void> {
    try {
      await this.options.jobs?.cancelJobs(orderId);
    } catch (error) {
      this.options.onCancelFailure?.(error);
    }
  }

  private async wipeAndRecord(orderId: string, seq: number): Promise<DeletionReceiptRecord> {
    const { leftovers } = await this.wipe(orderId);
    return this.store.recordSweep({ orderId, seq, leftovers });
  }

  private async wipe(orderId: string): Promise<{ leftovers: number }> {
    for (const prefix of mediaPrefixesFor(orderId)) await this.bucket.deleteAllUnderPrefix(prefix);
    return { leftovers: await this.countMedia(orderId) };
  }

  private async countMedia(orderId: string): Promise<number> {
    let count = 0;
    for (const prefix of mediaPrefixesFor(orderId)) count += (await this.listEverything(prefix)).length;
    return count;
  }

  private async listEverything(prefix: string): Promise<string[]> {
    return [
      ...(await this.bucket.listPrefix(prefix)),
      ...(await this.bucket.listVersions(prefix)),
      ...(await this.bucket.listMultipartUploads(prefix)),
    ];
  }
}
