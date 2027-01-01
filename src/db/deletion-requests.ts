import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { OrderDeletionState } from "../deletion/ports.js";
import type { PlaneCDatabase, PlaneCTransaction } from "./client.js";
import { lockOrder, startDeletion } from "./deletion-store.js";

/** What the owner has to know before the media of an order is gone for good. Ids, codes and numbers only. */
export type DeletionConsequences = {
  /** Null for a fence without an order. */
  orderStatus: string | null;
  /** Cards that play today and stop. */
  cardsThatStopPlaying: number;
  /** Mail that is waiting and will never go out. */
  unsentMail: { template: string; count: number }[];
  /** Cancelled and failed ones are left out. Nothing here is taken back at the printer. */
  printJobs: { id: string; vendor: string; status: string }[];
  /** Still undecided. The media could be evidence. */
  openDisputes: { id: string; status: string }[];
  /** What somebody else holds and has to confirm. Until then the receipt stays provisional. */
  copiesElsewhere: { kind: string; count: number }[];
};

export type DeletionAnswer =
  /** Nothing changed yet. Sending `confirm` back starts it, if all of this is still true. */
  | { result: "preview" | "changed"; state: "ACTIVE"; wouldLose: DeletionConsequences; confirm: string }
  | { result: "started" | "already"; state: Exclude<OrderDeletionState, "ACTIVE">; startedAt: string; horizonExpiresAt: string };

interface DeletionRequestHooks {
  /** In the same transaction, before anything is read. Throws if the person may not do this any more. */
  authorize: (tx: PlaneCTransaction) => Promise<void>;
  /** In the same transaction, right before the deletion starts. */
  onStart: (tx: PlaneCTransaction) => Promise<void>;
}

/** Starts the deletion of one order, after somebody has seen what it ends. Nothing else in this package starts one. */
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
}

/** One statement, and every list in a fixed order: the same facts always give the same digest. */
async function consequencesOf(tx: PlaneCTransaction, orderId: string): Promise<DeletionConsequences> {
  const { rows: [row] } = await tx.execute<DeletionConsequences>(sql`select
    (select o.status from orders o where o.id = ${orderId}) as "orderStatus",
    (select count(*)::integer from card_entitlements c where c.order_id = ${orderId} and c.status = 'active') as "cardsThatStopPlaying",
    (select coalesce(jsonb_agg(jsonb_build_object('template', m.template_name, 'count', m.n) order by m.template_name), '[]') from (
      select template_name, count(*) as n from email_outbox where order_id = ${orderId} and status in ('pending', 'sending')
        and template_name <> 'deletion_request_received' group by template_name) m) as "unsentMail",
    (select coalesce(jsonb_agg(jsonb_build_object('id', j.id, 'vendor', j.vendor, 'status', j.status) order by j.id), '[]')
      from print_jobs j where j.order_id = ${orderId} and j.status not in ('cancelled', 'failed')) as "printJobs",
    (select coalesce(jsonb_agg(jsonb_build_object('id', d.stripe_dispute_id, 'status', d.status) order by d.stripe_dispute_id), '[]')
      from disputes d where d.status not in ('won', 'lost', 'warning_closed', 'prevented') and exists (select 1 from payments p
        where p.order_id = ${orderId} and (p.stripe_payment_intent_id = d.stripe_payment_intent_id or p.stripe_charge_id = d.stripe_charge_id))) as "openDisputes",
    (select coalesce(jsonb_agg(jsonb_build_object('kind', e.kind, 'count', e.n) order by e.kind), '[]') from (
      select kind, count(*) as n from external_copies where order_id = ${orderId} and confirmed_at is null group by kind) e) as "copiesElsewhere"`);
  return row!;
}
