-- Payments, refunds, disputes, and the restrictions that take a card off.
CREATE TABLE "payments" (
	"order_id" text PRIMARY KEY NOT NULL,
	"stripe_checkout_session_id" text NOT NULL,
	"stripe_payment_intent_id" text NOT NULL,
	"stripe_charge_id" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"currency" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payments_reference_check" CHECK (num_nonnulls(stripe_payment_intent_id, stripe_charge_id) > 0 and "stripe_payment_intent_id" ~ '^[A-Za-z0-9_]{1,255}$' and "stripe_charge_id" ~ '^[A-Za-z0-9_]{1,255}$')
);
--> statement-breakpoint
CREATE TABLE "pending_restrictions" (
	"event_id" text PRIMARY KEY NOT NULL,
	"stripe_payment_intent_id" text,
	"stripe_charge_id" text,
	"hold" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pending_restrictions_event_check" CHECK ("event_id" ~ '^[A-Za-z0-9_]{1,255}$'),
	CONSTRAINT "pending_restrictions_reference_check" CHECK (num_nonnulls(stripe_payment_intent_id, stripe_charge_id) > 0 and "stripe_payment_intent_id" ~ '^[A-Za-z0-9_]{1,255}$' and "stripe_charge_id" ~ '^[A-Za-z0-9_]{1,255}$'),
	CONSTRAINT "pending_restrictions_hold_check" CHECK ("hold" in ('refund', 'inquiry', 'dispute'))
);
--> statement-breakpoint
CREATE TABLE "payment_restrictions" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "payment_restrictions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"event_id" text,
	"stripe_payment_intent_id" text,
	"stripe_charge_id" text,
	"hold" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_restrictions_event_check" CHECK ("event_id" ~ '^[A-Za-z0-9_]{1,255}$'),
	CONSTRAINT "payment_restrictions_reference_check" CHECK (num_nonnulls(stripe_payment_intent_id, stripe_charge_id) > 0 and "stripe_payment_intent_id" ~ '^[A-Za-z0-9_]{1,255}$' and "stripe_charge_id" ~ '^[A-Za-z0-9_]{1,255}$'),
	CONSTRAINT "payment_restrictions_hold_check" CHECK ("hold" in ('refund', 'inquiry', 'dispute'))
);
--> statement-breakpoint
CREATE TABLE "refunds" (
	"stripe_refund_id" text PRIMARY KEY NOT NULL,
	"stripe_payment_intent_id" text,
	"stripe_charge_id" text,
	"amount_cents" bigint NOT NULL,
	"currency" text NOT NULL,
	"status" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "refunds_id_check" CHECK ("stripe_refund_id" ~ '^[A-Za-z0-9_]{1,255}$'),
	CONSTRAINT "refunds_reference_check" CHECK (num_nonnulls(stripe_payment_intent_id, stripe_charge_id) > 0 and "stripe_payment_intent_id" ~ '^[A-Za-z0-9_]{1,255}$' and "stripe_charge_id" ~ '^[A-Za-z0-9_]{1,255}$'),
	CONSTRAINT "refunds_amount_check" CHECK (amount_cents >= 0),
	CONSTRAINT "refunds_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "refunds_status_check" CHECK ("status" ~ '^[a-z_]{1,64}$'),
	CONSTRAINT "refunds_times_check" CHECK (occurred_at >= '1970-01-01 00:00:00+00' and occurred_at < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "disputes" (
	"stripe_dispute_id" text PRIMARY KEY NOT NULL,
	"stripe_payment_intent_id" text,
	"stripe_charge_id" text,
	"amount_cents" bigint NOT NULL,
	"currency" text NOT NULL,
	"status" text NOT NULL,
	"reason" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "disputes_id_check" CHECK ("stripe_dispute_id" ~ '^[A-Za-z0-9_]{1,255}$'),
	CONSTRAINT "disputes_reference_check" CHECK (num_nonnulls(stripe_payment_intent_id, stripe_charge_id) > 0 and "stripe_payment_intent_id" ~ '^[A-Za-z0-9_]{1,255}$' and "stripe_charge_id" ~ '^[A-Za-z0-9_]{1,255}$'),
	CONSTRAINT "disputes_amount_check" CHECK (amount_cents >= 0),
	CONSTRAINT "disputes_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "disputes_codes_check" CHECK ("status" ~ '^[a-z_]{1,64}$' and "reason" ~ '^[a-z_]{1,64}$'),
	CONSTRAINT "disputes_times_check" CHECK (occurred_at >= '1970-01-01 00:00:00+00' and occurred_at < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "refund_totals" (
	"event_id" text PRIMARY KEY NOT NULL,
	"stripe_payment_intent_id" text,
	"stripe_charge_id" text,
	"charged_cents" bigint NOT NULL,
	"refunded_cents" bigint NOT NULL,
	"currency" text NOT NULL,
	"fully_refunded" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "refund_totals_event_check" CHECK ("event_id" ~ '^[A-Za-z0-9_]{1,255}$'),
	CONSTRAINT "refund_totals_reference_check" CHECK (num_nonnulls(stripe_payment_intent_id, stripe_charge_id) > 0 and "stripe_payment_intent_id" ~ '^[A-Za-z0-9_]{1,255}$' and "stripe_charge_id" ~ '^[A-Za-z0-9_]{1,255}$'),
	CONSTRAINT "refund_totals_amount_check" CHECK (least(charged_cents, refunded_cents) >= 0),
	CONSTRAINT "refund_totals_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "payments_intent_idx" ON "payments" USING btree ("stripe_payment_intent_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "payments_charge_idx" ON "payments" USING btree ("stripe_charge_id");
--> statement-breakpoint
CREATE INDEX "pending_restrictions_intent_idx" ON "pending_restrictions" USING btree ("stripe_payment_intent_id");
--> statement-breakpoint
CREATE INDEX "pending_restrictions_charge_idx" ON "pending_restrictions" USING btree ("stripe_charge_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "payment_restrictions_event_idx" ON "payment_restrictions" USING btree ("event_id");
--> statement-breakpoint
CREATE INDEX "payment_restrictions_intent_idx" ON "payment_restrictions" USING btree ("stripe_payment_intent_id");
--> statement-breakpoint
CREATE INDEX "payment_restrictions_charge_idx" ON "payment_restrictions" USING btree ("stripe_charge_id");
--> statement-breakpoint
CREATE INDEX "refunds_intent_idx" ON "refunds" USING btree ("stripe_payment_intent_id");
--> statement-breakpoint
CREATE INDEX "refunds_charge_idx" ON "refunds" USING btree ("stripe_charge_id");
--> statement-breakpoint
CREATE INDEX "disputes_intent_idx" ON "disputes" USING btree ("stripe_payment_intent_id");
--> statement-breakpoint
CREATE INDEX "disputes_charge_idx" ON "disputes" USING btree ("stripe_charge_id");
--> statement-breakpoint
CREATE INDEX "refund_totals_intent_idx" ON "refund_totals" USING btree ("stripe_payment_intent_id");
--> statement-breakpoint
CREATE INDEX "refund_totals_charge_idx" ON "refund_totals" USING btree ("stripe_charge_id");
--> statement-breakpoint
create function rapt_payments_created() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  new.created_at := clock_timestamp();
  return new;
end $$;
--> statement-breakpoint
-- Makes writers of the same payment take turns: a payment, and each refund, total or dispute that names one of its ids.
-- A stored payment has one lock of its own, so it does not matter which id a writer names. An id that no stored payment
-- has is locked itself, because its payment may be on the way. Whoever waited for that looks for the payment again.
-- Ids come before payments, and each kind in one order. A payment never changes, so what is found here stays true.
-- The id of a refund or dispute is no payment's, so a call with that alone lets all writers of the one report take turns.
-- Not a row lock, because the application has no right to update a payment. Never called for a restriction.
create function rapt_payments_lock(variadic ids text[]) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  k bigint;
begin
  perform public.rapt_require_read_committed();
  for k in select distinct hashtextextended(id, 0) from unnest(ids) id where id is not null
      and not exists (select 1 from public.payments where stripe_payment_intent_id = id or stripe_charge_id = id) order by 1 loop
    perform pg_advisory_xact_lock(k);
  end loop;
  for k in select hashtextextended(order_id, 1) from public.payments
      where stripe_payment_intent_id = any (ids) or stripe_charge_id = any (ids) order by 1 loop
    perform pg_advisory_xact_lock(k);
  end loop;
end $$;
--> statement-breakpoint
-- After the ids comes the order, and then its fence.
create function rapt_payments_guard() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  sold public.orders;
begin
  perform public.rapt_payments_lock(new.stripe_payment_intent_id, new.stripe_charge_id);
  select * into sold from public.orders where id = new.order_id for no key update;
  if sold.status is distinct from 'pending_payment' then
    perform public.rapt_refuse('payments_order_waits', 'a payment counts only for an order that waits for one');
  end if;
  if (new.stripe_checkout_session_id, new.amount_cents, new.currency)
     is distinct from (sold.stripe_checkout_session_id, sold.total_cents, sold.currency) then
    perform public.rapt_refuse('payments_match_order', 'a payment has the checkout session, the total and the currency of its order');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger payments_guard before insert on payments
  for each row execute function rapt_payments_guard();
--> statement-breakpoint
create function rapt_payments_pay_order() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  update public.orders set status = 'paid' where id = new.order_id;
  return null;
end $$;
--> statement-breakpoint
create trigger payments_pay_order after insert on payments
  for each row execute function rapt_payments_pay_order();
--> statement-breakpoint
create function rapt_payments_order_paid() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if not exists (select 1 from public.payments where order_id = new.id) then
    perform public.rapt_refuse('orders_paid_needs_payment', 'an order becomes paid when its payment is stored');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger orders_paid_needs_payment before update on orders
  for each row when (new.status = 'paid' and old.status = 'pending_payment') execute function rapt_payments_order_paid();
--> statement-breakpoint
-- What Stripe reports is not refused here, whatever it says. The order of two reports from the same second is up to
-- the application (`refundSupersedes`, `disputeSupersedes`). For that it locks the id of the refund or dispute, reads the
-- row and compares. The trigger takes the same lock before all others, so no other write comes in between.
create function rapt_payments_report() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  late record;
begin
  perform public.rapt_payments_lock(to_jsonb(new) ->> tg_argv[0]);
  if tg_op = 'UPDATE' then
    -- A report can leave out an id that an earlier one had.
    new.stripe_payment_intent_id := coalesce(new.stripe_payment_intent_id, old.stripe_payment_intent_id);
    new.stripe_charge_id := coalesce(new.stripe_charge_id, old.stripe_charge_id);
    -- An older report that comes late counts for its ids only: it can add one, and `write_once` refuses another one.
    if new.occurred_at < old.occurred_at then
      late := new;
      new := old;
      if (late.stripe_payment_intent_id, late.stripe_charge_id)
         is not distinct from (old.stripe_payment_intent_id, old.stripe_charge_id) then
        return null;
      end if;
      new.stripe_payment_intent_id := late.stripe_payment_intent_id;
      new.stripe_charge_id := late.stripe_charge_id;
    end if;
  end if;
  perform public.rapt_payments_lock(new.stripe_payment_intent_id, new.stripe_charge_id);
  return new;
end $$;
--> statement-breakpoint
create trigger refunds_report before insert or update on refunds
  for each row execute function rapt_payments_report('stripe_refund_id');
--> statement-breakpoint
create trigger disputes_report before insert or update on disputes
  for each row execute function rapt_payments_report('stripe_dispute_id');
--> statement-breakpoint
create trigger refund_totals_report before insert on refund_totals
  for each row execute function rapt_payments_report();
--> statement-breakpoint
create trigger refunds_write_once before update on refunds
  for each row execute function rapt_write_once('amount_cents', 'currency', 'status', 'occurred_at', 'updated_at');
--> statement-breakpoint
create trigger disputes_write_once before update on disputes
  for each row execute function rapt_write_once('amount_cents', 'currency', 'status', 'reason', 'occurred_at', 'updated_at');
--> statement-breakpoint
create function rapt_payments_handover() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if not exists (select 1 from public.payment_restrictions r where r.event_id = old.event_id
    and r.stripe_payment_intent_id is not distinct from old.stripe_payment_intent_id
    and r.stripe_charge_id is not distinct from old.stripe_charge_id) then
    perform public.rapt_refuse('pending_restrictions_handover', 'a pending restriction goes only after the permanent one of its event, for the same payment');
  end if;
  return old;
end $$;
--> statement-breakpoint
create trigger pending_restrictions_handover before delete on pending_restrictions
  for each row execute function rapt_payments_handover();
--> statement-breakpoint
-- Whether an order may play or print, now. One statement, so that it cannot miss a restriction on its way from one table
-- to the other. It locks nothing and waits for nobody. Volatile, so that under
-- READ COMMITTED it does not answer from the snapshot of the caller's statement.
create function rapt_orders_may_play_or_print(target text) returns boolean
language sql volatile set search_path = pg_catalog, pg_temp as $$
  select exists (
    select 1 from public.orders o
      join public.order_fences f on f.order_id = o.id
      join public.payments p on p.order_id = o.id
    where o.id = target and o.paid_at is not null and o.status not in ('canceled', 'refunded') and f.deletion_state = 'ACTIVE'
      and not exists (select 1 from public.pending_restrictions r
        where r.stripe_payment_intent_id = p.stripe_payment_intent_id or r.stripe_charge_id = p.stripe_charge_id)
      and not exists (select 1 from public.payment_restrictions r
        where r.stripe_payment_intent_id = p.stripe_payment_intent_id or r.stripe_charge_id = p.stripe_charge_id))
$$;
--> statement-breakpoint
create trigger payments_dates before insert on payments for each row execute function rapt_payments_created();
--> statement-breakpoint
create trigger pending_restrictions_dates before insert on pending_restrictions for each row execute function rapt_payments_created();
--> statement-breakpoint
create trigger payment_restrictions_dates before insert on payment_restrictions for each row execute function rapt_payments_created();
--> statement-breakpoint
create trigger refund_totals_dates before insert on refund_totals for each row execute function rapt_payments_created();
--> statement-breakpoint
create trigger refunds_dates before insert on refunds for each row execute function rapt_orders_dates();
--> statement-breakpoint
create trigger disputes_dates before insert on disputes for each row execute function rapt_orders_dates();
--> statement-breakpoint
-- One row for each write of the application. The arguments are the action, the kind of target and the column with its id,
-- otherwise the id of the payment. Stripe's ids, words and amounts can be longer than the log takes. Such a value is left
-- out, because a log that refused it would undo the restriction or the refund.
create function rapt_payments_audit() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  was jsonb;
  r jsonb;
  payment text;
  target text;
  shown jsonb;
begin
  if tg_op <> 'INSERT' then was := to_jsonb(old) - 'updated_at'; end if;
  r := case when tg_op = 'DELETE' then was else to_jsonb(new) - 'updated_at' end;
  if tg_op = 'UPDATE' and r = was then
    return null;
  end if;
  payment := coalesce(r ->> 'stripe_payment_intent_id', r ->> 'stripe_charge_id');
  target := coalesce(r ->> tg_argv[2], payment);
  select coalesce(jsonb_object_agg(k, v), '{}') into shown from jsonb_each(jsonb_build_object(
      'order_id', r -> 'order_id', 'event_id', r -> 'event_id', 'payment_id', payment, 'kind', r -> 'hold',
      'status', r -> 'status', 'from_status', case when was -> 'status' <> r -> 'status' then was -> 'status' end, 'reason', r -> 'reason',
      'amount_cents', coalesce(r -> 'amount_cents', r -> 'refunded_cents'), 'currency', r -> 'currency')) e (k, v)
    where public.rapt_typed_refs_ok(jsonb_build_object(k, v));
  insert into public.audit_log (actor_id, actor_kind, action, outcome, target_type, target_id, details)
    values ('database', 'system', format(tg_argv[0], case tg_op when 'INSERT' then 'add' when 'UPDATE' then 'change' else 'remove' end),
      'allowed', tg_argv[1], case when public.rapt_typed_refs_ok(jsonb_build_object('payment_id', target)) then target end, shown);
  return null;
end $$;
--> statement-breakpoint
create trigger payments_audit after insert on payments
  for each row execute function rapt_payments_audit('payment.%s', 'payment');
--> statement-breakpoint
create trigger pending_restrictions_audit after insert or delete on pending_restrictions
  for each row execute function rapt_payments_audit('payment.%s_pending_restriction', 'payment');
--> statement-breakpoint
create trigger payment_restrictions_audit after insert on payment_restrictions
  for each row execute function rapt_payments_audit('payment.%s_restriction', 'payment');
--> statement-breakpoint
create trigger refund_totals_audit after insert on refund_totals
  for each row execute function rapt_payments_audit('payment.%s_refund_total', 'payment');
--> statement-breakpoint
create trigger refunds_audit after insert or update on refunds
  for each row execute function rapt_payments_audit('refund.%s', 'refund', 'stripe_refund_id');
--> statement-breakpoint
create trigger disputes_audit after insert or update on disputes
  for each row execute function rapt_payments_audit('dispute.%s', 'dispute', 'stripe_dispute_id');
--> statement-breakpoint
select rapt_own_table('public.payments', 'append_only'),
  rapt_own_table('public.pending_restrictions', 'deletable'),
  rapt_own_table('public.payment_restrictions', 'append_only'),
  rapt_own_table('public.refunds', 'keep_rows'),
  rapt_own_table('public.disputes', 'keep_rows'),
  rapt_own_table('public.refund_totals', 'append_only');
--> statement-breakpoint
-- What identifies a row, a pending restriction and the times are never updated by the application.
revoke update on pending_restrictions, refunds, disputes from rapt_app;
--> statement-breakpoint
grant update (stripe_payment_intent_id, stripe_charge_id, amount_cents, currency, status, occurred_at) on refunds to rapt_app;
--> statement-breakpoint
grant update (stripe_payment_intent_id, stripe_charge_id, amount_cents, currency, status, reason, occurred_at) on disputes to rapt_app;
