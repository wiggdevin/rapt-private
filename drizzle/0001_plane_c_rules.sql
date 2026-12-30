-- Rules Drizzle cannot express: state transitions, append-only tables, cross-row totals, grants.
-- Every refusal uses SQLSTATE 23514 and a constraint name, so callers can tell them apart.

create function rapt_refuse(rule text, message text) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  raise exception using errcode = 'check_violation', constraint = rule, message = message;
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
create function rapt_orders_purge_recipient() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  delete from order_recipients where order_id = new.id;
  return null;
end $$;
--> statement-breakpoint
create trigger orders_purge_recipient after update of deletion_state on orders
  for each row when (new.deletion_state = 'DELETED' and old.deletion_state <> 'DELETED')
  execute function rapt_orders_purge_recipient();
--> statement-breakpoint

-- Rows that may only be created for an ACTIVE order. FOR SHARE makes a concurrent deletion wait
-- for this insert, or this insert see the deletion.
create function rapt_require_active_order() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  current_state text;
  current_generation integer;
begin
  select deletion_state, order_generation into current_state, current_generation
    from orders where id = new.order_id for share;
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
  if (new.id, new.order_id, new.order_generation, new.location, new.reference)
     is distinct from (old.id, old.order_id, old.order_generation, old.location, old.reference) then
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
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  update print_inventory set on_hand_qty = on_hand_qty + new.delta
    where sku = new.sku and stock_mode = 'physical_stock';
  if not found then
    perform rapt_refuse('inventory_physical_stock_only', 'only physical_stock SKUs have stock');
  end if;
  return null;
end $$;
--> statement-breakpoint
create trigger inventory_movements_apply after insert on inventory_movements
  for each row execute function rapt_apply_inventory_movement();
--> statement-breakpoint
create function rapt_apply_inventory_reservation() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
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
create trigger inventory_reservations_apply after insert or update on inventory_reservations
  for each row execute function rapt_apply_inventory_reservation();
--> statement-breakpoint

-- Print: one open job per order line across all vendors ----------------------------------------
create function rapt_print_item_single_open_job() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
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
create trigger print_job_items_single_open before insert or update on print_job_items
  for each row execute function rapt_print_item_single_open_job();
--> statement-breakpoint
create function rapt_print_jobs_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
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
  return new;
end $$;
--> statement-breakpoint
create trigger print_jobs_guard before update on print_jobs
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
create function rapt_publication_approval_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.status <> 'proposed' then
      perform rapt_refuse('publication_approvals_start_proposed', 'an approval starts as a proposal');
    end if;
    return new;
  end if;
  if old.status <> 'proposed' then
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
    if not exists (select 1 from auth_users
                   where id = new.approver_id and role = 'owner' and disabled_at is null) then
      perform rapt_refuse('publication_approvals_owner_only', 'only an enabled owner can approve');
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
begin
  select status, expires_at into approval_status, approval_expiry
    from publication_approvals where approval_id = new.approval_id for share;
  if approval_status is distinct from 'approved' then
    perform rapt_refuse('consumed_approvals_must_be_approved', 'this approval has not been approved');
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
    perform rapt_refuse('deletion_receipts_final', 'a FINAL receipt cannot change');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger deletion_receipts_guard before insert or update on deletion_receipts
  for each row execute function rapt_deletion_receipt_guard();
--> statement-breakpoint
create function rapt_deletion_copy_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    if (new.receipt_id, new.copy_kind) is distinct from (old.receipt_id, old.copy_kind) then
      perform rapt_refuse('deletion_external_copies_frozen', 'a copy row cannot move');
    end if;
    if new.status <> old.status and not (old.status = 'outstanding' and new.status = 'confirmed') then
      perform rapt_refuse('deletion_external_copies_transition',
        format('a copy cannot go from %s to %s', old.status, new.status));
    end if;
  end if;
  if new.status = 'not_applicable' and exists (
    select 1 from registered_media_copies c join deletion_receipts r on r.order_id = c.order_id
    where r.receipt_id = new.receipt_id and c.location = new.copy_kind
  ) then
    perform rapt_refuse('deletion_external_copies_registered', 'a registered copy exists, so it is not not_applicable');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger deletion_external_copies_guard before insert or update on deletion_external_copies
  for each row execute function rapt_deletion_copy_guard();
--> statement-breakpoint
create function rapt_deletion_receipt_consistent() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  receipt_status text;
  copies integer;
  outstanding integer;
begin
  -- Locked so two confirmations of the last two copies cannot both commit a stale PROVISIONAL.
  select status into receipt_status from deletion_receipts where receipt_id = new.receipt_id for no key update;
  select count(*), count(*) filter (where status = 'outstanding') into copies, outstanding
    from deletion_external_copies where receipt_id = new.receipt_id;
  if copies <> 3 then
    perform rapt_refuse('deletion_receipts_all_copies', 'a receipt needs one row for each of the three external copies');
  end if;
  if (receipt_status = 'FINAL') <> (outstanding = 0) then
    perform rapt_refuse('deletion_receipts_status_matches_copies',
      format('receipt is %s with %s outstanding copies', receipt_status, outstanding));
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
  if old.status = 'resolved' or new.qa_decision_id <> old.qa_decision_id then
    perform rapt_refuse('qa_exception_queue_final', 'a resolved exception cannot change');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger qa_exception_queue_guard before update on qa_exception_queue
  for each row execute function rapt_qa_queue_guard();
--> statement-breakpoint
create function rapt_email_outbox_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if old.status in ('sent', 'suppressed', 'canceled', 'failed') and new.status <> old.status then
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
    'consumed_approvals', 'print_events', 'qa_decisions', 'email_events', 'content_revisions', 'content_approvals'];
  keep_rows constant text[] := array['customers', 'orders', 'payments', 'refunds', 'disputes', 'print_jobs',
    'registered_media_copies', 'staging_upload_grants', 'deletion_receipts', 'deletion_external_copies',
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
end $$;
