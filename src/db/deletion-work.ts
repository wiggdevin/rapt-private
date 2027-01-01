import { and, eq, sql, type SQL } from "drizzle-orm";
import { isSendableDeletionReceipt, summarizeExternalCopies } from "../deletion/receipts.js";
import { toDeletionReceiptInput, type DeletionReceiptInput, type DeletionRequestReceivedInput } from "../emails/index.js";
import { queueBuyerMail, type Told } from "./buyer-mail.js";
import type { PlaneCDatabase } from "./client.js";
import { copyOf, orderOf, receiptOf } from "./deletion-rows.js";
import { PostgresMailOutbox } from "./mail-store.js";
import type { WhichOrders } from "./order-steps.js";
import { customers, deletionReceiptRevisions, externalCopies, orderFences, orders } from "./schema.js";

const AT_ONCE = 100;

/** How many sweeps of the order left media. While a receipt has no verification time, this is the id of the last finding. */
export const findingsOf = (orderId: SQL) => sql`(select count(*)::integer from deletion_sweeps w where w.order_id = ${orderId} and w.leftovers > 0)`;

/** Which deletions can go on, and which buyers have not heard of theirs. */
export class PostgresDeletionWork {
  private readonly mail: PostgresMailOutbox;

  constructor(private readonly database: PlaneCDatabase, emailHmacKey: Buffer) {
    this.mail = new PostgresMailOutbox(database, emailHmacKey);
  }

  /**
   * Deletions with a step that need not wait for the horizon, or whose horizon has passed, and finished ones whose copies
   * elsewhere have all been confirmed since. The oldest first. Where media turned up again, a person looks first.
   */
  async due({ without = [], only, limit = 20 }: WhichOrders): Promise<string[]> {
    const wanted = only === undefined ? sql`f.order_id <> all(${sql.param([...without])}::text[])` : sql`f.order_id = ${only}`;
    const { rows } = await this.database.db.execute<{ id: string }>(sql`select f.order_id as id from order_fences f
      where ${wanted} and ((f.deletion_state = 'DELETING' and (f.durable_delete_recorded_at is null or f.first_sweep_done_at is null
          or f.external_copies_closed_at is null or f.horizon_expires_at <= rapt_deletion_clock()))
        or (f.deletion_state = 'DELETED' and exists (select 1 from deletion_receipt_revisions r where r.order_id = f.order_id
            and r.status = 'PROVISIONAL' and not exists (select 1 from deletion_receipt_revisions n where n.order_id = r.order_id and n.revision > r.revision)
            and case when r.internal_prefix_empty_verified_at is null
              then exists (select 1 from deletion_reviews v where v.order_id = f.order_id and v.finding = ${findingsOf(sql`f.order_id`)})
              else not exists (select 1 from external_copies c where c.order_id = f.order_id and c.confirmed_at is null) end)))
      order by f.deletion_started_at, f.order_id limit ${limit}`);
    return rows.map(({ id }) => id);
  }

  /**
   * Queues a mail when a deletion has started, and one for each status of a receipt that may be sent. A receipt that
   * corrects a final one is not sent by itself. If a provisional one was overtaken before its mail left, the next one is
   * told instead, and otherwise never a second one. `without` has the keys that were looked at already.
   */
  async tellBuyers(without: readonly string[]): Promise<Told> {
    const { rows } = await this.database.db.execute<{
      key: string; template: "deletion_request_received" | "deletion_receipt"; orderId: string; orderGeneration: number;
      customerId: string; recipientEmail: string; receiptId: string | null; receiptRevision: number | null;
    }>(sql`select m.key, m.template, m.order_id as "orderId", m.order_generation as "orderGeneration", c.id as "customerId",
        c.email as "recipientEmail", m.receipt_id as "receiptId", m.revision as "receiptRevision"
      from (
        select 'deletion_request_received/' || f.order_id as key, 'deletion_request_received' as template, f.order_id, f.order_generation,
            f.deletion_started_at as since, null as receipt_id, null::integer as revision
          from order_fences f where f.deletion_state = 'DELETING'
        union all
        select 'deletion_receipt/' || r.receipt_id || case r.status when 'FINAL' then '/final' else '/provisional/r' || r.revision end, 'deletion_receipt', f.order_id, f.order_generation,
            r.issued_at, r.receipt_id, r.revision
          from order_fences f join lateral (select * from deletion_receipt_revisions n where n.order_id = f.order_id
            order by n.revision desc limit 1) r on r.corrects_revision is null and r.horizon_satisfied
              and r.internal_prefix_empty_verified_at is not null
              and (r.status = 'FINAL' or 'outstanding' in (r.ai_vendor, r.downloaded_print_composite, r.print_vendor))
          where f.deletion_state = 'DELETED' and (r.status = 'FINAL' or not exists (select 1 from email_outbox e
            where e.order_id = f.order_id and e.deletion_receipt_id = r.receipt_id and (e.status <> 'canceled' or e.uncertain_since_at is not null)))
      ) m join orders o on o.id = m.order_id join customers c on c.id = o.customer_id and c.erased_at is null
      where m.key <> all(${sql.param([...without])}::text[])
        and not exists (select 1 from email_outbox e where e.idempotency_key = m.key)
      order by m.since, m.key limit ${AT_ONCE}`);
    return queueBuyerMail(this.mail, rows.map(({ key, template, orderId, receiptId, receiptRevision, ...to }) => ({
      about: key,
      mail: {
        ...to, templateName: template, idempotencyKey: key, orderId, templateRefs: { order_id: orderId },
        deletionReceiptId: receiptId, deletionReceiptRevision: receiptRevision,
      },
    })));
  }
}

const nameOf = async ({ db }: PlaneCDatabase, orderId: string): Promise<{ customerName?: string }> => {
  const [row] = await db.select({ name: customers.name }).from(orders)
    .innerJoin(customers, eq(customers.id, orders.customerId)).where(eq(orders.id, orderId));
  const customerName = row?.name?.trim();
  return customerName ? { customerName } : {};
};

/** What the mail about the start of a deletion says, read when it is sent. Null if none is going on. */
export async function deletionStartedOf(database: PlaneCDatabase, orderId: string): Promise<DeletionRequestReceivedInput | null> {
  const [fence] = await database.db.select().from(orderFences).where(eq(orderFences.orderId, orderId));
  const startedAtMs = fence && orderOf(fence, 0).deletionStartedAtMs;
  if (fence?.deletionState !== "DELETING" || startedAtMs === undefined) return null;
  const copies = await database.db.select().from(externalCopies).where(eq(externalCopies.orderId, orderId));
  return {
    orderId, requestedAt: new Date(startedAtMs).toISOString(), internalPrefixEmptyVerifiedAt: null,
    externalCopies: summarizeExternalCopies(copies.map(copyOf)), ...await nameOf(database, orderId),
  };
}

/** One revision of a receipt as the mail gives it. Null if that one may not be sent. */
export async function deletionReceiptOf(database: PlaneCDatabase, orderId: string, revision: number): Promise<DeletionReceiptInput | null> {
  const isThis = and(eq(deletionReceiptRevisions.orderId, orderId), eq(deletionReceiptRevisions.revision, revision));
  const [row] = await database.db.select().from(deletionReceiptRevisions).where(isThis);
  const receipt = row && receiptOf(row);
  if (!receipt || !isSendableDeletionReceipt(receipt) || receipt.correctsRevision !== undefined) return null;
  // The name is added afterwards: this call checks everything, and the name is the one part that a mail can do without.
  return { ...toDeletionReceiptInput(receipt), ...await nameOf(database, orderId) };
}
