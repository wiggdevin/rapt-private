-- The sweeps of a deletion, the durable DELETE_ORDER, and what has to be true for DELETED and FINAL.
-- First, what the shared rules left open. Everything that `rapt_generated_id` calls is in pg_catalog, and it runs as
-- the owner, so it does not look in a schema where somebody else might create a function.
alter function rapt_generated_id() set search_path = pg_catalog, pg_temp;
--> statement-breakpoint
select rapt_close('function rapt_close(text)');
--> statement-breakpoint
ALTER TABLE "order_fences" ADD COLUMN "durable_delete_recorded_at" timestamp (3) with time zone,
	ADD COLUMN "first_sweep_done_at" timestamp (3) with time zone,
	ADD COLUMN "outdated_up_to_seq" integer DEFAULT 0 NOT NULL,
	ADD COLUMN "deleted_in_transaction" text,
	ADD CONSTRAINT "order_fences_times_check" CHECK (least(deletion_started_at, horizon_expires_at, external_copies_closed_at, durable_delete_recorded_at, first_sweep_done_at) >= '1970-01-01 00:00:00+00' and greatest(deletion_started_at, horizon_expires_at, external_copies_closed_at, durable_delete_recorded_at, first_sweep_done_at) < '10000-01-01 00:00:00+00'),
	ADD CONSTRAINT "order_fences_progress_check" CHECK (deletion_state <> 'ACTIVE' or (durable_delete_recorded_at is null and first_sweep_done_at is null and outdated_up_to_seq = 0 and deleted_in_transaction is null));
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
	CONSTRAINT "delete_orders_hash_check" CHECK ("head_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "delete_orders_times_check" CHECK (recorded_at >= '1970-01-01 00:00:00+00' and recorded_at < '10000-01-01 00:00:00+00')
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
	"confirmed_copies" integer,
	CONSTRAINT "deletion_sweeps_order_id_seq_pk" PRIMARY KEY("order_id","seq"),
	CONSTRAINT "deletion_sweeps_kind_check" CHECK ("kind" in ('first', 'second')),
	CONSTRAINT "deletion_sweeps_result_check" CHECK (num_nonnulls(recorded_at, leftovers, confirmed_copies) in (0, 3) and leftovers >= 0),
	CONSTRAINT "deletion_sweeps_refusal_check" CHECK (refusal is null or (leftovers is not distinct from 0 and "refusal" in ('horizon_moved', 'horizon_not_passed', 'older_than_a_finding', 'clock_behind_receipt'))),
	CONSTRAINT "deletion_sweeps_times_check" CHECK (least(horizon_expires_at, began_at, recorded_at) >= '1970-01-01 00:00:00+00' and greatest(horizon_expires_at, began_at, recorded_at) < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "deletion_incidents" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "deletion_incidents_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"order_id" text NOT NULL,
	"contradicts_revision" integer NOT NULL,
	"detected_at" timestamp (3) with time zone NOT NULL,
	"external_copy_ids" text[] NOT NULL,
	"leftovers" bigint NOT NULL,
	CONSTRAINT "deletion_incidents_finding_check" CHECK (leftovers >= 0 and (leftovers > 0 or cardinality(external_copy_ids) > 0) and array_position(external_copy_ids, null) is null and array_position(external_copy_ids, '') is null),
	CONSTRAINT "deletion_incidents_times_check" CHECK (detected_at >= '1970-01-01 00:00:00+00' and detected_at < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
ALTER TABLE "deletion_sweeps" ADD CONSTRAINT "deletion_sweeps_order_id_order_fences_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."order_fences"("order_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "deletion_incidents" ADD CONSTRAINT "deletion_incidents_revision_fk" FOREIGN KEY ("order_id","contradicts_revision") REFERENCES "public"."deletion_receipt_revisions"("order_id","revision") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "deletion_receipt_revisions" ADD CONSTRAINT "deletion_receipt_revisions_finalized_check" CHECK (finalized_at >= issued_at),
	ADD CONSTRAINT "deletion_receipt_revisions_verified_check" CHECK (internal_prefix_empty_verified_at is null or horizon_satisfied),
	ADD CONSTRAINT "deletion_receipt_revisions_times_check" CHECK (least(internal_prefix_empty_verified_at, issued_at, finalized_at, correction_opened_at) >= '1970-01-01 00:00:00+00' and greatest(internal_prefix_empty_verified_at, issued_at, finalized_at, correction_opened_at) < '10000-01-01 00:00:00+00');
--> statement-breakpoint
ALTER TABLE "external_copies" ADD CONSTRAINT "external_copies_times_check" CHECK (least(registered_at, confirmed_at) >= '1970-01-01 00:00:00+00' and greatest(registered_at, confirmed_at) < '10000-01-01 00:00:00+00');
--> statement-breakpoint
ALTER TABLE "media_promotions" ADD CONSTRAINT "media_promotions_times_check" CHECK (least(registered_at, released_at) >= '1970-01-01 00:00:00+00' and greatest(registered_at, released_at) < '10000-01-01 00:00:00+00');
--> statement-breakpoint
CREATE INDEX "deletion_incidents_order_idx" ON "deletion_incidents" USING btree ("order_id");
--> statement-breakpoint
-- A step is dated when it happens. The caller read the clock earlier in the same transaction, which takes less than a
-- minute. Answers with the time it compared with.
create function rapt_happens_now(stated timestamptz) returns timestamptz
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  now_at timestamptz := rapt_deletion_clock();
begin
  if stated > now_at or stated < now_at - interval '1 minute' then
    perform rapt_refuse('deletion_time', 'a step of a deletion is dated with the time at which it is written');
  end if;
  return now_at;
end $$;
--> statement-breakpoint
-- The number of the whole transaction, also inside a savepoint, and when it started. After a dump and a restore, another
-- server can come to the same number again, but not with the same start.
create function rapt_this_transaction() returns text
language sql stable set search_path = pg_catalog, pg_temp as $$
  select concat(pg_current_xact_id(), ' ', extract(epoch from transaction_timestamp()))
$$;
--> statement-breakpoint
create function rapt_confirmed_now() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  perform rapt_happens_now(new.confirmed_at);
  return new;
end $$;
--> statement-breakpoint
-- Runs when the statement has ended, so it also sees a revision that the same statement wrote. A revision never changes,
-- so this needs no lock.
create function rapt_incident_rules() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  perform rapt_happens_now(new.detected_at);
  if not exists (select 1 from deletion_receipt_revisions
    where order_id = new.order_id and revision = new.contradicts_revision and status = 'FINAL') then
    perform rapt_refuse('incident_final', 'an incident contradicts a FINAL revision');
  end if;
  return null;
end $$;
--> statement-breakpoint
-- Null unless a second sweep proved that our storage is empty: begun after the horizon that still holds, recorded as
-- clean, and not outdated by anything found since it began. Otherwise how many external copies were confirmed when that
-- result was written. The horizon has to wait for every grant, as `grantSettledAtMs` in src/deletion/horizon.ts says.
create function rapt_second_sweep_proof(fence order_fences, proven_at timestamptz) returns integer
language sql stable set search_path = pg_catalog, public, pg_temp as $$
  select max(confirmed_copies) from deletion_sweeps
  where order_id = fence.order_id and kind = 'second' and leftovers = 0 and refusal is null
    and horizon_expires_at = fence.horizon_expires_at and least(began_at, recorded_at) >= fence.horizon_expires_at
    and seq > fence.outdated_up_to_seq and recorded_at = coalesce(proven_at, recorded_at)
    and not exists (
      select 1 from staging_grants, make_interval(secs => (limits ->> 'maxTokenLifeSeconds')::int) as life,
        make_interval(secs => (limits ->> 'maxJobRuntimeSeconds')::int + (limits ->> 'maxUploadTransferSeconds')::int
          + (limits ->> 'clockSkewSeconds')::int + (limits ->> 'transactionDelaySeconds')::int) as rest
      -- `greatest` ignores null, so `life` counts on its own. A limit that is missing refuses the proof. Whether one makes
      -- sense is for staging_grants_limits_check.
      where order_id = fence.order_id
        and (greatest(fence.deletion_started_at + life, expires_at) + rest <= fence.horizon_expires_at and life is not null) is not true
    )
$$;
--> statement-breakpoint
-- Whether a receipt may say that our storage was empty at this time: the proof was recorded then, after every confirmation
-- so far. They are counted, because two writes can have the same millisecond. None may have a later time either, which one
-- can have if the clock went back.
create function rapt_verification_proof(fence order_fences, verified_at timestamptz) returns boolean
language sql stable set search_path = pg_catalog, public, pg_temp as $$
  select rapt_second_sweep_proof(fence, verified_at) is not distinct from count(confirmed_at)
    and coalesce(max(confirmed_at) <= verified_at, true)
  from external_copies where order_id = fence.order_id
$$;
--> statement-breakpoint
create or replace function rapt_order_fence_rules() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  late interval;
begin
  if tg_op = 'INSERT' then
    if new.deletion_state <> 'ACTIVE' or new.order_generation <> 1 then
      perform rapt_refuse('fence_starts_active', 'an order starts ACTIVE at generation 1');
    end if;
    return new;
  end if;
  perform rapt_require_read_committed();
  if old.deletion_started_at is null then
    -- Links are given until this moment, so an earlier start would make the wait too short. The horizon that comes with
    -- the start moves with it. The store then sets a later one if a grant needs it.
    late := rapt_happens_now(new.deletion_started_at) - new.deletion_started_at;
    new.deletion_started_at := new.deletion_started_at + late;
    new.horizon_expires_at := new.horizon_expires_at + late;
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
    or rapt_second_sweep_proof(new, null) is null
  ) then
    perform rapt_refuse('fence_deleted', 'DELETED needs every condition of the second sweep, and its clean result');
  end if;
  if old.deletion_state <> new.deletion_state and new.deletion_state = 'DELETED' then
    new.deleted_in_transaction := rapt_this_transaction();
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
  perform rapt_happens_now(new.began_at);
  if new.kind = 'second' and (fence.durable_delete_recorded_at is null or fence.first_sweep_done_at is null
    or fence.external_copies_closed_at is null or new.began_at < fence.horizon_expires_at) then
    perform rapt_refuse('sweep_second', 'a second sweep begins after the horizon, when DELETE_ORDER, the first sweep and the closed list are recorded');
  end if;
  if new.kind = 'second' and exists (select 1 from media_promotions where order_id = new.order_id and released_at is null) then
    perform rapt_refuse('sweep_promotions', 'a second sweep begins when every promotion is released');
  end if;
  return new;
end $$;
--> statement-breakpoint
-- A confirmation that this does not see is not counted. The number is then too low and proves less, so this needs no lock
-- and no read committed transaction.
create function rapt_sweep_result() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  perform rapt_happens_now(new.recorded_at);
  new.confirmed_copies := (select count(*) from external_copies where order_id = new.order_id and confirmed_at is not null);
  return new;
end $$;
--> statement-breakpoint
-- What was found makes every sweep that had begun by then too old to prove anything. With the rights of the owner: the
-- application may not write the number itself.
-- So the transaction that made the order DELETED cannot record a finding too: its proof would be gone. What is rolled
-- back takes the mark of that transaction along. This runs at the end of the statement whether constraints are deferred
-- or not.
create function rapt_outdate_sweeps() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  deleted_in text;
begin
  perform public.rapt_require_read_committed();
  select deleted_in_transaction into deleted_in from public.order_fences where order_id = new.order_id for update;
  if deleted_in = public.rapt_this_transaction() then
    perform public.rapt_refuse('fence_deleted', 'DELETED and a finding that outdates its proof do not go together');
  end if;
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
  last deletion_receipt_revisions;
begin
  select * into fence from order_fences where order_id = new.order_id for update;
  select * into last from deletion_receipt_revisions where order_id = new.order_id and revision = new.revision - 1;
  -- A revision has the time of the last one if the clock went back since.
  if new.issued_at <> last.issued_at then
    perform rapt_happens_now(new.issued_at);
  end if;
  if new.finalized_at <> new.issued_at then
    perform rapt_happens_now(new.finalized_at);
  end if;
  -- `greatest` ignores a missing verification time. The next rule refuses that.
  if new.status = 'FINAL' and (fence.external_copies_closed_at is null
    or new.finalized_at < greatest(fence.deletion_started_at, new.internal_prefix_empty_verified_at)) then
    perform rapt_refuse('receipt_final', 'FINAL needs a closed list of external copies, and is not dated before the deletion or the verification');
  end if;
  -- What a revision can claim anew: FINAL, a satisfied horizon, and another verification time. To take that time back, when
  -- media was found, claims nothing. While copies are outstanding, only FINAL is refused, by the rules of the revisions.
  if (new.status = 'FINAL' or new.horizon_satisfied and not last.horizon_satisfied
      or new.internal_prefix_empty_verified_at is not null
        and new.internal_prefix_empty_verified_at is distinct from last.internal_prefix_empty_verified_at)
    and (new.internal_prefix_empty_verified_at is null or new.internal_prefix_empty_verified_at < last.issued_at
      or rapt_verification_proof(fence, new.internal_prefix_empty_verified_at) is not true) then
    perform rapt_refuse('receipt_proof', 'FINAL, a satisfied horizon and a verification time need a clean second sweep, recorded then, after every confirmation and not before the last revision');
  end if;
  if new.corrects_revision is not null
    and not exists (select 1 from deletion_incidents where order_id = new.order_id and contradicts_revision = new.corrects_revision) then
    perform rapt_refuse('receipt_incident', 'a FINAL revision is corrected only after the incident that contradicts it is recorded');
  end if;
  return new;
end $$;
--> statement-breakpoint
-- Looks at the finished transaction. The rules above see a statement while it runs, so they miss what another part of it
-- or a later statement changes, and a copy that is written while another transaction finishes the receipt. No lock is
-- needed: every write that can change the answer has locked the order or referred to it, so it has waited for the others.
create function rapt_deletion_holds() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  fence order_fences;
  receipt deletion_receipt_revisions;
begin
  perform rapt_require_read_committed();
  select * into fence from order_fences where order_id = new.order_id;
  select * into receipt from deletion_receipt_revisions where order_id = new.order_id order by revision desc limit 1;
  if tg_table_name in ('deletion_sweeps', 'deletion_incidents') then
    if new.leftovers > 0 and receipt.internal_prefix_empty_verified_at is not null then
      perform rapt_refuse('receipt_finding', 'leftovers are recorded together with a revision that withdraws the verification time');
    end if;
  end if;
  -- Not in one condition: without a receipt, that would count the copies again for each one that was added.
  if receipt.status = 'FINAL' then
    if rapt_verification_proof(fence, receipt.internal_prefix_empty_verified_at) is not true
      or exists (select 1 from external_copies where order_id = new.order_id and confirmed_at is null) then
      perform rapt_refuse('receipt_proof', 'what contradicts a FINAL revision is recorded together with its correction');
    end if;
  end if;
  return null;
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
create trigger deletion_sweeps_result before update on deletion_sweeps
  for each row when (old.recorded_at is null and new.recorded_at is not null) execute function rapt_sweep_result();
--> statement-breakpoint
-- The result is written once as a whole. `rapt_write_once` alone would let a refusal be added to it later.
create trigger deletion_sweeps_result_once before update on deletion_sweeps
  for each row when (old.recorded_at is not null) execute function rapt_append_only();
--> statement-breakpoint
create trigger deletion_sweeps_write_once before update on deletion_sweeps
  for each row execute function rapt_write_once();
--> statement-breakpoint
-- Triggers fire in the order of their names. These two come before the ones that end in `_holds`, also when a
-- transaction has its constraints checked at once.
create trigger deletion_sweeps_finding after update on deletion_sweeps
  for each row when (new.leftovers > 0) execute function rapt_outdate_sweeps();
--> statement-breakpoint
create trigger deletion_incidents_finding after insert on deletion_incidents
  for each row execute function rapt_outdate_sweeps();
--> statement-breakpoint
-- Triggers fire in the order of their names, so this one comes after deletion_receipt_revisions_rules.
-- Revision 1 has the time of the start of the deletion, and proves nothing.
create trigger deletion_receipt_revisions_sweeps before insert on deletion_receipt_revisions
  for each row when (new.revision > 1) execute function rapt_receipt_proof();
--> statement-breakpoint
create trigger external_copies_confirmed_now before insert or update of confirmed_at on external_copies
  for each row when (new.confirmed_at is not null) execute function rapt_confirmed_now();
--> statement-breakpoint
create trigger deletion_incidents_rules after insert on deletion_incidents
  for each row execute function rapt_incident_rules();
--> statement-breakpoint
create constraint trigger deletion_sweeps_holds after update on deletion_sweeps deferrable initially deferred
  for each row when (new.leftovers > 0) execute function rapt_deletion_holds();
--> statement-breakpoint
create constraint trigger deletion_incidents_holds after insert on deletion_incidents deferrable initially deferred
  for each row execute function rapt_deletion_holds();
--> statement-breakpoint
create constraint trigger external_copies_holds after insert on external_copies deferrable initially deferred
  for each row execute function rapt_deletion_holds();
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
