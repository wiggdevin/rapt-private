export type OrderDeletionState = "ACTIVE" | "DELETING" | "DELETED";
export type ExternalCopyStatus = "not_applicable" | "outstanding" | "confirmed";

export interface FencedOrderRecord {
  orderId: string;
  deletionState: OrderDeletionState;
  orderGeneration: number;
  inFlightPromotions: number;
  durableDeleteRecorded: boolean;
  deletionStartedAtMs?: number;
  horizonExpiresAtMs?: number;
}

export interface ExternalCopiesState {
  ai_vendor: ExternalCopyStatus;
  downloaded_print_composite: ExternalCopyStatus;
  print_vendor: ExternalCopyStatus;
}

export interface DeletionReceiptRecord {
  receiptId: string;
  orderId: string;
  orderGeneration: number;
  status: "PROVISIONAL" | "FINAL";
  internalPrefixEmptyVerifiedAt: string;
  horizonSatisfied: boolean;
  externalCopies: ExternalCopiesState;
  issuedAt: string;
  finalizedAt?: string;
}

export interface MediaBucketAdapter {
  putObject(key: string, bytes: string, grantExpiresAtMs?: number): Promise<void>;
  copyObject(srcKey: string, dstKey: string): Promise<void>;
  listPrefix(prefix: string): Promise<string[]>;
  listVersions(prefix: string): Promise<string[]>;
  listMultipartUploads(prefix: string): Promise<string[]>;
  deleteAllUnderPrefix(prefix: string): Promise<{ deletedObjects: number; deletedVersions: number; abortedMultiparts: number }>;
}

export interface DurableDeletionStore {
  getOrder(orderId: string): Promise<FencedOrderRecord | null>;
  saveOrder(rec: FencedOrderRecord): Promise<void>;
  /** Atomically patches deletion metadata WITHOUT ever clobbering concurrent inFlightPromotions counter. */
  patchOrder(
    orderId: string,
    patch: Partial<Omit<FencedOrderRecord, "orderId" | "inFlightPromotions">>,
  ): Promise<FencedOrderRecord>;
  /** Atomically increments inFlightPromotions ONLY IF deletionState === 'ACTIVE' && generation matches (prevents reopening DELETING!). */
  acquirePromotionSlot(orderId: string, expectedGeneration: number): Promise<{ acquired: boolean; reason?: string }>;
  /** Atomically decrements inFlightPromotions without ever overwriting deletionState or generation! */
  releasePromotionSlot(orderId: string): Promise<void>;
  getReceipt(orderId: string): Promise<DeletionReceiptRecord | null>;
  saveReceipt(receipt: DeletionReceiptRecord): Promise<void>;
  /** Records DELETE_ORDER durably through Log A + Witness B before sweeping. */
  recordDurableDeleteOrder(orderId: string, orderGeneration: number): Promise<void>;
}

export class InMemoryMediaBucket implements MediaBucketAdapter {
  private readonly objects = new Map<string, string>();
  private readonly versions = new Map<string, string[]>();
  private readonly multiparts = new Set<string>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  async putObject(key: string, bytes: string, grantExpiresAtMs?: number): Promise<void> {
    if (grantExpiresAtMs !== undefined && this.now().getTime() >= grantExpiresAtMs) {
      throw new Error(`Storage-enforced upload grant expired for ${key}`);
    }
    this.objects.set(key, bytes);
    const prev = this.versions.get(key) ?? [];
    prev.push(`v-${prev.length + 1}`);
    this.versions.set(key, prev);
  }

  addMultipartUpload(key: string): void {
    this.multiparts.add(key);
  }

  async copyObject(srcKey: string, dstKey: string): Promise<void> {
    const data = this.objects.get(srcKey);
    if (data === undefined) throw new Error(`Missing staging object: ${srcKey}`);
    await this.putObject(dstKey, data);
  }

  async listPrefix(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }

  async listVersions(prefix: string): Promise<string[]> {
    return [...this.versions.keys()].filter((k) => k.startsWith(prefix)).sort();
  }

  async listMultipartUploads(prefix: string): Promise<string[]> {
    return [...this.multiparts].filter((k) => k.startsWith(prefix)).sort();
  }

  async deleteAllUnderPrefix(prefix: string): Promise<{ deletedObjects: number; deletedVersions: number; abortedMultiparts: number }> {
    const objs = await this.listPrefix(prefix);
    for (const k of objs) this.objects.delete(k);
    const vers = await this.listVersions(prefix);
    for (const k of vers) this.versions.delete(k);
    const mps = await this.listMultipartUploads(prefix);
    for (const k of mps) this.multiparts.delete(k);
    return { deletedObjects: objs.length, deletedVersions: vers.length, abortedMultiparts: mps.length };
  }
}

export class InMemoryDurableDeletionStore implements DurableDeletionStore {
  private readonly orders = new Map<string, FencedOrderRecord>();
  private readonly receipts = new Map<string, DeletionReceiptRecord>();
  public readonly durableDeleteLog: Array<{ orderId: string; orderGeneration: number }> = [];

  async getOrder(orderId: string): Promise<FencedOrderRecord | null> {
    const o = this.orders.get(orderId);
    return o ? { ...o } : null;
  }
  async saveOrder(rec: FencedOrderRecord): Promise<void> {
    this.orders.set(rec.orderId, { ...rec });
  }
  async patchOrder(
    orderId: string,
    patch: Partial<Omit<FencedOrderRecord, "orderId" | "inFlightPromotions">>,
  ): Promise<FencedOrderRecord> {
    const rec = this.orders.get(orderId);
    if (!rec) throw new Error(`Unknown order ${orderId}`);
    Object.assign(rec, patch);
    return { ...rec };
  }
  async acquirePromotionSlot(orderId: string, expectedGeneration: number): Promise<{ acquired: boolean; reason?: string }> {
    const rec = this.orders.get(orderId);
    if (!rec) return { acquired: false, reason: "order_not_found" };
    if (rec.deletionState !== "ACTIVE") return { acquired: false, reason: `order_state_${rec.deletionState}` };
    if (rec.orderGeneration !== expectedGeneration) return { acquired: false, reason: "stale_generation" };
    rec.inFlightPromotions += 1;
    return { acquired: true };
  }
  async releasePromotionSlot(orderId: string): Promise<void> {
    const rec = this.orders.get(orderId);
    if (rec) rec.inFlightPromotions = Math.max(0, rec.inFlightPromotions - 1);
  }
  async getReceipt(orderId: string): Promise<DeletionReceiptRecord | null> {
    const r = this.receipts.get(orderId);
    return r ? { ...r, externalCopies: { ...r.externalCopies } } : null;
  }
  async saveReceipt(receipt: DeletionReceiptRecord): Promise<void> {
    this.receipts.set(receipt.orderId, { ...receipt, externalCopies: { ...receipt.externalCopies } });
  }
  async recordDurableDeleteOrder(orderId: string, orderGeneration: number): Promise<void> {
    this.durableDeleteLog.push({ orderId, orderGeneration });
  }
}

export function stagingKeyFor(orderId: string, generation: number, attempt: number): string {
  return `staging/${orderId}/${generation}/${attempt}`;
}
export function finalPrefixFor(orderId: string): string {
  return `orders/${orderId}/`;
}
export function stagingPrefixFor(orderId: string): string {
  return `staging/${orderId}/`;
}

/**
 * Race-Free Customer Media Deletion Fence (Astra 6.3 Verified Protocol 3):
 * - Durable state; terminal DELETING/DELETED can NEVER be reset by registerActiveOrder.
 * - Retrying deletion is idempotent (never double-increments generation).
 * - Waits for registered in-flight promotions to drain AND requires the storage upload expiration
 *   horizon (`maxGrantHorizonMs`) to elapse before marking internal deletion complete.
 * - Sweeps objects, object versions, AND multipart uploads twice + checks emptiness.
 */
export class RaceFreeDeletionFence {
  constructor(
    private readonly bucket: MediaBucketAdapter,
    private readonly store: DurableDeletionStore,
    private readonly options: {
      now?: () => Date;
      maxGrantHorizonMs?: number;
      drainPollMs?: number;
      maxDrainPolls?: number;
    } = {},
  ) {}

  private now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }

  private horizonMs(): number {
    return this.options.maxGrantHorizonMs ?? 5 * 60 * 1000;
  }

  async registerActiveOrder(orderId: string): Promise<FencedOrderRecord> {
    const existing = await this.store.getOrder(orderId);
    if (existing) {
      if (existing.deletionState !== "ACTIVE") {
        throw new Error(`Order ${orderId} is terminal (${existing.deletionState}) and cannot reopen; create a new orderId.`);
      }
      return existing;
    }
    const rec: FencedOrderRecord = {
      orderId,
      deletionState: "ACTIVE",
      orderGeneration: 1,
      inFlightPromotions: 0,
      durableDeleteRecorded: false,
    };
    await this.store.saveOrder(rec);
    return rec;
  }

  async issueSingleKeyStagingGrant(
    orderId: string,
    attempt: number,
  ): Promise<{ key: string; generation: number; expiresAtMs: number }> {
    const rec = await this.store.getOrder(orderId);
    if (!rec || rec.deletionState !== "ACTIVE") {
      throw new Error(`Order ${orderId} is not ACTIVE; refusing staging upload grant`);
    }
    return {
      key: stagingKeyFor(orderId, rec.orderGeneration, attempt),
      generation: rec.orderGeneration,
      expiresAtMs: this.now().getTime() + this.horizonMs(),
    };
  }

  async promoteStagingToFinal(params: {
    orderId: string;
    jobGeneration: number;
    stagingKey: string;
    finalFilename: string;
  }): Promise<{ promoted: boolean; reason?: string }> {
    const slot = await this.store.acquirePromotionSlot(params.orderId, params.jobGeneration);
    if (!slot.acquired) return { promoted: false, reason: slot.reason };
    try {
      await this.bucket.copyObject(params.stagingKey, `${finalPrefixFor(params.orderId)}${params.finalFilename}`);
      return { promoted: true };
    } finally {
      await this.store.releasePromotionSlot(params.orderId);
    }
  }

  /** Step 1: Idempotently transition order to terminal DELETING, commit durable DELETE_ORDER (retrying if prior crash), and record horizon. */
  async initiateDeletion(orderId: string): Promise<FencedOrderRecord> {
    let rec = await this.store.getOrder(orderId);
    if (!rec) throw new Error(`Unknown order ${orderId}`);
    if (rec.deletionState === "ACTIVE") {
      const startedAt = this.now().getTime();
      rec = await this.store.patchOrder(orderId, {
        deletionState: "DELETING",
        orderGeneration: rec.orderGeneration + 1,
        deletionStartedAtMs: startedAt,
        horizonExpiresAtMs: startedAt + this.horizonMs(),
      });
    }
    if (!rec.durableDeleteRecorded) {
      await this.store.recordDurableDeleteOrder(orderId, rec.orderGeneration);
      rec = await this.store.patchOrder(orderId, { durableDeleteRecorded: true });
    }
    return rec;
  }

  /**
   * Step 2: Drain active promotions, verify expiration horizon elapsed, double-sweep objects/versions/multiparts,
   * verify complete emptiness, and issue PROVISIONAL or FINAL receipt.
   */
  async finalizeSweepAndIssueReceipt(params: {
    orderId: string;
    externalCopies: ExternalCopiesState;
  }): Promise<DeletionReceiptRecord> {
    let rec = await this.initiateDeletion(params.orderId);

    // Wait for registered in-flight promotions to drain
    const maxPolls = this.options.maxDrainPolls ?? 10;
    const pollMs = this.options.drainPollMs ?? 0;
    for (let i = 0; i < maxPolls && rec.inFlightPromotions > 0; i++) {
      if (pollMs > 0) await new Promise((r) => setTimeout(r, pollMs));
      rec = (await this.store.getOrder(params.orderId)) ?? rec;
    }
    if (rec.inFlightPromotions > 0) {
      throw new Error(`Order ${params.orderId} still draining ${rec.inFlightPromotions} promotions`);
    }

    // Require storage-enforced upload grant horizon to have elapsed before final confirmation!
    const horizonSatisfied =
      rec.horizonExpiresAtMs !== undefined && this.now().getTime() >= rec.horizonExpiresAtMs;
    if (!horizonSatisfied) {
      throw new Error(
        `Deletion horizon not yet elapsed for ${params.orderId}; cannot issue verified empty receipt before ${rec.horizonExpiresAtMs}`,
      );
    }

    // Double sweep: objects, object versions, and aborted multipart uploads under BOTH final and staging prefixes
    for (let pass = 0; pass < 2; pass++) {
      await this.bucket.deleteAllUnderPrefix(finalPrefixFor(params.orderId));
      await this.bucket.deleteAllUnderPrefix(stagingPrefixFor(params.orderId));
    }

    const leftovers = [
      ...(await this.bucket.listPrefix(finalPrefixFor(params.orderId))),
      ...(await this.bucket.listPrefix(stagingPrefixFor(params.orderId))),
      ...(await this.bucket.listVersions(finalPrefixFor(params.orderId))),
      ...(await this.bucket.listVersions(stagingPrefixFor(params.orderId))),
      ...(await this.bucket.listMultipartUploads(finalPrefixFor(params.orderId))),
      ...(await this.bucket.listMultipartUploads(stagingPrefixFor(params.orderId))),
    ];
    if (leftovers.length > 0) {
      throw new Error(`Deletion verification failed: ${leftovers.length} objects/versions/multiparts remain`);
    }

    rec = await this.store.patchOrder(params.orderId, { deletionState: "DELETED" });

    const ts = this.now().toISOString();
    const allExternalCleared =
      params.externalCopies.ai_vendor !== "outstanding" &&
      params.externalCopies.downloaded_print_composite !== "outstanding" &&
      params.externalCopies.print_vendor !== "outstanding";

    const receipt: DeletionReceiptRecord = {
      receiptId: `del-${params.orderId}-g${rec.orderGeneration}`,
      orderId: params.orderId,
      orderGeneration: rec.orderGeneration,
      status: allExternalCleared ? "FINAL" : "PROVISIONAL",
      internalPrefixEmptyVerifiedAt: ts,
      horizonSatisfied: true,
      externalCopies: { ...params.externalCopies },
      issuedAt: ts,
      finalizedAt: allExternalCleared ? ts : undefined,
    };
    await this.store.saveReceipt(receipt);
    return receipt;
  }

  async confirmExternalDeletion(orderId: string, which: keyof ExternalCopiesState): Promise<DeletionReceiptRecord> {
    const receipt = await this.store.getReceipt(orderId);
    if (!receipt) throw new Error(`No deletion receipt for ${orderId}`);
    // Re-check internal bucket (objects, versions AND multipart uploads) is STILL empty before promoting PROVISIONAL -> FINAL
    const stray = [
      ...(await this.bucket.listPrefix(finalPrefixFor(orderId))),
      ...(await this.bucket.listPrefix(stagingPrefixFor(orderId))),
      ...(await this.bucket.listVersions(finalPrefixFor(orderId))),
      ...(await this.bucket.listVersions(stagingPrefixFor(orderId))),
      ...(await this.bucket.listMultipartUploads(finalPrefixFor(orderId))),
      ...(await this.bucket.listMultipartUploads(stagingPrefixFor(orderId))),
    ];
    if (stray.length > 0) {
      throw new Error(`Orphaned internal objects/versions/multiparts found for ${orderId}; refusing FINAL receipt`);
    }
    receipt.externalCopies[which] = "confirmed";
    const allCleared =
      receipt.externalCopies.ai_vendor !== "outstanding" &&
      receipt.externalCopies.downloaded_print_composite !== "outstanding" &&
      receipt.externalCopies.print_vendor !== "outstanding";
    if (allCleared && receipt.status !== "FINAL") {
      receipt.status = "FINAL";
      receipt.finalizedAt = this.now().toISOString();
    }
    await this.store.saveReceipt(receipt);
    return receipt;
  }
}
