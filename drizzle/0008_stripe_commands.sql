CREATE TABLE "kept_stripe_commands" (
	"event_id" text PRIMARY KEY NOT NULL,
	"id" bigint GENERATED ALWAYS AS IDENTITY (sequence name "kept_stripe_commands_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"stripe_payment_intent_id" text,
	"stripe_charge_id" text,
	"command" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kept_stripe_commands_event_check" CHECK ("event_id" ~ '^[A-Za-z0-9_]{1,255}$' and event_id is not distinct from (command ->> 'eventId') and coalesce(command ->> 'kind', '') in ('record_refund', 'record_dispute', 'record_refund_total')),
	CONSTRAINT "kept_stripe_commands_reference_check" CHECK (num_nonnulls(stripe_payment_intent_id, stripe_charge_id) > 0 and (stripe_payment_intent_id, stripe_charge_id) is not distinct from (command ->> 'paymentIntentId', command ->> 'chargeId') and "stripe_payment_intent_id" ~ '^[A-Za-z0-9_]{1,255}$' and "stripe_charge_id" ~ '^[A-Za-z0-9_]{1,255}$')
);

--> statement-breakpoint
CREATE TABLE "order_checkouts" (
	"order_id" text PRIMARY KEY NOT NULL,
	"request" jsonb,
	"session_id" text,
	"session_url" text,
	"expires_at" timestamp with time zone,
	"livemode" boolean,
	"amount_cents" integer,
	"currency" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_checkouts_request_check" CHECK (request is null or order_id is not distinct from (request ->> 'orderId')),
	CONSTRAINT "order_checkouts_session_check" CHECK ((request is not null or session_id is not null) and num_nonnulls(session_id, session_url, expires_at, livemode, amount_cents, currency) in (0, 6) and "session_id" ~ '^[A-Za-z0-9_]{1,255}$' and "currency" ~ '^[A-Z]{3}$' and expires_at >= '1970-01-01 00:00:00+00' and expires_at < '10000-01-01 00:00:00+00')
);

--> statement-breakpoint
CREATE TABLE "stripe_commands" (
	"command_id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"event_id" text NOT NULL,
	"review" text,
	"order_id" text,
	"stripe_checkout_session_id" text,
	"stripe_payment_intent_id" text,
	"stripe_charge_id" text,
	"amount_cents" integer,
	"currency" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stripe_commands_kind_check" CHECK ("kind" in ('mark_paid', 'mark_payment_failed', 'withdraw_playback', 'record_refund', 'record_dispute', 'record_refund_total')),
	CONSTRAINT "stripe_commands_event_check" CHECK ("event_id" ~ '^[A-Za-z0-9_]{1,255}$'),
	CONSTRAINT "stripe_commands_review_check" CHECK ("review" ~ '^[a-z_]{1,64}$'),
	CONSTRAINT "stripe_commands_paid_check" CHECK (num_nonnulls(order_id, stripe_checkout_session_id, stripe_payment_intent_id, stripe_charge_id, amount_cents, currency) = case when kind = 'mark_paid' then 6 else 0 end),
	CONSTRAINT "stripe_commands_payment_check" CHECK (amount_cents > 0 and "currency" ~ '^[A-Z]{3}$' and "stripe_checkout_session_id" ~ '^[A-Za-z0-9_]{1,255}$' and "stripe_payment_intent_id" ~ '^[A-Za-z0-9_]{1,255}$' and "stripe_charge_id" ~ '^[A-Za-z0-9_]{1,255}$')
);

--> statement-breakpoint
ALTER TABLE "order_checkouts" ADD CONSTRAINT "order_checkouts_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "kept_stripe_commands_id_idx" ON "kept_stripe_commands" USING btree ("id");
--> statement-breakpoint
CREATE INDEX "kept_stripe_commands_intent_idx" ON "kept_stripe_commands" USING btree ("stripe_payment_intent_id");
--> statement-breakpoint
CREATE INDEX "kept_stripe_commands_charge_idx" ON "kept_stripe_commands" USING btree ("stripe_charge_id");
--> statement-breakpoint
-- Only the owner can take a row lock on an immutable payment. Keep the existing advisory locks in
-- their original order, then lock rows by order id, even when callers use opposite halves of a pair.
create or replace function rapt_payments_lock(variadic ids text[]) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  k bigint;
begin
  perform public.rapt_require_read_committed();
  -- Never hold one id of a known pair while waiting for its payment. Its current writer may need both ids.
  for k in select distinct hashtextextended(id, 0) from unnest(ids) id where id is not null
      and not exists (select 1 from public.payments where stripe_payment_intent_id = id or stripe_charge_id = id) order by 1 loop
    perform pg_advisory_xact_lock(k);
  end loop;
  for k in select hashtextextended(order_id, 1) from public.payments
      where stripe_payment_intent_id = any (ids) or stripe_charge_id = any (ids) order by 1 loop
    perform pg_advisory_xact_lock(k);
  end loop;
  perform order_id from public.payments
    where stripe_payment_intent_id = any (ids) or stripe_charge_id = any (ids)
    order by order_id for no key update;
end $$;
--> statement-breakpoint
select rapt_close('function public.rapt_payments_lock(text[])');
--> statement-breakpoint
grant execute on function public.rapt_payments_lock(text[]) to rapt_app;
--> statement-breakpoint
create or replace function rapt_payments_report() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  intent text;
  charge text;
begin
  perform public.rapt_payments_lock(to_jsonb(new) ->> tg_argv[0]);
  if tg_op = 'UPDATE' then
    -- A suppressed update never reaches the write-once trigger.
    if new.stripe_payment_intent_id <> old.stripe_payment_intent_id or new.stripe_charge_id <> old.stripe_charge_id then
      perform public.rapt_refuse('write_once', 'a report cannot change its payment');
    end if;
    intent := coalesce(old.stripe_payment_intent_id, new.stripe_payment_intent_id);
    charge := coalesce(old.stripe_charge_id, new.stripe_charge_id);
    if new.occurred_at < old.occurred_at then
      if (intent, charge) is not distinct from (old.stripe_payment_intent_id, old.stripe_charge_id) then
        return null;
      end if;
      new := old;
    end if;
    new.stripe_payment_intent_id := intent;
    new.stripe_charge_id := charge;
  end if;
  perform public.rapt_payments_lock(new.stripe_payment_intent_id, new.stripe_charge_id);
  return new;
end $$;
--> statement-breakpoint
create function rapt_stripe_checkout_guard() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if new.session_id is not null and not exists (
    select from public.orders where id = new.order_id and stripe_checkout_session_id = new.session_id
  ) then
    perform public.rapt_refuse('checkout_match_order', 'a session belongs to the order that opened it');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger order_checkouts_guard before insert or update on order_checkouts
  for each row execute function rapt_stripe_checkout_guard();
--> statement-breakpoint
create trigger order_checkouts_write_once before update on order_checkouts
  for each row execute function rapt_write_once('updated_at');
--> statement-breakpoint
create trigger order_checkouts_dates before insert on order_checkouts for each row execute function rapt_orders_dates();
--> statement-breakpoint
create trigger stripe_commands_dates before insert on stripe_commands for each row execute function rapt_payments_created();
--> statement-breakpoint
create trigger kept_stripe_commands_dates before insert on kept_stripe_commands for each row execute function rapt_payments_created();
--> statement-breakpoint
select rapt_own_table('public.stripe_commands', 'append_only'),
  rapt_own_table('public.kept_stripe_commands', 'deletable'),
  rapt_own_table('public.order_checkouts', 'keep_rows');
--> statement-breakpoint
revoke update on kept_stripe_commands, order_checkouts from rapt_app;
--> statement-breakpoint
grant update (request, session_id, session_url, expires_at, livemode, amount_cents, currency) on order_checkouts to rapt_app;
