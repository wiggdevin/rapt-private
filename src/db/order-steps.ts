import { sql, type SQL } from "drizzle-orm";
import type { PlaneCDatabase } from "./client.js";

/** What decides whether a paid order `o` goes on to its next step. Used by the stores that take it there. */
export const hasCards: SQL = sql`exists (select 1 from card_entitlements c where c.order_id = o.id)`;
/** Some line of the order `o` has more or fewer cards than copies. */
export const linesShort: SQL = sql`exists (select 1 from order_items i where i.order_id = o.id
  and i.quantity <> (select count(*) from card_entitlements c where c.order_item_id = i.id))`;

/** Null if the order `o` can go on. The same for making its cards and for switching them on. */
export const obstacle: SQL = sql`case
  when o.customer_id is null then 'no_customer'
  when exists (select 1 from customers b where b.id = o.customer_id and b.erased_at is not null) then 'customer_erased'
  when not exists (select 1 from order_recipients r where r.order_id = o.id) then 'no_address'
  when exists (select 1 from order_items i join print_inventory p on p.sku = i.sku
    where i.order_id = o.id and p.stock_mode <> 'pod_unlimited') then 'from_stock'
  when exists (select 1 from order_items i where i.order_id = o.id and not exists (
    select 1 from edition_pointers e where e.edition_id = i.edition_id and e.status = 'active')) then 'edition_unavailable'
  when exists (select 1 from card_entitlements c where c.order_id = o.id
    and (c.status = 'withdrawn' or (c.status <> 'active' and c.restricted_at is not null))) then 'card_withdrawn'
  when ${hasCards} and ${linesShort} then 'cards_incomplete'
end`;
/** A payment of `o` went back in full, or a dispute about it was lost. */
export const paidBack: SQL = sql`exists (
  select 1 from payments p where p.order_id = o.id and (
    exists (select 1 from disputes d where d.status = 'lost'
      and (d.stripe_payment_intent_id = p.stripe_payment_intent_id or d.stripe_charge_id = p.stripe_charge_id))
    or exists (select 1 from refund_totals t where (t.fully_refunded or t.refunded_cents >= p.amount_cents)
      and (t.stripe_payment_intent_id = p.stripe_payment_intent_id or t.stripe_charge_id = p.stripe_charge_id))
    or (select sum(r.amount_cents) from refunds r where r.status = 'succeeded'
      and (r.stripe_payment_intent_id = p.stripe_payment_intent_id or r.stripe_charge_id = p.stripe_charge_id)) >= p.amount_cents))`;
/**
 * The payment stands. A full refund or a lost dispute can be reported before the restriction that follows from it, so the
 * reports count too, as in `rapt_media_check`. That one locks, and has the last word when the cards go on.
 */
export const paymentStands: SQL = sql`rapt_orders_may_play_or_print(o.id) and not ${paidBack}`;
/** Every card of `o` is on. */
export const allOn: SQL = sql`${hasCards} and not exists (select 1 from card_entitlements c where c.order_id = o.id and c.status <> 'active')`;
/** Nothing holds back the print of `o`. Not whether its artwork is approved. */
export const mayPrint: SQL = sql`o.status = 'generating' and ${allOn} and (${obstacle}) is null and ${paymentStands}`;
export const personalized: SQL = sql`exists (select 1 from order_items i where i.order_id = o.id and i.personalized)`;
/**
 * The cards of `o` that were never in a print job, with the last artwork of each and what the quality check said about it.
 * A card whose job was cancelled does not come back: what happens to it is for a person to decide. Only `cards_returned`
 * brings it back, from a job that never left.
 */
export const unqueued: SQL = sql`(select c.copy_id, c.key_id, c.secret_hmac_hex, c.edition_id, c.order_generation,
    i.id as order_item_id, i.line_number, i.sku, a.revision, a.content_sha256, a.placement, a.created_at,
    array(select p.recipe from print_artworks p where p.copy_id = c.copy_id) as recipes,
    case
      when a.copy_id is null then 'none'
      when d.decision_id is null or (d.outcome = 'exception' and e.decision_id is null) then 'unchecked'
      when d.outcome = 'auto_approve' or e.resolution = 'approve' then 'approved'
      when d.outcome = 'reject' or e.status = 'resolved' then 'refused'
      else 'in_review'
    end as state
  from card_entitlements c join order_items i on i.id = c.order_item_id
  left join lateral (select * from print_artworks p where p.copy_id = c.copy_id order by p.revision desc limit 1) a on true
  left join qa_decisions d on d.order_id = a.order_id and d.order_generation = a.order_generation and d.asset_sha256 = a.content_sha256
  left join qa_exceptions e on e.decision_id = d.decision_id
  where c.order_id = o.id and not exists (select 1 from print_job_items p join print_jobs j on j.id = p.print_job_id
    where p.copy_id = c.copy_id and j.last_error_code is distinct from 'cards_returned'))`;

const jobsOf = (condition: SQL): SQL => sql`exists (select 1 from print_jobs j where j.order_id = o.id and ${condition})`;
/** Longer than the worker needs while nothing is wrong, and than it waits before it takes a job back. */
const OVERDUE = sql`now() - interval '2 hours'`;
/** The printer promises to send within two days. */
const LATE = sql`now() - interval '7 days'`;
/** A card has a job that ended as `status` without being printed, and no other one that may still print it. */
const endedAs = (status: "failed" | "cancelled"): SQL => jobsOf(sql`j.status = ${status} and j.last_error_code is distinct from 'cards_returned'
  and exists (select 1 from print_job_items i where i.print_job_id = j.id and not exists (
    select 1 from print_job_items other join print_jobs k on k.id = other.print_job_id
    where other.copy_id = i.copy_id and k.status not in ('failed', 'cancelled')))`);
/** Why a person has to look at the print jobs of `o`. Null if they go on by themselves. */
export const printProblem: SQL = sql`case
  when ${endedAs("failed")} then 'print_failed'
  when ${endedAs("cancelled")} then 'print_cancelled'
  when ${jobsOf(sql`j.status in ('accepted', 'in_production') and j.attention is not null`)} then 'print_attention'
  when ${jobsOf(sql`j.status in ('accepted', 'in_production') and j.submitted_at < ${LATE}`)} then 'not_shipped'
  when ${jobsOf(sql`j.status = 'submitting' and j.handed_over_at < ${OVERDUE}`)} then 'print_unresolved'
  when ${jobsOf(sql`j.status in ('queued', 'submitting') and j.handed_over_at is null and j.created_at < ${OVERDUE}`)} then 'not_sent'
end`;

export interface WhichOrders {
  without?: readonly string[];
  only?: string;
  limit?: number;
}

/** Paid orders that `due` names and nothing holds back, oldest first. */
export async function nextOrders({ db }: PlaneCDatabase, due: SQL, { without = [], only, limit = 20 }: WhichOrders): Promise<string[]> {
  const wanted = only === undefined ? sql`o.id <> all(${sql.param([...without])}::text[])` : sql`o.id = ${only}`;
  const { rows } = await db.execute<{ id: string }>(sql`select o.id from orders o
    where ${due} and ${wanted} and (${obstacle}) is null and ${paymentStands}
    order by o.paid_at, o.id limit ${limit}`);
  return rows.map(({ id }) => id);
}
