-- The sweeps of a deletion, the durable DELETE_ORDER, and what has to be true for DELETED and FINAL.
-- First, what the shared rules left open. Everything that `rapt_generated_id` calls is in pg_catalog, and it runs as
-- the owner, so it does not look in a schema where somebody else might create a function.
alter function rapt_generated_id() set search_path = pg_catalog, pg_temp;
--> statement-breakpoint
select rapt_close('function rapt_close(text)');
--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_anonymous_check" CHECK (actor_kind <> 'anonymous' or actor_role is null);
--> statement-breakpoint
ALTER TABLE "order_fences" ADD COLUMN "durable_delete_recorded_at" timestamp (3) with time zone,
	ADD COLUMN "first_sweep_done_at" timestamp (3) with time zone,
	ADD COLUMN "outdated_up_to_seq" integer DEFAULT 0 NOT NULL,
	ADD CONSTRAINT "order_fences_progress_check" CHECK (deletion_state <> 'ACTIVE' or (durable_delete_recorded_at is null and first_sweep_done_at is null and outdated_up_to_seq = 0));
--> statement-breakpoint
CREATE TABLE "delete_orders" (
	"order_id" text NOT NULL,
	"order_generation" integer NOT NULL,
	"ledger_seq" bigint NOT NULL,
	"head_hash" text NOT NULL,
	"recorded_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "delete_orders_order_id_order_generation_pk" PRIMARY KEY("order_id","order_generation"),
	CONSTRAINT "delete_orders_head_hash_key" UNIQUE("head_hash"),
	CONSTRAINT "delete_orders_id_check" CHECK ("order_id" ~ '^[A-Za-z0-9_-]{1,64}$'),
	CONSTRAINT "delete_orders_numbers_check" CHECK (order_generation > 0 and ledger_seq > 0),
	CONSTRAINT "delete_orders_hash_check" CHECK ("head_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "deletion_sweeps" (
	"order_id" text NOT NULL,
	"seq" integer NOT NULL,
	"kind" text NOT NULL,
	"horizon_expires_at" timestamp (3) with time zone NOT NULL,
	"began_at" timestamp (3) with time zone NOT NULL,
	"recorded_at" timestamp (3) with time zone,
	"leftovers" bigint,
	"refusal" text,
	CONSTRAINT "deletion_sweeps_order_id_seq_pk" PRIMARY KEY("order_id","seq"),
	CONSTRAINT "deletion_sweeps_kind_check" CHECK ("kind" in ('first', 'second')),
	CONSTRAINT "deletion_sweeps_result_check" CHECK (num_nonnulls(recorded_at, leftovers) in (0, 2) and leftovers >= 0),
	CONSTRAINT "deletion_sweeps_refusal_check" CHECK (refusal is null or (leftovers is not distinct from 0 and "refusal" in ('horizon_moved', 'horizon_not_passed', 'older_than_a_finding', 'clock_behind_receipt')))
);
--> statement-breakpoint
CREATE TABLE "deletion_incidents" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "deletion_incidents_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"order_id" text NOT NULL,
	"contradicts_revision" integer NOT NULL,
	"detected_at" timestamp (3) with time zone NOT NULL,
	"external_copy_ids" text[] NOT NULL,
	"leftovers" bigint NOT NULL,
	CONSTRAINT "deletion_incidents_finding_check" CHECK (leftovers >= 0 and (leftovers > 0 or cardinality(external_copy_ids) > 0))
);
--> statement-breakpoint
ALTER TABLE "deletion_sweeps" ADD CONSTRAINT "deletion_sweeps_order_id_order_fences_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."order_fences"("order_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "deletion_incidents" ADD CONSTRAINT "deletion_incidents_revision_fk" FOREIGN KEY ("order_id","contradicts_revision") REFERENCES "public"."deletion_receipt_revisions"("order_id","revision") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "deletion_receipt_revisions" ADD CONSTRAINT "deletion_receipt_revisions_finalized_check" CHECK (finalized_at >= issued_at),
	ADD CONSTRAINT "deletion_receipt_revisions_verified_check" CHECK (internal_prefix_empty_verified_at is null or horizon_satisfied);
--> statement-breakpoint
CREATE INDEX "deletion_incidents_order_idx" ON "deletion_incidents" USING btree ("order_id");
--> statement-breakpoint
-- Whether a second sweep proved that our storage is empty: begun after the horizon that still holds, recorded
-- as clean, and not outdated by anything found since it began.
create function rapt_has_clean_second_sweep(fence order_fences, proven_at timestamptz) returns boolean
language sql stable set search_path = pg_catalog, public, pg_temp as $$
  select exists (
    select 1 from deletion_sweeps
    where order_id = fence.order_id and kind = 'second' and leftovers = 0 and refusal is null
      and horizon_expires_at = fence.horizon_expires_at and began_at >= fence.horizon_expires_at
      and seq > fence.outdated_up_to_seq and recorded_at = coalesce(proven_at, recorded_at)
  )
$$;
--> statement-breakpoint
create or replace function rapt_order_fence_rules() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.deletion_state <> 'ACTIVE' or new.order_generation <> 1 then
      perform rapt_refuse('fence_starts_active', 'an order starts ACTIVE at generation 1');
    end if;
    return new;
  end if;
  if (old.deletion_state, new.deletion_state) not in (('ACTIVE', 'ACTIVE'), ('ACTIVE', 'DELETING'), ('DELETING', 'DELETING'), ('DELETING', 'DELETED'), ('DELETED', 'DELETED')) then
    perform rapt_refuse('fence_moves_forward', format('an order does not go from %s to %s', old.deletion_state, new.deletion_state));
  end if;
  if new.order_generation <> old.order_generation + (old.deletion_state <> new.deletion_state and new.deletion_state = 'DELETING')::int then
    perform rapt_refuse('fence_generation', 'the generation goes up by one when the deletion starts, and only then');
  end if;
  if new.horizon_expires_at < old.horizon_expires_at
    or (old.deletion_state = 'DELETED' and new.horizon_expires_at <> old.horizon_expires_at) then
    perform rapt_refuse('fence_horizon', 'the horizon only moves later, and not after DELETED');
  end if;
  if new.outdated_up_to_seq <> old.outdated_up_to_seq and new.outdated_up_to_seq not between old.outdated_up_to_seq
    and (select coalesce(max(seq), 0) from deletion_sweeps where order_id = new.order_id) then
    perform rapt_refuse('fence_outdated', 'an outdated sweep stays outdated, and one that has not begun cannot be');
  end if;
  if old.durable_delete_recorded_at is null and new.durable_delete_recorded_at is not null
    and not exists (select 1 from delete_orders where order_id = new.order_id and order_generation = new.order_generation) then
    perform rapt_refuse('fence_delete_order', 'the ledger has not confirmed DELETE_ORDER for this generation');
  end if;
  if old.first_sweep_done_at is null and new.first_sweep_done_at is not null
    and not exists (select 1 from deletion_sweeps where order_id = new.order_id and kind = 'first' and leftovers = 0 and refusal is null) then
    perform rapt_refuse('fence_first_sweep', 'no first sweep was recorded as clean');
  end if;
  if old.deletion_state = 'DELETING' and new.deletion_state = 'DELETED' and (
    new.durable_delete_recorded_at is null or new.first_sweep_done_at is null or new.external_copies_closed_at is null
    or exists (select 1 from media_promotions where order_id = new.order_id and released_at is null)
    or not rapt_has_clean_second_sweep(new, null)
  ) then
    perform rapt_refuse('fence_deleted', 'DELETED needs every condition of the second sweep, and its clean result');
  end if;
  return new;
end $$;
--> statement-breakpoint
create function rapt_sweep_rules() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  fence order_fences;
begin
  perform rapt_require_read_committed();
  select * into fence from order_fences where order_id = new.order_id for update;
  if new.seq <> (select coalesce(max(seq), 0) + 1 from deletion_sweeps where order_id = new.order_id)
    or new.horizon_expires_at is distinct from fence.horizon_expires_at or new.recorded_at is not null then
    perform rapt_refuse('sweep_begins', 'a sweep takes the next number and the horizon of its order, and has no result yet');
  end if;
  if new.kind = 'second' and exists (select 1 from media_promotions where order_id = new.order_id and released_at is null) then
    perform rapt_refuse('sweep_promotions', 'a second sweep begins when every promotion is released');
  end if;
  return new;
end $$;
--> statement-breakpoint
-- What was found makes every sweep that had begun by then too old to prove anything. With the rights of the owner: the
-- application may not write the number itself.
create function rapt_outdate_sweeps() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform public.rapt_require_read_committed();
  perform 1 from public.order_fences where order_id = new.order_id for update;
  update public.order_fences set outdated_up_to_seq = last_seq
    from (select max(seq) as last_seq from public.deletion_sweeps where order_id = new.order_id) as sweeps
    where order_id = new.order_id and outdated_up_to_seq < last_seq;
  return null;
end $$;
--> statement-breakpoint
create function rapt_receipt_proof() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  fence order_fences;
begin
  select * into fence from order_fences where order_id = new.order_id for update;
  -- `greatest` ignores a missing verification time. deletion_receipt_revisions_final_check refuses that.
  if new.status = 'FINAL' and (fence.external_copies_closed_at is null
    or new.finalized_at < greatest(fence.deletion_started_at, new.internal_prefix_empty_verified_at)) then
    perform rapt_refuse('receipt_final', 'FINAL needs a closed list of external copies, and is not dated before the deletion or the verification');
  end if;
  if new.status = 'FINAL' and (not rapt_has_clean_second_sweep(fence, new.internal_prefix_empty_verified_at)
    or exists (select 1 from external_copies where order_id = new.order_id and confirmed_at > new.internal_prefix_empty_verified_at)) then
    perform rapt_refuse('receipt_proof', 'FINAL needs a clean second sweep, recorded at its verification time and after every confirmation');
  end if;
  if new.corrects_revision is not null
    and not exists (select 1 from deletion_incidents where order_id = new.order_id and contradicts_revision = new.corrects_revision) then
    perform rapt_refuse('receipt_incident', 'a FINAL revision is corrected only after the incident that contradicts it is recorded');
  end if;
  return new;
end $$;
--> statement-breakpoint
-- A promotion is registered when its row is written, on an ACTIVE order, or never. `rapt_write_once` alone would let
-- an update register one under an id that was only released.
create trigger media_promotions_registered before update on media_promotions
  for each row when (old.final_key is null and num_nonnulls(new.final_key, new.order_generation, new.registered_at) > 0)
  execute function rapt_append_only();
--> statement-breakpoint
create trigger deletion_sweeps_rules before insert on deletion_sweeps
  for each row execute function rapt_sweep_rules();
--> statement-breakpoint
-- The result is written once as a whole. `rapt_write_once` alone would let a refusal be added to it later.
create trigger deletion_sweeps_result_once before update on deletion_sweeps
  for each row when (old.recorded_at is not null) execute function rapt_append_only();
--> statement-breakpoint
create trigger deletion_sweeps_write_once before update on deletion_sweeps
  for each row execute function rapt_write_once();
--> statement-breakpoint
create trigger deletion_sweeps_outdate after update on deletion_sweeps
  for each row when (new.leftovers > 0) execute function rapt_outdate_sweeps();
--> statement-breakpoint
create trigger deletion_incidents_outdate after insert on deletion_incidents
  for each row execute function rapt_outdate_sweeps();
--> statement-breakpoint
-- Triggers fire in the order of their names, so this one comes after deletion_receipt_revisions_rules.
create trigger deletion_receipt_revisions_sweeps before insert on deletion_receipt_revisions
  for each row when (new.status = 'FINAL' or new.corrects_revision is not null) execute function rapt_receipt_proof();
--> statement-breakpoint
create or replace trigger order_fences_write_once before update on order_fences
  for each row execute function rapt_write_once('deletion_state', 'order_generation', 'horizon_expires_at', 'outdated_up_to_seq');
--> statement-breakpoint
select rapt_own_table('public.delete_orders', 'append_only'),
  rapt_own_table('public.deletion_sweeps', 'keep_rows'),
  rapt_own_table('public.deletion_incidents', 'append_only'),
  rapt_close('function rapt_outdate_sweeps()');
--> statement-breakpoint
revoke update on deletion_sweeps from rapt_app;
--> statement-breakpoint
grant update (recorded_at, leftovers, refusal) on deletion_sweeps to rapt_app;
--> statement-breakpoint
grant update (durable_delete_recorded_at, first_sweep_done_at) on order_fences to rapt_app;
