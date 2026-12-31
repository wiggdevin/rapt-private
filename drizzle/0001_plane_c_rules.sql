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
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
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

  -- First write wins, so two workers recording the same durable delete both succeed.
  new.durable_delete_recorded_at := coalesce(old.durable_delete_recorded_at, new.durable_delete_recorded_at);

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
    if old.deletion_state <> 'ACTIVE' and new.in_flight_promotions > old.in_flight_promotions then
      perform rapt_refuse('orders_no_promotion_after_delete', 'no promotion can start once deletion has begun');
    end if;
    return new;
  end if;

  perform rapt_require_read_committed();
  if old.deletion_state = 'ACTIVE' and new.deletion_state = 'DELETING' then
    if new.order_generation <> old.order_generation + 1 then
      perform rapt_refuse('orders_generation_fence', 'starting deletion advances order_generation by exactly 1');
    end if;
    if new.in_flight_promotions > old.in_flight_promotions then
      perform rapt_refuse('orders_no_promotion_after_delete', 'no promotion can start once deletion has begun');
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
    if old.in_flight_promotions <> 0 or new.in_flight_promotions <> 0 then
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
  delete from order_recipients where order_id = new.id;
  -- The outbox guard clears the address of a canceled email.
  update email_outbox set status = 'canceled' where order_id = new.id and status in ('pending', 'sending');
  return null;
end $$;
--> statement-breakpoint
create trigger orders_purge_personal_data after update of deletion_state on orders
  for each row when (new.deletion_state = 'DELETED' and old.deletion_state <> 'DELETED')
  execute function rapt_orders_purge_personal_data();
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
  for each row execute function rapt_require_active_order('any');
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
  if (new.id, new.order_id, new.order_generation, new.location, new.reference, new.registered_at)
     is distinct from (old.id, old.order_id, old.order_generation, old.location, old.reference, old.registered_at) then
    perform rapt_refuse('registered_media_copies_frozen', 'a registered copy cannot be re-pointed');
  end if;
  if old.deleted_at is not null and new.deleted_at is distinct from old.deleted_at then
    perform rapt_refuse('registered_media_copies_frozen', 'a deleted copy cannot come back');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger registered_media_copies_guard before update on registered_media_copies
  for each row execute function rapt_media_copy_guard();
--> statement-breakpoint
create function rapt_mode_b_jobs_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if (new.id, new.order_id, new.order_generation, new.attempt, new.staging_key)
     is distinct from (old.id, old.order_id, old.order_generation, old.attempt, old.staging_key) then
    perform rapt_refuse('mode_b_jobs_frozen', 'a job cannot be moved to another order, generation or attempt');
  end if;
  if old.status in ('promoted', 'cancelled', 'rejected_stale') and new.status <> old.status then
    perform rapt_refuse('mode_b_jobs_terminal', format('a %s job is final', old.status));
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger mode_b_jobs_guard before update on mode_b_jobs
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
  if old.status = 'succeeded' and (new.status, new.amount_cents, new.currency)
     is distinct from (old.status, old.amount_cents, old.currency) then
    perform rapt_refuse('payments_succeeded_final', 'a succeeded payment is final; record a refund instead');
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
  paid integer;
  payment_status text;
  refunded bigint;
begin
  if tg_op = 'UPDATE' then
    if (new.id, new.payment_id, new.amount_cents) is distinct from (old.id, old.payment_id, old.amount_cents) then
      perform rapt_refuse('refunds_frozen', 'a refund cannot change its payment or amount');
    end if;
  end if;
  -- The row lock serialises concurrent refunds of one payment.
  perform rapt_require_read_committed();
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
declare
  current_state text;
begin
  if tg_op = 'INSERT' then
    if new.status <> 'queued' or new.attempts <> 0 then
      perform rapt_refuse('print_jobs_start_queued', 'a print job starts as queued, with no attempts');
    end if;
    return new;
  end if;
  if (new.id, new.order_id, new.vendor, new.idempotency_key)
     is distinct from (old.id, old.order_id, old.vendor, old.idempotency_key) then
    perform rapt_refuse('print_jobs_frozen', 'a print job cannot change order, vendor or idempotency key');
  end if;
  if old.vendor_order_id is not null and new.vendor_order_id is distinct from old.vendor_order_id then
    perform rapt_refuse('print_jobs_frozen', 'vendor_order_id is written once');
  end if;
  if old.status in ('delivered', 'cancelled', 'failed') and new.status <> old.status then
    perform rapt_refuse('print_jobs_terminal', format('a %s print job is final; create a new job', old.status));
  end if;
  if old.status = 'shipped' and new.status in ('queued', 'submitting', 'accepted', 'in_production') then
    perform rapt_refuse('print_jobs_terminal', 'a shipped print job cannot reopen; create a new job');
  end if;
  if old.status in ('accepted', 'in_production') and new.status in ('queued', 'submitting') then
    perform rapt_refuse('print_jobs_terminal', 'the vendor already has this job; cancel it and create a new one');
  end if;
  -- After a timeout the vendor may have the job. Back in the queue its lines could change under the
  -- same idempotency key, and an acceptance that arrives after a deletion began would be refused.
  if old.status = 'submitting' and new.status = 'queued' then
    perform rapt_refuse('print_jobs_no_requeue', 'the vendor may have this job; retry it from submitting');
  end if;
  if new.attempts < old.attempts or (old.status = 'queued' and new.status = 'submitting' and new.attempts = old.attempts) then
    perform rapt_refuse('print_jobs_attempts', 'each submission raises attempts, and it never goes down');
  end if;
  -- Every attempt to hand the job to the vendor. Status updates and cancellation stay possible
  -- after a deletion has begun.
  if (old.status = 'queued' and new.status not in ('queued', 'cancelled', 'failed'))
     or (new.status = 'submitting' and new.attempts > old.attempts) then
    perform rapt_require_read_committed();
    select deletion_state into current_state from orders where id = new.order_id for no key update;
    if current_state is distinct from 'ACTIVE' then
      perform rapt_refuse('order_must_be_active', format('print submission refused: the order is %s', current_state));
    end if;
    if not exists (select 1 from print_job_items where print_job_id = new.id) then
      perform rapt_refuse('print_jobs_need_items', 'a print job needs at least one line before it is submitted');
    end if;
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger print_jobs_guard before insert or update on print_jobs
  for each row execute function rapt_print_jobs_guard();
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
  return new;
end $$;
--> statement-breakpoint
create trigger edition_pointers_guard before update on edition_pointers
  for each row execute function rapt_edition_pointer_guard();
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
    return new;
  end if;
  if (new.receipt_id, new.order_id, new.order_generation, new.issued_at)
     is distinct from (old.receipt_id, old.order_id, old.order_generation, old.issued_at) then
    perform rapt_refuse('deletion_receipts_frozen', 'an issued receipt cannot be rewritten');
  end if;
  if old.status = 'FINAL' and (new.status, new.finalized_at) is distinct from (old.status, old.finalized_at) then
    -- A line can only become outstanding again when a copy is registered.
    if new.status <> 'PROVISIONAL' or not exists (
      select 1 from deletion_external_copies where receipt_id = new.receipt_id and status = 'outstanding'
    ) then
      perform rapt_refuse('deletion_receipts_final', 'a FINAL receipt changes only when another copy is found');
    end if;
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
  return new;
end $$;
--> statement-breakpoint
create trigger deletion_external_copies_guard before insert or update on deletion_external_copies
  for each row execute function rapt_deletion_copy_guard();
--> statement-breakpoint
-- A confirmation covers the copies registered there before the vendor gave it. If a later one
-- exists, it stays live and the check at COMMIT refuses the confirmation.
create function rapt_deletion_copy_confirmed() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  update registered_media_copies c set deleted_at = new.confirmed_at
    from deletion_receipts r
    where r.receipt_id = new.receipt_id and c.order_id = r.order_id
      and c.location = new.copy_kind and c.deleted_at is null and c.registered_at <= new.confirmed_at;
  return null;
end $$;
--> statement-breakpoint
create trigger deletion_external_copies_confirmed after insert or update of status on deletion_external_copies
  for each row when (new.status = 'confirmed') execute function rapt_deletion_copy_confirmed();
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
  if line_status is null or line_status = 'outstanding'
     or (line_status = 'confirmed' and new.deleted_at is not null) then
    return null;
  end if;
  insert into audit_log (actor_id, actor_kind, action, outcome, target_type, target_id, details)
    values ('database', 'system', 'deletion_receipt.reopen', 'allowed', 'deletion_receipt', receipt,
      jsonb_build_object('copy_kind', new.location, 'line_was', line_status, 'receipt_was', receipt_status));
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
create function rapt_deletion_receipt_consistent() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  receipt_status text;
  receipt_order text;
  copies integer;
  outstanding integer;
begin
  perform rapt_require_read_committed();
  select order_id into receipt_order from deletion_receipts where receipt_id = new.receipt_id;
  -- Serialises confirmations with each other and with a copy being registered.
  perform 1 from orders where id = receipt_order for no key update;
  select status into receipt_status from deletion_receipts where receipt_id = new.receipt_id;
  select count(*), count(*) filter (where status = 'outstanding') into copies, outstanding
    from deletion_external_copies where receipt_id = new.receipt_id;
  if copies <> 3 then
    perform rapt_refuse('deletion_receipts_all_copies', 'a receipt needs one row for each of the three external copies');
  end if;
  if (receipt_status = 'FINAL') <> (outstanding = 0) then
    perform rapt_refuse('deletion_receipts_status_matches_copies',
      format('receipt is %s with %s outstanding copies', receipt_status, outstanding));
  end if;
  if exists (
    select 1 from deletion_external_copies e join registered_media_copies c on c.location = e.copy_kind
    where e.receipt_id = new.receipt_id and c.order_id = receipt_order
      and (e.status = 'not_applicable' or (e.status = 'confirmed' and c.deleted_at is null))
  ) then
    perform rapt_refuse('deletion_external_copies_registered', 'a registered copy exists, so that line is outstanding');
  end if;
  return null;
end $$;
--> statement-breakpoint
create constraint trigger deletion_receipts_consistent after insert or update on deletion_receipts
  deferrable initially deferred for each row execute function rapt_deletion_receipt_consistent();
--> statement-breakpoint
create constraint trigger deletion_external_copies_consistent after insert or update on deletion_external_copies
  deferrable initially deferred for each row execute function rapt_deletion_receipt_consistent();
--> statement-breakpoint

-- QA queue, email outbox, customers -------------------------------------------------------------
create function rapt_qa_queue_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.status <> 'open' then
      perform rapt_refuse('qa_exception_queue_start_open', 'an exception starts open');
    end if;
    return new;
  end if;
  if old.status = 'resolved' or new.qa_decision_id <> old.qa_decision_id then
    perform rapt_refuse('qa_exception_queue_final', 'a resolved exception cannot change');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger qa_exception_queue_guard before insert or update on qa_exception_queue
  for each row execute function rapt_qa_queue_guard();
--> statement-breakpoint
create function rapt_email_outbox_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  -- An email canceled while it was being sent can still be recorded as sent.
  if old.status in ('sent', 'suppressed', 'canceled', 'failed') and new.status <> old.status
     and not (old.status = 'canceled' and new.status = 'sent') then
    perform rapt_refuse('email_outbox_final', format('a %s email is final', old.status));
  end if;
  if (new.id, new.idempotency_key, new.template_name)
     is distinct from (old.id, old.idempotency_key, old.template_name) then
    perform rapt_refuse('email_outbox_frozen', 'an email cannot change its template or idempotency key');
  end if;
  if new.status not in ('pending', 'sending') then
    new.recipient_email := null;
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger email_outbox_guard before update on email_outbox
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
create function rapt_customers_cancel_email() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  update email_outbox set status = 'canceled'
    where (customer_id = new.id or order_id in (select id from orders where customer_id = new.id))
      and status in ('pending', 'sending');
  return null;
end $$;
--> statement-breakpoint
create trigger customers_cancel_email after update of erased_at on customers
  for each row when (new.erased_at is not null and old.erased_at is null) execute function rapt_customers_cancel_email();
--> statement-breakpoint
create trigger audit_log_stamp before insert on audit_log
  for each row execute function rapt_audit_stamp();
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
do $$
declare
  t text;
  public_role text;
  append_only constant text[] := array['audit_log', 'stripe_events', 'inventory_movements', 'ledger_entries',
    'consumed_approvals', 'print_events', 'qa_decisions', 'email_events', 'content_revisions', 'content_approvals',
    'staging_upload_grants'];
  keep_rows constant text[] := array['customers', 'orders', 'payments', 'refunds', 'disputes', 'print_jobs',
    'registered_media_copies', 'qa_exception_queue', 'deletion_receipts', 'deletion_external_copies',
    'publication_approvals', 'card_entitlements', 'card_batches', 'edition_pointers', 'inventory_reservations'];
begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    -- Row security with a policy only for rapt_app closes Supabase's public REST roles.
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy rapt_app_access on public.%I to rapt_app using (true) with check (true)', t);
    execute format('revoke all on public.%I from public', t);
    execute format('grant select, insert on public.%I to rapt_app', t);
    foreach public_role in array array['anon', 'authenticated', 'service_role'] loop
      if exists (select 1 from pg_roles where rolname = public_role) then
        execute format('revoke all on public.%I from %I', t, public_role);
      end if;
    end loop;

    if t = any (append_only) then
      execute format('create trigger %I before update or delete on public.%I for each row execute function rapt_append_only()', t || '_append_only', t);
      execute format('create trigger %I before truncate on public.%I for each statement execute function rapt_append_only()', t || '_no_truncate', t);
    else
      execute format('grant update on public.%I to rapt_app', t);
      if t = any (keep_rows) then
        execute format('create trigger %I before delete on public.%I for each row execute function rapt_no_delete()', t || '_no_delete', t);
        execute format('create trigger %I before truncate on public.%I for each statement execute function rapt_no_delete()', t || '_no_truncate', t);
      else
        execute format('grant delete on public.%I to rapt_app', t);
      end if;
    end if;

    if t not like 'auth\_%' and exists (
      select 1 from information_schema.columns
      where table_schema = 'public' and table_name = t and column_name = 'updated_at'
    ) then
      execute format('create trigger %I before update on public.%I for each row execute function rapt_touch_updated_at()', t || '_touch', t);
    end if;
  end loop;
  execute 'grant usage on schema public to rapt_app';

  -- Everything in print_inventory except the two quantities, which only the ledger may change.
  execute 'revoke update on public.print_inventory from rapt_app';
  execute (
    select format('grant update (%s) on public.print_inventory to rapt_app', string_agg(quote_ident(column_name), ', '))
    from information_schema.columns
    where table_schema = 'public' and table_name = 'print_inventory' and column_name not in ('on_hand_qty', 'reserved_qty')
  );
end $$;
