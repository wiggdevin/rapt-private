import { sql, type SQL } from "drizzle-orm";
import type { PrintOrder, PrintRecipient, VendorOrder } from "../print/vendor.js";
import type { PlaneCDatabase } from "./client.js";
import { paidBack } from "./order-steps.js";
import { isPrintRefusal } from "./print-store.js";

/** The printer that the lanes work with. Jobs of the others are for people, who claim them by hand. */
const VENDOR = "prodigi";
/** Longer than a lookup, signing the links and a submission take together. */
const LEASE = sql`interval '5 minutes'`;
/**
 * The links of the first handover are good for 48 hours, and the coordinator refuses any with less than 24 left. A later
 * try must send the same links, or the printer would see another order under the same key.
 */
const SEND_AGAIN_FOR = sql`interval '23 hours'`;
/** After this long the printer no longer makes an order from a request whose answer got lost. */
const SURELY_KNOWN_AFTER = sql`interval '24 hours'`;
const ASK_AGAIN_AFTER = sql`interval '10 minutes'`;
/** Longer than two versions of the worker run side by side. */
const SETTLED_AFTER = sql`interval '1 hour'`;

/** Nobody holds the job `j`, and it was not accepted. */
const open: SQL = sql`(j.status = 'queued' or (j.status = 'submitting' and j.lease_expires_at <= clock_timestamp()))`;
const ACTIVE_FENCE = sql`exists (select 1 from order_fences f where f.order_id = j.order_id and f.deletion_state = 'ACTIVE' and f.order_generation = j.order_generation)`;
const cardsWith = (condition: SQL): SQL => sql`exists (select 1 from print_job_items i join card_entitlements c on c.copy_id = i.copy_id
  join edition_pointers e on e.edition_id = c.edition_id where i.print_job_id = j.id and ${condition})`;

/**
 * The order of `j` will never print again. Stopping at the printer cannot be undone, so a cause that can go away, such as
 * an open dispute or an edition that an owner can bring back, is not among them: such a job only waits.
 */
const ended: SQL = sql`(o.status in ('canceled', 'refunded') or not ${ACTIVE_FENCE} or ${paidBack} or ${cardsWith(sql`c.status = 'withdrawn'`)})`;
/** As `rapt_print_check_claim`, which has the last word. Jobs that it would refuse are not even picked. */
const mayPrint: SQL = sql`(rapt_orders_may_play_or_print(o.id) and ${ACTIVE_FENCE} and not ${paidBack}
  and exists (select 1 from order_recipients r where r.order_id = o.id)
  and not ${cardsWith(sql`(c.status <> 'active' or e.status <> 'active')`)})`;

const notIn = (ids: readonly string[]) => sql`j.id <> all(${sql.param([...ids])}::text[])`;

export interface DueJob {
  id: string;
  orderId: string;
  orderGeneration: number;
  attempts: number;
  /** It was sent before, and nobody knows what came of it. */
  handedOver: boolean;
  settled: boolean;
  files: string[];
}

export interface PrintClaim {
  id: string;
  attempts: number;
  leaseOwner: string;
  /** What the links are signed with: the first handover, or now if there was none. */
  signedAtMs: number;
  /** False once it is too late to send the order again. */
  maySend: boolean;
}

export interface JobToStop {
  id: string;
  orderId: string;
  /** Nobody sent it, or it can be sent no more. It is stopped here first, and at the printer after that. */
  open: boolean;
}

/** The jobs of the printer that the worker sends orders to. */
export class PostgresPrinterStore {
  constructor(private readonly database: PlaneCDatabase) {}

  /** The next job to send or to ask about, without taking it. */
  async nextDue(without: readonly string[]): Promise<DueJob | null> {
    const { rows } = await this.database.db.execute<Record<string, unknown>>(sql`
      select j.id, j.order_id as "orderId", j.order_generation as "orderGeneration", j.attempts,
        j.handed_over_at is not null as "handedOver", j.created_at < now() - ${SETTLED_AFTER} as settled,
        array(select i.artwork_sha256 from print_job_items i where i.print_job_id = j.id order by i.copy_id) as files
      from print_jobs j join orders o on o.id = j.order_id
      where j.vendor = ${VENDOR} and ${open} and j.next_attempt_at <= now() and ${notIn(without)} and ${mayPrint}
      order by j.next_attempt_at, j.id limit 1`);
    return (rows[0] as DueJob | undefined) ?? null;
  }

  /**
   * Takes exactly this job, or null if it changed since. The next try is set here already, because a job that is being
   * sent can be updated only while its lease and its order are good.
   */
  claim({ id, attempts }: Pick<DueJob, "id" | "attempts">, leaseOwner: string): Promise<PrintClaim | null> {
    return orNull(this.database.withTransaction(async (tx) => {
      const { rows } = await tx.execute<{ attempts: number; signedAtMs: string; maySend: boolean }>(sql`
        update print_jobs j set status = 'submitting', lease_owner = ${leaseOwner}, lease_expires_at = clock_timestamp() + ${LEASE},
          attempts = j.attempts + 1,
          next_attempt_at = clock_timestamp() + least(interval '5 minutes' * power(2, least(j.attempts, 10)), interval '6 hours')
        where j.id = ${id} and j.vendor = ${VENDOR} and ${open} and j.attempts = ${attempts}
        returning j.attempts, floor(extract(epoch from coalesce(j.handed_over_at, clock_timestamp())) * 1000)::text as "signedAtMs",
          coalesce(j.handed_over_at > clock_timestamp() - ${SEND_AGAIN_FOR}, true) as "maySend"`);
      const [row] = rows;
      return row ? { id, leaseOwner, attempts: row.attempts, signedAtMs: Number(row.signedAtMs), maySend: row.maySend } : null;
    }));
  }

  /** What the printer gets, apart from the links. Null if the address is gone. */
  async orderOf(id: string): Promise<(Omit<PrintOrder, "items"> & { orderId: string; items: Omit<PrintOrder["items"][number], "artworkUrl">[] }) | null> {
    const { rows } = await this.database.db.execute<Record<string, unknown>>(sql`
      select j.id as reference, j.idempotency_key as "idempotencyKey", j.order_id as "orderId", j.order_generation as generation,
        j.fulfillment_mode as "fulfillmentMode",
        jsonb_build_object('name', r.recipient_name, 'line1', r.address_line1, 'line2', r.address_line2, 'city', r.city, 'state', r.state,
          'postalCode', r.postal_code, 'countryCode', r.country_code, 'email', r.recipient_email, 'phone', r.recipient_phone) as recipient,
        (select jsonb_agg(jsonb_build_object('copyId', i.copy_id, 'sku', l.sku, 'artworkSha256', i.artwork_sha256) order by l.line_number, i.copy_id)
          from print_job_items i join order_items l on l.id = i.order_item_id where i.print_job_id = j.id) as items
      from print_jobs j join order_recipients r on r.order_id = j.order_id where j.id = ${id}`);
    const [row] = rows as { recipient: PrintRecipient }[];
    return (row as Awaited<ReturnType<PostgresPrinterStore["orderOf"]>> | undefined) ?? null;
  }

  /**
   * Call it right before the order is sent, and send only if it says true. In one step it asks the database again whether the
   * order may print, and keeps when it was sent and what. The copy at the printer is on the list for a deletion from then on. A later try must be the same and soon enough.
   */
  handOver({ id, attempts, leaseOwner, signedAtMs }: PrintClaim, digest: string): Promise<boolean> {
    return orNull(this.database.withTransaction(async (tx) => {
      const { rows } = await tx.execute<{ orderId: string }>(sql`
        update print_jobs j set status = 'submitting', lease_expires_at = greatest(j.lease_expires_at, clock_timestamp() + ${LEASE}),
          handed_over_at = coalesce(j.handed_over_at, to_timestamp(${signedAtMs}::double precision / 1000)), handover_sha256 = ${digest}
        where j.id = ${id} and j.status = 'submitting' and j.attempts = ${attempts} and j.lease_owner = ${leaseOwner}
          and j.lease_expires_at > clock_timestamp()
          and (j.handed_over_at is null or (j.handover_sha256 = ${digest} and j.handed_over_at > clock_timestamp() - ${SEND_AGAIN_FOR}))
        returning j.order_id as "orderId"`);
      if (!rows[0]) return false;
      await tx.execute(sql`insert into external_copies (copy_id, order_id, kind, registered_at)
        values (${id}, ${rows[0].orderId}, 'print_vendor', clock_timestamp()) on conflict (copy_id) do nothing`);
      // A row of another order, or one that somebody confirmed as gone, would leave this copy out of a deletion. The lock
      // makes a confirmation under way finish first.
      const { rowCount } = await tx.execute(sql`select 1 from external_copies
        where copy_id = ${id} and order_id = ${rows[0].orderId} and kind = 'print_vendor' and confirmed_at is null for share`);
      if (!rowCount) throw new Error("The copy at the printer cannot be put on the list for a deletion");
      return true;
    })).then((done) => done ?? false);
  }

  /**
   * The printer has the order. That is a fact, so it counts whoever holds the job by now. If the job ended meanwhile, only
   * the number is kept, for stopping it at the printer.
   */
  async accept(id: string, { vendorOrderId, canceled }: VendorOrder): Promise<void> {
    const stopped = sql`case when ${canceled} then 'cancelled' end`;
    await this.database.withTransaction((tx) => tx.execute(sql`
      update print_jobs j set vendor_order_id = ${vendorOrderId}, withdrawal = coalesce(j.withdrawal, ${stopped}),
        status = case when j.status <> 'submitting' then j.status else coalesce(${stopped}, 'accepted') end,
        submitted_at = coalesce(j.submitted_at, clock_timestamp()),
        last_error_code = case when j.status = 'submitting' then null else j.last_error_code end
      where j.id = ${id} and j.handed_over_at is not null and j.vendor_order_id is null and j.status in ('submitting', 'cancelled', 'failed')`));
  }

  /** The printer will never take it. Only after the first handover, because an earlier one may have been taken. */
  reject({ id, attempts, leaseOwner }: PrintClaim): Promise<boolean> {
    return this.changed(sql`update print_jobs j set status = 'failed', last_error_code = 'printer_rejected'
      where j.id = ${id} and j.status = 'submitting' and j.attempts = ${attempts} and j.lease_owner = ${leaseOwner}
        and j.lease_expires_at > clock_timestamp()`);
  }

  /** Ends a job that never left, so that its cards are drawn and queued again. */
  returnCards(id: string): Promise<boolean> {
    return this.changed(sql`update print_jobs j set status = 'cancelled', last_error_code = 'cards_returned'
      where j.id = ${id} and ${open} and j.handed_over_at is null`);
  }

  /** Orders with every card at a printer go on to `printing`. Returns how many. */
  async startPrinting(): Promise<number> {
    // A deletion that begins at this very moment refuses the whole update. The next run leaves that order out.
    return await orNull(this.database.withTransaction(async (tx) => {
      const { rowCount } = await tx.execute(sql`update orders set status = 'printing' where id in (
        select o.id from orders o where o.status = 'generating'
          and exists (select 1 from order_fences f where f.order_id = o.id and f.deletion_state = 'ACTIVE')
          and exists (select 1 from card_entitlements c where c.order_id = o.id)
          and not exists (select 1 from card_entitlements c where c.order_id = o.id and not exists (
            select 1 from print_job_items i join print_jobs j on j.id = i.print_job_id
            where i.copy_id = c.copy_id and j.status in ('accepted', 'in_production', 'shipped', 'delivered')))
        order by o.id limit 100 for no key update of o skip locked)`);
      return rowCount ?? 0;
    })) ?? 0;
  }

  /** The next job that must not be printed any more, here or at the printer. */
  async nextToStop(without: readonly string[]): Promise<JobToStop | null> {
    const { rows } = await this.database.db.execute<Record<string, unknown>>(sql`
      select j.id, j.order_id as "orderId", ${open} as open
      from print_jobs j join orders o on o.id = j.order_id
      where j.vendor = ${VENDOR} and ${notIn(without)} and (
        (${open} and ${ended})
        or (j.handed_over_at is not null and j.withdrawal is null and coalesce(j.withdraw_after <= now(), true)
          and (j.status = 'cancelled' or (j.status in ('accepted', 'in_production') and ${ended}))))
      order by j.id limit 1`);
    return (rows[0] as JobToStop | undefined) ?? null;
  }

  /** Here only. A worker that took the job meanwhile keeps it, and the next run comes back to it. */
  stopHere(id: string): Promise<boolean> {
    return this.changed(sql`update print_jobs j set status = 'cancelled' where j.id = ${id} and ${open}`);
  }

  /** Keeps the other workers, and the next runs, from asking the printer as well. Null if one of them was first. */
  async beginWithdrawal(id: string): Promise<{ vendorOrderId: string | null; surelyKnown: boolean } | null> {
    return this.database.withTransaction(async (tx) => {
      const { rows } = await tx.execute<{ vendorOrderId: string | null; surelyKnown: boolean }>(sql`
        update print_jobs j set withdraw_after = clock_timestamp() + ${ASK_AGAIN_AFTER}
        where j.id = ${id} and j.handed_over_at is not null and j.withdrawal is null and coalesce(j.withdraw_after <= clock_timestamp(), true)
          and j.status in ('cancelled', 'accepted', 'in_production')
        returning j.vendor_order_id as "vendorOrderId", j.handed_over_at < clock_timestamp() - ${SURELY_KNOWN_AFTER} as "surelyKnown"`);
      return rows[0] ?? null;
    });
  }

  /** `refused` leaves the job as it is, because it is being printed. */
  endWithdrawal(id: string, answer: "cancelled" | "refused" | "not_found"): Promise<boolean> {
    return this.changed(sql`update print_jobs j set withdrawal = ${answer},
        status = case when ${answer} = 'refused' then j.status else 'cancelled' end
      where j.id = ${id} and j.withdrawal is null and j.status in ('cancelled', 'accepted', 'in_production')
        and (${answer} <> 'not_found' or j.vendor_order_id is null)`);
  }

  private changed(statement: SQL): Promise<boolean> {
    return this.database.withTransaction(async (tx) => ((await tx.execute(statement)).rowCount ?? 0) > 0);
  }
}

/** The order changed since it was picked and may not print now. The next look decides what happens to it. */
async function orNull<T>(work: Promise<T>): Promise<T | null> {
  try {
    return await work;
  } catch (error) {
    if (isPrintRefusal(error)) return null;
    throw error;
  }
}
