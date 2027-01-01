-- Keep application objects out of the search path, including on upgraded databases.
revoke create on schema public from public;
--> statement-breakpoint
create or replace function public.rapt_require_read_committed() returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    perform public.rapt_refuse('read_committed_required', 'this write needs a read committed transaction');
  end if;
end $$;
--> statement-breakpoint
create or replace function public.rapt_not_future(value timestamptz, what text) returns timestamptz
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  -- Five seconds cover a caller whose clock runs slightly ahead; the stored time never does.
  if value > clock_timestamp() + interval '5 seconds' then
    perform public.rapt_refuse('not_in_the_future', what || ' cannot be dated in the future');
  end if;
  return case when value is null then null else least(value, clock_timestamp()) end;
end $$;
--> statement-breakpoint
create or replace function public.rapt_append_only() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  perform public.rapt_refuse('append_only', format('%s is append-only: %s refused', tg_table_name, tg_op));
  return null;
end $$;
--> statement-breakpoint
create or replace function public.rapt_no_delete() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  perform public.rapt_refuse('no_delete', format('%s rows are never removed: %s refused', tg_table_name, tg_op));
  return null;
end $$;
--> statement-breakpoint
create or replace function public.rapt_audit_stamp() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if not public.rapt_typed_refs_ok(new.details) then
    perform public.rapt_refuse('audit_log_details_typed', 'audit details take listed keys with ids, codes and numbers only');
  end if;
  new.occurred_at := clock_timestamp();
  return new;
end $$;
--> statement-breakpoint
create or replace function public.rapt_close(object text) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  grantee text;
begin
  execute format('revoke all on %s from public', object);
  foreach grantee in array array['rapt_app', 'anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = grantee) then
      execute format('revoke all on %s from %I', object, grantee);
    end if;
  end loop;
end $$;
--> statement-breakpoint
create or replace function public.rapt_own_table(t regclass, class text) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  name text := (select relname from pg_class where oid = t);
  sequence regclass;
  identity text := (select attname from pg_attribute where attrelid = t and attidentity <> '' and not attisdropped);
begin
  if class is null or class not in ('append_only', 'derived', 'keep_rows', 'deletable') then
    raise exception 'unknown table class %', class;
  end if;
  -- Row security with a policy only for rapt_app closes Supabase's public REST roles.
  execute format('alter table %s enable row level security', t);
  execute format('create policy rapt_app_access on %s to rapt_app using (true) with check (true)', t);
  perform public.rapt_close(format('table %s', t));
  for sequence in
    select s.oid::regclass from pg_depend d join pg_class s on s.oid = d.objid and s.relkind = 'S'
    where d.classid = 'pg_class'::regclass and d.refclassid = 'pg_class'::regclass and d.refobjid = t
  loop
    perform public.rapt_close(format('sequence %s', sequence));
  end loop;
  if identity is not null then
    execute format('create trigger %I before insert on %s for each row execute function public.rapt_generated_id(%L)', name || '_generated_id', t, identity);
  end if;

  execute format('grant select on %s to rapt_app', t);
  if class <> 'derived' then
    execute format('grant insert on %s to rapt_app', t);
  end if;
  if class in ('append_only', 'derived') then
    execute format('create trigger %I before update or delete on %s for each row execute function public.rapt_append_only()', name || '_append_only', t);
    execute format('create trigger %I before truncate on %s for each statement execute function public.rapt_append_only()', name || '_no_truncate', t);
  else
    execute format('grant update on %s to rapt_app', t);
    if class = 'keep_rows' then
      execute format('create trigger %I before delete on %s for each row execute function public.rapt_no_delete()', name || '_no_delete', t);
      execute format('create trigger %I before truncate on %s for each statement execute function public.rapt_no_delete()', name || '_no_truncate', t);
    else
      execute format('grant delete on %s to rapt_app', t);
    end if;
  end if;

  if name not like 'auth\_%' and exists (
    select 1 from pg_attribute where attrelid = t and attname = 'updated_at' and not attisdropped
  ) then
    execute format('create trigger %I before update on %s for each row execute function public.rapt_touch_updated_at()', name || '_touch', t);
  end if;
end $$;
--> statement-breakpoint
create or replace function public.rapt_write_once() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  k text;
  v jsonb;
begin
  for k, v in select * from jsonb_each(to_jsonb(old)) loop
    -- Not `k <> all (tg_argv)`: without arguments that is null, and nothing would be refused.
    if array_position(tg_argv, k) is null and v <> 'null' and v is distinct from to_jsonb(new) -> k then
      perform public.rapt_refuse('write_once', format('%s.%s is written once', tg_table_name, k));
    end if;
  end loop;
  return new;
end $$;
--> statement-breakpoint
create or replace function public.rapt_order_fence_rules() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  late interval;
begin
  if tg_op = 'INSERT' then
    if new.deletion_state <> 'ACTIVE' or new.order_generation <> 1 then
      perform public.rapt_refuse('fence_starts_active', 'an order starts ACTIVE at generation 1');
    end if;
    return new;
  end if;
  perform public.rapt_require_read_committed();
  if old.deletion_started_at is null then
    -- Links are given until this moment, so an earlier start would make the wait too short. The horizon that comes with
    -- the start moves with it. The store then sets a later one if a grant needs it.
    late := public.rapt_happens_now(new.deletion_started_at) - new.deletion_started_at;
    new.deletion_started_at := new.deletion_started_at + late;
    new.horizon_expires_at := new.horizon_expires_at + late;
  end if;
  if (old.deletion_state, new.deletion_state) not in (('ACTIVE', 'ACTIVE'), ('ACTIVE', 'DELETING'), ('DELETING', 'DELETING'), ('DELETING', 'DELETED'), ('DELETED', 'DELETED')) then
    perform public.rapt_refuse('fence_moves_forward', format('an order does not go from %s to %s', old.deletion_state, new.deletion_state));
  end if;
  if new.order_generation <> old.order_generation + (old.deletion_state <> new.deletion_state and new.deletion_state = 'DELETING')::int then
    perform public.rapt_refuse('fence_generation', 'the generation goes up by one when the deletion starts, and only then');
  end if;
  if new.horizon_expires_at < old.horizon_expires_at
    or (old.deletion_state = 'DELETED' and new.horizon_expires_at <> old.horizon_expires_at) then
    perform public.rapt_refuse('fence_horizon', 'the horizon only moves later, and not after DELETED');
  end if;
  if new.outdated_up_to_seq <> old.outdated_up_to_seq and new.outdated_up_to_seq not between old.outdated_up_to_seq
    and (select coalesce(max(seq), 0) from public.deletion_sweeps where order_id = new.order_id) then
    perform public.rapt_refuse('fence_outdated', 'an outdated sweep stays outdated, and one that has not begun cannot be');
  end if;
  if old.durable_delete_recorded_at is null and new.durable_delete_recorded_at is not null
    and not exists (select 1 from public.delete_orders where order_id = new.order_id and order_generation = new.order_generation) then
    perform public.rapt_refuse('fence_delete_order', 'the ledger has not confirmed DELETE_ORDER for this generation');
  end if;
  if old.first_sweep_done_at is null and new.first_sweep_done_at is not null
    and not exists (select 1 from public.deletion_sweeps where order_id = new.order_id and kind = 'first' and leftovers = 0 and refusal is null) then
    perform public.rapt_refuse('fence_first_sweep', 'no first sweep was recorded as clean');
  end if;
  if old.deletion_state = 'DELETING' and new.deletion_state = 'DELETED' and (
    new.durable_delete_recorded_at is null or new.first_sweep_done_at is null or new.external_copies_closed_at is null
    or exists (select 1 from public.media_promotions where order_id = new.order_id and released_at is null)
    or public.rapt_second_sweep_proof(new, null) is null
  ) then
    perform public.rapt_refuse('fence_deleted', 'DELETED needs every condition of the second sweep, and its clean result');
  end if;
  if old.deletion_state <> new.deletion_state and new.deletion_state = 'DELETED' then
    new.deleted_in_transaction := public.rapt_this_transaction();
  end if;
  return new;
end $$;
--> statement-breakpoint
create or replace function public.rapt_needs_active_order() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  fence public.order_fences;
begin
  perform public.rapt_require_read_committed();
  select * into fence from public.order_fences where order_id = new.order_id for update;
  if fence.deletion_state is distinct from 'ACTIVE' or fence.order_generation is distinct from new.order_generation then
    perform public.rapt_refuse('order_not_active', format('%s needs an ACTIVE order at its current generation', tg_table_name));
  end if;
  return new;
end $$;
--> statement-breakpoint
create or replace function public.rapt_receipt_revision_rules() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  fence public.order_fences;
  last public.deletion_receipt_revisions;
begin
  perform public.rapt_require_read_committed();
  select * into fence from public.order_fences where order_id = new.order_id for update;
  select * into last from public.deletion_receipt_revisions where order_id = new.order_id order by revision desc limit 1;
  if new.revision <> coalesce(last.revision, 0) + 1 or new.issued_at < last.issued_at or new.receipt_id <> last.receipt_id then
    perform public.rapt_refuse('receipt_revision_order', 'a revision follows the last one of the same receipt, in number and in time');
  end if;
  if fence.deletion_state is not distinct from 'ACTIVE' or new.order_generation is distinct from fence.order_generation then
    perform public.rapt_refuse('receipt_needs_deletion', 'a receipt belongs to the deletion of its order');
  end if;
  if new.revision = 1 and (new.status <> 'PROVISIONAL' or new.issued_at <> fence.deletion_started_at) then
    perform public.rapt_refuse('receipt_first', 'revision 1 is PROVISIONAL and issued when the deletion started');
  end if;
  if new.corrects_revision is distinct from (case when last.status = 'FINAL' then last.revision else last.corrects_revision end)
    or new.correction_opened_at is distinct from (case when last.status = 'FINAL' then new.issued_at else last.correction_opened_at end) then
    perform public.rapt_refuse('receipt_correction', 'a revision names the FINAL one that it corrects and when that was opened, and only that');
  end if;
  if new.status = 'FINAL' and (last.status is distinct from 'PROVISIONAL' or fence.deletion_state <> 'DELETED'
    or exists (select 1 from public.external_copies where order_id = new.order_id and confirmed_at is null)) then
    perform public.rapt_refuse('receipt_final', 'FINAL needs a DELETED order, every copy confirmed, and a PROVISIONAL one before it');
  end if;
  -- isSendableDeletionReceipt believes these two values, so they may not be there before anything was proven.
  if (new.horizon_satisfied or new.internal_prefix_empty_verified_at is not null) and (new.revision = 1
    or fence.deletion_state <> 'DELETED' or new.internal_prefix_empty_verified_at < fence.deletion_started_at) then
    perform public.rapt_refuse('receipt_unproven', 'only the receipt of a DELETED order says that our storage is empty, and since when');
  end if;
  -- The verification time does go back to null, when media was found again. The horizon has still passed.
  if last.horizon_satisfied and not new.horizon_satisfied then
    perform public.rapt_refuse('receipt_horizon', 'a horizon that has passed stays passed');
  end if;
  return new;
end $$;
--> statement-breakpoint
create or replace function public.rapt_happens_now(stated timestamptz) returns timestamptz
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  now_at timestamptz := public.rapt_deletion_clock();
begin
  if stated > now_at or stated < now_at - interval '1 minute' then
    perform public.rapt_refuse('deletion_time', 'a step of a deletion is dated with the time at which it is written');
  end if;
  return now_at;
end $$;
--> statement-breakpoint
create or replace function public.rapt_confirmed_now() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  perform public.rapt_happens_now(new.confirmed_at);
  return new;
end $$;
--> statement-breakpoint
create or replace function public.rapt_incident_rules() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  perform public.rapt_happens_now(new.detected_at);
  if not exists (select 1 from public.deletion_receipt_revisions
    where order_id = new.order_id and revision = new.contradicts_revision and status = 'FINAL') then
    perform public.rapt_refuse('incident_final', 'an incident contradicts a FINAL revision');
  end if;
  return null;
end $$;
--> statement-breakpoint
create or replace function public.rapt_second_sweep_proof(fence public.order_fences, proven_at timestamptz) returns integer
language sql stable set search_path = pg_catalog, pg_temp as $$
  select max(confirmed_copies) from public.deletion_sweeps
  where order_id = fence.order_id and kind = 'second' and leftovers = 0 and refusal is null
    and horizon_expires_at = fence.horizon_expires_at and least(began_at, recorded_at) >= fence.horizon_expires_at
    and seq > fence.outdated_up_to_seq and recorded_at = coalesce(proven_at, recorded_at)
    and not exists (
      select 1 from public.staging_grants, make_interval(secs => (limits ->> 'maxTokenLifeSeconds')::int) as life,
        make_interval(secs => (limits ->> 'maxJobRuntimeSeconds')::int + (limits ->> 'maxUploadTransferSeconds')::int
          + (limits ->> 'clockSkewSeconds')::int + (limits ->> 'transactionDelaySeconds')::int) as rest
      -- `greatest` ignores null, so `life` counts on its own. A limit that is missing refuses the proof. Whether one makes
      -- sense is for staging_grants_limits_check.
      where order_id = fence.order_id
        and (greatest(fence.deletion_started_at + life, expires_at) + rest <= fence.horizon_expires_at and life is not null) is not true
    )
$$;
--> statement-breakpoint
create or replace function public.rapt_verification_proof(fence public.order_fences, verified_at timestamptz) returns boolean
language sql stable set search_path = pg_catalog, pg_temp as $$
  select public.rapt_second_sweep_proof(fence, verified_at) is not distinct from count(confirmed_at)
    and coalesce(max(confirmed_at) <= verified_at, true)
  from public.external_copies where order_id = fence.order_id
$$;
--> statement-breakpoint
create or replace function public.rapt_sweep_rules() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  fence public.order_fences;
begin
  perform public.rapt_require_read_committed();
  select * into fence from public.order_fences where order_id = new.order_id for update;
  if new.seq <> (select coalesce(max(seq), 0) + 1 from public.deletion_sweeps where order_id = new.order_id)
    or new.horizon_expires_at is distinct from fence.horizon_expires_at or new.recorded_at is not null then
    perform public.rapt_refuse('sweep_begins', 'a sweep takes the next number and the horizon of its order, and has no result yet');
  end if;
  perform public.rapt_happens_now(new.began_at);
  if new.kind = 'second' and (fence.durable_delete_recorded_at is null or fence.first_sweep_done_at is null
    or fence.external_copies_closed_at is null or new.began_at < fence.horizon_expires_at) then
    perform public.rapt_refuse('sweep_second', 'a second sweep begins after the horizon, when DELETE_ORDER, the first sweep and the closed list are recorded');
  end if;
  if new.kind = 'second' and exists (select 1 from public.media_promotions where order_id = new.order_id and released_at is null) then
    perform public.rapt_refuse('sweep_promotions', 'a second sweep begins when every promotion is released');
  end if;
  return new;
end $$;
--> statement-breakpoint
create or replace function public.rapt_sweep_result() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  perform public.rapt_happens_now(new.recorded_at);
  new.confirmed_copies := (select count(*) from public.external_copies where order_id = new.order_id and confirmed_at is not null);
  return new;
end $$;
--> statement-breakpoint
create or replace function public.rapt_receipt_proof() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  fence public.order_fences;
  last public.deletion_receipt_revisions;
begin
  select * into fence from public.order_fences where order_id = new.order_id for update;
  select * into last from public.deletion_receipt_revisions where order_id = new.order_id and revision = new.revision - 1;
  -- A revision has the time of the last one if the clock went back since.
  if new.issued_at <> last.issued_at then
    perform public.rapt_happens_now(new.issued_at);
  end if;
  if new.finalized_at <> new.issued_at then
    perform public.rapt_happens_now(new.finalized_at);
  end if;
  -- `greatest` ignores a missing verification time. The next rule refuses that.
  if new.status = 'FINAL' and (fence.external_copies_closed_at is null
    or new.finalized_at < greatest(fence.deletion_started_at, new.internal_prefix_empty_verified_at)) then
    perform public.rapt_refuse('receipt_final', 'FINAL needs a closed list of external copies, and is not dated before the deletion or the verification');
  end if;
  -- What a revision can claim anew: FINAL, a satisfied horizon, and another verification time. To take that time back, when
  -- media was found, claims nothing. While copies are outstanding, only FINAL is refused, by the rules of the revisions.
  if (new.status = 'FINAL' or new.horizon_satisfied and not last.horizon_satisfied
      or new.internal_prefix_empty_verified_at is not null
        and new.internal_prefix_empty_verified_at is distinct from last.internal_prefix_empty_verified_at)
    and (new.internal_prefix_empty_verified_at is null or new.internal_prefix_empty_verified_at < last.issued_at
      or public.rapt_verification_proof(fence, new.internal_prefix_empty_verified_at) is not true) then
    perform public.rapt_refuse('receipt_proof', 'FINAL, a satisfied horizon and a verification time need a clean second sweep, recorded then, after every confirmation and not before the last revision');
  end if;
  if new.corrects_revision is not null
    and not exists (select 1 from public.deletion_incidents where order_id = new.order_id and contradicts_revision = new.corrects_revision) then
    perform public.rapt_refuse('receipt_incident', 'a FINAL revision is corrected only after the incident that contradicts it is recorded');
  end if;
  return new;
end $$;
--> statement-breakpoint
create or replace function public.rapt_deletion_holds() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  fence public.order_fences;
  receipt public.deletion_receipt_revisions;
begin
  perform public.rapt_require_read_committed();
  select * into fence from public.order_fences where order_id = new.order_id;
  select * into receipt from public.deletion_receipt_revisions where order_id = new.order_id order by revision desc limit 1;
  if tg_table_name in ('deletion_sweeps', 'deletion_incidents') then
    if new.leftovers > 0 and receipt.internal_prefix_empty_verified_at is not null then
      perform public.rapt_refuse('receipt_finding', 'leftovers are recorded together with a revision that withdraws the verification time');
    end if;
  end if;
  -- Not in one condition: without a receipt, that would count the copies again for each one that was added.
  if receipt.status = 'FINAL' then
    if public.rapt_verification_proof(fence, receipt.internal_prefix_empty_verified_at) is not true
      or exists (select 1 from public.external_copies where order_id = new.order_id and confirmed_at is null) then
      perform public.rapt_refuse('receipt_proof', 'what contradicts a FINAL revision is recorded together with its correction');
    end if;
  end if;
  return null;
end $$;
--> statement-breakpoint
create or replace function public.rapt_auth_invites_guard() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    if (new.id, new.token_sha256, new.user_id, new.user_kind, new.created_by, new.created_at, new.expires_at)
       is distinct from
       (old.id, old.token_sha256, old.user_id, old.user_kind, old.created_by, old.created_at, old.expires_at) then
      perform public.rapt_refuse('auth_enrollment_invites_frozen', 'an invite cannot change whom it is for or how long it lasts');
    end if;
    if new is distinct from old and (old.cancelled_at is not null or old.enrolled_at is not null) then
      perform public.rapt_refuse('auth_enrollment_invites_final', 'a cancelled or used invite is final');
    end if;
    if old.consumed_at is not null
       and (new.consumed_at, new.credential_id) is distinct from (old.consumed_at, old.credential_id) then
      perform public.rapt_refuse('auth_enrollment_invites_final', 'an invite is spent once, on one credential');
    end if;
    if old.consumed_at is null and new.consumed_at is not null and exists (
      select 1 from public.auth_passkeys where credential_id = new.credential_id) then
      perform public.rapt_refuse('auth_enrollment_invites_credential_exists', 'an invite requires a new credential');
    end if;
    if new.enrolled_at is distinct from old.enrolled_at and (new.expires_at <= clock_timestamp() or not exists (
      select 1 from public.auth_passkeys where user_id = new.user_id and credential_id = new.credential_id)) then
      perform public.rapt_refuse('auth_enrollment_invites_enrolled_passkey', 'an invite is used when its passkey is stored, before it expires');
    end if;
    return new;
  end if;

  if num_nonnulls(new.consumed_at, new.credential_id, new.cancelled_at, new.enrolled_at) > 0 then
    perform public.rapt_refuse('auth_enrollment_invites_start_open', 'a new invite starts open');
  end if;
  perform public.rapt_require_read_committed();
  -- Both people, always in the same order. The creator too, so that ending their access and an invite
  -- they are just issuing cannot pass each other.
  perform 1 from public.auth_users where id in (new.user_id, new.created_by) order by id for no key update;
  if not exists (select 1 from public.auth_users where id = new.user_id and disabled_at is null) then
    perform public.rapt_refuse('auth_enrollment_invites_enabled_user', 'only an enabled user can be invited');
  end if;
  if new.created_by is null then
    -- Nobody vouches for the first owner or for a recovery. The application has every other right on
    -- this table, so what counts is owning it.
    if not (select pg_has_role(current_user, relowner, 'usage') from pg_class where oid = tg_relid) then
      perform public.rapt_refuse('auth_enrollment_invites_operator_only', 'only the owner of the table can store an invite without a creator');
    end if;
    if exists (select 1 from public.auth_passkeys where user_id = new.user_id) then
      perform public.rapt_refuse('auth_enrollment_invites_no_passkeys', 'remove the passkeys of this person first');
    end if;
  elsif not exists (select 1 from public.auth_users u join public.auth_passkeys p on p.user_id = u.id
                    where u.id = new.created_by and u.role = 'owner' and u.disabled_at is null) then
    -- Otherwise the application could name anybody, even the invited person.
    perform public.rapt_refuse('auth_enrollment_invites_creator', 'only an enabled owner with a passkey can invite');
  end if;
  new.created_at := clock_timestamp(); -- The 24 hours count from here, whatever the caller says.
  return new;
end $$;
--> statement-breakpoint
alter table public.publication_approvals
  drop constraint publication_approvals_rollback_targets_check,
  add constraint publication_approvals_rollback_targets_check check (jsonb_typeof(pre_signed_rollback_targets) = 'array' and not jsonb_path_exists(pre_signed_rollback_targets,
        'strict $[*] ? (@.type() != "string" || !(@ like_regex "^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$"))')),
  drop constraint publication_approvals_signature_check,
  add constraint publication_approvals_signature_check check (signature is null or (jsonb_typeof(signature) = 'object' and signature ? 'credentialId'
        and signature - array['credentialId', 'publicKey', 'authenticatorData', 'clientDataJSON', 'signature'] = '{}'::jsonb
        and not jsonb_path_exists(signature, 'strict $.* ? (@.type() != "string" || !(@ like_regex "^[A-Za-z0-9_+/-]+=*$"))')));
