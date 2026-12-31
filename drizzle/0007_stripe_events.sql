-- The inbox: every event of Stripe that was acknowledged, once.
CREATE TABLE "stripe_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "stripe_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"event_id" text NOT NULL,
	"type" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"livemode" boolean NOT NULL,
	"api_version" text NOT NULL,
	"facts" jsonb,
	"stripe_payment_intent_id" text,
	"stripe_charge_id" text,
	"start_lane" text,
	"lane" text,
	"status" text NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"due_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"note" text,
	"hold" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stripe_events_event_check" CHECK ("event_id" ~ '^evt_[A-Za-z0-9_]{1,250}$'),
	CONSTRAINT "stripe_events_type_check" CHECK (type ~ '^[a-z0-9_.]{1,120}$'),
	CONSTRAINT "stripe_events_times_check" CHECK (occurred_at >= '1970-01-01 00:00:01+00' and occurred_at < '10000-01-01 00:00:00+00' and occurred_at = date_trunc('second', occurred_at) and isfinite(due_at)),
	CONSTRAINT "stripe_events_version_check" CHECK ("api_version" in ('pinned', 'other', 'missing')),
	CONSTRAINT "stripe_events_handled_check" CHECK (num_nonnulls(facts, start_lane, lane) = case status when 'ignored' then 0 else 3 end),
	CONSTRAINT "stripe_events_facts_check" CHECK (jsonb_typeof(facts) = 'object' and coalesce(jsonb_typeof(facts -> 'paymentIntentId'), 'null') in ('string', 'null') and coalesce(jsonb_typeof(facts -> 'chargeId'), 'null') in ('string', 'null') and (stripe_payment_intent_id, stripe_charge_id) is not distinct from (facts ->> 'paymentIntentId', facts ->> 'chargeId') and "stripe_payment_intent_id" ~ '^[A-Za-z0-9_]{1,255}$' and "stripe_charge_id" ~ '^[A-Za-z0-9_]{1,255}$'),
	CONSTRAINT "stripe_events_lane_check" CHECK ("start_lane" in ('restricting', 'standard') and (lane = start_lane or (start_lane = 'restricting' and lane = 'accounting'))),
	CONSTRAINT "stripe_events_kind_lane_check" CHECK (status = 'ignored' or start_lane = 'restricting' or (coalesce(facts ->> 'kind', '') not in ('charge_refunded', 'refund', 'dispute') and type not in ('charge.refunded', 'refund.created', 'refund.updated', 'refund.failed', 'charge.dispute.created', 'charge.dispute.updated', 'charge.dispute.closed'))),
	CONSTRAINT "stripe_events_status_check" CHECK ("status" in ('waiting', 'leased', 'ignored', 'processed', 'needs_review')),
	CONSTRAINT "stripe_events_attempt_check" CHECK (case status when 'ignored' then attempt = 0 when 'waiting' then attempt >= 0 else attempt > 0 end),
	CONSTRAINT "stripe_events_result_check" CHECK ("note" ~ '^[a-z_]{1,64}$' and case when status = 'needs_review' then note is not null when status in ('processed', 'ignored') then note is null else true end),
	CONSTRAINT "stripe_events_hold_check" CHECK ("hold" in ('refund', 'inquiry', 'dispute') and status = 'needs_review' or hold is null)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "stripe_events_event_idx" ON "stripe_events" USING btree ("event_id");
--> statement-breakpoint
CREATE INDEX "stripe_events_claim_idx" ON "stripe_events" USING btree ("lane","due_at","id") WHERE status in ('waiting', 'leased');
--> statement-breakpoint
CREATE INDEX "stripe_events_intent_idx" ON "stripe_events" USING btree ("stripe_payment_intent_id");
--> statement-breakpoint
CREATE INDEX "stripe_events_charge_idx" ON "stripe_events" USING btree ("stripe_charge_id");
--> statement-breakpoint
-- The inbox is written by `PostgresWebhookInbox`. These rules hold for every other writer as well.
-- An event starts as new or as ignored. After that it takes the steps of the inbox and no others: a claim counts, only a
-- claimed event is finished, and a finished one stays as it is, except that a review can be put back to wait. A change of
-- the due time alone is no step. From `restricting` it goes to `accounting`, when its permanent restriction is in.
create function rapt_stripe_events_guard() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.status not in ('waiting', 'ignored') or new.lane <> new.start_lane or new.attempt > 0 or new.note is not null then
      perform public.rapt_refuse('stripe_events_starts_new', 'an event starts in its first lane, before any attempt');
    end if;
    return new;
  end if;
  if (new.lane, new.status, new.attempt, new.note, new.hold) is not distinct from (old.lane, old.status, old.attempt, old.note, old.hold) then
    if new.due_at is distinct from old.due_at
       and not (select pg_has_role(current_user, relowner, 'usage') from pg_class where oid = tg_relid) then
      perform public.rapt_refuse('stripe_events_steps', 'a due time changes only with a step');
    end if;
    return new;
  end if;
  if (old.status, new.status) not in (('waiting', 'leased'), ('leased', 'leased'), ('leased', 'waiting'), ('leased', 'processed'),
      ('leased', 'needs_review'), ('needs_review', 'waiting'))
     or (old.lane = 'restricting' and new.status = 'processed')
     or new.attempt <> old.attempt + (new.status = 'leased')::integer
     or (new.lane <> old.lane and (old.status, new.lane, new.status) <> ('leased', 'accounting', 'waiting')) then
    perform public.rapt_refuse('stripe_events_steps', 'an event is claimed, and then finished or put back');
  end if;
  if new.lane <> old.lane and num_nonnulls(new.stripe_payment_intent_id, new.stripe_charge_id) > 0
     and not exists (select 1 from public.payment_restrictions r where r.event_id = new.event_id
       and r.stripe_payment_intent_id is not distinct from new.stripe_payment_intent_id
       and r.stripe_charge_id is not distinct from new.stripe_charge_id) then
    perform public.rapt_refuse('stripe_events_handover', 'an event moves on only after its permanent restriction, for the same payment');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger stripe_events_guard before insert or update on stripe_events
  for each row execute function rapt_stripe_events_guard();
--> statement-breakpoint
create trigger stripe_events_write_once before update on stripe_events
  for each row execute function rapt_write_once('lane', 'status', 'attempt', 'due_at', 'note', 'hold');
--> statement-breakpoint
-- An event that takes a card off is stored with its restriction, or not at all. Looked at when the transaction ends,
-- because the two rows can come in either order.
create function rapt_stripe_events_restricted() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if not exists (
    select 1 from (select event_id, stripe_payment_intent_id, stripe_charge_id from public.pending_restrictions
      union all select event_id, stripe_payment_intent_id, stripe_charge_id from public.payment_restrictions) r
    where r.event_id = new.event_id and r.stripe_payment_intent_id is not distinct from new.stripe_payment_intent_id
      and r.stripe_charge_id is not distinct from new.stripe_charge_id) then
    perform public.rapt_refuse('stripe_events_restricted', 'a refund or dispute that names a payment is stored with its restriction');
  end if;
  return null;
end $$;
--> statement-breakpoint
create constraint trigger stripe_events_restricted after insert on stripe_events deferrable initially deferred
  for each row when (new.start_lane = 'restricting' and num_nonnulls(new.stripe_payment_intent_id, new.stripe_charge_id) > 0)
  execute function rapt_stripe_events_restricted();
--> statement-breakpoint
create trigger stripe_events_dates before insert on stripe_events for each row execute function rapt_payments_created();
--> statement-breakpoint
select rapt_own_table('public.stripe_events', 'keep_rows');
--> statement-breakpoint
-- What Stripe said is never updated by the application.
revoke update on stripe_events from rapt_app;
--> statement-breakpoint
grant update (lane, status, attempt, due_at, note, hold) on stripe_events to rapt_app;
