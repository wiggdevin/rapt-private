import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { assertTimestampMs, deadlineAfter, grantSettledAtMs, resolveHorizonLimits, type DeletionHorizonLimits } from "../deletion/horizon.js";
import { assertReference, plainCopyId, plainCopyIds } from "../deletion/input.js";
import { assertFencedOrderId, isFinalKeyOf } from "../deletion/keys.js";
import type {
  DeletionAuthorizationStore,
  DeletionReceiptRecord,
  DeletionSweepStore,
  ExternalCopyConfirmation,
  ExternalCopyId,
  ExternalCopyList,
  ExternalCopyRecord,
  FenceDecision,
  FencedOrderRecord,
  FenceRefusal,
  PromotionRecord,
  StagingGrantDecision,
  StagingGrantRecord,
} from "../deletion/ports.js";
import { firstReceiptRevision, nextReceiptRevision } from "../deletion/receipts.js";
import type { PlaneCDatabase, PlaneCQueryable, PlaneCTransaction } from "./client.js";
import { copyOf, grantOf, orderOf, promotionOf, receiptOf, receiptRow, type FenceRow } from "./deletion-rows.js";
import { deletionReceiptRevisions, externalCopies, mediaPromotions, orderFences, stagingGrants } from "./schema.js";

/** What a step knows once it holds the lock on the order. Nobody else changes anything of this order until it ends. */
interface Locked {
  tx: PlaneCTransaction;
  /** Undefined for an unknown order. */
  fence: FenceRow | undefined;
  inFlight: number;
  /** The store's clock, read after the wait for the lock. */
  nowMs: number;
}
type LockedOrder = Locked & { fence: FenceRow };

/** As a subquery, so that one statement reads an order as a whole. */
const inFlightPromotions = (orderId: string) =>
  sql`(select count(*) from media_promotions p where p.order_id = ${orderId} and p.released_at is null)`.mapWith(Number);
const clock = sql`rapt_deletion_clock()`.mapWith(externalCopies.registeredAt);

/**
 * The deletion store on Postgres. docs/deletion/store-contract.md has the rules, src/deletion/memory.ts the reference.
 *
 * Every write is one transaction that locks the order's row first, in a statement of its own, and reads after that.
 * Input is copied before the first `await`, because `withTransaction` may run its callback more than once.
 * Every method checks the order id before it looks for it: Postgres would take the number 12345 for the text "12345".
 */
export class PostgresDeletionStore
  implements DeletionAuthorizationStore, Pick<DeletionSweepStore, "getReceipt" | "listReceiptRevisions">
{
  constructor(private readonly database: PlaneCDatabase) {}

  async getOrder(orderId: string): Promise<FencedOrderRecord | null> {
    assertFencedOrderId(orderId);
    return readOrder(this.database.db, orderId);
  }

  async createActiveOrder(orderId: string): Promise<FencedOrderRecord> {
    assertFencedOrderId(orderId);
    return this.database.withTransaction(async (tx) => {
      await tx.insert(orderFences).values({ orderId }).onConflictDoNothing();
      return (await readOrder(tx, orderId))!;
    });
  }

  async authorizeStagingGrant(request: {
    orderId: string;
    limits: Readonly<DeletionHorizonLimits>;
  }): Promise<StagingGrantDecision> {
    const { orderId, limits: givenLimits } = request;
    const limits = resolveHorizonLimits(givenLimits);
    return this.step(orderId, async ({ tx, fence, nowMs }) => {
      const expiresAtMs = deadlineAfter(nowMs, limits.maxTokenLifeSeconds * 1000);
      const reason = stateRefusal(fence);
      if (!fence || reason) return { ok: false, reason: reason ?? "order_not_found" };
      const generation = fence.orderGeneration;
      await tx.insert(stagingGrants).values({ orderId, orderGeneration: generation, expiresAt: new Date(expiresAtMs), limits });
      return { ok: true, generation, expiresAtMs };
    });
  }

  async listStagingGrants(orderId: string): Promise<StagingGrantRecord[]> {
    assertFencedOrderId(orderId);
    return readGrants(this.database.db, orderId);
  }

  async registerPromotion(request: {
    orderId: string;
    generation: number;
    promotionId: string;
    finalKey: string;
  }): Promise<FenceDecision> {
    const { orderId, generation, promotionId, finalKey } = request;
    assertReference(promotionId, "promotion id");
    return this.step(orderId, async ({ tx, fence, nowMs }) => {
      const reason = refusal(fence, generation);
      if (reason) return { ok: false, reason };
      if (!isFinalKeyOf(finalKey, orderId)) throw new Error("The final key is not one of this order");
      const isThis = and(eq(mediaPromotions.orderId, orderId), eq(mediaPromotions.promotionId, promotionId));
      const [known] = await tx.select().from(mediaPromotions).where(isThis);
      if (known) return known.releasedAt || known.finalKey !== finalKey ? { ok: false, reason: "id_already_used" } : { ok: true };
      const registeredAt = new Date(nowMs);
      await tx.insert(mediaPromotions).values({ orderId, promotionId, orderGeneration: generation, finalKey, registeredAt });
      return { ok: true };
    });
  }

  async releasePromotion(orderId: string, promotionId: string): Promise<void> {
    assertReference(promotionId, "promotion id");
    await this.step(orderId, async ({ tx, fence, nowMs }) => {
      if (!fence) return;
      await tx
        .insert(mediaPromotions)
        .values({ orderId, promotionId, releasedAt: new Date(nowMs) })
        .onConflictDoUpdate({
          target: [mediaPromotions.orderId, mediaPromotions.promotionId],
          set: { releasedAt: sql`excluded.released_at` },
          setWhere: isNull(mediaPromotions.releasedAt),
        });
    });
  }

  async listPromotions(orderId: string): Promise<PromotionRecord[]> {
    assertFencedOrderId(orderId);
    const rows = await this.database.db
      .select()
      .from(mediaPromotions)
      .where(and(eq(mediaPromotions.orderId, orderId), isNull(mediaPromotions.releasedAt)))
      .orderBy(asc(mediaPromotions.registeredAt), asc(mediaPromotions.promotionId));
    return rows.flatMap((row) => promotionOf(row) ?? []);
  }

  async authorizeExternalCopy(
    request: ExternalCopyId & { orderId: string; generation: number },
  ): Promise<FenceDecision> {
    const { orderId, generation, copyId, kind } = request;
    const copy = plainCopyId({ copyId, kind });
    return this.step(orderId, async (order) => {
      const reason = refusal(order.fence, generation);
      if (reason) return { ok: false, reason };
      const [known] = await order.tx.select().from(externalCopies).where(eq(externalCopies.copyId, copyId));
      if (known) {
        // A confirmed copy is gone. Media that is sent again is another copy and needs its own id.
        const isSame = known.orderId === orderId && known.kind === kind && !known.confirmedAt;
        return isSame ? { ok: true } : { ok: false, reason: "id_already_used" };
      }
      const [added] = await insertCopies(order, orderId, [copy]);
      return added ? { ok: true } : { ok: false, reason: "id_already_used" };
    });
  }

  async declareExternalCopies(request: {
    orderId: string;
    copies: readonly ExternalCopyId[];
  }): Promise<ExternalCopyList> {
    const { orderId, copies: givenCopies } = request;
    const given = plainCopyIds(givenCopies);
    return this.stepOnKnown(orderId, async (order) => ({
      copies: await declareCopies(order, given),
      closedAtMs: order.fence.externalCopiesClosedAt?.getTime() ?? null,
    }));
  }

  async closeExternalCopies(request: {
    orderId: string;
    copies: readonly ExternalCopyId[];
  }): Promise<ExternalCopyList> {
    const { orderId, copies: givenCopies } = request;
    const given = plainCopyIds(givenCopies);
    return this.stepOnKnown(orderId, async (order) => {
      const { tx, fence, nowMs } = order;
      if (fence.deletionState === "ACTIVE") throw new Error(`Order ${orderId} is not being deleted`);
      const copies = await declareCopies(order, given);
      const closedAt = fence.externalCopiesClosedAt ?? new Date(nowMs);
      if (!fence.externalCopiesClosedAt) {
        await tx.update(orderFences).set({ externalCopiesClosedAt: closedAt }).where(eq(orderFences.orderId, orderId));
      }
      return { copies, closedAtMs: closedAt.getTime() };
    });
  }

  async confirmExternalCopy(
    request: ExternalCopyConfirmation & { orderId: string; copyId: string },
  ): Promise<ExternalCopyRecord> {
    const { orderId, copyId, confirmedBy, evidenceRef } = request;
    assertReference(confirmedBy, "confirmer");
    assertReference(evidenceRef, "evidence reference");
    return this.stepOnKnown(orderId, async (order) => {
      const { tx, nowMs } = order;
      const copies = await readCopies(tx, orderId);
      const copy = copies.find((known) => known.copyId === copyId);
      if (!copy) throw new Error(`Unknown external copy for order ${orderId}`);
      if (!copy.confirmation) {
        copy.confirmation = { confirmedBy, evidenceRef, recordedAtMs: nowMs };
        const confirmed = { confirmedBy, evidenceRef, confirmedAt: new Date(nowMs) };
        await tx.update(externalCopies).set(confirmed).where(eq(externalCopies.copyId, copyId));
        await reviseReceipt(order, copies);
      }
      return copy;
    });
  }

  async listExternalCopies(orderId: string): Promise<ExternalCopyList> {
    assertFencedOrderId(orderId);
    const rows = await this.database.db
      .select({ closedAt: orderFences.externalCopiesClosedAt, copy: externalCopies })
      .from(orderFences)
      .leftJoin(externalCopies, eq(externalCopies.orderId, orderFences.orderId))
      .where(eq(orderFences.orderId, orderId))
      .orderBy(asc(externalCopies.registeredAt), asc(externalCopies.copyId));
    const [first] = rows;
    if (!first) throw new Error(`Unknown order ${orderId}`);
    return { copies: rows.flatMap(({ copy }) => (copy ? copyOf(copy) : [])), closedAtMs: first.closedAt?.getTime() ?? null };
  }

  async beginDeletion(request: { orderId: string; horizonMs: number }): Promise<FencedOrderRecord> {
    const { orderId, horizonMs } = request;
    return this.stepOnKnown(orderId, async ({ tx, fence, inFlight, nowMs }) => {
      if (fence.deletionState === "DELETED") return orderOf(fence, inFlight);
      const startedAtMs = fence.deletionStartedAt?.getTime() ?? nowMs;
      const horizonExpiresAtMs = (await readGrants(tx, orderId)).reduce(
        (latest, grant) => Math.max(latest, grantSettledAtMs(startedAtMs, grant)),
        Math.max(fence.horizonExpiresAt?.getTime() ?? 0, deadlineAfter(startedAtMs, horizonMs)),
      );
      const isStart = fence.deletionState === "ACTIVE";
      const changes = {
        deletionState: "DELETING" as const,
        orderGeneration: fence.orderGeneration + (isStart ? 1 : 0),
        deletionStartedAt: new Date(startedAtMs),
        horizonExpiresAt: new Date(horizonExpiresAtMs),
      };
      await tx.update(orderFences).set(changes).where(eq(orderFences.orderId, orderId));
      const order = orderOf({ ...fence, ...changes }, inFlight);
      if (isStart) {
        const receipt = firstReceiptRevision(order, await readCopies(tx, orderId), startedAtMs);
        await tx.insert(deletionReceiptRevisions).values(receiptRow(receipt));
      }
      return order;
    });
  }

  async getReceipt(orderId: string): Promise<DeletionReceiptRecord | null> {
    assertFencedOrderId(orderId);
    return readReceipt(this.database.db, orderId);
  }

  async listReceiptRevisions(orderId: string): Promise<DeletionReceiptRecord[]> {
    assertFencedOrderId(orderId);
    const { db } = this.database;
    const isOfOrder = eq(deletionReceiptRevisions.orderId, orderId);
    const rows = await db.select().from(deletionReceiptRevisions).where(isOfOrder).orderBy(asc(deletionReceiptRevisions.revision));
    return rows.map(receiptOf);
  }

  private async step<T>(orderId: string, work: (order: Locked) => Promise<T>): Promise<T> {
    assertFencedOrderId(orderId);
    return this.database.withTransaction(async (tx) => {
      // On its own: a statement sees the other tables as they were before it waited for the lock.
      const [fence] = await tx.select().from(orderFences).where(eq(orderFences.orderId, orderId)).for("update");
      const [read] = await tx
        .select({ now: clock, inFlight: inFlightPromotions(orderId) })
        .from(sql`(select 1) as one`);
      const nowMs = assertTimestampMs(read!.now.getTime(), "The store clock");
      return work({ tx, fence, inFlight: read!.inFlight, nowMs });
    });
  }

  private stepOnKnown<T>(orderId: string, work: (order: LockedOrder) => Promise<T>): Promise<T> {
    return this.step(orderId, async ({ fence, ...rest }) => {
      if (!fence) throw new Error(`Unknown order ${orderId}`);
      return work({ fence, ...rest });
    });
  }
}

function stateRefusal(fence: FenceRow | undefined): FenceRefusal | null {
  if (!fence) return "order_not_found";
  return fence.deletionState === "ACTIVE" ? null : `order_state_${fence.deletionState}`;
}

/** Compared here and not in SQL, which would take the text "1" for the number. */
function refusal(fence: FenceRow | undefined, generation: number): FenceRefusal | null {
  return stateRefusal(fence) ?? (fence?.orderGeneration === generation ? null : "stale_generation");
}

async function readOrder(db: PlaneCQueryable, orderId: string): Promise<FencedOrderRecord | null> {
  const fields = { fence: orderFences, inFlight: inFlightPromotions(orderId) };
  const [row] = await db.select(fields).from(orderFences).where(eq(orderFences.orderId, orderId));
  return row ? orderOf(row.fence, row.inFlight) : null;
}

async function readGrants(db: PlaneCQueryable, orderId: string): Promise<StagingGrantRecord[]> {
  const rows = await db.select().from(stagingGrants).where(eq(stagingGrants.orderId, orderId)).orderBy(asc(stagingGrants.id));
  return rows.map(grantOf);
}

async function readCopies(db: PlaneCQueryable, orderId: string): Promise<ExternalCopyRecord[]> {
  return (await db.select().from(externalCopies).where(eq(externalCopies.orderId, orderId))).map(copyOf);
}

async function readReceipt(db: PlaneCQueryable, orderId: string): Promise<DeletionReceiptRecord | null> {
  const isOfOrder = eq(deletionReceiptRevisions.orderId, orderId);
  const newest = db.select().from(deletionReceiptRevisions).where(isOfOrder).orderBy(desc(deletionReceiptRevisions.revision));
  const [row] = await newest.limit(1);
  return row ? receiptOf(row) : null;
}

/**
 * Returns what was added. An id is missing from it if another order took it. The lock on this order does not cover that:
 * the unique key does, and the insert waits for whoever holds the id. In sorted order, so that two batches do not wait
 * for each other.
 */
async function insertCopies({ tx, nowMs }: Locked, orderId: string, copies: readonly ExternalCopyId[]) {
  const sorted = [...copies].sort((a, b) => (a.copyId < b.copyId ? -1 : 1));
  const rows = sorted.map(({ copyId, kind }) => ({ copyId, kind, orderId, registeredAt: new Date(nowMs) }));
  if (rows.length === 0) return [];
  return (await tx.insert(externalCopies).values(rows).onConflictDoNothing().returning()).map(copyOf);
}

/** Adds what is new and revises the receipt, or throws and thereby adds nothing. Returns every copy of the order. */
async function declareCopies(order: LockedOrder, given: readonly ExternalCopyId[]): Promise<ExternalCopyRecord[]> {
  const { orderId } = order.fence;
  const ids = given.map(({ copyId }) => copyId);
  const rows = await order.tx
    .select()
    .from(externalCopies)
    .where(or(eq(externalCopies.orderId, orderId), inArray(externalCopies.copyId, ids)));
  const known = new Map(rows.map((row) => [row.copyId, row]));
  const fresh = new Map<string, ExternalCopyId>();
  for (const copy of given) {
    const row = known.get(copy.copyId);
    if ((row && row.orderId !== orderId) || (row ?? fresh.get(copy.copyId) ?? copy).kind !== copy.kind) throw idIsTaken();
    if (!row) fresh.set(copy.copyId, copy);
  }
  const own = rows.filter((row) => row.orderId === orderId).map(copyOf);
  if (fresh.size === 0) return own;
  const added = await insertCopies(order, orderId, [...fresh.values()]);
  if (added.length < fresh.size) throw idIsTaken();
  const copies = [...own, ...added];
  await reviseReceipt(order, copies);
  return copies;
}

const idIsTaken = () => new Error("An external copy id is already used for another copy");

/** Appends a revision if there is something new to say. */
async function reviseReceipt({ tx, fence, nowMs }: LockedOrder, copies: readonly ExternalCopyRecord[]): Promise<void> {
  const current = await readReceipt(tx, fence.orderId);
  const next = current && nextReceiptRevision(current, copies, nowMs);
  if (next) await tx.insert(deletionReceiptRevisions).values(receiptRow(next));
}
