CREATE TABLE "email_events" (
	"provider_event_id" text PRIMARY KEY NOT NULL,
	"provider_message_id" text NOT NULL,
	"type" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_events_ids_check" CHECK (("provider_event_id" is null or "provider_event_id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$') and ("provider_message_id" is null or "provider_message_id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "email_events_type_check" CHECK ("type" in ('delivered', 'delayed', 'bounced', 'complained', 'failed', 'suppressed')),
	CONSTRAINT "email_events_times_check" CHECK (least(occurred_at, received_at) >= '1970-01-01 00:00:00+00' and greatest(occurred_at, received_at) < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "email_outbox" (
	"id" text PRIMARY KEY NOT NULL,
	"template_name" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"order_id" text,
	"order_generation" integer,
	"order_item_id" text,
	"customer_id" text,
	"deletion_receipt_id" text,
	"deletion_receipt_revision" integer,
	"recipient_email" text,
	"recipient_email_hmac" text,
	"template_refs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"uncertain_since_at" timestamp with time zone,
	"provider_message_id" text,
	"last_error_code" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_outbox_ids_check" CHECK (("id" is null or "id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$') and ("lease_token" is null or "lease_token" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$') and ("provider_message_id" is null or "provider_message_id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "email_outbox_key_check" CHECK (length(idempotency_key) <= 256 and idempotency_key ~ '^[A-Za-z0-9_./:-]+$'),
	CONSTRAINT "email_outbox_template_check" CHECK ("template_name" in ('order_confirmation', 'card_shipped', 'gift_received', 'deletion_receipt', 'refund_issued', 'order_cancelled', 'print_delayed', 'card_delivered', 'deletion_request_received', 'playback_turned_off')),
	CONSTRAINT "email_outbox_generation_check" CHECK ((order_id is null) = (order_generation is null) and order_id is not null),
	CONSTRAINT "email_outbox_receipt_check" CHECK (num_nonnulls(deletion_receipt_id, deletion_receipt_revision) = case when template_name = 'deletion_receipt' then 2 else 0 end),
	CONSTRAINT "email_outbox_recipient_check" CHECK (num_nonnulls(recipient_email, recipient_email_hmac) = case when status in ('pending', 'sending') then 2 else 0 end),
	CONSTRAINT "email_outbox_address_check" CHECK (length(recipient_email) <= 254 and recipient_email = lower(recipient_email) and recipient_email ~ '^[^@[:space:]]+@[^@[:space:]]+$'),
	CONSTRAINT "email_outbox_hmac_check" CHECK ("recipient_email_hmac" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "email_outbox_refs_check" CHECK (jsonb_typeof(template_refs) = 'object' and position('@' in template_refs::text) = 0 and length(template_refs::text) <= 2000 and (status <> 'canceled' or template_refs = '{}')),
	CONSTRAINT "email_outbox_status_check" CHECK ("status" in ('pending', 'sending', 'sent', 'failed', 'suppressed', 'canceled')),
	CONSTRAINT "email_outbox_attempts_check" CHECK (attempts >= 0),
	CONSTRAINT "email_outbox_lease_check" CHECK (num_nonnulls(lease_token, lease_expires_at) = case when status = 'sending' then 2 else 0 end),
	CONSTRAINT "email_outbox_sent_check" CHECK (num_nonnulls(sent_at, provider_message_id) = case when status = 'sent' then 2 else 0 end),
	CONSTRAINT "email_outbox_error_check" CHECK (("last_error_code" is null or "last_error_code" ~ '^[A-Za-z0-9_.:-]{1,120}$')),
	CONSTRAINT "email_outbox_times_check" CHECK (least(next_attempt_at, lease_expires_at, uncertain_since_at, sent_at, created_at, updated_at) >= '1970-01-01 00:00:00+00' and greatest(next_attempt_at, lease_expires_at, uncertain_since_at, sent_at, created_at, updated_at) < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "email_suppressions" (
	"email_hmac_hex" text PRIMARY KEY NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_suppressions_hmac_check" CHECK ("email_hmac_hex" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "email_suppressions_reason_check" CHECK ("reason" in ('hard_bounce', 'complaint', 'unsubscribed', 'manual')),
	CONSTRAINT "email_suppressions_times_check" CHECK (created_at >= '1970-01-01 00:00:00+00' and created_at < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
ALTER TABLE "email_outbox" ADD CONSTRAINT "email_outbox_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "email_outbox" ADD CONSTRAINT "email_outbox_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "email_outbox" ADD CONSTRAINT "email_outbox_item_fk" FOREIGN KEY ("order_item_id","order_id") REFERENCES "public"."order_items"("id","order_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "email_outbox" ADD CONSTRAINT "email_outbox_receipt_fk" FOREIGN KEY ("order_id","deletion_receipt_revision") REFERENCES "public"."deletion_receipt_revisions"("order_id","revision") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "email_events_message_idx" ON "email_events" USING btree ("provider_message_id","occurred_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "email_outbox_idempotency_idx" ON "email_outbox" USING btree ("idempotency_key");
--> statement-breakpoint
CREATE UNIQUE INDEX "email_outbox_provider_idx" ON "email_outbox" USING btree ("provider_message_id");
--> statement-breakpoint
CREATE INDEX "email_outbox_order_idx" ON "email_outbox" USING btree ("order_id","deletion_receipt_revision");
--> statement-breakpoint
CREATE INDEX "email_outbox_item_idx" ON "email_outbox" USING btree ("order_item_id");
--> statement-breakpoint
CREATE INDEX "email_outbox_customer_idx" ON "email_outbox" USING btree ("customer_id");
--> statement-breakpoint
CREATE INDEX "email_outbox_queue_idx" ON "email_outbox" USING btree ("next_attempt_at") WHERE status = 'pending';
--> statement-breakpoint
CREATE INDEX "email_outbox_lease_idx" ON "email_outbox" USING btree ("lease_expires_at") WHERE status = 'sending';
--> statement-breakpoint
-- The lock also covers the absence of a suppression. Webhooks may replace the reason
-- for an address, but never move the suppression to another address.
create function public.rapt_email_suppression_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    perform pg_advisory_xact_lock(5, hashtext(new.email_hmac_hex));
    new.created_at := clock_timestamp();
  elsif (new.email_hmac_hex, new.created_at) is distinct from (old.email_hmac_hex, old.created_at) then
    perform public.rapt_refuse('email_suppressions_frozen', 'only the suppression reason can change');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger email_suppressions_guard before insert or update on public.email_suppressions
  for each row execute function public.rapt_email_suppression_guard();
--> statement-breakpoint
create function public.rapt_email_check(mail public.email_outbox) returns void
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
  state text;
begin
  perform public.rapt_require_read_committed();
  if mail.order_id is null or mail.order_generation is null then
    perform public.rapt_refuse('email_outbox_generation_check', 'mail needs an order and generation');
  end if;
  if mail.customer_id is not null and not exists (
    select 1 from public.orders where id = mail.order_id and customer_id = mail.customer_id
  ) then
    perform public.rapt_refuse('email_outbox_customer', 'the customer must belong to the order');
  end if;

  if mail.template_name in ('order_confirmation', 'card_shipped', 'gift_received', 'print_delayed', 'card_delivered') then
    -- 0011 locks order, ACTIVE fence, editions, cards and payment. It checks every
    -- applicable restriction, including reports ahead of the change to order status.
    perform public.rapt_media_check(mail.order_id, mail.order_generation, mail.order_item_id);
    -- Unlike pre-mint media, fulfillment mail needs an actual card on every covered
    -- line. The card's foreign keys bind it to the line's edition and its pointer.
    if exists (
      select 1 from public.order_items i where i.order_id = mail.order_id
        and (mail.order_item_id is null or i.id = mail.order_item_id)
        and not exists (select 1 from public.card_entitlements c
          where c.order_item_id = i.id and c.order_id = i.order_id and c.order_generation = mail.order_generation)
    ) then
      perform public.rapt_refuse('email_outbox_card_required', 'each addressed line needs an active card');
    end if;
  else
    -- A restriction can be the very reason for this notice. Check the fence alone.
    select deletion_state into state from public.order_fences
      where order_id = mail.order_id and order_generation = mail.order_generation for share nowait;
    if not found then
      perform public.rapt_refuse('email_outbox_generation_check', 'the order generation is stale');
    end if;
    if mail.template_name in ('refund_issued', 'order_cancelled', 'playback_turned_off') then
      if state <> 'ACTIVE' then
        perform public.rapt_refuse('order_not_active', 'a lifecycle notice needs an ACTIVE order');
      end if;
    elsif mail.template_name = 'deletion_request_received' then
      if state not in ('ACTIVE', 'DELETING') then
        perform public.rapt_refuse('email_outbox_request', 'the deletion has already finished');
      end if;
    elsif mail.template_name = 'deletion_receipt' then
      -- Only the current revision can still attest to the sweep. As in
      -- isSendableDeletionReceipt, a proven provisional receipt may have copies outstanding.
      if state <> 'DELETED' or not exists (
        select 1 from public.deletion_receipt_revisions r
        where r.order_id = mail.order_id and r.order_generation = mail.order_generation
          and r.revision = mail.deletion_receipt_revision and r.receipt_id = mail.deletion_receipt_id
          and r.horizon_satisfied and r.internal_prefix_empty_verified_at is not null
          and (r.status = 'FINAL' or 'outstanding' in (r.ai_vendor, r.downloaded_print_composite, r.print_vendor))
          and not exists (select 1 from public.deletion_receipt_revisions later
            where later.order_id = r.order_id and later.revision > r.revision)
      ) then
        perform public.rapt_refuse('email_outbox_receipt_check', 'the receipt must match the verified deletion');
      end if;
    else
      perform public.rapt_refuse('email_outbox_template_check', 'unknown email template');
    end if;
  end if;

  -- Check card and line references across all templates. Left join so refunds before minting pass.
  if mail.template_refs ?| array['copy_id', 'edition_id', 'sku', 'line_number'] and not exists (
    select 1 from public.order_items i
    left join public.card_entitlements c on c.order_item_id = i.id and c.order_id = i.order_id
    where i.order_id = mail.order_id and (mail.order_item_id is null or i.id = mail.order_item_id)
      and (not mail.template_refs ? 'copy_id' or c.copy_id = mail.template_refs ->> 'copy_id')
      and (not mail.template_refs ? 'edition_id' or i.edition_id = mail.template_refs ->> 'edition_id')
      and (not mail.template_refs ? 'sku' or i.sku = mail.template_refs ->> 'sku')
      and (not mail.template_refs ? 'line_number' or i.line_number::text = mail.template_refs ->> 'line_number')
  ) then
    perform public.rapt_refuse('email_outbox_refs_check', 'the card references must identify a covered line');
  end if;

  if not pg_try_advisory_xact_lock_shared(5, hashtext(mail.recipient_email_hmac)) then
    raise serialization_failure using message = 'the suppression list is changing';
  end if;
  if exists (select 1 from public.email_suppressions where email_hmac_hex = mail.recipient_email_hmac) then
    perform public.rapt_refuse('email_outbox_suppressed', 'this address is suppressed');
  end if;
exception when lock_not_available then
  raise serialization_failure using message = 'an email dependency is changing';
end $$;
--> statement-breakpoint
-- Check immediately without holding up a withdrawal or complaint. Check again with
-- fresh snapshots at commit, this time retaining the locks until the transaction ends.
create function public.rapt_email_eligibility() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  if tg_when = 'BEFORE' then
    begin
      perform public.rapt_email_check(new);
      raise sqlstate 'P1001';
    exception when sqlstate 'P1001' then
      null;
    end;
  else
    perform public.rapt_email_check(new);
  end if;
  return new;
end $$;
--> statement-breakpoint
create function public.rapt_email_outbox_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
  checked_at timestamptz := clock_timestamp();
begin
  if tg_op = 'INSERT' then
    if new.status <> 'pending' or new.attempts <> 0 or new.uncertain_since_at is not null then
      perform public.rapt_refuse('email_outbox_start', 'mail starts pending with no attempts');
    end if;
    if not public.rapt_typed_refs_ok(new.template_refs)
       or new.template_refs ? 'order_id' and new.template_refs ->> 'order_id' is distinct from new.order_id
       or new.template_refs ? 'order_generation' and new.template_refs ->> 'order_generation' is distinct from new.order_generation::text
       or new.template_refs ? 'order_item_id' and new.template_refs ->> 'order_item_id' is distinct from new.order_item_id
       or new.template_refs ? 'customer_id' and new.template_refs ->> 'customer_id' is distinct from new.customer_id
       or new.template_refs ? 'receipt_id' and new.template_refs ->> 'receipt_id' is distinct from new.deletion_receipt_id
       or new.template_refs ? 'template' and new.template_refs ->> 'template' is distinct from new.template_name then
      perform public.rapt_refuse('email_outbox_refs_check', 'use typed references that agree with the delivery');
    end if;
    new.created_at := checked_at;
    new.updated_at := checked_at;
    return new;
  end if;

  if (new.id, new.template_name, new.idempotency_key, new.order_id, new.order_generation, new.order_item_id,
      new.customer_id, new.deletion_receipt_id, new.deletion_receipt_revision, new.recipient_email,
      new.recipient_email_hmac, new.template_refs, new.created_at) is distinct from
     (old.id, old.template_name, old.idempotency_key, old.order_id, old.order_generation, old.order_item_id,
      old.customer_id, old.deletion_receipt_id, old.deletion_receipt_revision, old.recipient_email,
      old.recipient_email_hmac, old.template_refs, old.created_at) then
    perform public.rapt_refuse('email_outbox_frozen', 'the delivery and its references cannot change');
  end if;
  if old.status in ('sent', 'failed', 'suppressed', 'canceled')
     and not (old.status = 'canceled' and old.attempts > 0 and new.status = 'sent') then
    perform public.rapt_refuse('email_outbox_terminal', 'a finished delivery only accepts a late acknowledgement after cancellation');
  end if;
  if new.status = 'sent' and (old.status not in ('sending', 'canceled') or old.attempts = 0) then
    perform public.rapt_refuse('email_outbox_unclaimed', 'pending mail must be claimed first');
  end if;

  if new.status = 'sending' then
    if old.status = 'pending' and old.next_attempt_at > checked_at then
      perform public.rapt_refuse('email_outbox_not_due', 'the next attempt is not due');
    end if;
    if old.status = 'sending' and (old.lease_expires_at > checked_at or new.lease_token is not distinct from old.lease_token) then
      perform public.rapt_refuse('email_outbox_lease_held', 'reclaim only an expired lease with a fresh token');
    end if;
    if new.lease_expires_at <= checked_at then
      perform public.rapt_refuse('email_outbox_lease_check', 'a claim needs a live lease');
    end if;
    if new.attempts <> old.attempts + 1 then
      perform public.rapt_refuse('email_outbox_attempts_check', 'a claim adds one attempt');
    end if;
    -- An unsettled attempt may have reached the provider. Never restart its clock on reclaim.
    new.uncertain_since_at := coalesce(old.uncertain_since_at, checked_at);
  else
    if new.attempts <> old.attempts then
      perform public.rapt_refuse('email_outbox_attempts_check', 'only a claim changes the attempt count');
    end if;
    if new.status = 'sent' then
      new.uncertain_since_at := null;
    elsif new.uncertain_since_at is distinct from old.uncertain_since_at
       and (old.status <> 'sending' or new.uncertain_since_at > old.uncertain_since_at) then
      perform public.rapt_refuse('email_outbox_uncertainty', 'only settlement can clear or backdate an uncertain attempt');
    end if;
    new.lease_token := null;
    new.lease_expires_at := null;
    if new.status <> 'pending' then
      new.recipient_email := null;
      new.recipient_email_hmac := null;
      if new.status = 'canceled' then
        new.template_refs := '{}';
      end if;
    end if;
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger email_outbox_guard before insert or update on public.email_outbox
  for each row execute function public.rapt_email_outbox_guard();
--> statement-breakpoint
create trigger email_outbox_validate before insert or update on public.email_outbox
  for each row when (new.status in ('pending', 'sending'))
  execute function public.rapt_email_eligibility();
--> statement-breakpoint
create constraint trigger email_outbox_commit after insert or update on public.email_outbox
  deferrable initially deferred for each row when (new.status in ('pending', 'sending'))
  execute function public.rapt_email_eligibility();
--> statement-breakpoint
select public.rapt_own_table('public.email_outbox', 'keep_rows'),
  public.rapt_own_table('public.email_events', 'append_only'),
  public.rapt_own_table('public.email_suppressions', 'keep_rows');
--> statement-breakpoint
revoke update on public.email_outbox, public.email_suppressions from rapt_app;
--> statement-breakpoint
grant update (status, attempts, next_attempt_at, lease_token, lease_expires_at, uncertain_since_at,
  provider_message_id, last_error_code, sent_at) on public.email_outbox to rapt_app;
--> statement-breakpoint
grant update (reason) on public.email_suppressions to rapt_app;
