-- A shop order is made before its buyer is known. Stripe Checkout asks for the email and the address, and the order
-- gets its customer together with its payment. Until then it holds no personal data, so there is nothing to erase.
ALTER TABLE "orders" ALTER COLUMN "customer_id" DROP NOT NULL;
--> statement-breakpoint
-- Without a customer an order can be paid, stopped and refunded. It cannot be made or sent.
ALTER TABLE "orders" ADD CONSTRAINT "orders_customer_check" CHECK (customer_id is not null or status in ('pending_payment', 'payment_failed', 'paid', 'canceled', 'refunded'));
--> statement-breakpoint
CREATE INDEX "orders_abandoned_idx" ON "orders" USING btree ("created_at") WHERE status = 'pending_payment' and customer_id is null;
--> statement-breakpoint
-- orders_write_once keeps the customer once it is there. This is for the one step from none to one.
create function public.rapt_orders_customer_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  perform public.rapt_orders_need_active(new.id);
  perform public.rapt_crm_live(new.customer_id, null);
  return new;
end $$;
--> statement-breakpoint
create trigger orders_customer_guard before update on public.orders
  for each row when (old.customer_id is null and new.customer_id is not null)
  execute function public.rapt_orders_customer_guard();
--> statement-breakpoint
-- Customer erasure finds an address through the customer of its order, so there is no address without one.
create function public.rapt_orders_recipient_customer() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  if exists (select 1 from public.orders where id = new.order_id and customer_id is null) then
    perform public.rapt_refuse('order_recipients_customer', 'an address needs an order with a customer');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger order_recipients_need_customer before insert or update on public.order_recipients
  for each row execute function public.rapt_orders_recipient_customer();
--> statement-breakpoint
-- As in 0005, except that a detail without a value is left out: an order can have no customer yet.
create or replace function public.rapt_orders_audit() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  derived constant text[] := array['subtotal_cents', 'total_cents', 'updated_at'];
  was jsonb;
  r jsonb;
  shown jsonb;
begin
  if tg_op <> 'INSERT' then was := to_jsonb(old); end if;
  r := case when tg_op = 'DELETE' then was else to_jsonb(new) end;
  if tg_op = 'UPDATE' and r - derived = was - derived then
    return null; -- Nothing new, or new totals: the row of the line says why.
  end if;
  select coalesce(jsonb_object_agg(case k when 'unit_price_cents' then 'amount_cents' when 'total_cents' then 'amount_cents'
      when 'fulfillment_mode' then 'kind' else k end, r -> k), '{}') into shown from unnest(tg_argv[3:]) k;
  if tg_op = 'UPDATE' and was -> 'status' <> r -> 'status' then
    shown := shown || jsonb_build_object('from_status', was -> 'status');
  end if;
  insert into public.audit_log (actor_id, actor_kind, action, outcome, target_type, target_id, details)
    values ('database', 'system', format(tg_argv[0], case tg_op when 'INSERT' then 'add' when 'UPDATE' then 'change' else 'remove' end),
      'allowed', tg_argv[1], r ->> tg_argv[2], jsonb_strip_nulls(shown));
  return null;
end $$;
--> statement-breakpoint
-- 0013 took the customer of an order as fixed. Now one can arrive while mail or an interaction for the order is being
-- written, and be erased before that commits. So a writer that sees no customer keeps the order from getting one.
-- False if there is no such order.
create function public.rapt_crm_order_live(target text, digest text) returns boolean
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
  buyer text;
begin
  select customer_id into buyer from public.orders where id = target;
  if found and buyer is null then
    select customer_id into buyer from public.orders where id = target for share nowait;
  end if;
  if not found then return false; end if;
  perform public.rapt_crm_live(buyer, digest);
  return true;
exception when lock_not_available then
  raise serialization_failure using message = 'the order is changing';
end $$;
--> statement-breakpoint
-- As in 0013, except for the order.
create or replace function public.rapt_crm_child_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  perform public.rapt_require_read_committed();
  if tg_table_name = 'crm_interactions' then
    if tg_op = 'UPDATE' and old.summary = '[erased]' and new.summary <> '[erased]' then
      perform public.rapt_refuse('crm_interactions_erased', 'redacted text cannot be restored');
    end if;
    if tg_op = 'UPDATE' and new.summary = '[erased]' and new.order_id is not distinct from old.order_id then return new; end if;
    if new.order_id is not null then
      if not public.rapt_crm_order_live(new.order_id, null) then
        perform public.rapt_refuse('crm_interactions_order', 'the order must already exist');
      end if;
    end if;
  end if;
  perform 1 from public.crm_contacts where id = new.contact_id and erased_at is null for share nowait;
  if not found then
    perform public.rapt_refuse('crm_contact_erased', 'a live contact is required');
  end if;
  return new;
exception when lock_not_available then
  raise serialization_failure using message = 'contact is changing';
end $$;
--> statement-breakpoint
create or replace function public.rapt_email_privacy() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  if not public.rapt_crm_order_live(new.order_id, new.recipient_email_hmac) then
    perform public.rapt_refuse('email_outbox_generation_check', 'mail needs an existing order');
  end if;
  return new;
end $$;
--> statement-breakpoint
-- An order can be paid without an address, and an erasure can take it away. Nothing goes to the printer without one,
-- so as with the payment, every attempt and every longer lease asks again.
-- The lock holds off an erasure until the claim has committed.
create function public.rapt_print_need_recipient() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  perform 1 from public.order_recipients where order_id = new.order_id for share nowait;
  if not found then
    perform public.rapt_refuse('print_jobs_need_recipient', 'a print job needs the address of its order');
  end if;
  return new;
exception when lock_not_available then
  raise serialization_failure using message = 'the address is changing';
end $$;
--> statement-breakpoint
-- After print_jobs_guard, which comes first by name.
create trigger print_jobs_need_recipient before update on public.print_jobs
  for each row when (new.status = 'submitting') execute function public.rapt_print_need_recipient();
--> statement-breakpoint
grant update (customer_id) on public.orders to rapt_app;
