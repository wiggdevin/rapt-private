ALTER TABLE "order_items" ADD CONSTRAINT "order_items_id_order_key" UNIQUE("id","order_id");
--> statement-breakpoint
CREATE TABLE "mode_b_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"order_generation" integer NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"staging_key" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"ai_vendor_job_id" text,
	"priority" integer DEFAULT 100 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	"run_count" integer DEFAULT 0 NOT NULL,
	"last_error_code" text,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mode_b_jobs_ids_check" CHECK (("id" is null or "id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$') and "order_id" ~ '^[A-Za-z0-9_-]{1,64}$' and ("ai_vendor_job_id" is null or "ai_vendor_job_id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$') and ("lease_owner" is null or "lease_owner" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "mode_b_jobs_times_check" CHECK (least(available_at, lease_expires_at, completed_at, created_at, updated_at) >= '1970-01-01 00:00:00+00' and greatest(available_at, lease_expires_at, completed_at, created_at, updated_at) < '10000-01-01 00:00:00+00'),
	CONSTRAINT "mode_b_jobs_staging_key_check" CHECK (staging_key = 'staging/' || order_id || '/' || order_generation || '/' || attempt),
	CONSTRAINT "mode_b_jobs_status_check" CHECK ("status" in ('queued', 'running', 'qa_passed', 'qa_flagged', 'promoted', 'cancelled', 'rejected_stale', 'failed')),
	CONSTRAINT "mode_b_jobs_lease_check" CHECK (num_nonnulls(lease_owner, lease_expires_at) = case when status = 'running' then 2 else 0 end),
	CONSTRAINT "mode_b_jobs_completed_check" CHECK ((status in ('promoted', 'cancelled', 'rejected_stale')) = (completed_at is not null)),
	CONSTRAINT "mode_b_jobs_numbers_check" CHECK (run_count >= 0),
	CONSTRAINT "mode_b_jobs_error_code_check" CHECK (("last_error_code" is null or "last_error_code" ~ '^[A-Za-z0-9_.:-]{1,120}$'))
);

--> statement-breakpoint
CREATE TABLE "registered_media_copies" (
	"id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"order_item_id" text,
	"order_generation" integer NOT NULL,
	"location" text NOT NULL,
	"reference" text NOT NULL,
	"external_copy_id" text,
	"content_sha256" text,
	"registered_by" text,
	"registered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "registered_media_copies_external_key" UNIQUE("external_copy_id"),
	CONSTRAINT "registered_media_copies_ids_check" CHECK (("id" is null or "id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$') and "order_id" ~ '^[A-Za-z0-9_-]{1,64}$' and ("registered_by" is null or "registered_by" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "registered_media_copies_times_check" CHECK (least(registered_at, deleted_at) >= '1970-01-01 00:00:00+00' and greatest(registered_at, deleted_at) < '10000-01-01 00:00:00+00'),
	CONSTRAINT "registered_media_copies_generation_check" CHECK (order_generation > 0),
	CONSTRAINT "registered_media_copies_external_check" CHECK ((location = 'internal') = (external_copy_id is null)),
	CONSTRAINT "registered_media_copies_reference_check" CHECK (location = 'internal' or ("reference" is null or "reference" ~ '^[A-Za-z0-9_.:-]{1,120}$')),
	CONSTRAINT "registered_media_copies_location_check" CHECK ("location" in ('internal', 'ai_vendor', 'downloaded_print_composite', 'print_vendor')),
	CONSTRAINT "registered_media_copies_internal_key_check" CHECK (location <> 'internal' or (
        (starts_with(reference, 'staging/' || order_id || '/') or starts_with(reference, 'orders/' || order_id || '/'))
        and length(reference) <= 512 and reference ~ '^([A-Za-z0-9_-]+/)+[A-Za-z0-9_-][A-Za-z0-9._-]*$')),
	CONSTRAINT "registered_media_copies_sha256_check" CHECK (content_sha256 is null or "content_sha256" ~ '^[0-9a-f]{64}$')
);

--> statement-breakpoint
CREATE TABLE "staging_upload_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"order_item_id" text NOT NULL,
	"order_generation" integer NOT NULL,
	"attempt" integer NOT NULL,
	"object_key" text NOT NULL,
	"max_bytes" bigint NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "staging_upload_grants_attempt_key" UNIQUE("order_id","order_generation","attempt"),
	CONSTRAINT "staging_upload_grants_ids_check" CHECK (("id" is null or "id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$') and "order_id" ~ '^[A-Za-z0-9_-]{1,64}$'),
	CONSTRAINT "staging_upload_grants_times_check" CHECK (least(issued_at, expires_at) >= '1970-01-01 00:00:00+00' and greatest(issued_at, expires_at) < '10000-01-01 00:00:00+00'),
	CONSTRAINT "staging_upload_grants_key_check" CHECK (object_key = 'staging/' || order_id || '/' || order_generation || '/' || attempt),
	CONSTRAINT "staging_upload_grants_numbers_check" CHECK (order_generation > 0 and attempt > 0 and max_bytes > 0),
	CONSTRAINT "staging_upload_grants_expiry_check" CHECK (expires_at > issued_at and expires_at <= issued_at + interval '1 hour')
);

--> statement-breakpoint
ALTER TABLE "mode_b_jobs" ADD CONSTRAINT "mode_b_jobs_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "mode_b_jobs" ADD CONSTRAINT "mode_b_jobs_grant_fk" FOREIGN KEY ("order_id","order_generation","attempt") REFERENCES "public"."staging_upload_grants"("order_id","order_generation","attempt") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "registered_media_copies" ADD CONSTRAINT "registered_media_copies_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "registered_media_copies" ADD CONSTRAINT "registered_media_copies_external_fk" FOREIGN KEY ("external_copy_id") REFERENCES "public"."external_copies"("copy_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "registered_media_copies" ADD CONSTRAINT "registered_media_copies_item_fk" FOREIGN KEY ("order_item_id","order_id") REFERENCES "public"."order_items"("id","order_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "staging_upload_grants" ADD CONSTRAINT "staging_upload_grants_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "staging_upload_grants" ADD CONSTRAINT "staging_upload_grants_item_fk" FOREIGN KEY ("order_item_id","order_id") REFERENCES "public"."order_items"("id","order_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "mode_b_jobs_attempt_idx" ON "mode_b_jobs" USING btree ("order_id","order_generation","attempt");
--> statement-breakpoint
CREATE INDEX "mode_b_jobs_queue_idx" ON "mode_b_jobs" USING btree ("priority","available_at") WHERE status = 'queued';
--> statement-breakpoint
CREATE INDEX "mode_b_jobs_lease_idx" ON "mode_b_jobs" USING btree ("lease_expires_at") WHERE status = 'running';
--> statement-breakpoint
CREATE UNIQUE INDEX "registered_media_copies_reference_idx" ON "registered_media_copies" USING btree ("order_id","location","reference") WHERE deleted_at is null;
--> statement-breakpoint
CREATE INDEX "registered_media_copies_item_idx" ON "registered_media_copies" USING btree ("order_item_id");
--> statement-breakpoint
CREATE INDEX "registered_media_copies_location_idx" ON "registered_media_copies" USING btree ("order_id","location");
--> statement-breakpoint
CREATE INDEX "registered_media_copies_live_idx" ON "registered_media_copies" USING btree ("order_id") WHERE deleted_at is null;
--> statement-breakpoint
CREATE UNIQUE INDEX "staging_upload_grants_key_idx" ON "staging_upload_grants" USING btree ("object_key");
--> statement-breakpoint
CREATE INDEX "staging_upload_grants_item_idx" ON "staging_upload_grants" USING btree ("order_item_id");
--> statement-breakpoint
-- A null line means a final promotion, which only identifies the order. Check every line
-- and every order-bound card in that case. Before minting there may be no pointer or card.
create function public.rapt_media_check(target text, generation integer, item text) returns void
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
  paid public.payments;
  state text;
begin
  perform public.rapt_require_read_committed();
  -- Also exclude a new card link (its guard takes FOR SHARE) until the check commits.
  perform 1 from public.orders where id = target for no key update nowait;
  if not found then
    perform public.rapt_refuse('order_not_active', 'media needs an order');
  end if;
  perform 1 from public.order_fences where order_id = target and deletion_state = 'ACTIVE'
    and order_generation = generation for share nowait;
  if not found then
    perform public.rapt_refuse('order_not_active', 'media needs the current generation of an ACTIVE order');
  end if;

  for state in
    select e.status from public.edition_pointers e where e.edition_id in (
      select i.edition_id from public.order_items i where i.order_id = target and (item is null or i.id = item)
      union all
      select c.edition_id from public.card_entitlements c where c.order_id = target and c.order_item_id is null
    ) order by e.edition_id for share nowait
  loop
    if state <> 'active' then
      perform public.rapt_refuse('media_edition_restricted', 'the edition is no longer active');
    end if;
  end loop;
  for state in
    select c.status from public.card_entitlements c where c.order_id = target
      and (item is null or c.order_item_id is null or c.order_item_id = item)
      order by c.copy_id for share nowait
  loop
    if state <> 'active' then
      perform public.rapt_refuse('media_card_ineligible', 'the card is no longer active');
    end if;
  end loop;

  -- Use the payment writer and restriction locks from 0006 and 0010. A report can
  -- precede both the change of order status and the restriction on either reference.
  select * into paid from public.payments where order_id = target;
  if found and (not pg_try_advisory_xact_lock_shared(hashtextextended(target, 1))
      or not pg_try_advisory_xact_lock(3, hashtext(paid.stripe_payment_intent_id))
      or not pg_try_advisory_xact_lock(3, hashtext(paid.stripe_charge_id))) then
    raise serialization_failure using message = 'the payment is changing';
  end if;
  if not public.rapt_orders_may_play_or_print(target)
     or exists (select 1 from public.disputes where status = 'lost'
        and (stripe_payment_intent_id = paid.stripe_payment_intent_id or stripe_charge_id = paid.stripe_charge_id))
     or exists (select 1 from public.refund_totals where (fully_refunded or refunded_cents >= paid.amount_cents)
        and (stripe_payment_intent_id = paid.stripe_payment_intent_id or stripe_charge_id = paid.stripe_charge_id))
     or (select sum(amount_cents) from public.refunds where status = 'succeeded'
        and (stripe_payment_intent_id = paid.stripe_payment_intent_id or stripe_charge_id = paid.stripe_charge_id)) >= paid.amount_cents then
    perform public.rapt_refuse('media_order_ineligible', 'the order may not process media');
  end if;
exception when lock_not_available then
  raise serialization_failure using message = 'a media dependency is changing';
end $$;
--> statement-breakpoint
-- Check now without retaining the probe locks, then again at commit with fresh snapshots.
-- The deletion store also has fences without a sale. Its own registration and release rules
-- continue to apply to those orders.
create function public.rapt_media_eligibility() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
  item text;
begin
  if tg_table_name = 'media_promotions' then
    if new.final_key is null or (tg_op = 'UPDATE' and new.final_key is not distinct from old.final_key) then
      return new;
    end if;
    if not exists (select 1 from public.orders where id = new.order_id) then
      return new;
    end if;
  elsif tg_table_name = 'mode_b_jobs' then
    if new.status in ('cancelled', 'rejected_stale', 'failed') then
      return new;
    end if;
    -- Immutable. The foreign key also rejects a missing grant.
    select order_item_id into item from public.staging_upload_grants
      where order_id = new.order_id and order_generation = new.order_generation and attempt = new.attempt;
  else
    item := new.order_item_id;
  end if;

  if tg_when = 'BEFORE' then
    begin
      perform public.rapt_media_check(new.order_id, new.order_generation, item);
      raise sqlstate 'P1001';
    exception when sqlstate 'P1001' then
      null;
    end;
  else
    perform public.rapt_media_check(new.order_id, new.order_generation, item);
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger staging_upload_grants_eligible before insert on public.staging_upload_grants
  for each row execute function public.rapt_media_eligibility();
--> statement-breakpoint
create constraint trigger staging_upload_grants_commit after insert on public.staging_upload_grants
  deferrable initially deferred for each row execute function public.rapt_media_eligibility();
--> statement-breakpoint
-- Sort before media_promotions_active, which takes the fence FOR UPDATE.
create trigger media_promotions_access before insert or update on public.media_promotions
  for each row execute function public.rapt_media_eligibility();
--> statement-breakpoint
create constraint trigger media_promotions_commit after insert or update of final_key on public.media_promotions
  deferrable initially deferred for each row when (new.final_key is not null)
  execute function public.rapt_media_eligibility();
--> statement-breakpoint
create trigger mode_b_jobs_validate before insert or update on public.mode_b_jobs
  for each row execute function public.rapt_media_eligibility();
--> statement-breakpoint
create constraint trigger mode_b_jobs_commit after insert or update on public.mode_b_jobs
  deferrable initially deferred for each row when (new.status not in ('cancelled', 'rejected_stale', 'failed'))
  execute function public.rapt_media_eligibility();
--> statement-breakpoint
create function public.rapt_media_job_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
  checked_at timestamptz := clock_timestamp();
begin
  if tg_op = 'INSERT' then
    if new.status <> 'queued' or new.run_count <> 0 or new.ai_vendor_job_id is not null then
      perform public.rapt_refuse('mode_b_jobs_start_queued', 'a job starts queued with no runs or vendor id');
    end if;
    new.created_at := checked_at;
    new.updated_at := checked_at;
    return new;
  end if;
  if old.status in ('promoted', 'cancelled', 'rejected_stale') then
    perform public.rapt_refuse('mode_b_jobs_terminal', 'a finished job cannot change');
  end if;
  if (new.id, new.order_id, new.order_generation, new.attempt, new.staging_key, new.created_at)
     is distinct from (old.id, old.order_id, old.order_generation, old.attempt, old.staging_key, old.created_at)
     or (old.ai_vendor_job_id is not null or new.status in ('cancelled', 'rejected_stale', 'failed'))
        and new.ai_vendor_job_id is distinct from old.ai_vendor_job_id then
    perform public.rapt_refuse('mode_b_jobs_frozen', 'the job identity and a recorded vendor id cannot change');
  end if;
  if new.status <> old.status and new.status not in ('cancelled', 'rejected_stale', 'failed')
     and not (case old.status
       when 'queued' then new.status = 'running'
       when 'running' then new.status in ('queued', 'qa_passed', 'qa_flagged')
       when 'qa_passed' then new.status in ('qa_flagged', 'promoted')
       when 'qa_flagged' then new.status = 'qa_passed'
       when 'failed' then new.status = 'queued'
       else false
     end) then
    perform public.rapt_refuse('mode_b_jobs_transition', 'invalid media job transition');
  end if;

  if new.status = 'running' then
    if old.status = 'queued' or old.lease_expires_at <= checked_at then
      if new.run_count <> old.run_count + 1 then
        perform public.rapt_refuse('mode_b_jobs_runs', 'a claim or expired lease needs one more run');
      end if;
    elsif new.run_count <> old.run_count or new.lease_owner is distinct from old.lease_owner
       or new.lease_expires_at < old.lease_expires_at then
      perform public.rapt_refuse('mode_b_jobs_lease_held', 'a live lease may only be renewed by its holder');
    end if;
    if new.lease_expires_at <= checked_at then
      perform public.rapt_refuse('mode_b_jobs_lease_check', 'a running job needs a live lease');
    end if;
  else
    if new.run_count <> old.run_count then
      perform public.rapt_refuse('mode_b_jobs_runs', 'only a claim changes the run count');
    end if;
    if old.status = 'running' then
      if old.lease_expires_at <= checked_at and new.status not in ('cancelled', 'rejected_stale', 'failed') then
        perform public.rapt_refuse('mode_b_jobs_lease_check', 'a stale worker cannot advance a job');
      end if;
      new.lease_owner := null;
      new.lease_expires_at := null;
    end if;
    if new.status in ('promoted', 'cancelled', 'rejected_stale') then
      new.completed_at := checked_at;
    end if;
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger mode_b_jobs_guard before insert or update on public.mode_b_jobs
  for each row execute function public.rapt_media_job_guard();
--> statement-breakpoint
create function public.rapt_media_copy_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.deleted_at is not null then
      perform public.rapt_refuse('registered_media_copies_start_live', 'register a copy before recording its deletion');
    end if;
    if new.location = 'internal' then
      perform public.rapt_print_lock_order(new.order_id, new.order_generation);
    end if;
  elsif old.deleted_at is not null or (to_jsonb(new) - 'deleted_at') <> (to_jsonb(old) - 'deleted_at') then
    perform public.rapt_refuse('registered_media_copies_frozen', 'only the first deletion can be recorded');
  elsif new.deleted_at is not null then
    new.deleted_at := greatest(clock_timestamp(), old.registered_at);
  end if;
  -- The external identity and a non-null confirmation are permanent under 0001.
  if new.location <> 'internal' and not exists (
    select 1 from public.external_copies where copy_id = new.external_copy_id
      and order_id = new.order_id and kind = new.location
      and (new.deleted_at is null or confirmed_at is not null)
  ) then
    perform public.rapt_refuse('registered_media_copies_confirmation', 'the external copy must match and its deletion must be confirmed');
  end if;
  return new;
exception when lock_not_available then
  raise serialization_failure using message = 'the order is changing';
end $$;
--> statement-breakpoint
create trigger registered_media_copies_guard before insert or update on public.registered_media_copies
  for each row execute function public.rapt_media_copy_guard();
--> statement-breakpoint
select public.rapt_own_table('public.staging_upload_grants', 'append_only'),
  public.rapt_own_table('public.registered_media_copies', 'keep_rows'),
  public.rapt_own_table('public.mode_b_jobs', 'keep_rows');
--> statement-breakpoint
revoke update on public.registered_media_copies, public.mode_b_jobs from rapt_app;
--> statement-breakpoint
grant update (deleted_at) on public.registered_media_copies to rapt_app;
--> statement-breakpoint
grant update (status, ai_vendor_job_id, priority, available_at, lease_owner, lease_expires_at, run_count, last_error_code)
  on public.mode_b_jobs to rapt_app;
