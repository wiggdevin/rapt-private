-- Rules Drizzle cannot express: state transitions, append-only tables, cross-row totals, grants.
-- Every refusal uses SQLSTATE 23514 and a constraint name, so callers can tell them apart.

create function rapt_refuse(rule text, message text) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  raise exception using errcode = 'check_violation', constraint = rule, message = message;
end $$;
--> statement-breakpoint
-- A rule that locks a row and then reads others needs to see what was committed while it waited.
-- Only READ COMMITTED takes a new snapshot per statement; the stricter levels would read stale rows.
create function rapt_require_read_committed() returns void
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    perform rapt_refuse('read_committed_required', 'this write needs a read committed transaction');
  end if;
end $$;
--> statement-breakpoint
-- Turns a time reported by a caller into one that has happened.
create function rapt_not_future(value timestamptz, what text) returns timestamptz
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  -- Five seconds cover a caller whose clock runs slightly ahead; the stored time never does.
  if value > clock_timestamp() + interval '5 seconds' then
    perform rapt_refuse('not_in_the_future', what || ' cannot be dated in the future');
  end if;
  return case when value is null then null else least(value, clock_timestamp()) end;
end $$;
--> statement-breakpoint
-- The closed list of keys that audit details and email references may hold, each with the shape of
-- its value. Anything else is refused, so neither can become a place for names or free text.
create function rapt_typed_refs_ok(refs jsonb) returns boolean
language plpgsql immutable set search_path = pg_catalog, pg_temp as $$
declare
  k text;
  v jsonb;
  t text;
begin
  if jsonb_typeof(refs) is distinct from 'object' then
    return false;
  end if;
  for k, v in select * from jsonb_each(refs) loop
    t := v #>> '{}';
    if k = any (array['user_id', 'session_id', 'passkey_id', 'invite_id', 'approval_id', 'order_id', 'order_item_id',
        'customer_id', 'contact_id', 'payment_id', 'refund_id', 'dispute_id', 'event_id', 'print_job_id', 'mode_b_job_id',
        'copy_id', 'batch_id', 'edition_id', 'sku', 'receipt_id', 'reinstatement_id', 'reservation_id', 'content_id',
        'email_id', 'grant_id', 'request_id']) then
      if jsonb_typeof(v) <> 'string' or t !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$' then return false; end if;
    elsif k = any (array['role', 'kind', 'status', 'from_status', 'to_status', 'reason', 'copy_kind', 'line_was',
        'receipt_was', 'vendor', 'channel', 'decision', 'template', 'currency']) then
      if jsonb_typeof(v) <> 'string' or t !~ '^([a-z][a-z0-9_]{0,63}|[A-Z][A-Z_]{0,31})$' then return false; end if;
    elsif k = any (array['withdrawn_approvals', 'ended_sessions', 'removed_passkeys', 'suppressed', 'window_seconds',
        'count', 'quantity', 'attempt', 'attempts', 'line_number', 'amount_cents', 'order_generation', 'release_epoch',
        'release_rev', 'publication_rev', 'rights_rev', 'score', 'http_status']) then
      if jsonb_typeof(v) <> 'number' or t !~ '^-?[0-9]{1,12}$' then return false; end if;
    elsif k = any (array['automatic', 'retry', 'personalized']) then
      if jsonb_typeof(v) <> 'boolean' then return false; end if;
    else
      return false;
    end if;
  end loop;
  return true;
end $$;
--> statement-breakpoint
create function rapt_touch_updated_at() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  new.updated_at := clock_timestamp();
  return new;
end $$;
--> statement-breakpoint
create function rapt_append_only() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  perform public.rapt_refuse('append_only', format('%s is append-only: %s refused', tg_table_name, tg_op));
  return null;
end $$;
--> statement-breakpoint
create function rapt_no_delete() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  perform public.rapt_refuse('no_delete', format('%s rows are never removed: %s refused', tg_table_name, tg_op));
  return null;
end $$;
--> statement-breakpoint
create function rapt_audit_stamp() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if not rapt_typed_refs_ok(new.details) then
    perform rapt_refuse('audit_log_details_typed', 'audit details take listed keys with ids, codes and numbers only');
  end if;
  new.occurred_at := clock_timestamp();
  return new;
end $$;
--> statement-breakpoint

-- Orders: ACTIVE -> DELETING -> DELETED, one way, generation fence ---------------------------
create function rapt_orders_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  last_grant timestamptz;
begin
  if tg_op = 'INSERT' then
    if new.deletion_state <> 'ACTIVE' or new.order_generation <> 1 or new.in_flight_promotions <> 0 then
      perform rapt_refuse('orders_start_active', 'a new order starts ACTIVE at generation 1 with no promotions');
    end if;
    return new;
  end if;

  if new.id <> old.id or new.customer_id <> old.customer_id then
    perform rapt_refuse('orders_identity_frozen', 'an order cannot change its id or customer');
  end if;
  if old.paid_at is not null and new.paid_at is distinct from old.paid_at then
    perform rapt_refuse('orders_paid_at_frozen', 'paid_at is written once');
  end if;
  -- Stopping an order is always possible, and nothing leads from a stopped order back to a live one.
  if new.status <> old.status and new.status not in ('refunded', 'canceled', 'payment_failed') and not (case old.status
    when 'pending_payment' then new.status = 'paid'
    when 'paid' then new.status in ('generating', 'qa_flagged', 'printing', 'shipped')
    when 'generating' then new.status in ('qa_flagged', 'printing')
    when 'qa_flagged' then new.status in ('generating', 'printing')
    when 'printing' then new.status in ('qa_flagged', 'shipped')
    when 'shipped' then new.status = 'delivered'
    else false
  end) then
    perform rapt_refuse('orders_status_transition', format('an order cannot go from %s to %s', old.status, new.status));
  end if;

  -- First write wins, so two workers recording the same durable delete both succeed.
  new.durable_delete_recorded_at := coalesce(old.durable_delete_recorded_at, new.durable_delete_recorded_at);

  -- The counter moves one step at a time, through the two slot functions below, and never together
  -- with the deletion state: a deletion that wrote its own count could hide a promotion it raced with.
  if new.in_flight_promotions <> old.in_flight_promotions then
    if new.in_flight_promotions > old.in_flight_promotions and old.deletion_state <> 'ACTIVE' then
      perform rapt_refuse('orders_no_promotion_after_delete', 'no promotion can start once deletion has begun');
    end if;
    if abs(new.in_flight_promotions - old.in_flight_promotions) <> 1 or new.deletion_state <> old.deletion_state then
      perform rapt_refuse('orders_promotion_counter', 'the promotion counter changes only by taking or releasing one slot');
    end if;
  end if;

  if new.deletion_state = old.deletion_state then
    if new.order_generation <> old.order_generation then
      perform rapt_refuse('orders_generation_fence', 'order_generation changes only when deletion starts');
    end if;
    if new.deletion_started_at is distinct from old.deletion_started_at
       or new.deleted_at is distinct from old.deleted_at then
      perform rapt_refuse('orders_deletion_facts_frozen', 'recorded deletion facts cannot be rewritten');
    end if;
    if new.deletion_horizon_expires_at < old.deletion_horizon_expires_at then
      perform rapt_refuse('orders_horizon_monotonic', 'the deletion horizon cannot be shortened');
    end if;
    return new;
  end if;

  perform rapt_require_read_committed();
  if old.deletion_state = 'ACTIVE' and new.deletion_state = 'DELETING' then
    if new.order_generation <> old.order_generation + 1 then
      perform rapt_refuse('orders_generation_fence', 'starting deletion advances order_generation by exactly 1');
    end if;
    -- An upload grant issued just before deletion stays usable until it expires.
    select max(expires_at) into last_grant from staging_upload_grants where order_id = new.id;
    new.deletion_horizon_expires_at := greatest(new.deletion_horizon_expires_at, last_grant);
    return new;
  end if;

  if old.deletion_state = 'DELETING' and new.deletion_state = 'DELETED' then
    if new.order_generation <> old.order_generation then
      perform rapt_refuse('orders_generation_fence', 'order_generation is frozen once deletion has begun');
    end if;
    if new.deletion_started_at is distinct from old.deletion_started_at
       or new.deletion_horizon_expires_at is distinct from old.deletion_horizon_expires_at then
      perform rapt_refuse('orders_deletion_facts_frozen', 'recorded deletion facts cannot be rewritten');
    end if;
    if old.durable_delete_recorded_at is null then
      perform rapt_refuse('orders_durable_delete_first', 'the durable DELETE_ORDER must be recorded first');
    end if;
    if old.in_flight_promotions <> 0 then
      perform rapt_refuse('orders_promotions_drained', 'promotions are still in flight');
    end if;
    if clock_timestamp() < old.deletion_horizon_expires_at then
      perform rapt_refuse('orders_horizon_elapsed', 'the upload grant horizon has not elapsed');
    end if;
    if exists (select 1 from registered_media_copies
               where order_id = new.id and location = 'internal' and deleted_at is null) then
      perform rapt_refuse('orders_internal_copies_deleted', 'registered internal media copies are not marked deleted');
    end if;
    new.deleted_at := clock_timestamp();
    return new;
  end if;

  perform rapt_refuse('orders_deletion_transition',
    format('deletion state cannot go from %s to %s', old.deletion_state, new.deletion_state));
  return null;
end $$;
--> statement-breakpoint
create trigger orders_guard before insert or update on orders
  for each row execute function rapt_orders_guard();
--> statement-breakpoint
create function rapt_orders_purge_personal_data() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if new.deletion_state = 'DELETED' then
    delete from order_recipients where order_id = new.id;
  end if;
  -- Nothing but the deletion receipt is mailed about an order that is going away, and that one can
  -- only be queued once the order is DELETED. The outbox guard clears the address and references.
  update email_outbox set status = 'canceled' where order_id = new.id and status in ('pending', 'sending');
  return null;
end $$;
--> statement-breakpoint
create trigger orders_purge_personal_data after update of deletion_state on orders
  for each row when (new.deletion_state <> old.deletion_state)
  execute function rapt_orders_purge_personal_data();
--> statement-breakpoint
-- The only way for the application to change `in_flight_promotions` (it has no UPDATE on the column).
-- False means the promotion may not start: the order is unknown, being deleted or on a newer generation.
create function rapt_acquire_promotion_slot(target_order text, expected_generation integer) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  update orders set in_flight_promotions = in_flight_promotions + 1
    where id = target_order and deletion_state = 'ACTIVE' and order_generation = expected_generation;
  return found;
end $$;
--> statement-breakpoint
-- Possible in every state, so a promotion that began before a deletion can still finish. False when
-- no slot is taken.
create function rapt_release_promotion_slot(target_order text) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  update orders set in_flight_promotions = in_flight_promotions - 1
    where id = target_order and in_flight_promotions > 0;
  return found;
end $$;
--> statement-breakpoint
revoke execute on function rapt_acquire_promotion_slot(text, integer), rapt_release_promotion_slot(text) from public;
--> statement-breakpoint
-- Supabase grants every new function to its REST roles by name, so taking it from PUBLIC is not enough.
do $$
declare
  public_role text;
begin
  foreach public_role in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = public_role) then
      execute format('revoke execute on function rapt_acquire_promotion_slot(text, integer), rapt_release_promotion_slot(text) from %I', public_role);
    end if;
  end loop;
end $$;
--> statement-breakpoint
-- The one answer to "may this order be printed or played?": null for yes, otherwise the rule that
-- says no. Every guard that prints, plays or grants asks it, and a later migration that adds a reason
-- replaces this function instead of adding a second check. It locks the order, and refunds, disputes and
-- deletions take the same lock, so they wait for the caller. A restriction inserted directly does not
-- wait, and can appear before the caller commits.
create function rapt_order_block_reason(target_order text, generation integer) returns text
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  o orders%rowtype;
begin
  perform rapt_require_read_committed();
  select * into o from orders where id = target_order for no key update;
  if o.deletion_state is distinct from 'ACTIVE' then
    return 'order_must_be_active';
  end if;
  if generation is distinct from o.order_generation then
    return 'order_generation_stale';
  end if;
  if o.status not in ('paid', 'generating', 'qa_flagged', 'printing', 'shipped', 'delivered') or o.paid_at is null then
    return 'order_not_paid';
  end if;
  if exists (select 1 from payments p join payment_restrictions r on r.stripe_payment_intent_id = p.stripe_payment_intent_id
             where p.order_id = o.id) then
    return 'order_payment_restricted';
  end if;
  if (select coalesce(sum(amount_cents), 0) from payments where order_id = o.id and status = 'succeeded') < o.total_cents then
    return 'order_not_paid';
  end if;
  perform 1 from customers where id = o.customer_id and erased_at is null for share;
  if not found then
    return 'customer_erased';
  end if;
  return null;
end $$;
--> statement-breakpoint
create function rapt_require_eligible_order(target_order text, generation integer, what text) returns void
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  reason text := rapt_order_block_reason(target_order, generation);
begin
  if reason is not null then
    perform rapt_refuse(reason, format('%s refused: %s', what, replace(reason, '_', ' ')));
  end if;
end $$;
--> statement-breakpoint
-- Rows that may only be created for an ACTIVE order. The lock makes a concurrent deletion wait for
-- this insert, or this insert see the deletion. It is not FOR SHARE: registering an external copy
-- later in the same transaction needs the stronger lock, and two such upgrades would deadlock.
create function rapt_require_active_order() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  current_state text;
  current_generation integer;
begin
  select deletion_state, order_generation into current_state, current_generation
    from orders where id = new.order_id for no key update;
  if current_state is distinct from 'ACTIVE' then
    perform rapt_refuse('order_must_be_active',
      format('%s refused: the order is %s', tg_table_name, coalesce(current_state, 'unknown')));
  end if;
  -- Nested, because plpgsql resolves new.order_generation even when the first half is false.
  if tg_argv[0] = 'generation' then
    if new.order_generation <> current_generation then
      perform rapt_refuse('order_generation_stale', format('%s refused: stale order generation', tg_table_name));
    end if;
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger order_recipients_active before insert or update on order_recipients
  for each row execute function rapt_require_active_order('any');
--> statement-breakpoint
create trigger print_jobs_active before insert on print_jobs
  for each row execute function rapt_require_active_order('generation');
--> statement-breakpoint
create trigger staging_upload_grants_active before insert on staging_upload_grants
  for each row execute function rapt_require_active_order('generation');
--> statement-breakpoint
create trigger mode_b_jobs_active before insert on mode_b_jobs
  for each row execute function rapt_require_active_order('generation');
--> statement-breakpoint
-- Copies found elsewhere can be registered at any time; new internal copies cannot.
create trigger registered_media_copies_active before insert on registered_media_copies
  for each row when (new.location = 'internal') execute function rapt_require_active_order('generation');
--> statement-breakpoint
create function rapt_media_copy_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.location <> 'internal' and new.deleted_at is not null then
      perform rapt_refuse('registered_media_copies_confirmation', 'register the copy, then insert its confirmation');
    end if;
    return new;
  end if;
  if (new.id, new.order_id, new.order_generation, new.location, new.reference, new.registered_at)
     is distinct from (old.id, old.order_id, old.order_generation, old.location, old.reference, old.registered_at) then
    perform rapt_refuse('registered_media_copies_frozen', 'a registered copy cannot be re-pointed');
  end if;
  if new.deleted_at is distinct from old.deleted_at then
    if old.deleted_at is not null then
      perform rapt_refuse('registered_media_copies_frozen', 'a deleted copy cannot come back');
    end if;
    if new.location <> 'internal' and not exists (
      select 1 from copy_deletion_confirmations where copy_id = new.id and confirmed_at = new.deleted_at
    ) then
      perform rapt_refuse('registered_media_copies_confirmation', 'a copy elsewhere is gone only once its own deletion is confirmed');
    end if;
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger registered_media_copies_guard before insert or update on registered_media_copies
  for each row execute function rapt_media_copy_guard();
--> statement-breakpoint
create function rapt_mode_b_jobs_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  current_state text;
  current_generation integer;
begin
  if tg_op = 'DELETE' then
    select deletion_state into current_state from orders where id = old.order_id for no key update;
    if current_state = 'ACTIVE' then
      perform rapt_refuse('mode_b_jobs_history', 'job history is removed only while its order is being deleted');
    end if;
    return old;
  end if;
  if tg_op = 'INSERT' then
    if new.status <> 'queued' then
      perform rapt_refuse('mode_b_jobs_start_queued', 'a job starts as queued');
    end if;
    return new;
  end if;
  if (new.id, new.order_id, new.order_generation, new.attempt, new.staging_key)
     is distinct from (old.id, old.order_id, old.order_generation, old.attempt, old.staging_key) then
    perform rapt_refuse('mode_b_jobs_frozen', 'a job cannot be moved to another order, generation or attempt');
  end if;
  if new.status <> old.status then
    if old.status in ('promoted', 'cancelled', 'rejected_stale') then
      perform rapt_refuse('mode_b_jobs_terminal', format('a %s job is final', old.status));
    end if;
    -- Stopping is always possible. Artwork is promoted only after it passed QA.
    if new.status not in ('cancelled', 'rejected_stale', 'failed') and not (case old.status
      when 'queued' then new.status = 'running'
      when 'running' then new.status in ('queued', 'qa_passed', 'qa_flagged')
      when 'qa_passed' then new.status in ('qa_flagged', 'promoted')
      when 'qa_flagged' then new.status = 'qa_passed'
      when 'failed' then new.status = 'queued'
      else false
    end) then
      perform rapt_refuse('mode_b_jobs_transition', format('a job cannot go from %s to %s', old.status, new.status));
    end if;
    if new.status <> 'running' then
      new.lease_owner := null;
      new.lease_expires_at := null;
    end if;
  end if;
  if new.status not in ('cancelled', 'rejected_stale', 'failed')
     and (new.status, new.lease_owner, new.lease_expires_at) is distinct from (old.status, old.lease_owner, old.lease_expires_at) then
    perform rapt_require_read_committed();
    select deletion_state, order_generation into current_state, current_generation
      from orders where id = new.order_id for no key update;
    if current_state is distinct from 'ACTIVE' then
      perform rapt_refuse('order_must_be_active', format('the order is %s; cancel or reject the job', current_state));
    end if;
    if new.order_generation <> current_generation then
      perform rapt_refuse('order_generation_stale', 'the order moved on; reject the job as stale');
    end if;
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger mode_b_jobs_guard before insert or update or delete on mode_b_jobs
  for each row execute function rapt_mode_b_jobs_guard();
--> statement-breakpoint

-- Payments -----------------------------------------------------------------------------------
create function rapt_payments_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if (new.id, new.order_id, new.stripe_payment_intent_id)
     is distinct from (old.id, old.order_id, old.stripe_payment_intent_id) then
    perform rapt_refuse('payments_frozen', 'a payment cannot move to another order or intent');
  end if;
  if old.stripe_charge_id is not null and new.stripe_charge_id is distinct from old.stripe_charge_id then
    perform rapt_refuse('payments_frozen', 'stripe_charge_id is written once');
  end if;
  if old.status = 'succeeded' and (new.status, new.amount_cents, new.currency)
     is distinct from (old.status, old.amount_cents, old.currency) then
    perform rapt_refuse('payments_succeeded_final', 'a succeeded payment is final; record a refund instead');
  end if;
  -- A failed attempt can be tried again on the same intent. A canceled intent cannot be paid.
  if new.status <> old.status and not (case old.status
    when 'pending' then true
    when 'failed' then true
    else false
  end) then
    perform rapt_refuse('payments_transition', format('a payment cannot go from %s to %s', old.status, new.status));
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger payments_guard before update on payments
  for each row execute function rapt_payments_guard();
--> statement-breakpoint
create function rapt_refunds_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  payment_order text;
  paid integer;
  payment_status text;
  refunded bigint;
begin
  if tg_op = 'UPDATE' then
    if (new.id, new.payment_id, new.amount_cents, new.idempotency_key)
       is distinct from (old.id, old.payment_id, old.amount_cents, old.idempotency_key) then
      perform rapt_refuse('refunds_frozen', 'a refund cannot change its payment, amount or idempotency key');
    end if;
    if old.stripe_refund_id is not null and new.stripe_refund_id is distinct from old.stripe_refund_id then
      perform rapt_refuse('refunds_frozen', 'stripe_refund_id is written once');
    end if;
    -- Failed or canceled can still turn out to have succeeded. The other way round needs a new record.
    if new.status <> old.status and not (case old.status
      when 'pending' then true
      when 'requires_action' then true
      when 'failed' then new.status = 'succeeded'
      when 'canceled' then new.status = 'succeeded'
      else false
    end) then
      perform rapt_refuse('refunds_transition', format('a refund cannot go from %s to %s', old.status, new.status));
    end if;
  end if;
  -- The order first, like everything that prints or plays, so neither can miss the other. The lock
  -- on the payment serialises concurrent refunds of it.
  perform rapt_require_read_committed();
  select order_id into payment_order from payments where id = new.payment_id;
  perform 1 from orders where id = payment_order for no key update;
  select amount_cents, status into paid, payment_status from payments where id = new.payment_id for no key update;
  if payment_status is distinct from 'succeeded' then
    perform rapt_refuse('refunds_need_succeeded_payment', 'only a succeeded payment can be refunded');
  end if;
  if new.status in ('pending', 'requires_action', 'succeeded') then
    select coalesce(sum(amount_cents), 0) into refunded from refunds
      where payment_id = new.payment_id and id <> new.id
        and status in ('pending', 'requires_action', 'succeeded');
    if refunded + new.amount_cents > paid then
      perform rapt_refuse('refunds_within_payment', 'refunds cannot exceed the payment');
    end if;
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger refunds_guard before insert or update on refunds
  for each row execute function rapt_refunds_guard();
--> statement-breakpoint
-- From the moment refunds of the whole payment are under way, the payment is restricted for good. A
-- refund that later fails does not lift it: nothing here restores by itself.
create function rapt_refunds_restrict() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  insert into payment_restrictions (id, stripe_payment_intent_id, kind, provider_ref, reason_code)
    select 'prs_' || new.id, p.stripe_payment_intent_id, 'refund', new.id, new.reason_code from payments p
    where p.id = new.payment_id and p.amount_cents <= (
      select sum(r.amount_cents) from refunds r
      where r.payment_id = p.id and r.status in ('pending', 'requires_action', 'succeeded'))
    on conflict do nothing;
  return null;
end $$;
--> statement-breakpoint
create trigger refunds_restrict after insert or update of status on refunds
  for each row when (new.status in ('pending', 'requires_action', 'succeeded')) execute function rapt_refunds_restrict();
--> statement-breakpoint
create function rapt_disputes_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    if (new.id, new.payment_id, new.stripe_dispute_id) is distinct from (old.id, old.payment_id, old.stripe_dispute_id) then
      perform rapt_refuse('disputes_frozen', 'a dispute cannot move to another payment');
    end if;
    -- An inquiry can become a chargeback at any time. A decided chargeback stays decided.
    if new.status <> old.status and (old.status in ('won', 'lost', 'prevented')
        or (new.status like 'warning\_%' and old.status not like 'warning\_%')
        or (old.status = 'warning_closed' and new.status like 'warning\_%')) then
      perform rapt_refuse('disputes_transition', format('a dispute cannot go from %s to %s', old.status, new.status));
    end if;
    return new;
  end if;
  perform 1 from orders where id = (select order_id from payments where id = new.payment_id) for no key update;
  return new;
end $$;
--> statement-breakpoint
create trigger disputes_guard before insert or update on disputes
  for each row execute function rapt_disputes_guard();
--> statement-breakpoint
-- Any dispute restricts its payment for good, an inquiry and a won one included.
create function rapt_disputes_restrict() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  insert into payment_restrictions (id, stripe_payment_intent_id, kind, provider_ref, reason_code)
    select 'prs_' || new.id, p.stripe_payment_intent_id, 'dispute', new.stripe_dispute_id, new.reason_code
      from payments p where p.id = new.payment_id
    on conflict do nothing;
  return null;
end $$;
--> statement-breakpoint
create trigger disputes_restrict after insert on disputes
  for each row execute function rapt_disputes_restrict();
--> statement-breakpoint

-- Inventory: quantities change only through movements and reservations ------------------------
-- rapt_app has no UPDATE on the two quantity columns (see the grants below). The two apply
-- functions run as their owner instead, and nobody else may attach them to a table of their own.
create function rapt_inventory_quantity_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.on_hand_qty <> 0 or new.reserved_qty <> 0 then
      perform rapt_refuse('print_inventory_quantities_derived', 'a new SKU starts at 0; insert a received movement');
    end if;
    return new;
  end if;
  -- Depth 1 is a direct UPDATE; the movement and reservation triggers run it at depth 2 or more.
  if (new.on_hand_qty, new.reserved_qty) is distinct from (old.on_hand_qty, old.reserved_qty)
     and pg_trigger_depth() < 2 then
    perform rapt_refuse('print_inventory_quantities_derived',
      'change stock through inventory_movements or inventory_reservations');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger print_inventory_quantity_guard before insert or update on print_inventory
  for each row execute function rapt_inventory_quantity_guard();
--> statement-breakpoint
create function rapt_apply_inventory_movement() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  update print_inventory set on_hand_qty = on_hand_qty + new.delta
    where sku = new.sku and stock_mode = 'physical_stock';
  if not found then
    perform rapt_refuse('inventory_physical_stock_only', 'only physical_stock SKUs have stock');
  end if;
  return null;
end $$;
--> statement-breakpoint
revoke execute on function rapt_apply_inventory_movement() from public;
--> statement-breakpoint
create trigger inventory_movements_apply after insert on inventory_movements
  for each row execute function rapt_apply_inventory_movement();
--> statement-breakpoint
create function rapt_apply_inventory_reservation() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.status <> 'held' then
      perform rapt_refuse('inventory_reservations_start_held', 'a reservation starts as held');
    end if;
    update print_inventory set reserved_qty = reserved_qty + new.quantity
      where sku = new.sku and stock_mode = 'physical_stock';
    if not found then
      perform rapt_refuse('inventory_physical_stock_only', 'only physical_stock SKUs are reserved');
    end if;
    return null;
  end if;
  if (new.id, new.sku, new.reference, new.quantity)
     is distinct from (old.id, old.sku, old.reference, old.quantity) then
    perform rapt_refuse('inventory_reservations_frozen', 'release a reservation and make a new one');
  end if;
  if old.status <> 'held' and (new.settled_at, new.expires_at, new.created_at)
     is distinct from (old.settled_at, old.expires_at, old.created_at) then
    perform rapt_refuse('inventory_reservations_final', format('a %s reservation is final', old.status));
  end if;
  if new.status = old.status then
    return null;
  end if;
  if old.status <> 'held' then
    perform rapt_refuse('inventory_reservations_final', format('a %s reservation is final', old.status));
  end if;
  update print_inventory set reserved_qty = reserved_qty - old.quantity where sku = old.sku;
  if new.status = 'committed' then
    insert into inventory_movements (id, sku, delta, kind, idempotency_key)
      values ('mov_' || new.id, new.sku, -new.quantity, 'sold', 'reservation:' || new.id);
  end if;
  return null;
end $$;
--> statement-breakpoint
revoke execute on function rapt_apply_inventory_reservation() from public;
--> statement-breakpoint
create trigger inventory_reservations_apply after insert or update on inventory_reservations
  for each row execute function rapt_apply_inventory_reservation();
--> statement-breakpoint

-- Print: one open job per order line across all vendors ----------------------------------------
create function rapt_print_job_items_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  job_id text := case when tg_op = 'DELETE' then old.print_job_id else new.print_job_id end;
  job_status text;
begin
  perform rapt_require_read_committed();
  if tg_op = 'UPDATE' then
    if (new.print_job_id, new.order_item_id, new.order_id)
       is distinct from (old.print_job_id, old.order_item_id, old.order_id) then
      perform rapt_refuse('print_job_items_frozen', 'a printed line cannot move to another job or order');
    end if;
  end if;
  -- FOR SHARE makes a concurrent submission wait, so it always sees the final set of lines.
  select status into job_status from print_jobs where id = job_id for share;
  if job_status is distinct from 'queued' then
    perform rapt_refuse('print_job_items_frozen', 'the lines of a submitted print job cannot change');
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  perform 1 from order_items where id = new.order_item_id for no key update;
  if exists (
    select 1 from print_job_items i join print_jobs j on j.id = i.print_job_id
    where i.order_item_id = new.order_item_id and i.print_job_id <> new.print_job_id
      and j.status in ('queued', 'submitting', 'accepted', 'in_production')
  ) then
    perform rapt_refuse('print_item_single_open_job', 'this order line is already in an open print job');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger print_job_items_active before insert on print_job_items
  for each row execute function rapt_require_active_order('any');
--> statement-breakpoint
create trigger print_job_items_guard before insert or update or delete on print_job_items
  for each row execute function rapt_print_job_items_guard();
--> statement-breakpoint
create function rapt_print_jobs_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.status <> 'queued' or new.attempts <> 0 then
      perform rapt_refuse('print_jobs_start_queued', 'a print job starts as queued, with no attempts');
    end if;
    return new;
  end if;
  if (new.id, new.order_id, new.order_generation, new.vendor, new.idempotency_key)
     is distinct from (old.id, old.order_id, old.order_generation, old.vendor, old.idempotency_key) then
    perform rapt_refuse('print_jobs_frozen', 'a print job cannot change order, vendor or idempotency key');
  end if;
  if old.vendor_order_id is not null and new.vendor_order_id is distinct from old.vendor_order_id then
    perform rapt_refuse('print_jobs_frozen', 'vendor_order_id is written once');
  end if;
  if old.status <> 'queued' and new.fulfillment_mode <> old.fulfillment_mode then
    perform rapt_refuse('print_jobs_frozen', 'a submitted print job cannot change how it is fulfilled');
  end if;
  if new.status <> old.status then
    if old.status in ('delivered', 'cancelled', 'failed') then
      perform rapt_refuse('print_jobs_terminal', format('a %s print job is final; create a new job', old.status));
    end if;
    -- After a timeout the vendor may have the job. Back in the queue its lines could change under the
    -- same idempotency key, and an acceptance that arrives after a deletion began would be refused.
    if old.status = 'submitting' and new.status = 'queued' then
      perform rapt_refuse('print_jobs_no_requeue', 'the vendor may have this job; retry it from submitting');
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
      perform rapt_refuse('print_jobs_transition', format('a print job cannot go from %s to %s', old.status, new.status));
    end if;
  end if;
  if new.attempts < old.attempts then
    perform rapt_refuse('print_jobs_attempts', 'attempts never goes down');
  end if;
  if new.status <> 'submitting' then
    new.lease_owner := null;
    new.lease_expires_at := null;
    return new;
  end if;

  -- A claim: the first attempt, or another one. Its holder may move only the expiry of its own lease.
  if old.status = 'queued' or new.attempts <> old.attempts or new.lease_owner is distinct from old.lease_owner then
    if new.attempts <> old.attempts + 1 then
      perform rapt_refuse('print_jobs_attempts', 'each submission raises attempts by one');
    end if;
    if old.status = 'submitting' and old.lease_expires_at > clock_timestamp() then
      perform rapt_refuse('print_jobs_lease_held', 'another worker is submitting this job');
    end if;
    perform rapt_require_eligible_order(new.order_id, new.order_generation, 'print submission');
    if not exists (select 1 from print_job_items where print_job_id = new.id) then
      perform rapt_refuse('print_jobs_need_items', 'a print job needs at least one line before it is submitted');
    end if;
    -- Lock first, then look. A claim gives way instead of waiting: it already holds the job, which the
    -- transaction that is withdrawing the edition may be about to cancel.
    begin
      perform 1 from edition_pointers where edition_id in (
        select l.edition_id from print_job_items i join order_items l on l.id = i.order_item_id where i.print_job_id = new.id
      ) order by edition_id for share nowait;
    exception when lock_not_available then
      raise exception using errcode = 'serialization_failure', message = 'an edition in this job is being changed; claim the job again';
    end;
    if exists (select 1 from print_job_items i join order_items l on l.id = i.order_item_id
               join edition_pointers e on e.edition_id = l.edition_id
               where i.print_job_id = new.id and e.status <> 'active' and e.restricted_at is not null) then
      perform rapt_refuse('print_jobs_edition_restricted', 'an edition in this job was withdrawn; cancel the job');
    end if;
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger print_jobs_guard before insert or update on print_jobs
  for each row execute function rapt_print_jobs_guard();
--> statement-breakpoint
-- What a vendor was asked to make stays as it was asked: not the line, and while the vendor is
-- working on it not the address either.
create function rapt_order_items_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if (new.id, new.order_id, new.sku, new.edition_id, new.quantity, new.personalized)
     is not distinct from (old.id, old.order_id, old.sku, old.edition_id, old.quantity, old.personalized) then
    return new;
  end if;
  perform rapt_require_read_committed();
  perform 1 from orders where id = old.order_id for no key update;
  if exists (select 1 from print_job_items i join print_jobs j on j.id = i.print_job_id
             where i.order_item_id = old.id and j.status not in ('queued', 'cancelled', 'failed')) then
    perform rapt_refuse('order_items_frozen', 'this line was submitted to a print vendor');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger order_items_guard before update on order_items
  for each row execute function rapt_order_items_guard();
--> statement-breakpoint
create function rapt_order_recipients_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  -- `order_recipients_active` has already locked the order.
  perform rapt_require_read_committed();
  if exists (select 1 from print_jobs where order_id = new.order_id and status in ('submitting', 'accepted', 'in_production')) then
    perform rapt_refuse('order_recipients_frozen', 'a print vendor is working with this address; cancel that job first');
  end if;
  perform 1 from customers c join orders o on o.customer_id = c.id
    where o.id = new.order_id and c.erased_at is null for share of c;
  if not found then
    perform rapt_refuse('customer_erased', 'nothing personal is stored for an erased customer');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger order_recipients_guard before insert or update on order_recipients
  for each row execute function rapt_order_recipients_guard();
--> statement-breakpoint

-- Edition pointers and approvals ---------------------------------------------------------------
create function rapt_edition_pointer_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if new.edition_id <> old.edition_id
     or new.publication_rev < old.publication_rev
     or new.rights_rev < old.rights_rev
     or new.release_epoch < old.release_epoch then
    perform rapt_refuse('edition_pointers_monotonic', 'edition revisions and the release epoch only move forward');
  end if;
  if new.bundle_sha256 <> old.bundle_sha256 and new.publication_rev = old.publication_rev then
    perform rapt_refuse('edition_pointers_monotonic', 'a new bundle needs a new publication_rev');
  end if;
  if new.design_id <> old.design_id then
    perform rapt_refuse('edition_pointers_frozen', 'an edition cannot change its design');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger edition_pointers_guard before update on edition_pointers
  for each row execute function rapt_edition_pointer_guard();
--> statement-breakpoint
create function rapt_reinstatement_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  perform 1 from auth_users where id = new.decided_by and role = 'owner' and disabled_at is null for share;
  if not found then
    perform rapt_refuse('reinstatements_current_owner', 'only an enabled owner can decide to reinstate');
  end if;
  new.created_at := clock_timestamp();
  new.transaction_id := pg_current_xact_id()::text;
  return new;
end $$;
--> statement-breakpoint
create trigger reinstatements_guard before insert on reinstatements
  for each row execute function rapt_reinstatement_guard();
--> statement-breakpoint
-- Editions and cards share one rule. Restricting (`pending_durable`, `withdrawn`) is always possible.
-- Coming back from a restriction needs an owner's decision, newer than it, from this transaction. A
-- row created as `pending_durable` was never on, so its first activation is an ordinary publication.
create function rapt_restriction_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  subject text := case when tg_argv[0] = 'edition' then to_jsonb(new) ->> 'edition_id' else to_jsonb(new) ->> 'copy_id' end;
begin
  if tg_op = 'INSERT' then
    new.restricted_at := case when new.status = 'withdrawn' then clock_timestamp() end;
    return new;
  end if;
  new.restricted_at := old.restricted_at;
  if new.status = old.status then
    return new; -- rapt_restricted_again handles a status that was written once more
  end if;
  if new.status = 'withdrawn' or old.status = 'active' then
    new.restricted_at := clock_timestamp();
    return new;
  end if;
  if old.restricted_at is not null and not exists (
    select 1 from reinstatements where subject_kind = tg_argv[0] and subject_id = subject
      and created_at > old.restricted_at and transaction_id = pg_current_xact_id()::text
  ) then
    perform rapt_refuse('reinstatement_required', format('this %s is restricted; an owner must reinstate it', tg_argv[0]));
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger edition_pointers_restriction before insert or update on edition_pointers
  for each row execute function rapt_restriction_guard('edition');
--> statement-breakpoint
create trigger card_entitlements_restriction before insert or update on card_entitlements
  for each row execute function rapt_restriction_guard('copy');
--> statement-breakpoint
-- Restricting something that is already off is a new decision, so an older reinstatement no longer
-- counts. An update of other columns is not. These run after the two triggers above (by name).
create function rapt_restricted_again() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  new.restricted_at := clock_timestamp();
  return new;
end $$;
--> statement-breakpoint
create trigger edition_pointers_restriction_again before update of status on edition_pointers
  for each row when (new.status = old.status and old.status <> 'active' and old.restricted_at is not null)
  execute function rapt_restricted_again();
--> statement-breakpoint
create trigger card_entitlements_restriction_again before update of status on card_entitlements
  for each row when (new.status = old.status and old.status <> 'active' and old.restricted_at is not null)
  execute function rapt_restricted_again();
--> statement-breakpoint
create function rapt_card_entitlement_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    if (new.copy_id, new.order_id, new.order_item_id, new.order_generation, new.edition_id, new.batch_id, new.key_id, new.secret_hmac_hex)
       is distinct from
       (old.copy_id, old.order_id, old.order_item_id, old.order_generation, old.edition_id, old.batch_id, old.key_id, old.secret_hmac_hex) then
      perform rapt_refuse('card_entitlements_frozen', 'a card cannot change what it is or which order it belongs to');
    end if;
    -- Turning the card on, or pointing it at personal media. Turning either off needs nothing.
    if new.order_id is not null and (
         (new.status = 'active' and old.status <> 'active')
         or (new.personalized_media_prefix is not null
             and new.personalized_media_prefix is distinct from old.personalized_media_prefix)) then
      perform rapt_require_eligible_order(new.order_id, new.order_generation, 'activation');
    end if;
    return new;
  end if;
  if new.order_id is not null and (new.status = 'active' or new.personalized_media_prefix is not null) then
    perform rapt_require_eligible_order(new.order_id, new.order_generation, 'activation');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger card_entitlements_active before insert on card_entitlements
  for each row when (new.order_id is not null) execute function rapt_require_active_order('generation');
--> statement-breakpoint
create trigger card_entitlements_guard before insert or update on card_entitlements
  for each row execute function rapt_card_entitlement_guard();
--> statement-breakpoint
-- True while the approver is an enabled owner who still has the passkey that signed. The locks make
-- disabling a person or removing a passkey wait for this transaction, or this one see it.
create function rapt_approver_is_current(approver text, assertion jsonb) returns boolean
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  perform rapt_require_read_committed();
  perform 1 from auth_users where id = approver and role = 'owner' and disabled_at is null for share;
  if not found then
    return false;
  end if;
  perform 1 from auth_passkeys
    where user_id = approver and credential_id = assertion ->> 'credentialId' for key share;
  return found;
end $$;
--> statement-breakpoint
create function rapt_publication_approval_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.status <> 'proposed' then
      perform rapt_refuse('publication_approvals_start_proposed', 'an approval starts as a proposal');
    end if;
    return new;
  end if;
  if old.status = 'approved' and new.status = 'revoked' then
    if (to_jsonb(new) - array['status', 'revoked_at', 'revoked_by'])
       is distinct from (to_jsonb(old) - array['status', 'revoked_at', 'revoked_by']) then
      perform rapt_refuse('publication_approvals_envelope_frozen', 'a revocation changes nothing else');
    end if;
    -- A consumption in progress holds this row FOR SHARE, so by now it has committed or gone.
    perform rapt_require_read_committed();
    if exists (select 1 from consumed_approvals where approval_id = new.approval_id) then
      perform rapt_refuse('publication_approvals_consumed', 'a spent approval cannot be withdrawn');
    end if;
    new.revoked_at := clock_timestamp();
    return new;
  end if;
  if old.status <> 'proposed' or new.status = 'revoked' then
    perform rapt_refuse('publication_approvals_final', format('a %s approval cannot change', old.status));
  end if;
  if (new.approval_id, new.edition_id, new.release_epoch, new.git_sha, new.deployment_id, new.env_config_digest,
      new.bundle_sha256, new.release_rev, new.rights_rev, new.receipt_id, new.pre_signed_rollback_targets,
      new.nonce, new.proposer_id, new.proposed_at)
     is distinct from
     (old.approval_id, old.edition_id, old.release_epoch, old.git_sha, old.deployment_id, old.env_config_digest,
      old.bundle_sha256, old.release_rev, old.rights_rev, old.receipt_id, old.pre_signed_rollback_targets,
      old.nonce, old.proposer_id, old.proposed_at) then
    perform rapt_refuse('publication_approvals_envelope_frozen', 'the proposed envelope cannot change');
  end if;
  if new.status = 'approved' then
    new.decided_at := clock_timestamp();
    if not rapt_approver_is_current(new.approver_id, new.signature) then
      perform rapt_refuse('publication_approvals_current_owner', 'only an enabled owner can approve, with a passkey they still have');
    end if;
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger publication_approvals_guard before insert or update on publication_approvals
  for each row execute function rapt_publication_approval_guard();
--> statement-breakpoint
create function rapt_consume_approval_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  approval_status text;
  approval_expiry timestamptz;
  approver text;
  assertion jsonb;
begin
  select status, expires_at, approver_id, signature into approval_status, approval_expiry, approver, assertion
    from publication_approvals where approval_id = new.approval_id for share;
  if approval_status is distinct from 'approved' then
    perform rapt_refuse('consumed_approvals_must_be_approved', 'this approval is not approved, or was withdrawn');
  end if;
  if not rapt_approver_is_current(approver, assertion) then
    perform rapt_refuse('consumed_approvals_approver_current', 'the approver is no longer an enabled owner with that passkey');
  end if;
  new.consumed_at := clock_timestamp();
  if new.consumed_at >= approval_expiry then
    perform rapt_refuse('consumed_approvals_not_expired', 'this approval has expired');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger consumed_approvals_guard before insert on consumed_approvals
  for each row execute function rapt_consume_approval_guard();
--> statement-breakpoint

-- Deletion receipts ----------------------------------------------------------------------------
create function rapt_deletion_receipt_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  current_state text;
  current_generation integer;
begin
  -- Everything about one order's copies and receipt takes this lock first.
  perform rapt_require_read_committed();
  perform 1 from orders where id = new.order_id for no key update;
  if tg_op = 'INSERT' then
    select deletion_state, order_generation into current_state, current_generation from orders where id = new.order_id;
    if current_state is distinct from 'DELETED' or current_generation <> new.order_generation then
      perform rapt_refuse('deletion_receipts_after_deletion', 'a receipt needs a DELETED order at the same generation');
    end if;
    new.internal_prefix_empty_verified_at := rapt_not_future(new.internal_prefix_empty_verified_at, 'the empty-prefix check');
    new.finalized_at := rapt_not_future(new.finalized_at, 'finalisation');
    return new;
  end if;
  if (new.receipt_id, new.order_id, new.order_generation, new.issued_at)
     is distinct from (old.receipt_id, old.order_id, old.order_generation, old.issued_at) then
    perform rapt_refuse('deletion_receipts_frozen', 'an issued receipt cannot be rewritten');
  end if;
  if old.status = 'FINAL' and (new.status, new.finalized_at, new.internal_prefix_empty_verified_at)
     is distinct from (old.status, old.finalized_at, old.internal_prefix_empty_verified_at) then
    -- A line can only become outstanding again when a copy is registered.
    if new.status <> 'PROVISIONAL' or new.internal_prefix_empty_verified_at <> old.internal_prefix_empty_verified_at or not exists (
      select 1 from deletion_external_copies where receipt_id = new.receipt_id and status = 'outstanding'
    ) then
      perform rapt_refuse('deletion_receipts_final', 'a FINAL receipt changes only when another copy is found');
    end if;
  end if;
  if new.internal_prefix_empty_verified_at <> old.internal_prefix_empty_verified_at then
    if new.internal_prefix_empty_verified_at < old.internal_prefix_empty_verified_at then
      perform rapt_refuse('deletion_receipts_frozen', 'a later check can replace an earlier one, not the other way round');
    end if;
    new.internal_prefix_empty_verified_at := rapt_not_future(new.internal_prefix_empty_verified_at, 'the empty-prefix check');
  end if;
  if new.finalized_at is distinct from old.finalized_at then
    new.finalized_at := rapt_not_future(new.finalized_at, 'finalisation');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger deletion_receipts_guard before insert or update on deletion_receipts
  for each row execute function rapt_deletion_receipt_guard();
--> statement-breakpoint
create function rapt_deletion_copy_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  receipt_order text;
begin
  perform rapt_require_read_committed();
  select order_id into receipt_order from deletion_receipts where receipt_id = new.receipt_id;
  perform 1 from orders where id = receipt_order for no key update;
  if tg_op = 'UPDATE' then
    if (new.receipt_id, new.copy_kind) is distinct from (old.receipt_id, old.copy_kind) then
      perform rapt_refuse('deletion_external_copies_frozen', 'a copy row cannot move');
    end if;
    if new.status = old.status and old.status <> 'outstanding' and new is distinct from old then
      perform rapt_refuse('deletion_external_copies_frozen', format('a %s line cannot be rewritten', old.status));
    end if;
    if new.status <> old.status and not (old.status = 'outstanding' and new.status = 'confirmed') then
      if new.status <> 'outstanding' or not exists (
        select 1 from registered_media_copies
        where order_id = receipt_order and location = new.copy_kind
          and (old.status = 'not_applicable' or deleted_at is null)
      ) then
        perform rapt_refuse('deletion_external_copies_transition',
          format('a copy cannot go from %s to %s', old.status, new.status));
      end if;
    end if;
  end if;
  new.confirmed_at := rapt_not_future(new.confirmed_at, 'a confirmation');
  return new;
end $$;
--> statement-breakpoint
create trigger deletion_external_copies_guard before insert or update on deletion_external_copies
  for each row execute function rapt_deletion_copy_guard();
--> statement-breakpoint
-- One confirmation, one named copy. A line is confirmed only when every copy registered there has its
-- own (checked at COMMIT), so an answer about one copy never stands for another.
create function rapt_copy_confirmation_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  copy registered_media_copies%rowtype;
begin
  perform rapt_require_read_committed();
  select * into copy from registered_media_copies where id = new.copy_id;
  perform 1 from orders where id = copy.order_id for no key update;
  if copy.location is not distinct from 'internal' then
    perform rapt_refuse('copy_confirmations_external_only', 'an internal copy is marked deleted directly');
  end if;
  new.confirmed_at := rapt_not_future(new.confirmed_at, 'a confirmation');
  -- Callers may only have milliseconds.
  if new.confirmed_at < date_trunc('milliseconds', copy.registered_at) then
    perform rapt_refuse('copy_confirmations_after_registration', 'a confirmation given before the copy was found does not cover it');
  end if;
  new.recorded_at := clock_timestamp();
  return new;
end $$;
--> statement-breakpoint
create trigger copy_deletion_confirmations_guard before insert on copy_deletion_confirmations
  for each row execute function rapt_copy_confirmation_guard();
--> statement-breakpoint
create function rapt_copy_confirmed() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  update registered_media_copies set deleted_at = new.confirmed_at where id = new.copy_id;
  return null;
end $$;
--> statement-breakpoint
create trigger copy_deletion_confirmations_apply after insert on copy_deletion_confirmations
  for each row execute function rapt_copy_confirmed();
--> statement-breakpoint
-- A copy outside Plane C can be found at any time, including after the receipt was issued. The
-- receipt then says so again, instead of the fact being refused or the receipt staying wrong.
create function rapt_external_copy_lock_order() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  perform rapt_require_read_committed();
  perform 1 from orders where id = new.order_id for no key update;
  new.registered_at := clock_timestamp(); -- after the lock, so it can be compared with a confirmation
  return new;
end $$;
--> statement-breakpoint
create trigger registered_media_copies_external_lock before insert on registered_media_copies
  for each row when (new.location <> 'internal') execute function rapt_external_copy_lock_order();
--> statement-breakpoint
create function rapt_external_copy_reopens_receipt() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  receipt text;
  receipt_status text;
  line_status text;
begin
  select r.receipt_id, r.status, c.status into receipt, receipt_status, line_status
    from deletion_receipts r join deletion_external_copies c on c.receipt_id = r.receipt_id
    where r.order_id = new.order_id and c.copy_kind = new.location;
  if line_status is null or line_status = 'outstanding' then
    return null;
  end if;
  insert into audit_log (actor_id, actor_kind, action, outcome, target_type, target_id, details)
    values ('database', 'system', 'deletion_receipt.reopen', 'allowed', 'deletion_receipt', receipt,
      jsonb_build_object('copy_kind', new.location, 'line_was', line_status, 'receipt_was', receipt_status));
  -- What the line and the receipt said before is in deletion_receipt_revisions.
  update deletion_external_copies set status = 'outstanding', confirmed_at = null, confirmed_by = null, evidence_ref = null
    where receipt_id = receipt and copy_kind = new.location;
  update deletion_receipts set status = 'PROVISIONAL', finalized_at = null
    where receipt_id = receipt and status = 'FINAL';
  return null;
end $$;
--> statement-breakpoint
create trigger registered_media_copies_reopen_receipt after insert on registered_media_copies
  for each row when (new.location <> 'internal') execute function rapt_external_copy_reopens_receipt();
--> statement-breakpoint
-- Runs as its owner, because the application may read revisions but never write them.
create function rapt_deletion_receipt_consistent() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  receipt deletion_receipts%rowtype;
  receipt_order text;
  copies integer;
  outstanding integer;
  evidence jsonb;
  latest deletion_receipt_revisions%rowtype;
begin
  perform rapt_require_read_committed();
  select order_id into receipt_order from deletion_receipts where receipt_id = new.receipt_id;
  -- Serialises confirmations with each other and with a copy being registered.
  perform 1 from orders where id = receipt_order for no key update;
  select * into receipt from deletion_receipts where receipt_id = new.receipt_id;
  select count(*), count(*) filter (where status = 'outstanding') into copies, outstanding
    from deletion_external_copies where receipt_id = new.receipt_id;
  if copies <> 3 then
    perform rapt_refuse('deletion_receipts_all_copies', 'a receipt needs one row for each of the three external copies');
  end if;
  if (receipt.status = 'FINAL') <> (outstanding = 0) then
    perform rapt_refuse('deletion_receipts_status_matches_copies',
      format('receipt is %s with %s outstanding copies', receipt.status, outstanding));
  end if;
  if exists (
    select 1 from deletion_external_copies e join registered_media_copies c on c.location = e.copy_kind
    where e.receipt_id = new.receipt_id and c.order_id = receipt_order
      and (e.status = 'not_applicable' or (e.status = 'confirmed' and c.deleted_at is null))
  ) then
    perform rapt_refuse('deletion_external_copies_registered', 'a registered copy has no confirmation of its own');
  end if;

  select jsonb_agg(to_jsonb(e) - 'receipt_id' || jsonb_build_object('copies', coalesce((
      select jsonb_agg(jsonb_build_object('copy_id', c.id, 'reference', c.reference, 'confirmed_at', d.confirmed_at,
          'confirmed_by', d.confirmed_by, 'evidence_ref', d.evidence_ref) order by c.registered_at, c.id)
        from registered_media_copies c left join copy_deletion_confirmations d on d.copy_id = c.id
        where c.order_id = receipt_order and c.location = e.copy_kind), '[]'::jsonb)) order by e.copy_kind)
    into evidence from deletion_external_copies e where e.receipt_id = new.receipt_id;
  select * into latest from deletion_receipt_revisions where receipt_id = new.receipt_id order by revision desc limit 1;
  if latest.revision is null
     or (latest.status, latest.internal_prefix_empty_verified_at, latest.finalized_at, latest.lines)
        is distinct from (receipt.status, receipt.internal_prefix_empty_verified_at, receipt.finalized_at, evidence) then
    insert into deletion_receipt_revisions (receipt_id, revision, status, internal_prefix_empty_verified_at, finalized_at, lines, recorded_at)
      values (receipt.receipt_id, coalesce(latest.revision, 0) + 1, receipt.status,
        receipt.internal_prefix_empty_verified_at, receipt.finalized_at, evidence, clock_timestamp());
  end if;
  return null;
end $$;
--> statement-breakpoint
revoke execute on function rapt_deletion_receipt_consistent() from public;
--> statement-breakpoint
create constraint trigger deletion_receipts_consistent after insert or update on deletion_receipts
  deferrable initially deferred for each row execute function rapt_deletion_receipt_consistent();
--> statement-breakpoint
create constraint trigger deletion_external_copies_consistent after insert or update on deletion_external_copies
  deferrable initially deferred for each row execute function rapt_deletion_receipt_consistent();
--> statement-breakpoint

-- Email outbox, customers, CRM ----------------------------------------------------------------
-- Checked when an email is queued and again each time a worker claims it, under the order's and the
-- customer's locks, so neither a deletion nor an erasure can pass it by.
create function rapt_require_mailable(mail email_outbox) returns void
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  o orders%rowtype;
begin
  perform rapt_require_read_committed();
  if mail.order_id is not null then
    select * into o from orders where id = mail.order_id for no key update;
    if mail.order_generation is distinct from o.order_generation then
      perform rapt_refuse('order_generation_stale', 'this email belongs to an earlier generation of the order');
    end if;
    if mail.template_name = 'deletion_receipt' then
      if o.deletion_state is distinct from 'DELETED' or not exists (
        select 1 from deletion_receipts where receipt_id = mail.deletion_receipt_id
          and order_id = mail.order_id and order_generation = mail.order_generation
      ) then
        perform rapt_refuse('email_outbox_valid_receipt', 'a deletion receipt email needs the receipt of that DELETED order');
      end if;
    elsif o.deletion_state is distinct from 'ACTIVE' then
      perform rapt_refuse('order_must_be_active', format('email refused: the order is %s', coalesce(o.deletion_state, 'unknown')));
    end if;
  end if;
  perform 1 from customers where id in (mail.customer_id, o.customer_id) order by id for share;
  if exists (select 1 from customers where id in (mail.customer_id, o.customer_id) and erased_at is not null) then
    perform rapt_refuse('customer_erased', 'an erased customer gets no email');
  end if;
end $$;
--> statement-breakpoint
create function rapt_email_outbox_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if not rapt_typed_refs_ok(new.template_refs) then
    perform rapt_refuse('email_outbox_refs_typed', 'template_refs takes listed keys with ids, codes and numbers only');
  end if;
  if tg_op = 'INSERT' then
    if new.status <> 'pending' or new.attempts <> 0 then
      perform rapt_refuse('email_outbox_start_pending', 'an email starts as pending, with no attempts');
    end if;
    perform rapt_require_mailable(new);
    return new;
  end if;
  if (new.id, new.idempotency_key, new.template_name, new.order_id, new.order_generation, new.customer_id, new.deletion_receipt_id)
     is distinct from
     (old.id, old.idempotency_key, old.template_name, old.order_id, old.order_generation, old.customer_id, old.deletion_receipt_id) then
    perform rapt_refuse('email_outbox_frozen', 'an email cannot change its template, idempotency key, order, customer or receipt');
  end if;
  if old.provider_message_id is not null and new.provider_message_id is distinct from old.provider_message_id then
    perform rapt_refuse('email_outbox_frozen', 'provider_message_id is written once');
  end if;
  if new.status <> old.status then
    -- An email canceled while it was being sent can still be recorded as sent.
    if old.status in ('sent', 'suppressed', 'canceled', 'failed') and not (old.status = 'canceled' and new.status = 'sent') then
      perform rapt_refuse('email_outbox_final', format('a %s email is final', old.status));
    end if;
    if old.status = 'pending' and new.status = 'sent' then
      perform rapt_refuse('email_outbox_claim_first', 'claim an email (status sending) before it is sent');
    end if;
  end if;
  if new.status = 'sending'
     and (new.status, new.attempts, new.lease_expires_at) is distinct from (old.status, old.attempts, old.lease_expires_at) then
    perform rapt_require_mailable(new);
  end if;
  if new.status not in ('pending', 'sending') then
    new.recipient_email := null;
  end if;
  if new.status = 'canceled' then
    new.template_refs := '{}';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger email_outbox_guard before insert or update on email_outbox
  for each row execute function rapt_email_outbox_guard();
--> statement-breakpoint
create function rapt_customers_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if old.erased_at is not null and (new.erased_at is distinct from old.erased_at) then
    perform rapt_refuse('customers_erasure_final', 'an erased customer cannot be restored');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger customers_guard before update on customers
  for each row execute function rapt_customers_guard();
--> statement-breakpoint
-- Everything else Plane C holds about the person, in the transaction that erases them. Contacts that
-- only share the address count too. Photos and artwork go with the order's own deletion.
create function rapt_customers_erase() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  contacts text[];
begin
  -- A stricter level would not see what others wrote while this waited for them, and leave it behind.
  perform rapt_require_read_committed();
  update email_outbox set status = 'canceled'
    where (customer_id = new.id or lower(recipient_email) = old.email or order_id in (select id from orders where customer_id = new.id))
      and status in ('pending', 'sending');
  delete from order_recipients where order_id in (select id from orders where customer_id = new.id);

  select coalesce(array_agg(id), '{}') into contacts from crm_contacts where customer_id = new.id or email = old.email;
  update crm_contacts set display_name = 'Erased contact', company = null, email = null, erased_at = coalesce(erased_at, new.erased_at) where id = any (contacts);
  delete from crm_notes where contact_id = any (contacts);
  delete from crm_contact_tags where contact_id = any (contacts);
  update crm_interactions set summary = '[erased]'
    where contact_id = any (contacts) or order_id in (select id from orders where customer_id = new.id);
  return null;
end $$;
--> statement-breakpoint
create trigger customers_erase after update of erased_at on customers
  for each row when (new.erased_at is not null and old.erased_at is null) execute function rapt_customers_erase();
--> statement-breakpoint
create function rapt_require_unerased(customer text) returns void
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  -- The share lock makes a concurrent erasure wait for this write, or this write see the erasure.
  perform rapt_require_read_committed();
  perform 1 from customers where id = customer for share;
  if exists (select 1 from customers where id = customer and erased_at is not null) then
    perform rapt_refuse('customer_erased', 'nothing personal is stored for an erased customer');
  end if;
end $$;
--> statement-breakpoint
create function rapt_crm_contacts_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    if old.customer_id is not null and new.customer_id is distinct from old.customer_id then
      perform rapt_refuse('crm_contacts_customer_frozen', 'an unlinked contact would escape its customer''s erasure; delete it instead');
    end if;
    if old.erased_at is not null and (new.erased_at, new.display_name, new.company, new.email)
       is distinct from (old.erased_at, old.display_name, old.company, old.email) then
      perform rapt_refuse('customer_erased', 'an erased contact cannot be filled in again');
    end if;
  end if;
  if (new.display_name, new.company, new.email) is distinct from ('Erased contact', null::text, null::text) then
    perform rapt_require_unerased(new.customer_id);
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger crm_contacts_guard before insert or update on crm_contacts
  for each row execute function rapt_crm_contacts_guard();
--> statement-breakpoint
create function rapt_crm_entry_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_table_name = 'crm_interactions' then
    if new.summary = '[erased]' then
      return new;
    end if;
    perform rapt_require_unerased((select customer_id from orders where id = new.order_id));
  end if;
  perform rapt_require_unerased((select customer_id from crm_contacts where id = new.contact_id));
  -- A contact erased for its address alone has no customer to ask. The lock makes that erasure wait too.
  perform 1 from crm_contacts where id = new.contact_id for share;
  if exists (select 1 from crm_contacts where id = new.contact_id and erased_at is not null) then
    perform rapt_refuse('customer_erased', 'nothing personal is stored for an erased contact');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger crm_notes_guard before insert or update on crm_notes
  for each row execute function rapt_crm_entry_guard();
--> statement-breakpoint
create trigger crm_contact_tags_guard before insert or update on crm_contact_tags
  for each row execute function rapt_crm_entry_guard();
--> statement-breakpoint
create trigger crm_interactions_guard before insert or update on crm_interactions
  for each row execute function rapt_crm_entry_guard();
--> statement-breakpoint
create trigger audit_log_stamp before insert on audit_log
  for each row execute function rapt_audit_stamp();
--> statement-breakpoint

-- Passkeys ---------------------------------------------------------------------------------------
-- The audit row is written here, so a passkey and its record commit together or not at all.
create function rapt_auth_passkeys_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  user_role text;
begin
  if tg_op = 'UPDATE' then
    -- Two sign-ins can finish out of order; a counter that went back would hide a cloned key.
    new.counter := greatest(old.counter, new.counter);
    return new;
  end if;
  select role into user_role from auth_users where id = new.user_id and disabled_at is null for share;
  if user_role is null then
    perform rapt_refuse('auth_passkeys_enabled_user', 'only an enabled user can enrol a passkey');
  end if;
  -- An enrolment spends its invite first. One still open that no person issued is a recovery or a new
  -- bootstrap, which this passkey, enrolled with an older invite, must not survive.
  if exists (select 1 from auth_enrollment_invites where user_id = new.user_id and created_by is null and consumed_at is null) then
    perform rapt_refuse('auth_passkeys_superseded', 'a recovery replaced the invite this passkey was enrolled with');
  end if;
  insert into audit_log (actor_id, actor_kind, actor_role, action, outcome, target_type, target_id)
    values (new.user_id, 'human', user_role, 'auth.enroll_passkey', 'allowed', 'passkey', new.id);
  return new;
end $$;
--> statement-breakpoint
create trigger auth_passkeys_guard before insert or update on auth_passkeys
  for each row execute function rapt_auth_passkeys_guard();
--> statement-breakpoint
-- The application role. NOLOGIN: a real login is created outside this repo and granted this role.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'rapt_app') then
    create role rapt_app nologin;
  end if;
exception when duplicate_object or unique_violation then
  null; -- another database in the same cluster created it first
end $$;
--> statement-breakpoint
-- A backstop for code that connects without src/db/client.ts. Role settings apply to the role that
-- logs in and are not inherited, so the operator sets the same three on the login (docs/db/pooling.md).
do $$
begin
  execute format('alter role rapt_app in database %I set statement_timeout = ''10s''', current_database());
  execute format('alter role rapt_app in database %I set lock_timeout = ''5s''', current_database());
  execute format('alter role rapt_app in database %I set idle_in_transaction_session_timeout = ''10s''', current_database());
exception when insufficient_privilege then
  -- Somebody else created the role. The settings on the login still apply.
  raise warning 'rapt_app timeouts not set: the migrating role has no ADMIN option on rapt_app';
end $$;
--> statement-breakpoint
-- Closes one table to everybody and opens it to rapt_app as far as its class allows. Every table this
-- project owns is named below, and a later migration calls this for each table it adds. A table that
-- somebody else keeps in the schema is never touched.
--   append_only  read and insert
--   derived      read; only triggers write it
--   keep_rows    read, insert and update
--   deletable    read, insert, update and delete
create function rapt_own_table(t regclass, class text) returns void
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  name text := (select relname from pg_class where oid = t);
  public_role text;
begin
  if class is null or class not in ('append_only', 'derived', 'keep_rows', 'deletable') then
    raise exception 'unknown table class %', class;
  end if;
  -- Row security with a policy only for rapt_app closes Supabase's public REST roles.
  execute format('alter table %s enable row level security', t);
  execute format('create policy rapt_app_access on %s to rapt_app using (true) with check (true)', t);
  execute format('revoke all on %s from public', t);
  foreach public_role in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = public_role) then
      execute format('revoke all on %s from %I', t, public_role);
    end if;
  end loop;

  execute format('grant select on %s to rapt_app', t);
  if class <> 'derived' then
    execute format('grant insert on %s to rapt_app', t);
  end if;
  if class in ('append_only', 'derived') then
    execute format('create trigger %I before update or delete on %s for each row execute function rapt_append_only()', name || '_append_only', t);
    execute format('create trigger %I before truncate on %s for each statement execute function rapt_append_only()', name || '_no_truncate', t);
  else
    execute format('grant update on %s to rapt_app', t);
    if class = 'keep_rows' then
      execute format('create trigger %I before delete on %s for each row execute function rapt_no_delete()', name || '_no_delete', t);
      execute format('create trigger %I before truncate on %s for each statement execute function rapt_no_delete()', name || '_no_truncate', t);
    else
      execute format('grant delete on %s to rapt_app', t);
    end if;
  end if;

  if name not like 'auth\_%' and exists (
    select 1 from pg_attribute where attrelid = t and attname = 'updated_at' and not attisdropped
  ) then
    execute format('create trigger %I before update on %s for each row execute function rapt_touch_updated_at()', name || '_touch', t);
  end if;
end $$;
--> statement-breakpoint
revoke execute on function rapt_own_table(regclass, text) from public;
--> statement-breakpoint
select rapt_own_table(('public.' || t)::regclass, 'append_only') from unnest(array[
  'audit_log', 'consumed_approvals', 'content_approvals', 'content_revisions', 'copy_deletion_confirmations',
  'email_events', 'inventory_movements', 'ledger_entries', 'payment_restrictions', 'print_events', 'reinstatements',
  'staging_upload_grants']) t;
--> statement-breakpoint
select rapt_own_table('public.deletion_receipt_revisions', 'derived');
--> statement-breakpoint
select rapt_own_table(('public.' || t)::regclass, 'keep_rows') from unnest(array[
  'card_batches', 'card_entitlements', 'customers', 'deletion_external_copies', 'deletion_receipts', 'disputes',
  'edition_pointers', 'inventory_reservations', 'orders', 'payments', 'print_jobs', 'publication_approvals',
  'refunds', 'registered_media_copies']) t;
--> statement-breakpoint
select rapt_own_table(('public.' || t)::regclass, 'deletable') from unnest(array[
  'auth_accounts', 'auth_enrollment_invites', 'auth_passkeys', 'auth_rate_limits', 'auth_sessions', 'auth_users',
  'auth_verifications', 'content_items', 'content_posts', 'crm_contact_tags', 'crm_contacts', 'crm_interactions',
  'crm_notes', 'crm_tags', 'email_outbox', 'email_suppressions', 'mode_b_jobs', 'order_items', 'order_recipients',
  'print_inventory', 'print_job_items']) t;
--> statement-breakpoint
create trigger mode_b_jobs_no_truncate before truncate on mode_b_jobs
  for each statement execute function rapt_no_delete();
--> statement-breakpoint
do $$
declare
  derived record;
begin
  execute 'grant usage on schema public to rapt_app';
  execute 'grant execute on function rapt_acquire_promotion_slot(text, integer), rapt_release_promotion_slot(text) to rapt_app';
  -- Columns the application reads but only database functions change: the two stock quantities and
  -- the promotion counter.
  for derived in
    select * from (values ('print_inventory', array['on_hand_qty', 'reserved_qty']),
                          ('orders', array['in_flight_promotions'])) v (t, hidden)
  loop
    execute format('revoke update on public.%I from rapt_app', derived.t);
    execute (
      select format('grant update (%s) on public.%I to rapt_app', string_agg(quote_ident(attname), ', ' order by attnum), derived.t)
      from pg_attribute where attrelid = ('public.' || derived.t)::regclass and attnum > 0 and not attisdropped
        and attname <> all (derived.hidden)
    );
  end loop;
end $$;
