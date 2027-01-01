import { and, asc, desc, eq, isNull, or, sql, type SQL } from "drizzle-orm";
import { assertTimestampMs, deadlineAfter, grantSettledAtMs, resolveHorizonLimits, type DeletionHorizonLimits } from "../deletion/horizon.js";
import { assertReference, plainCopyId, plainCopyIds } from "../deletion/input.js";
import { assertFencedOrderId, isFinalKeyOf } from "../deletion/keys.js";
import type {
  DeletionIncident,
  DeletionReceiptRecord,
  DurableDeletionStore,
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
  SweepDecision,
  SweepKind,
  SweepRecord,
  SweepRefusal,
  SweepResultDecision,
  SweepResultRefusal,
} from "../deletion/ports.js";
import { firstReceiptRevision, nextReceiptRevision } from "../deletion/receipts.js";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import type { PlaneCDatabase, PlaneCQueryable, PlaneCTransaction } from "./client.js";
import { checkFence, copyOf, deleteOrderOf, grantOf, incidentOf, orderOf, promotionOf, receiptOf, receiptRow, sweepOf, timeOf, type FenceRow } from "./deletion-rows.js";
import {
  deleteOrders,
  deletionIncidents,
  deletionReceiptRevisions,
  deletionSweeps,
  registeredMediaCopies,
  externalCopies,
  mediaPromotions,
  orderFences,
  stagingGrants,
} from "./schema.js";
import { HEX64 } from "./schema/columns.js";

/**
 * Puts DELETE_ORDER into both durable logs of the ledger, and answers only when both have it. `headHash` is the hash of
 * that entry, in 64 hex digits. It is called again for the same order and generation, after a failure and also after a
 * success: it then adds nothing that is there, and gives the same answer.
 */
export type AppendDeleteOrder = (orderId: string, orderGeneration: number) => Promise<{ ledgerSeq: number; headHash: string }>;

/** What a step knows once it holds the lock on the order. Nobody else changes anything of this order until it ends. */
export interface Locked {
  tx: PlaneCTransaction;
  /** Undefined for an unknown order. */
  fence: FenceRow | undefined;
  inFlight: number;
  /** The store's clock, read after the wait for the lock. */
  nowMs: number;
}
export type LockedOrder = Locked & { fence: FenceRow };

/** As a subquery, so that one statement reads an order as a whole. */
const inFlightPromotions = (orderId: string) =>
  sql`(select count(*) from media_promotions p where p.order_id = ${orderId} and p.released_at is null)`.mapWith(Number);
const clock = sql<Date>`rapt_deletion_clock()`.mapWith(externalCopies.registeredAt);

/**
 * The deletion store on Postgres. docs/deletion/store-contract.md has the rules, src/deletion/memory.ts the reference.
 *
 * Every write is one transaction that locks the order's row first, in a statement of its own, and reads after that.
 * Input is copied before the first `await`, because `withTransaction` may run its callback more than once.
 * Every method checks the order id before it looks for it: Postgres would take the number 12345 for the text "12345".
 */
export class PostgresDeletionStore implements DurableDeletionStore {
  constructor(
    private readonly database: PlaneCDatabase,
    private readonly appendDeleteOrder: AppendDeleteOrder,
  ) {}

  async getOrder(orderId: string): Promise<FencedOrderRecord | null> {
    assertFencedOrderId(orderId);
    return readFencedOrder(this.database.db, orderId);
  }

  async createActiveOrder(orderId: string): Promise<FencedOrderRecord> {
    assertFencedOrderId(orderId);
    return this.database.withTransaction(async (tx) => {
      await tx.insert(orderFences).values({ orderId }).onConflictDoNothing();
      return (await readFencedOrder(tx, orderId))!;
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
      if (known) {
        const isSame = promotionOf(known)?.finalKey === finalKey && !known.releasedAt;
        return isSame ? { ok: true } : { ok: false, reason: "id_already_used" };
      }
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
        const isSame = !copyOf(known).confirmation && known.orderId === orderId && known.kind === kind;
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
        await updateFence(tx, orderId, { externalCopiesClosedAt: closedAt });
      }
      return { copies, closedAtMs: closedAt.getTime() };
    });
  }

  async confirmExternalCopy(
    request: ExternalCopyConfirmation & { orderId: string; copyId: string },
  ): Promise<ExternalCopyRecord> {
    const { orderId, copyId, confirmedBy, evidenceRef } = request;
    return this.stepOnKnown(orderId, async (order) => {
      const confirmed = await confirmCopy(order, { copyId, confirmedBy, evidenceRef });
      if (!confirmed) throw new Error(`Unknown external copy for order ${orderId}`);
      return confirmed.copy;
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
    return { copies: rows.flatMap(({ copy }) => (copy ? copyOf(copy) : [])), closedAtMs: first.closedAt && timeOf(first.closedAt) };
  }

  async beginDeletion(request: { orderId: string; horizonMs: number }): Promise<FencedOrderRecord> {
    const { orderId, horizonMs } = request;
    return this.stepOnKnown(orderId, (order) => startDeletion(order, horizonMs));
  }

  /** No connection is held while the ledger is asked. Its answer is stored after it came, and never replaced. */
  async recordDurableDeleteOrder(orderId: string, orderGeneration: number): Promise<void> {
    assertFencedOrderId(orderId);
    // Before the ledger is asked: it would keep an entry that the column has no room for.
    if (!isPositive(orderGeneration) || orderGeneration > MAX_INTEGER) throw new Error("Invalid order generation");
    const { ledgerSeq, headHash } = await this.appendDeleteOrder(orderId, orderGeneration);
    if (!isPositive(ledgerSeq) || typeof headHash !== "string" || !HEX64.test(headHash)) {
      throw new Error("The ledger gave no usable answer for DELETE_ORDER");
    }
    await this.database.withTransaction(async (tx) => {
      const target = [deleteOrders.orderId, deleteOrders.orderGeneration];
      await tx.insert(deleteOrders).values({ orderId, orderGeneration, ledgerSeq, headHash, recordedAt: clock }).onConflictDoNothing({ target });
      const stored = await readDeleteOrder(tx, orderId, orderGeneration);
      if (stored?.ledgerSeq !== ledgerSeq || stored.headHash !== headHash) {
        throw new Error(`The ledger names another DELETE_ORDER entry for order ${orderId} than before`);
      }
    });
  }

  async markDurableDeleteRecorded(orderId: string): Promise<void> {
    await this.stepOnKnown(orderId, async ({ tx, fence, nowMs }) => {
      if (fence.deletionState === "ACTIVE") throw new Error(`Order ${orderId} is not being deleted`);
      const stored = await readDeleteOrder(tx, orderId, fence.orderGeneration);
      if (!stored) throw new Error(`DELETE_ORDER for order ${orderId} is not in the durable log`);
      if (!fence.durableDeleteRecordedAt) await updateFence(tx, orderId, { durableDeleteRecordedAt: new Date(nowMs) });
    });
  }

  async beginSweep(request: { orderId: string; kind: SweepKind }): Promise<SweepDecision> {
    const { orderId, kind } = request;
    if (kind !== "first" && kind !== "second") throw new Error("Unknown kind of sweep");
    return this.stepOnKnown(orderId, async (order) => {
      const { tx, fence, nowMs } = order;
      const { horizonExpiresAt } = fence;
      if (!horizonExpiresAt) throw new Error(`Order ${orderId} is ACTIVE; refusing to sweep its media`);
      const reason = kind === "first" ? firstSweepRefusal(fence) : secondSweepRefusal(order, horizonExpiresAt);
      if (reason) return { ok: false, reason };
      const seq = sql`(select coalesce(max(s.seq), 0) + 1 from deletion_sweeps s where s.order_id = ${orderId})`;
      const [begun] = await tx
        .insert(deletionSweeps)
        .values({ orderId, seq, kind, horizonExpiresAt, beganAt: new Date(nowMs) })
        .returning({ seq: deletionSweeps.seq });
      return { ok: true, ticket: { seq: begun!.seq, kind, horizonExpiresAtMs: horizonExpiresAt.getTime() } };
    });
  }

  async recordSweep(request: { orderId: string; seq: number; leftovers: number }): Promise<SweepResultDecision> {
    const { orderId, seq, leftovers } = request;
    if (!Number.isSafeInteger(leftovers) || leftovers < 0) throw new Error("Invalid leftovers count");
    if (!isPositive(seq) || seq > MAX_INTEGER) throw new Error("Invalid sweep number");
    return this.stepOnKnown(orderId, async (order) => {
      const { tx, fence, nowMs } = order;
      const isThis = and(eq(deletionSweeps.orderId, orderId), eq(deletionSweeps.seq, seq));
      const [row] = await tx.select().from(deletionSweeps).where(isThis);
      const receipt = await readReceipt(tx, orderId);
      if (!row || !receipt) throw new Error(`Unknown sweep ${seq} for order ${orderId}`);
      const sweep = sweepOf(row);
      if (sweep.result) return { ok: false, reason: "ticket_already_used" };

      const copies = await readCopies(tx, orderId);
      const reason = leftovers > 0 ? null : cleanResultRefusal(fence, sweep, receipt, copies, nowMs);
      await tx.update(deletionSweeps).set({ leftovers, recordedAt: new Date(nowMs), refusal: reason }).where(isThis);
      if (reason) return { ok: false, reason };
      if (leftovers > 0) {
        const found = { externalCopyIds: [], leftovers };
        return { ok: true, receipt: await reviseReceipt(order, receipt, copies, found, "dirty") };
      }
      if (sweep.kind === "first") {
        if (!fence.firstSweepDoneAt) await updateFence(tx, orderId, { firstSweepDoneAt: new Date(nowMs) });
        return { ok: true, receipt };
      }
      if (fence.deletionState !== "DELETED") await updateFence(tx, orderId, { deletionState: "DELETED" });
      // All of them were under what this sweep found empty. The database gives the time.
      await tx.update(registeredMediaCopies).set({ deletedAt: clock })
        .where(and(eq(registeredMediaCopies.orderId, orderId), eq(registeredMediaCopies.location, "internal"), isNull(registeredMediaCopies.deletedAt)));
      return { ok: true, receipt: await reviseReceipt(order, receipt, copies, null, "clean") };
    });
  }

  async listSweeps(orderId: string): Promise<SweepRecord[]> {
    assertFencedOrderId(orderId);
    const isOfOrder = eq(deletionSweeps.orderId, orderId);
    return (await this.database.db.select().from(deletionSweeps).where(isOfOrder).orderBy(asc(deletionSweeps.seq))).map(sweepOf);
  }

  async listIncidents(orderId: string): Promise<DeletionIncident[]> {
    assertFencedOrderId(orderId);
    const isOfOrder = eq(deletionIncidents.orderId, orderId);
    const rows = await this.database.db.select().from(deletionIncidents).where(isOfOrder).orderBy(asc(deletionIncidents.id));
    return rows.map(incidentOf);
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
    return this.database.withTransaction(async (tx) => work(await lockOrder(tx, orderId)));
  }

  private stepOnKnown<T>(orderId: string, work: (order: LockedOrder) => Promise<T>): Promise<T> {
    return this.step(orderId, async ({ fence, ...rest }) => {
      if (!fence) throw new Error(`Unknown order ${orderId}`);
      return work({ fence, ...rest });
    });
  }
}

/** The first thing of every step. Undefined as `fence` for an unknown order. */
export async function lockOrder(tx: PlaneCTransaction, orderId: string): Promise<Locked> {
  // On its own: a statement sees the other tables as they were before it waited for the lock.
  const [fence] = await tx.select().from(orderFences).where(eq(orderFences.orderId, orderId)).for("update");
  if (fence) checkFence(fence);
  const [read] = await tx
    .select({ now: clock, inFlight: inFlightPromotions(orderId) })
    .from(sql`(select 1) as one`);
  return { tx, fence, inFlight: read!.inFlight, nowMs: assertTimestampMs(read!.now.getTime(), "The store clock") };
}

/**
 * Who took a print job may have its sheet, whatever became of the job. The worker takes those for Prodigi, and there the
 * sheet only leaves with the order that it sends. A number from the printer says so too, whoever stored it.
 */
export const sheetMayBeOut: SQL = sql`(attempts > 0 and (vendor <> 'prodigi' or handed_over_at is not null or vendor_order_id is not null))`;

/** Inside the transaction of a caller that holds the lock, so that what it checked still holds when the deletion starts. */
export async function startDeletion({ tx, fence, inFlight, nowMs }: LockedOrder, horizonMs: number): Promise<FencedOrderRecord> {
  const { orderId } = fence;
  if (fence.deletionState === "DELETED") return orderOf(fence, inFlight);
  const isStart = fence.deletionState === "ACTIVE";
  // A job is taken only for an ACTIVE order, so after this none can follow.
  if (isStart) {
    await tx.execute(sql`insert into external_copies (copy_id, order_id, kind, registered_at)
      select id, order_id, 'print_vendor', ${new Date(nowMs)} from print_jobs where order_id = ${orderId} and ${sheetMayBeOut}
      on conflict (copy_id) do nothing`);
    // As at the handover: a row of another order, or one that was confirmed already, would leave a sheet out.
    const { rowCount } = await tx.execute(sql`select 1 from print_jobs where order_id = ${orderId} and ${sheetMayBeOut}
      and not exists (select 1 from external_copies c where c.copy_id = print_jobs.id and c.order_id = ${orderId} and c.kind = 'print_vendor' and c.confirmed_at is null)`);
    if (rowCount) throw new Error("A printed sheet cannot be put on the list for the deletion");
  }
  // The database dates the start with the moment of this write, and moves this horizon with it.
  const started = isStart
    ? await updateFence(tx, orderId, {
        deletionState: "DELETING",
        orderGeneration: fence.orderGeneration + 1,
        deletionStartedAt: new Date(nowMs),
        horizonExpiresAt: new Date(deadlineAfter(nowMs, horizonMs)),
      })
    : fence;
  // So what the grants need is worked out from the start that was stored. The expiry of a grant does not move.
  const [startedAtMs, storedMs] = [timeOf(started.deletionStartedAt!), timeOf(started.horizonExpiresAt!)];
  const horizonExpiresAtMs = (await readGrants(tx, orderId)).reduce(
    (latest, grant) => Math.max(latest, grantSettledAtMs(startedAtMs, grant)),
    Math.max(storedMs, deadlineAfter(startedAtMs, horizonMs)),
  );
  const isLater = horizonExpiresAtMs > storedMs;
  const written = isLater ? await updateFence(tx, orderId, { horizonExpiresAt: new Date(horizonExpiresAtMs) }) : started;
  const order = orderOf(written, inFlight);
  // A repeat also writes a first revision that is missing. Without one, no sweep could finish the deletion.
  if (isStart || !(await readReceipt(tx, orderId))) {
    const receipt = firstReceiptRevision(order, await readCopies(tx, orderId), order.deletionStartedAtMs!);
    await tx.insert(deletionReceiptRevisions).values(receiptRow(receipt));
  }
  return order;
}

function stateRefusal(fence: FenceRow | undefined): FenceRefusal | null {
  if (!fence) return "order_not_found";
  return fence.deletionState === "ACTIVE" ? null : `order_state_${fence.deletionState}`;
}

/** Compared here and not in SQL, which would take the text "1" for the number. */
function refusal(fence: FenceRow | undefined, generation: number): FenceRefusal | null {
  return stateRefusal(fence) ?? (fence?.orderGeneration === generation ? null : "stale_generation");
}

function firstSweepRefusal(fence: FenceRow): SweepRefusal | null {
  return fence.firstSweepDoneAt ? "first_sweep_done" : null;
}

function secondSweepRefusal({ fence, inFlight, nowMs }: LockedOrder, horizonExpiresAt: Date): SweepRefusal | null {
  if (!fence.firstSweepDoneAt) return "first_sweep_missing";
  if (!fence.durableDeleteRecordedAt) return "delete_order_not_durable";
  if (!fence.externalCopiesClosedAt) return "external_copies_not_closed";
  if (nowMs < horizonExpiresAt.getTime()) return "horizon_not_passed";
  if (inFlight > 0) return "promotions_in_flight";
  return null;
}

function cleanResultRefusal(
  fence: FenceRow,
  sweep: SweepRecord,
  receipt: DeletionReceiptRecord,
  copies: readonly ExternalCopyRecord[],
  nowMs: number,
): Exclude<SweepResultRefusal, "ticket_already_used"> | null {
  if (sweep.horizonExpiresAtMs !== fence.horizonExpiresAt?.getTime()) return "horizon_moved";
  // The clock went back since the sweep began, so it may have begun too early.
  if (sweep.kind === "second" && nowMs < sweep.horizonExpiresAtMs) return "horizon_not_passed";
  if (sweep.seq <= fence.outdatedUpToSeq) return "older_than_a_finding";
  if (sweep.kind !== "second") return null;
  // The receipt would have to say that our storage was verified at a time that is not the real one. Not every
  // confirmation has a revision, so their times count as well. An order can have more copies than a call takes arguments.
  const statedMs = copies.reduce(
    (latest, { confirmation }) => Math.max(latest, confirmation?.recordedAtMs ?? 0),
    Date.parse(receipt.issuedAt),
  );
  return nowMs < statedMs ? "clock_behind_receipt" : null;
}

/** Of the column type `integer`. */
const MAX_INTEGER = 2 ** 31 - 1;
const isPositive = (value: number) => Number.isSafeInteger(value) && value > 0;

async function updateFence(tx: PlaneCTransaction, orderId: string, changes: PgUpdateSetSource<typeof orderFences>): Promise<FenceRow> {
  const [row] = await tx.update(orderFences).set(changes).where(eq(orderFences.orderId, orderId)).returning();
  return row!;
}

export async function readFencedOrder(db: PlaneCQueryable, orderId: string): Promise<FencedOrderRecord | null> {
  const fields = { fence: orderFences, inFlight: inFlightPromotions(orderId) };
  const [row] = await db.select(fields).from(orderFences).where(eq(orderFences.orderId, orderId));
  return row ? orderOf(row.fence, row.inFlight) : null;
}

async function readDeleteOrder(db: PlaneCQueryable, orderId: string, orderGeneration: number) {
  const isThis = and(eq(deleteOrders.orderId, orderId), eq(deleteOrders.orderGeneration, orderGeneration));
  const [row] = await db.select().from(deleteOrders).where(isThis);
  return row ? deleteOrderOf(row) : null;
}

async function readGrants(db: PlaneCQueryable, orderId: string): Promise<StagingGrantRecord[]> {
  const rows = await db.select().from(stagingGrants).where(eq(stagingGrants.orderId, orderId)).orderBy(asc(stagingGrants.id));
  return rows.map(grantOf);
}

export async function readCopies(db: PlaneCQueryable, orderId: string): Promise<ExternalCopyRecord[]> {
  return (await db.select().from(externalCopies).where(eq(externalCopies.orderId, orderId))).map(copyOf);
}

export async function readReceipt(db: PlaneCQueryable, orderId: string): Promise<DeletionReceiptRecord | null> {
  const isOfOrder = eq(deletionReceiptRevisions.orderId, orderId);
  const newest = db.select().from(deletionReceiptRevisions).where(isOfOrder).orderBy(desc(deletionReceiptRevisions.revision));
  const [row] = await newest.limit(1);
  return row ? receiptOf(row) : null;
}

/**
 * Adds a copy under a new id, for a caller whose transaction already keeps the order ACTIVE with a shared lock. It does not
 * ask for the lock of a step: two such callers would wait for each other.
 */
export async function addExternalCopy(tx: PlaneCTransaction, orderId: string, { copyId, kind }: ExternalCopyId): Promise<void> {
  await tx.insert(externalCopies).values({ copyId, kind, orderId, registeredAt: clock });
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

/**
 * Inside the transaction of a caller that holds the lock. Null for an id that is no copy of this order. Who confirmed it
 * first stays. Our own storage is not looked at here, so this never makes a receipt FINAL.
 */
export async function confirmCopy(
  order: LockedOrder, { copyId, confirmedBy, evidenceRef }: ExternalCopyConfirmation & { copyId: string },
): Promise<{ copy: ExternalCopyRecord; isNew: boolean } | null> {
  const { tx, fence: { orderId }, nowMs } = order;
  assertReference(confirmedBy, "confirmer");
  assertReference(evidenceRef, "evidence reference");
  const copies = await readCopies(tx, orderId);
  const copy = copies.find((known) => known.copyId === copyId);
  if (!copy || copy.confirmation) return copy ? { copy, isNew: false } : null;
  copy.confirmation = { confirmedBy, evidenceRef, recordedAtMs: nowMs };
  await tx.update(externalCopies).set({ confirmedBy, evidenceRef, confirmedAt: new Date(nowMs) }).where(eq(externalCopies.copyId, copyId));
  const receipt = await readReceipt(tx, orderId);
  if (receipt) await reviseReceipt(order, receipt, copies);
  return { copy, isNew: true };
}

/** Adds what is new and revises the receipt, or throws and thereby adds nothing. Returns every copy of the order. */
async function declareCopies(order: LockedOrder, given: readonly ExternalCopyId[]): Promise<ExternalCopyRecord[]> {
  const { orderId } = order.fence;
  // All of them as one value: a statement takes 65,535.
  const ids = sql.param(given.map(({ copyId }) => copyId));
  const rows = await order.tx
    .select()
    .from(externalCopies)
    .where(or(eq(externalCopies.orderId, orderId), sql`${externalCopies.copyId} = any(${ids}::text[])`));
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
  const receipt = await readReceipt(order.tx, orderId);
  if (receipt) await reviseReceipt(order, receipt, copies, { externalCopyIds: added.map(({ copyId }) => copyId), leftovers: 0 });
  return copies;
}

const idIsTaken = () => new Error("An external copy id is already used for another copy");

/**
 * Appends a revision if there is something new to say, and an incident if a FINAL one had said that nothing was left.
 * The incident comes first, because the database refuses to correct a FINAL one without it.
 * Returns the current revision.
 */
async function reviseReceipt(
  { tx, fence, nowMs }: LockedOrder,
  current: DeletionReceiptRecord,
  copies: readonly ExternalCopyRecord[],
  found: Pick<DeletionIncident, "externalCopyIds" | "leftovers"> | null = null,
  secondSweep?: "clean" | "dirty",
): Promise<DeletionReceiptRecord> {
  const { orderId } = fence;
  // Every revision after a FINAL one names it, up to the next FINAL one.
  const contradictsRevision = current.status === "FINAL" ? current.revision : current.correctsRevision;
  if (found && contradictsRevision !== undefined) {
    await tx.insert(deletionIncidents).values({ orderId, contradictsRevision, detectedAt: new Date(nowMs), ...found });
  }
  const next = nextReceiptRevision(current, copies, nowMs, secondSweep);
  if (next) await tx.insert(deletionReceiptRevisions).values(receiptRow(next));
  return next ?? current;
}
