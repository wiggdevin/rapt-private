export type OrderDeletionState = "ACTIVE" | "DELETING" | "DELETED";
export type ExternalCopyStatus = "not_applicable" | "outstanding" | "confirmed";

export interface FencedOrderRecord {
  orderId: string;
  deletionState: OrderDeletionState;
  orderGeneration: number;
  inFlightPromotions: number;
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
  externalCopies: ExternalCopiesState;
  issuedAt: string;
  finalizedAt?: string;
}

export interface MediaBucketAdapter {
  putObject(key: string, bytes: string): Promise<void>;
  copyObject(srcKey: string, dstKey: string): Promise<void>;
  listPrefix(prefix: string): Promise<string[]>;
  deletePrefix(prefix: string): Promise<number>;
}

export class InMemoryMediaBucket implements MediaBucketAdapter {
  private readonly objects = new Map<string, string>();
  async putObject(key: string, bytes: string): Promise<void> {
    this.objects.set(key, bytes);
  }
  async copyObject(srcKey: string, dstKey: string): Promise<void> {
    const data = this.objects.get(srcKey);
    if (data === undefined) throw new Error(`Missing staging object: ${srcKey}`);
    this.objects.set(dstKey, data);
  }
  async listPrefix(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
  async deletePrefix(prefix: string): Promise<number> {
    const keys = await this.listPrefix(prefix);
    for (const k of keys) this.objects.delete(k);
    return keys.length;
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
 * Race-Free Customer Media Deletion Fence (Astra 6.3 Verified Protocol 3).
 *
 * - Workers NEVER write directly to `orders/<order_id>/` and NEVER hold bucket credentials;
 *   they only receive single-key short-lived upload grants for `staging/<order>/<gen>/<attempt>`.
 * - Only Component 6 promotes staging -> final after atomically checking `ACTIVE && gen == current`.
 * - Terminal `DELETING` increments generation, blocks future tokens/promotions, sweeps twice,
 *   and issues a `PROVISIONAL` receipt until EVERY external digital copy is confirmed deleted (`FINAL`).
 */
export class RaceFreeDeletionFence {
  private readonly orders = new Map<string, FencedOrderRecord>();
  private readonly receipts = new Map<string, DeletionReceiptRecord>();

  constructor(
    private readonly bucket: MediaBucketAdapter,
    private readonly now: () => Date = () => new Date(),
  ) {}

  registerActiveOrder(orderId: string): FencedOrderRecord {
    const rec: FencedOrderRecord = {
      orderId,
      deletionState: "ACTIVE",
      orderGeneration: 1,
      inFlightPromotions: 0,
    };
    this.orders.set(orderId, rec);
    return rec;
  }

  issueSingleKeyStagingGrant(orderId: string, attempt: number): { key: string; generation: number } {
    const rec = this.orders.get(orderId);
    if (!rec || rec.deletionState !== "ACTIVE") {
      throw new Error(`Order ${orderId} is not ACTIVE; refusing staging upload grant`);
    }
    return { key: stagingKeyFor(orderId, rec.orderGeneration, attempt), generation: rec.orderGeneration };
  }

  /** Only Component 6 copies staging -> final, fenced strictly by `ACTIVE && generation == current`. */
  async promoteStagingToFinal(params: {
    orderId: string;
    jobGeneration: number;
    stagingKey: string;
    finalFilename: string;
  }): Promise<{ promoted: boolean; reason?: string }> {
    const rec = this.orders.get(params.orderId);
    if (!rec) return { promoted: false, reason: "order_not_found" };
    if (rec.deletionState !== "ACTIVE") {
      return { promoted: false, reason: `order_state_${rec.deletionState}` };
    }
    if (rec.orderGeneration !== params.jobGeneration) {
      return { promoted: false, reason: "stale_generation" };
    }

    rec.inFlightPromotions += 1;
    try {
      await this.bucket.copyObject(params.stagingKey, `${finalPrefixFor(params.orderId)}${params.finalFilename}`);
      return { promoted: true };
    } finally {
      rec.inFlightPromotions -= 1;
    }
  }

  /** Atomically transitions order to terminal DELETING, sweeps twice, verifies emptiness, and issues receipt. */
  async executeDeletion(params: {
    orderId: string;
    externalCopies: ExternalCopiesState;
  }): Promise<DeletionReceiptRecord> {
    const rec = this.orders.get(params.orderId);
    if (!rec) throw new Error(`Unknown order ${params.orderId}`);

    // 1. Atomic terminal fence: DELETING never reopens; bump generation immediately
    rec.deletionState = "DELETING";
    rec.orderGeneration += 1;

    // 2. Wait for any registered in-flight staging->final copy (in prod: bounded drain loop)
    if (rec.inFlightPromotions > 0) {
      throw new Error(`Order ${params.orderId} still has ${rec.inFlightPromotions} in-flight promotions`);
    }

    // 3. First sweep (orders/ + staging/)
    await this.bucket.deletePrefix(finalPrefixFor(params.orderId));
    await this.bucket.deletePrefix(stagingPrefixFor(params.orderId));

    // 4. Second confirmation sweep + proven-empty prefix check
    await this.bucket.deletePrefix(finalPrefixFor(params.orderId));
    await this.bucket.deletePrefix(stagingPrefixFor(params.orderId));
    const remainingFinal = await this.bucket.listPrefix(finalPrefixFor(params.orderId));
    const remainingStaging = await this.bucket.listPrefix(stagingPrefixFor(params.orderId));
    if (remainingFinal.length > 0 || remainingStaging.length > 0) {
      throw new Error(`Deletion verification failed: objects remain for ${params.orderId}`);
    }

    rec.deletionState = "DELETED";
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
      externalCopies: { ...params.externalCopies },
      issuedAt: ts,
      finalizedAt: allExternalCleared ? ts : undefined,
    };
    this.receipts.set(params.orderId, receipt);
    return receipt;
  }

  /** Transitions a PROVISIONAL receipt to FINAL once every external digital copy is confirmed deleted. */
  confirmExternalDeletion(orderId: string, which: keyof ExternalCopiesState): DeletionReceiptRecord {
    const receipt = this.receipts.get(orderId);
    if (!receipt) throw new Error(`No deletion receipt for ${orderId}`);
    receipt.externalCopies[which] = "confirmed";
    const allCleared =
      receipt.externalCopies.ai_vendor !== "outstanding" &&
      receipt.externalCopies.downloaded_print_composite !== "outstanding" &&
      receipt.externalCopies.print_vendor !== "outstanding";
    if (allCleared && receipt.status !== "FINAL") {
      receipt.status = "FINAL";
      receipt.finalizedAt = this.now().toISOString();
    }
    return receipt;
  }
}
