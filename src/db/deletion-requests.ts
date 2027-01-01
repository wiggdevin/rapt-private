import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import type { DeletionReceiptRecord, ExternalCopyKind, ExternalCopyRecord, OrderDeletionState } from "../deletion/ports.js";
import type { PlaneCDatabase, PlaneCTransaction } from "./client.js";
import { confirmCopy, lockOrder, readCopies, readReceipt, sheetMayBeOut, startDeletion } from "./deletion-store.js";
import { findingsOf } from "./deletion-work.js";
import { deletionReviews, orderFences } from "./schema.js";

/** What the owner has to know before the media of an order is gone for good. Ids, codes and numbers only. */
export type DeletionConsequences = {
  /** Null for a fence without an order. */
  orderStatus: string | null;
  /** Somebody may be paying right now. That payment could only be refunded. */
  openCheckout: boolean;
  /** Switched on, and off for good after this. A hold may keep them from playing already. */
  activeCards: number;
  /** Mail that is waiting and will never go out. */
  unsentMail: { template: string; count: number }[];
  /** Goes at the end, with the message in the card and the tracking numbers. */
  deliveryAddress: boolean;
  /** Go at the start. */
  qaDecisions: number;
  /** Cancelled and failed ones are left out. The printer is asked to stop, and what it printed stays. */
  printJobs: { id: string; vendor: string; status: string }[];
  /** Still undecided. The media could be evidence. */
  openDisputes: { id: string; status: string }[];
  /** What the payment is held for, such as `refund` or `dispute`. Known from the moment that Stripe says so. */
  paymentHolds: string[];
  /** What somebody else holds, or may hold, and has to confirm. Until then the receipt stays provisional. */
  copiesElsewhere: { kind: string; count: number }[];
};

export type DeletionAnswer =
  /** Nothing changed yet. Sending `confirm` back starts it, if all of this is still true. */
  | { result: "preview" | "changed"; state: "ACTIVE"; wouldLose: DeletionConsequences; confirm: string }
  | { result: "started" | "already"; state: Exclude<OrderDeletionState, "ACTIVE">; startedAt: string; horizonExpiresAt: string };

/** A copy outside our storage, as the owner sees it. */
export interface CopyElsewhere {
  /** The id of the print job, if that is what it came from. */
  copyId: string;
  kind: ExternalCopyKind;
  registeredAt: string;
  /** Null while nobody has said that it is gone. */
  confirmedAt: string | null;
}

export interface CopiesOfOrder {
  state: OrderDeletionState;
  /** Null before a deletion. */
  receipt: DeletionReceiptRecord["status"] | null;
  copies: CopyElsewhere[];
  /** Media turned up after the deletion had ended, and the receipt stays open until somebody says why. */
  finding: { id: number; foundAt: string; reviewed: boolean } | null;
}

/** `no_finding`: none, or another one than that. Look again. */
export type FindingReviewed = { result: "reviewed" | "already" | "no_finding" };

/** `deletion_not_finished`: a print link that is out may still work, or a file may still come late. */
export type CopyConfirmed = { result: "confirmed" | "already"; copy: CopyElsewhere } | { result: "deletion_not_finished" };

const copyElsewhere = ({ copyId, kind, registeredAtMs, confirmation }: ExternalCopyRecord): CopyElsewhere => ({
  copyId, kind, registeredAt: new Date(registeredAtMs).toISOString(),
  confirmedAt: confirmation ? new Date(confirmation.recordedAtMs).toISOString() : null,
});

interface DeletionRequestHooks {
  /** In the same transaction, before anything is read. Throws if the person may not do this any more. */
  authorize: (tx: PlaneCTransaction) => Promise<void>;
  /** In the same transaction, right before the deletion starts. */
  onStart: (tx: PlaneCTransaction) => Promise<void>;
}

/** What the owner does about deletions. Only `request` starts one, after they have seen what it ends, and nothing else in this package does. */
export class PostgresDeletionRequests {
  constructor(private readonly database: PlaneCDatabase, private readonly horizonMs: number) {}

  /** Null for an unknown order. Without `confirm` it only looks. */
  async request(orderId: string, confirm: string | undefined, { authorize, onStart }: DeletionRequestHooks): Promise<DeletionAnswer | null> {
    return this.database.withTransaction(async (tx) => {
      await authorize(tx);
      // The order before its fence, as everywhere else.
      await tx.execute(sql`select 1 from orders where id = ${orderId} for no key update`);
      const locked = await lockOrder(tx, orderId);
      const { fence } = locked;
      if (!fence) return null;
      let result: "started" | "already" = "already";
      if (fence.deletionState === "ACTIVE") {
        const wouldLose = await consequencesOf(tx, orderId);
        const seen = createHash("sha256").update(JSON.stringify([orderId, fence.orderGeneration, wouldLose])).digest("hex");
        if (confirm !== seen) return { result: confirm === undefined ? "preview" : "changed", state: "ACTIVE", wouldLose, confirm: seen };
        await onStart(tx);
        result = "started";
      }
      const order = result === "started" ? await startDeletion({ ...locked, fence }, this.horizonMs) : null;
      const startedAtMs = order?.deletionStartedAtMs ?? fence.deletionStartedAt!.getTime();
      const horizonMs = order?.horizonExpiresAtMs ?? fence.horizonExpiresAt!.getTime();
      return {
        result, state: order ? "DELETING" : fence.deletionState as "DELETING" | "DELETED",
        startedAt: new Date(startedAtMs).toISOString(), horizonExpiresAt: new Date(horizonMs).toISOString(),
      };
    });
  }

  /** Null for an unknown order. The oldest copy first. */
  async copies(orderId: string, authorize: DeletionRequestHooks["authorize"]): Promise<CopiesOfOrder | null> {
    return this.database.withTransaction(async (tx) => {
      await authorize(tx);
      // So that the receipt and the copies are of one moment. Shared, because links and mails take that lock too.
      const [fence] = await tx.select({ deletionState: orderFences.deletionState }).from(orderFences).where(eq(orderFences.orderId, orderId)).for("share");
      if (!fence) return null;
      const copies = (await readCopies(tx, orderId)).sort((a, b) => a.registeredAtMs - b.registeredAtMs || (a.copyId < b.copyId ? -1 : 1));
      const receipt = await readReceipt(tx, orderId);
      const isFinding = fence.deletionState === "DELETED" && receipt?.internalPrefixEmptyVerifiedAt === null;
      const finding = isFinding ? await lastFinding(tx, orderId) : null;
      return { state: fence.deletionState, receipt: receipt?.status ?? null, copies: copies.map(copyElsewhere), finding };
    });
  }

  /**
   * Stores that a person knows why media turned up again. `finding` is the one that they saw. The worker then looks at our
   * own storage again and goes on with the receipt. Null for an unknown order.
   */
  async reviewFinding(
    { orderId, finding, reviewedBy, evidenceRef }: { orderId: string; finding: number; reviewedBy: string; evidenceRef: string },
    { authorize, onReview }: Pick<DeletionRequestHooks, "authorize"> & { onReview: (tx: PlaneCTransaction) => Promise<void> },
  ): Promise<FindingReviewed | null> {
    return this.database.withTransaction(async (tx) => {
      await authorize(tx);
      const { fence } = await lockOrder(tx, orderId);
      if (!fence) return null;
      if (fence.deletionState !== "DELETED" || (await readReceipt(tx, orderId))?.internalPrefixEmptyVerifiedAt !== null) return { result: "no_finding" };
      const last = await lastFinding(tx, orderId);
      if (last.id !== finding) return { result: "no_finding" };
      if (last.reviewed) return { result: "already" };
      await tx.insert(deletionReviews).values({ orderId, finding, reviewedBy, evidenceRef });
      await onReview(tx);
      return { result: "reviewed" };
    });
  }

  /**
   * Stores that a copy elsewhere is gone, for good: a person vouches for it, and `evidenceRef` says where the proof is.
   * The worker then looks at our own storage again and finishes the receipt. Null for an unknown order or copy.
   */
  async confirmCopy(
    { orderId, ...confirmation }: { orderId: string; copyId: string; confirmedBy: string; evidenceRef: string },
    { authorize, onConfirm }: Pick<DeletionRequestHooks, "authorize"> & { onConfirm: (tx: PlaneCTransaction) => Promise<void> },
  ): Promise<CopyConfirmed | null> {
    return this.database.withTransaction(async (tx) => {
      await authorize(tx);
      const { fence, ...locked } = await lockOrder(tx, orderId);
      if (!fence) return null;
      // Until the horizon has passed, a link from before the deletion could give the file out once more.
      if (fence.deletionState !== "DELETED") return { result: "deletion_not_finished" };
      const confirmed = await confirmCopy({ ...locked, fence }, confirmation);
      if (!confirmed) return null;
      if (confirmed.isNew) await onConfirm(tx);
      return { result: confirmed.isNew ? "confirmed" : "already", copy: copyElsewhere(confirmed.copy) };
    });
  }
}

async function lastFinding(tx: PlaneCTransaction, orderId: string): Promise<{ id: number; foundAt: string; reviewed: boolean }> {
  const { rows: [row] } = await tx.execute<{ id: number; foundAtMs: number; reviewed: boolean }>(sql`select f.id,
      (select extract(epoch from max(w.recorded_at)) * 1000 from deletion_sweeps w where w.order_id = ${orderId} and w.leftovers > 0)::float8 as "foundAtMs",
      exists (select 1 from deletion_reviews v where v.order_id = ${orderId} and v.finding = f.id) as reviewed
    from (select ${findingsOf(sql`${orderId}`)} as id) f`);
  return { id: row!.id, foundAt: new Date(row!.foundAtMs).toISOString(), reviewed: row!.reviewed };
}

/** One statement, and every list in a fixed order: the same facts always give the same digest. */
async function consequencesOf(tx: PlaneCTransaction, orderId: string): Promise<DeletionConsequences> {
  const { rows: [row] } = await tx.execute<DeletionConsequences>(sql`select
    (select o.status from orders o where o.id = ${orderId}) as "orderStatus",
    exists (select 1 from orders o where o.id = ${orderId} and o.status = 'pending_payment' and o.stripe_checkout_session_id is not null
      and not exists (select 1 from order_checkouts c where c.order_id = o.id and c.expires_at <= clock_timestamp())) as "openCheckout",
    (select count(*)::integer from card_entitlements c where c.order_id = ${orderId} and c.status = 'active') as "activeCards",
    (select coalesce(jsonb_agg(jsonb_build_object('template', m.template_name, 'count', m.n) order by m.template_name), '[]') from (
      select template_name, count(*) as n from email_outbox where order_id = ${orderId} and status in ('pending', 'sending')
        and template_name <> 'deletion_request_received' group by template_name) m) as "unsentMail",
    exists (select 1 from order_recipients r where r.order_id = ${orderId}) as "deliveryAddress",
    (select count(*)::integer from qa_decisions d where d.order_id = ${orderId}) as "qaDecisions",
    (select coalesce(jsonb_agg(jsonb_build_object('id', j.id, 'vendor', j.vendor, 'status', j.status) order by j.id), '[]')
      from print_jobs j where j.order_id = ${orderId} and j.status not in ('cancelled', 'failed')) as "printJobs",
    (select coalesce(jsonb_agg(jsonb_build_object('id', d.stripe_dispute_id, 'status', d.status) order by d.stripe_dispute_id), '[]')
      from disputes d where d.status not in ('won', 'lost', 'warning_closed', 'prevented') and exists (select 1 from payments p
        where p.order_id = ${orderId} and (p.stripe_payment_intent_id = d.stripe_payment_intent_id or p.stripe_charge_id = d.stripe_charge_id))) as "openDisputes",
    (select coalesce(jsonb_agg(distinct h.hold order by h.hold), '[]') from payments p join (select stripe_payment_intent_id, stripe_charge_id, hold from payment_restrictions
      union all select stripe_payment_intent_id, stripe_charge_id, hold from pending_restrictions) h
        on h.stripe_payment_intent_id = p.stripe_payment_intent_id or h.stripe_charge_id = p.stripe_charge_id where p.order_id = ${orderId}) as "paymentHolds",
    (select coalesce(jsonb_agg(jsonb_build_object('kind', e.kind, 'count', e.n) order by e.kind), '[]') from (
      select kind, count(*) as n from (
        select kind from external_copies where order_id = ${orderId} and confirmed_at is null
        -- The start adds these.
        union all select 'print_vendor' from print_jobs j where j.order_id = ${orderId} and ${sheetMayBeOut}
          and not exists (select 1 from external_copies x where x.copy_id = j.id)) c group by kind) e) as "copiesElsewhere"`);
  return row!;
}
