import { sql, type SQL } from "drizzle-orm";
import type { PlaneCDatabase } from "./client.js";
import { findingsOf } from "./deletion-work.js";

export interface DeletionWatch {
  /** Deletions that should have gone further. `since` is when that step was due. */
  standingStill: { orderId: string; step: "begin" | "end" | "receipt"; since: string }[];
  /** Media turned up after the deletion. Without a review, no job goes on with the receipt. */
  findings: { orderId: string; reviewed: boolean }[];
  /** Nobody confirmed these copies for two weeks. */
  copiesOpen: { orderId: string; copies: number }[];
  /** Of the last seven days. The buyer heard nothing. */
  mailFailed: { mailId: string; orderId: string; template: string }[];
  /** Orders of an erased buyer whose media is still there. */
  erasedWithMedia: string[];
  /** The same for a refund. */
  refundedWithMedia: string[];
}

/** An order has or had files, as far as the database knows. */
const withMedia = (orderId: SQL) => sql`(exists (select 1 from staging_grants m where m.order_id = ${orderId})
  or exists (select 1 from staging_upload_grants m where m.order_id = ${orderId}) or exists (select 1 from media_promotions m where m.order_id = ${orderId} and m.final_key is not null)
  or exists (select 1 from registered_media_copies m where m.order_id = ${orderId} and m.deleted_at is null)
  or exists (select 1 from print_artworks m where m.order_id = ${orderId}))`;

export class PostgresDeletionWatch {
  constructor(private readonly database: PlaneCDatabase) {}

  /** One statement, so all of it is of one moment. */
  async look(): Promise<DeletionWatch> {
    const list = (rows: SQL, order: SQL) => sql`(select coalesce(jsonb_agg(x.v order by ${order}), '[]') from (${rows}) x)`;
    const { rows: [row] } = await this.database.db.execute<DeletionWatch & Record<string, unknown>>(sql`with clock as materialized (select rapt_deletion_clock() as now), fences as (
        select f.*, clock.now from order_fences f cross join clock where f.deletion_state <> 'ACTIVE'
      ), receipts as (
        select r.* from fences f join lateral (select * from deletion_receipt_revisions n where n.order_id = f.order_id
          order by n.revision desc limit 1) r on r.status = 'PROVISIONAL' where f.deletion_state = 'DELETED'
      ) select
      ${list(sql`select jsonb_build_object('orderId', order_id, 'step', step, 'since', to_char(since at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')) as v, since, order_id as id from (
        select order_id, now, case when durable_delete_recorded_at is null or first_sweep_done_at is null or external_copies_closed_at is null
            then 'begin' else 'end' end as step,
          case when durable_delete_recorded_at is null or first_sweep_done_at is null or external_copies_closed_at is null
            then deletion_started_at else horizon_expires_at end as since
        from fences where deletion_state = 'DELETING'
        union all
        select f.order_id, f.now, 'receipt', greatest(r.internal_prefix_empty_verified_at, (select max(c.confirmed_at) from external_copies c where c.order_id = f.order_id))
        from fences f join receipts r on r.order_id = f.order_id and r.internal_prefix_empty_verified_at is not null
        where not exists (select 1 from external_copies c where c.order_id = f.order_id and c.confirmed_at is null)) s where since < now - interval '1 hour'`, sql`x.since, x.id`)} as "standingStill",
      ${list(sql`select jsonb_build_object('orderId', f.order_id, 'reviewed', exists (select 1 from deletion_reviews v
          where v.order_id = f.order_id and v.finding = ${findingsOf(sql`f.order_id`)})) as v, f.order_id as id
        from receipts f where f.internal_prefix_empty_verified_at is null`, sql`x.id`)} as "findings",
      ${list(sql`select jsonb_build_object('orderId', f.order_id, 'copies', count(*)) as v, f.order_id as id
        from fences f join external_copies c on c.order_id = f.order_id and c.confirmed_at is null
        where f.deletion_started_at < f.now - interval '14 days' group by f.order_id`, sql`x.id`)} as "copiesOpen",
      ${list(sql`select jsonb_build_object('mailId', id, 'orderId', order_id, 'template', template_name) as v, id
        from email_outbox where status = 'failed' and template_name in ('deletion_request_received', 'deletion_receipt')
          and updated_at > now() - interval '7 days'`, sql`x.id`)} as "mailFailed",
      ${list(sql`select to_jsonb(o.id) as v, o.id from orders o join customers c on c.id = o.customer_id and c.erased_at is not null
        join order_fences f on f.order_id = o.id and f.deletion_state = 'ACTIVE' where ${withMedia(sql`o.id`)}`, sql`x.id`)} as "erasedWithMedia",
      ${list(sql`select to_jsonb(o.id) as v, o.id from orders o left join customers c on c.id = o.customer_id
        join order_fences f on f.order_id = o.id and f.deletion_state = 'ACTIVE'
        where o.status = 'refunded' and c.erased_at is null and ${withMedia(sql`o.id`)}`, sql`x.id`)} as "refundedWithMedia"`);
    return row!;
  }
}
