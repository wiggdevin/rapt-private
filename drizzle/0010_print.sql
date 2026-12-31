CREATE TABLE "print_job_items" (
	"print_job_id" text NOT NULL,
	"order_item_id" text NOT NULL,
	"order_id" text NOT NULL,
	"copy_id" text NOT NULL,
	"copies" integer DEFAULT 1 NOT NULL,
	"artwork_sha256" text,
	CONSTRAINT "print_job_items_print_job_id_copy_id_pk" PRIMARY KEY("print_job_id","copy_id"),
	CONSTRAINT "print_job_items_copies_check" CHECK (copies = 1),
	CONSTRAINT "print_job_items_artwork_check" CHECK (artwork_sha256 is null or "artwork_sha256" ~ '^[0-9a-f]{64}$')
);

--> statement-breakpoint
CREATE TABLE "print_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"order_generation" integer NOT NULL,
	"vendor" text NOT NULL,
	"vendor_order_id" text,
	"idempotency_key" text NOT NULL,
	"fulfillment_mode" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"cost_cents" integer,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	"last_error_code" text,
	"submitted_at" timestamp with time zone,
	"shipped_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "print_jobs_id_vendor_key" UNIQUE("id","vendor"),
	CONSTRAINT "print_jobs_id_order_key" UNIQUE("id","order_id"),
	CONSTRAINT "print_jobs_ids_check" CHECK (("id" is null or "id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$') and ("vendor_order_id" is null or "vendor_order_id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$') and ("lease_owner" is null or "lease_owner" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$') and ("idempotency_key" is null or "idempotency_key" ~ '^[A-Za-z0-9_.:-]{1,120}$')),
	CONSTRAINT "print_jobs_times_check" CHECK (least(next_attempt_at, lease_expires_at, submitted_at, shipped_at, delivered_at, created_at, updated_at) >= '1970-01-01 00:00:00+00' and greatest(next_attempt_at, lease_expires_at, submitted_at, shipped_at, delivered_at, created_at, updated_at) < '10000-01-01 00:00:00+00'),
	CONSTRAINT "print_jobs_vendor_check" CHECK ("vendor" in ('prodigi', 'truesense', 'cardly', 'local_la')),
	CONSTRAINT "print_jobs_status_check" CHECK ("status" in ('queued', 'submitting', 'accepted', 'in_production', 'shipped', 'delivered', 'cancelled', 'failed')),
	CONSTRAINT "print_jobs_fulfillment_mode_check" CHECK ("fulfillment_mode" in ('ship_to_buyer_blank_envelope', 'direct_gift_mail')),
	CONSTRAINT "print_jobs_vendor_order_check" CHECK (status not in ('accepted', 'in_production', 'shipped', 'delivered') or vendor_order_id is not null),
	CONSTRAINT "print_jobs_lease_check" CHECK (num_nonnulls(lease_owner, lease_expires_at) = case when status = 'submitting' then 2 else 0 end),
	CONSTRAINT "print_jobs_counts_check" CHECK (attempts >= 0 and (cost_cents is null or cost_cents >= 0)),
	CONSTRAINT "print_jobs_error_code_check" CHECK (("last_error_code" is null or "last_error_code" ~ '^[A-Za-z0-9_.:-]{1,120}$'))
);

--> statement-breakpoint
ALTER TABLE "print_job_items" ADD CONSTRAINT "print_job_items_copy_id_card_entitlements_copy_id_fk" FOREIGN KEY ("copy_id") REFERENCES "public"."card_entitlements"("copy_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "print_job_items" ADD CONSTRAINT "print_job_items_job_fk" FOREIGN KEY ("print_job_id","order_id") REFERENCES "public"."print_jobs"("id","order_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "print_job_items_copy_idx" ON "print_job_items" USING btree ("copy_id");
--> statement-breakpoint
CREATE INDEX "print_job_items_artwork_idx" ON "print_job_items" USING btree ("artwork_sha256");
--> statement-breakpoint
CREATE INDEX "print_job_items_order_item_idx" ON "print_job_items" USING btree ("order_item_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "print_jobs_idempotency_idx" ON "print_jobs" USING btree ("idempotency_key");
--> statement-breakpoint
CREATE UNIQUE INDEX "print_jobs_vendor_order_idx" ON "print_jobs" USING btree ("vendor","vendor_order_id");
--> statement-breakpoint
CREATE INDEX "print_jobs_order_idx" ON "print_jobs" USING btree ("order_id");
--> statement-breakpoint
CREATE INDEX "print_jobs_queue_idx" ON "print_jobs" USING btree ("next_attempt_at") WHERE status in ('queued', 'submitting');
--> statement-breakpoint
CREATE INDEX "print_jobs_status_idx" ON "print_jobs" USING btree ("status","updated_at");
--> statement-breakpoint
-- Restrictions can precede the payment and never lock it. Mark each reference for the duration
-- of the insert. These shared locks are compatible with every other restriction, even on the
-- same charge. The two-integer namespace is separate from the payment writer's bigint lock.
create function public.rapt_print_mark_restriction() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  perform pg_advisory_xact_lock_shared(3, hashtext(new.stripe_payment_intent_id));
  perform pg_advisory_xact_lock_shared(3, hashtext(new.stripe_charge_id));
  return new;
end $$;
--> statement-breakpoint
create trigger pending_restrictions_print before insert on public.pending_restrictions
  for each row execute function public.rapt_print_mark_restriction();
--> statement-breakpoint
create trigger payment_restrictions_print before insert on public.payment_restrictions
  for each row execute function public.rapt_print_mark_restriction();
--> statement-breakpoint
create function public.rapt_print_lock_order(target text, generation integer) returns void
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  perform public.rapt_require_read_committed();
  perform 1 from public.orders where id = target for share nowait;
  if not found then
    perform public.rapt_refuse('order_not_active', 'a print job needs an order');
  end if;
  perform 1 from public.order_fences where order_id = target and deletion_state = 'ACTIVE'
    and order_generation = generation for share nowait;
  if not found then
    perform public.rapt_refuse('order_not_active', 'printing needs the current generation of an ACTIVE order');
  end if;
end $$;
--> statement-breakpoint
create function public.rapt_print_job_items_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
  generation integer;
  edition text;
  units integer;
begin
  if tg_op = 'UPDATE' and (
    (new.print_job_id, new.order_id, new.order_item_id, new.copy_id, new.copies)
      is distinct from (old.print_job_id, old.order_id, old.order_item_id, old.copy_id, old.copies)
    or old.artwork_sha256 is not null and new.artwork_sha256 is distinct from old.artwork_sha256
  ) then
    perform public.rapt_refuse('print_job_items_frozen', 'a print line can only acquire its artwork digest once');
  end if;

  -- The generation is immutable. Read it first, then lock the job only after its parents.
  select order_generation into generation from public.print_jobs
    where id = new.print_job_id and order_id = new.order_id;
  perform public.rapt_print_lock_order(new.order_id, generation);
  -- Serialize competing jobs for the same order line, including across vendors.
  select edition_id, quantity into edition, units from public.order_items
    where id = new.order_item_id and order_id = new.order_id for no key update nowait;
  if not found then
    perform public.rapt_refuse('print_job_items_binding', 'this line does not belong to the order');
  end if;
  perform 1 from public.edition_pointers where edition_id = edition and status = 'active' for share nowait;
  if not found then
    perform public.rapt_refuse('print_jobs_edition_restricted', 'printing requires an active edition');
  end if;
  perform 1 from public.card_entitlements where copy_id = new.copy_id and status = 'active'
    and order_id = new.order_id and order_item_id = new.order_item_id and order_generation = generation
    and edition_id = edition for share nowait;
  if not found then
    perform public.rapt_refuse('print_jobs_card_ineligible', 'printing requires an active card for this order line');
  end if;
  perform 1 from public.print_jobs where id = new.print_job_id and status = 'queued' for share nowait;
  if not found then
    perform public.rapt_refuse('print_job_items_frozen', 'only a queued job can take lines');
  end if;
  if exists (
    select 1 from public.print_job_items i join public.print_jobs j on j.id = i.print_job_id
    where i.order_item_id = new.order_item_id and i.print_job_id <> new.print_job_id
      and j.status in ('queued', 'submitting', 'accepted', 'in_production')
  ) then
    perform public.rapt_refuse('print_item_single_open_job', 'the order line already has an open job');
  end if;
  if tg_op = 'INSERT' and (select count(*) from public.print_job_items
      where print_job_id = new.print_job_id and order_item_id = new.order_item_id) >= units then
    perform public.rapt_refuse('print_job_items_quantity', 'the job exceeds the quantity sold');
  end if;
  if new.artwork_sha256 is not null then
    if not pg_try_advisory_xact_lock(4, hashtext(new.artwork_sha256)) then
      raise serialization_failure using message = 'another job is binding this artwork';
    end if;
    if exists (select 1 from public.print_job_items where artwork_sha256 = new.artwork_sha256 and copy_id <> new.copy_id) then
      perform public.rapt_refuse('print_job_items_artwork_bound', 'this artwork belongs to another card');
    end if;
  end if;
  return new;
exception when lock_not_available then
  raise serialization_failure using message = 'a print line dependency is changing';
end $$;
--> statement-breakpoint
create trigger print_job_items_guard before insert or update on public.print_job_items
  for each row execute function public.rapt_print_job_items_guard();
--> statement-breakpoint
-- UPDATE already holds the job. Never wait for a parent while holding it. Line writers must
-- share-lock the queued job, so a fresh snapshot now sees the complete, stable set of lines.
create function public.rapt_print_check_claim(job public.print_jobs) returns void
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
  paid public.payments;
begin
  perform public.rapt_print_lock_order(job.order_id, job.order_generation);
  perform 1 from public.edition_pointers e where e.edition_id in (
    select c.edition_id from public.print_job_items i join public.card_entitlements c using (copy_id)
    where i.print_job_id = job.id
  ) order by e.edition_id for share nowait;
  perform 1 from public.card_entitlements c where c.copy_id in (
    select i.copy_id from public.print_job_items i where i.print_job_id = job.id
  ) order by c.copy_id for share nowait;

  -- Reports take the payment lock in rapt_payments_lock. A restriction can name either id.
  select * into paid from public.payments where order_id = job.order_id;
  if found and (not pg_try_advisory_xact_lock_shared(hashtextextended(job.order_id, 1))
      or not pg_try_advisory_xact_lock(3, hashtext(paid.stripe_payment_intent_id))
      or not pg_try_advisory_xact_lock(3, hashtext(paid.stripe_charge_id))) then
    raise serialization_failure using message = 'the payment is changing';
  end if;
  if not public.rapt_orders_may_play_or_print(job.order_id) then
    perform public.rapt_refuse('print_jobs_order_ineligible', 'the order may not print');
  end if;
  -- A report may already be recorded without a change to the order or a restriction.
  if exists (select 1 from public.disputes where status = 'lost'
        and (stripe_payment_intent_id = paid.stripe_payment_intent_id or stripe_charge_id = paid.stripe_charge_id))
     or exists (select 1 from public.refund_totals where (fully_refunded or refunded_cents >= paid.amount_cents)
        and (stripe_payment_intent_id = paid.stripe_payment_intent_id or stripe_charge_id = paid.stripe_charge_id))
     or (select sum(amount_cents) from public.refunds where status = 'succeeded'
        and (stripe_payment_intent_id = paid.stripe_payment_intent_id or stripe_charge_id = paid.stripe_charge_id)) >= paid.amount_cents then
    perform public.rapt_refuse('print_jobs_order_ineligible', 'the payment was refunded or disputed and lost');
  end if;
  if not exists (select 1 from public.print_job_items where print_job_id = job.id) then
    perform public.rapt_refuse('print_jobs_need_items', 'a print job needs at least one line');
  end if;
  if exists (select 1 from public.print_job_items where print_job_id = job.id and artwork_sha256 is null) then
    perform public.rapt_refuse('print_jobs_need_artwork', 'each card needs its artwork digest');
  end if;
  if exists (
    select 1 from public.print_job_items i join public.card_entitlements c using (copy_id)
    where i.print_job_id = job.id and (c.status <> 'active' or
      (c.order_id, c.order_item_id, c.order_generation) is distinct from (job.order_id, i.order_item_id, job.order_generation))
  ) then
    perform public.rapt_refuse('print_jobs_card_ineligible', 'a bound card is no longer eligible');
  end if;
  if exists (
    select 1 from public.print_job_items i join public.card_entitlements c using (copy_id)
      join public.edition_pointers e using (edition_id)
    where i.print_job_id = job.id and e.status <> 'active'
  ) then
    perform public.rapt_refuse('print_jobs_edition_restricted', 'a bound edition is no longer active');
  end if;
exception when lock_not_available then
  raise serialization_failure using message = 'a print claim dependency is changing';
end $$;
--> statement-breakpoint
create function public.rapt_print_jobs_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.status <> 'queued' or new.attempts <> 0 then
      perform public.rapt_refuse('print_jobs_start_queued', 'a print job starts as queued, with no attempts');
    end if;
    perform public.rapt_print_lock_order(new.order_id, new.order_generation);
    new.created_at := clock_timestamp();
    new.updated_at := new.created_at;
    return new;
  end if;
  if (new.id, new.order_id, new.order_generation, new.vendor, new.idempotency_key, new.created_at)
     is distinct from (old.id, old.order_id, old.order_generation, old.vendor, old.idempotency_key, old.created_at) then
    perform public.rapt_refuse('print_jobs_frozen', 'a print job cannot change order, vendor or idempotency key');
  end if;
  if old.vendor_order_id is not null and new.vendor_order_id is distinct from old.vendor_order_id then
    perform public.rapt_refuse('print_jobs_frozen', 'vendor_order_id is written once');
  end if;
  if (old.status <> 'queued' or new.status <> 'queued') and new.fulfillment_mode <> old.fulfillment_mode then
    perform public.rapt_refuse('print_jobs_frozen', 'a submitted print job cannot change how it is fulfilled');
  end if;
  if new.status <> old.status then
    if old.status in ('delivered', 'cancelled', 'failed') then
      perform public.rapt_refuse('print_jobs_terminal', format('a %s print job is final; create a new job', old.status));
    end if;
    -- After a timeout the vendor may have the job. Back in the queue its lines could change under the
    -- same idempotency key, and an acceptance that arrives after a deletion began would be refused.
    if old.status = 'submitting' and new.status = 'queued' then
      perform public.rapt_refuse('print_jobs_no_requeue', 'the vendor may have this job; retry it from submitting');
    end if;
    -- What the vendor says can skip steps but not go back. Cancelling is always possible.
    if new.status not in ('cancelled', 'failed') and not (case old.status
      when 'queued' then new.status = 'submitting'
      when 'submitting' then new.status in ('accepted', 'in_production', 'shipped', 'delivered')
      when 'accepted' then new.status in ('in_production', 'shipped', 'delivered')
      when 'in_production' then new.status in ('shipped', 'delivered')
      when 'shipped' then new.status = 'delivered'
      else false
    end) then
      perform public.rapt_refuse('print_jobs_transition', format('a print job cannot go from %s to %s', old.status, new.status));
    end if;
  end if;
  if new.status <> 'submitting' then
    if new.attempts <> old.attempts then
      perform public.rapt_refuse('print_jobs_attempts', 'only a claim changes the attempt count');
    end if;
    new.lease_owner := null;
    new.lease_expires_at := null;
    return new;
  end if;

  if old.status = 'queued' or new.attempts <> old.attempts or new.lease_owner is distinct from old.lease_owner then
    if new.attempts <> old.attempts + 1 then
      perform public.rapt_refuse('print_jobs_attempts', 'each submission raises attempts by one');
    end if;
    if old.status = 'submitting' and old.lease_expires_at > clock_timestamp() then
      perform public.rapt_refuse('print_jobs_lease_held', 'another worker is submitting this job');
    end if;
  elsif old.lease_expires_at <= clock_timestamp() then
    perform public.rapt_refuse('print_jobs_attempts', 'an expired lease requires a new attempt');
  end if;
  if new.lease_expires_at <= clock_timestamp() or
     (new.attempts = old.attempts and new.lease_expires_at < old.lease_expires_at) then
    perform public.rapt_refuse('print_jobs_lease_check', 'a lease must be live and cannot be shortened');
  end if;

  -- Check now for immediate feedback, then release just the probe locks by rolling back
  -- this subtransaction. A restriction must not wait for an idle worker to commit.
  begin
    perform public.rapt_print_check_claim(new);
    raise sqlstate 'P1001';
  exception when sqlstate 'P1001' then
    null;
  end;
  return new;
exception when lock_not_available then
  raise serialization_failure using message = 'the order is changing';
end $$;
--> statement-breakpoint
create trigger print_jobs_guard before insert or update on public.print_jobs
  for each row execute function public.rapt_print_jobs_guard();
--> statement-breakpoint
-- Recheck with fresh snapshots and keep the locks through commit. A restriction that got
-- there between the two checks now wins, including one that has not yet committed.
create function public.rapt_print_commit_claim() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  perform public.rapt_print_check_claim(new);
  return null;
end $$;
--> statement-breakpoint
create constraint trigger print_jobs_commit_claim after update on public.print_jobs
  deferrable initially deferred for each row when (new.status = 'submitting')
  execute function public.rapt_print_commit_claim();
--> statement-breakpoint
select public.rapt_own_table('public.print_jobs', 'keep_rows'),
  public.rapt_own_table('public.print_job_items', 'keep_rows');
--> statement-breakpoint
revoke update on public.print_jobs, public.print_job_items from rapt_app;
--> statement-breakpoint
grant update (vendor_order_id, fulfillment_mode, status, cost_cents, attempts, next_attempt_at,
  lease_owner, lease_expires_at, last_error_code, submitted_at, shipped_at, delivered_at)
  on public.print_jobs to rapt_app;
--> statement-breakpoint
grant update (artwork_sha256) on public.print_job_items to rapt_app;
