import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { PrintProgress } from "../print/vendor.js";
import type { PlaneCDatabase, PlaneCTransaction } from "./client.js";
import { safeDbError } from "./errors.js";
import { newId } from "./ids.js";
import { PostgresMailOutbox } from "./mail-store.js";
import { hasCards } from "./order-steps.js";

const VENDOR = "prodigi";
/** Longer than one question to the printer. Until then, no other run asks about the job. */
const ASK_AGAIN_AFTER = sql`interval '10 minutes'`;
/** The first look. The ones after it are 4 and then 12 hours apart, and a day once something must be wrong. */
const FIRST_LOOK_AFTER = sql`interval '1 hour'`;

/** Reasons why the buyer does not get the mail. Any other refusal is a fault, and must not pass for one of these. */
const buyerRefusals = new Set([
  "order_not_active", "media_order_ineligible", "media_edition_restricted", "media_card_ineligible", "email_outbox_card_required",
  "email_outbox_suppressed", "email_erased", "customer_erased",
]);

type Buyer = { customerId: string; recipientEmail: string };

/** What became of an answer of the printer. */
export interface Recorded {
  status: "accepted" | "in_production" | "shipped" | "cancelled";
  /** Parcels that the buyer was told about now. */
  told: number;
  /** New parcels without a mail, for example because the order ended. */
  notTold: number;
}

/** The same parcel has the same id at every look, or the buyer would hear of it again. */
const parcelId = (jobId: string, { id }: PrintProgress["parcels"][number]): string =>
  `parcel_${createHash("sha256").update(JSON.stringify([jobId, id])).digest("hex").slice(0, 40)}`;

/** Follows the orders that the printer took until they left. */
export class PostgresPrintFollowStore {
  private readonly mail: PostgresMailOutbox;

  constructor(private readonly database: PlaneCDatabase, emailHmacKey: Buffer) {
    this.mail = new PostgresMailOutbox(database, emailHmacKey);
  }

  /** Takes the next job to ask about. If nothing comes of it, it is due again a little later. */
  takeNext(without: readonly string[]): Promise<{ id: string; vendorOrderId: string } | null> {
    return this.database.withTransaction(async (tx) => {
      const { rows } = await tx.execute<{ id: string; vendorOrderId: string }>(sql`
        update print_jobs set follow_after = clock_timestamp() + ${ASK_AGAIN_AFTER} where id = (
          select j.id from print_jobs j where j.vendor = ${VENDOR} and j.status in ('accepted', 'in_production')
            and coalesce(j.follow_after, j.submitted_at + ${FIRST_LOOK_AFTER}) <= now() and j.id <> all(${sql.param([...without])}::text[])
          order by coalesce(j.follow_after, j.submitted_at + ${FIRST_LOOK_AFTER}), j.id limit 1 for no key update skip locked)
        returning id, vendor_order_id as "vendorOrderId"`);
      return rows[0] ?? null;
    });
  }

  /** Keeps what the printer says, and queues one mail for each new parcel. Null if the job has ended meanwhile. */
  record(id: string, { stage, attention, parcels }: PrintProgress): Promise<Recorded | null> {
    return this.database.withTransaction(async (tx) => {
      // The order and its fence before the job, as everywhere. No deletion can begin before the parcels are stored.
      const { rows: [order] } = await tx.execute<{ orderId: string; active: boolean }>(sql`
        select o.id as "orderId", f.deletion_state = 'ACTIVE' as active from orders o join order_fences f on f.order_id = o.id
        where o.id = (select order_id from print_jobs where id = ${id}) for no key update of o for share of f`);
      if (!order) return null;
      // Only forward: an older answer can come after a newer one. What is over needs no attention.
      const { rows: [job] } = await tx.execute<{ status: Recorded["status"]; generation: number }>(sql`
        update print_jobs j set
          status = case when ${stage} = 'accepted' then j.status else ${stage} end,
          withdrawal = case when ${stage} = 'cancelled' then coalesce(j.withdrawal, 'cancelled') else j.withdrawal end,
          shipped_at = case when ${stage} = 'shipped' then clock_timestamp() else j.shipped_at end,
          attention = case when ${stage} in ('shipped', 'cancelled') then null else ${attention} end,
          follow_after = clock_timestamp() + case
            when j.submitted_at > clock_timestamp() - interval '4 hours' then interval '4 hours'
            when j.submitted_at > clock_timestamp() - interval '21 days' then interval '12 hours'
            else interval '24 hours' end
        where j.id = ${id} and j.status in ('accepted', 'in_production')
        returning j.status, j.order_generation as generation`);
      if (!job) return null;
      let told = 0;
      let notTold = 0;
      // An erasure locks the buyer before the address, so this does too.
      const { rows: [buyer] } = await tx.execute<Buyer>(sql`select c.id as "customerId", c.email as "recipientEmail" from customers c
        where c.id = (select customer_id from orders where id = ${order.orderId}) and c.erased_at is null for share`);
      // Once the address is gone, or is about to go, nothing that leads to it is stored any more.
      for (const parcel of buyer && order.active ? parcels : []) {
        const parcelKey = parcelId(id, parcel);
        const { rows: [stored] } = await tx.execute<{ created: boolean }>(sql`
          insert into print_parcels (id, print_job_id, order_id, carrier, tracking_number, tracking_url)
          select ${parcelKey}, ${id}, r.order_id, ${parcel.carrier}, ${parcel.trackingNumber}, ${parcel.trackingUrl}
            from order_recipients r where r.order_id = ${order.orderId}
          on conflict (id) do update set carrier = coalesce(excluded.carrier, print_parcels.carrier),
            tracking_number = coalesce(excluded.tracking_number, print_parcels.tracking_number),
            tracking_url = coalesce(excluded.tracking_url, print_parcels.tracking_url)
          returning xmax = 0 as created`);
        if (!stored?.created) continue;
        if (await this.tell(tx, buyer!, parcelKey, order.orderId, job.generation)) told++;
        else notTold++;
      }
      return { status: job.status, told, notTold };
    });
  }

  /** Queues the mail. A refusal, for example during a dispute, must not take the stored facts with it. */
  private async tell(tx: PlaneCTransaction, buyer: Buyer, parcelKey: string, orderId: string, orderGeneration: number): Promise<boolean> {
    await tx.execute(sql`savepoint tell_buyer`);
    try {
      const result = await this.mail.enqueue({
        ...buyer, id: newId("mail"), templateName: "card_shipped", idempotencyKey: `card_shipped/${parcelKey}`,
        orderId, orderGeneration, templateRefs: { order_id: orderId },
      }, tx);
      // The check that the database makes at the commit, now, while a refusal still takes only the mail.
      await tx.execute(sql`set constraints public.email_outbox_commit immediate; set constraints public.email_outbox_commit deferred`);
      await tx.execute(sql`release savepoint tell_buyer`);
      return result === "created" || result === "exists";
    } catch (error) {
      const { sqlState, constraint } = safeDbError(error);
      if (sqlState !== "23514" || !constraint || !buyerRefusals.has(constraint)) throw error;
      await tx.execute(sql`rollback to savepoint tell_buyer; release savepoint tell_buyer`);
      return false;
    }
  }

  /** Orders with every card on its way go on to `shipped`. Returns how many. */
  async finishPrinting(): Promise<number> {
    return this.database.withTransaction(async (tx) => {
      const { rowCount } = await tx.execute(sql`update orders set status = 'shipped' where id in (
        select o.id from orders o where o.status = 'printing'
          and ${hasCards} and not exists (select 1 from card_entitlements c where c.order_id = o.id
          and not exists (select 1 from print_job_items i join print_jobs j on j.id = i.print_job_id
            where i.copy_id = c.copy_id and j.status in ('shipped', 'delivered')))
        order by o.id limit 100 for no key update of o skip locked)`);
      return rowCount ?? 0;
    });
  }
}
