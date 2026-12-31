import { createHash } from "node:crypto";
import {
  EXTERNAL_COPY_KINDS,
  hasOutstandingCopy,
  type CopyObjectResult,
  type DeletionReceiptRecord,
  type DurableDeletionStore,
  type ExternalCopyKind,
  type FencedOrderRecord,
  type FenceDecision,
  type FenceRefusal,
  type MediaBucketAdapter,
  type RegisteredCopy,
  type StagingGrantDecision,
  type SweepTicket,
} from "./ports.js";

export class InMemoryMediaBucket implements MediaBucketAdapter {
  private readonly objects = new Map<string, string>();
  private readonly versions = new Map<string, string[]>();
  private readonly multiparts = new Set<string>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  async putObject(key: string, bytes: string, grantExpiresAtMs?: number): Promise<{ etag: string }> {
    if (grantExpiresAtMs !== undefined && this.now().getTime() >= grantExpiresAtMs) {
      throw new Error(`Storage-enforced upload grant expired for ${key}`);
    }
    return this.write(key, bytes);
  }

  addMultipartUpload(key: string): void {
    this.multiparts.add(key);
  }

  async headObject(key: string): Promise<{ etag: string } | null> {
    const bytes = this.objects.get(key);
    return bytes === undefined ? null : { etag: etagOf(bytes) };
  }

  async copyObject(srcKey: string, dstKey: string, condition: { sourceEtag: string }): Promise<CopyObjectResult> {
    const bytes = this.objects.get(srcKey);
    if (bytes === undefined) return { copied: false, reason: "source_missing" };
    if (etagOf(bytes) !== condition.sourceEtag) return { copied: false, reason: "source_changed" };
    this.write(dstKey, bytes);
    return { copied: true };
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

  async deleteAllUnderPrefix(
    prefix: string,
  ): Promise<{ deletedObjects: number; deletedVersions: number; abortedMultiparts: number }> {
    const removeFrom = (keys: Iterable<string>, remove: (key: string) => void): number => {
      const matching = [...keys].filter((k) => k.startsWith(prefix));
      matching.forEach(remove);
      return matching.length;
    };
    return {
      deletedObjects: removeFrom(this.objects.keys(), (k) => this.objects.delete(k)),
      deletedVersions: removeFrom(this.versions.keys(), (k) => this.versions.delete(k)),
      abortedMultiparts: removeFrom(this.multiparts, (k) => this.multiparts.delete(k)),
    };
  }

  private write(key: string, bytes: string): { etag: string } {
    this.objects.set(key, bytes);
    const previous = this.versions.get(key) ?? [];
    this.versions.set(key, [...previous, `v-${previous.length + 1}`]);
    return { etag: etagOf(bytes) };
  }
}

function etagOf(bytes: string): string {
  return `"${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}"`;
}

interface OrderRow {
  order: FencedOrderRecord;
  copies: Map<string, RegisteredCopy>;
  receipt?: DeletionReceiptRecord;
  sweeps: Map<number, { qualifying: boolean; inFlightAtStart: number }>;
  /** Highest sweep that had begun when a dirty result was recorded. Clean results up to it prove nothing. */
  dirtyUpToSeq: number;
}

/**
 * Reference implementation of the store contract. Each method body runs without an `await`, which is what makes it one
 * atomic step here. Give it the same clock as the bucket.
 */
export class InMemoryDurableDeletionStore implements DurableDeletionStore {
  private readonly rows = new Map<string, OrderRow>();
  public readonly durableDeleteLog: Array<{ orderId: string; orderGeneration: number }> = [];

  constructor(private readonly now: () => Date = () => new Date()) {}

  async getOrder(orderId: string): Promise<FencedOrderRecord | null> {
    const row = this.rows.get(orderId);
    return row ? snapshot(row) : null;
  }

  async createActiveOrder(orderId: string): Promise<FencedOrderRecord> {
    let row = this.rows.get(orderId);
    if (!row) {
      row = {
        order: {
          orderId,
          deletionState: "ACTIVE",
          orderGeneration: 1,
          inFlightPromotions: 0,
          durableDeleteRecorded: false,
          externalCopies: {
            ai_vendor: "not_applicable",
            downloaded_print_composite: "not_applicable",
            print_vendor: "not_applicable",
          },
        },
        copies: new Map(),
        sweeps: new Map(),
        dirtyUpToSeq: 0,
      };
      this.rows.set(orderId, row);
    }
    return snapshot(row);
  }

  async authorizeStagingGrant(request: { orderId: string; lifeMs: number }): Promise<StagingGrantDecision> {
    const row = this.rows.get(request.orderId);
    const reason = refusal(row);
    if (!row || reason) return { ok: false, reason: reason ?? "order_not_found" };
    return { ok: true, generation: row.order.orderGeneration, expiresAtMs: this.nowMs() + request.lifeMs };
  }

  async registerCopy(request: {
    orderId: string;
    generation: number;
    copyId: string;
    finalKey: string;
  }): Promise<FenceDecision> {
    const row = this.rows.get(request.orderId);
    const reason = refusal(row, request.generation);
    if (!row || reason) return { ok: false, reason: reason ?? "order_not_found" };
    if (!row.copies.has(request.copyId)) {
      row.copies.set(request.copyId, {
        copyId: request.copyId,
        finalKey: request.finalKey,
        registeredAtMs: this.nowMs(),
      });
    }
    return { ok: true };
  }

  async releaseCopy(orderId: string, copyId: string): Promise<void> {
    this.rows.get(orderId)?.copies.delete(copyId);
  }

  async listRegisteredCopies(orderId: string): Promise<RegisteredCopy[]> {
    return [...(this.rows.get(orderId)?.copies.values() ?? [])].map((copy) => ({ ...copy }));
  }

  async authorizeExternalCopy(request: {
    orderId: string;
    generation: number;
    copy: ExternalCopyKind;
  }): Promise<FenceDecision> {
    assertCopyKind(request.copy);
    const row = this.rows.get(request.orderId);
    const reason = refusal(row, request.generation);
    if (!row || reason) return { ok: false, reason: reason ?? "order_not_found" };
    row.order.externalCopies[request.copy] = "outstanding";
    return { ok: true };
  }

  async beginDeletion(request: { orderId: string; horizonMs: number }): Promise<FencedOrderRecord> {
    const row = this.mustFind(request.orderId);
    const { order } = row;
    if (order.deletionState === "ACTIVE") {
      const startedAtMs = this.nowMs();
      order.deletionState = "DELETING";
      order.orderGeneration += 1;
      order.deletionStartedAtMs = startedAtMs;
      order.horizonExpiresAtMs = startedAtMs + request.horizonMs;
      row.receipt = {
        receiptId: `del-${order.orderId}-g${order.orderGeneration}`,
        orderId: order.orderId,
        orderGeneration: order.orderGeneration,
        status: "PROVISIONAL",
        internalPrefixEmptyVerifiedAt: null,
        horizonSatisfied: false,
        externalCopies: { ...order.externalCopies },
        issuedAt: new Date(startedAtMs).toISOString(),
      };
    } else if (order.deletionState === "DELETING") {
      order.horizonExpiresAtMs = Math.max(
        order.horizonExpiresAtMs ?? 0,
        (order.deletionStartedAtMs ?? 0) + request.horizonMs,
      );
    }
    return snapshot(row);
  }

  async recordDurableDeleteOrder(orderId: string, orderGeneration: number): Promise<void> {
    const known = this.durableDeleteLog.some((e) => e.orderId === orderId && e.orderGeneration === orderGeneration);
    if (!known) this.durableDeleteLog.push({ orderId, orderGeneration });
  }

  async markDurableDeleteRecorded(orderId: string): Promise<void> {
    const row = this.mustFind(orderId);
    if (row.order.deletionState === "ACTIVE") throw new Error(`Order ${orderId} is not being deleted`);
    row.order.durableDeleteRecorded = true;
  }

  async beginSweep(orderId: string): Promise<SweepTicket> {
    const row = this.mustFind(orderId);
    const { order } = row;
    if (order.deletionState === "ACTIVE" || order.horizonExpiresAtMs === undefined) {
      throw new Error(`Order ${orderId} is ACTIVE; refusing to sweep its media`);
    }
    const seq = row.sweeps.size + 1;
    const horizonPassed = this.nowMs() >= order.horizonExpiresAtMs;
    const qualifying = horizonPassed && row.copies.size === 0 && order.durableDeleteRecorded;
    row.sweeps.set(seq, { qualifying, inFlightAtStart: row.copies.size });
    return {
      seq,
      qualifying,
      horizonPassed,
      horizonExpiresAtMs: order.horizonExpiresAtMs,
      inFlightPromotions: row.copies.size,
    };
  }

  async recordSweep(result: { orderId: string; seq: number; leftovers: number }): Promise<DeletionReceiptRecord> {
    const row = this.mustFind(result.orderId);
    const { order, receipt } = row;
    const sweep = row.sweeps.get(result.seq);
    if (!receipt || !sweep) throw new Error(`Unknown sweep ${result.seq} for order ${result.orderId}`);
    if (!Number.isSafeInteger(result.leftovers) || result.leftovers < 0) throw new Error("Invalid leftovers count");
    if (receipt.status === "FINAL") return copyOf(receipt);

    if (result.leftovers > 0) {
      row.dirtyUpToSeq = row.sweeps.size;
      order.lastSweep = { seq: result.seq, leftovers: result.leftovers };
      receipt.internalPrefixEmptyVerifiedAt = null;
      return copyOf(receipt);
    }
    if (result.seq <= row.dirtyUpToSeq) return copyOf(receipt);

    order.lastSweep = { seq: result.seq, leftovers: 0 };
    const recordedAt = this.now().toISOString();
    const alreadyProven = receipt.horizonSatisfied && receipt.internalPrefixEmptyVerifiedAt !== null;
    if (!alreadyProven && sweep.inFlightAtStart === 0) {
      receipt.internalPrefixEmptyVerifiedAt = recordedAt;
      receipt.issuedAt = recordedAt;
    }
    if (sweep.qualifying) {
      receipt.horizonSatisfied = true;
      order.deletionState = "DELETED";
      if (!hasOutstandingCopy(receipt.externalCopies)) {
        receipt.status = "FINAL";
        receipt.finalizedAt = recordedAt;
      }
    }
    return copyOf(receipt);
  }

  async updateExternalCopy(
    orderId: string,
    copy: ExternalCopyKind,
    status: "outstanding" | "confirmed",
  ): Promise<DeletionReceiptRecord> {
    assertCopyKind(copy);
    const receipt = this.rows.get(orderId)?.receipt;
    if (!receipt) throw new Error(`No deletion receipt for ${orderId}`);
    if (receipt.status !== "FINAL" && receipt.externalCopies[copy] !== "confirmed") {
      receipt.externalCopies[copy] = status;
    }
    return copyOf(receipt);
  }

  async getReceipt(orderId: string): Promise<DeletionReceiptRecord | null> {
    const receipt = this.rows.get(orderId)?.receipt;
    return receipt ? copyOf(receipt) : null;
  }

  private nowMs(): number {
    return this.now().getTime();
  }

  private mustFind(orderId: string): OrderRow {
    const row = this.rows.get(orderId);
    if (!row) throw new Error(`Unknown order ${orderId}`);
    return row;
  }
}

function refusal(row: OrderRow | undefined, generation?: number): FenceRefusal | null {
  if (!row) return "order_not_found";
  if (row.order.deletionState !== "ACTIVE") return `order_state_${row.order.deletionState}`;
  if (generation !== undefined && generation !== row.order.orderGeneration) return "stale_generation";
  return null;
}

function assertCopyKind(copy: ExternalCopyKind): void {
  if (!EXTERNAL_COPY_KINDS.includes(copy)) throw new Error("Unknown external copy");
}

function snapshot(row: OrderRow): FencedOrderRecord {
  const { order } = row;
  return {
    ...order,
    inFlightPromotions: row.copies.size,
    externalCopies: { ...order.externalCopies },
    ...(order.lastSweep ? { lastSweep: { ...order.lastSweep } } : {}),
  };
}

function copyOf(receipt: DeletionReceiptRecord): DeletionReceiptRecord {
  return { ...receipt, externalCopies: { ...receipt.externalCopies } };
}
