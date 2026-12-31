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
-- Refuses an identity value that the caller chose, also with OVERRIDING SYSTEM VALUE or COPY: a generated value
-- is the one that the sequence has just given to this session. Column rights cannot do this, because Drizzle
-- names the column in every insert (as DEFAULT). It runs as the owner, because rapt_app may not read a sequence.
create function rapt_generated_id() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  if (to_jsonb(new) ->> tg_argv[0])::bigint
    is distinct from currval(pg_get_serial_sequence(format('%I.%I', tg_table_schema, tg_table_name), tg_argv[0])) then
    raise object_not_in_prerequisite_state;
  end if;
  return new;
exception when object_not_in_prerequisite_state then
  -- currval raises the same when the sequence has given this session no value yet.
  perform rapt_refuse('generated_id', format('%s.%s is given by the database', tg_table_name, tg_argv[0]));
  return null;
end $$;
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "audit_log_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_id" text,
	"actor_kind" text NOT NULL,
	"actor_role" text,
	"action" text NOT NULL,
	"outcome" text NOT NULL,
	"target_type" text,
	"target_id" text,
	"reason_code" text,
	"request_id" text,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "audit_log_actor_kind_check" CHECK ("actor_kind" in ('human', 'agent', 'system', 'anonymous')),
	CONSTRAINT "audit_log_actor_check" CHECK ((actor_kind = 'anonymous') = (actor_id is null)),
	CONSTRAINT "audit_log_actor_id_check" CHECK (("actor_id" is null or "actor_id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "audit_log_actor_role_check" CHECK (actor_role is null or "actor_role" in ('owner', 'operator', 'agent')),
	CONSTRAINT "audit_log_action_check" CHECK (action ~ '^[a-z][a-z0-9_]*([.][a-z0-9_]+)+$'),
	CONSTRAINT "audit_log_outcome_check" CHECK ("outcome" in ('allowed', 'denied', 'failed')),
	CONSTRAINT "audit_log_target_type_check" CHECK (target_type is null or "target_type" in ('batch', 'card', 'contact', 'content', 'customer', 'deletion_receipt', 'dispute', 'edition', 'email', 'invite', 'media_copy', 'mode_b_job', 'order', 'order_item', 'passkey', 'payment', 'print_job', 'publication_approval', 'refund', 'reinstatement', 'reservation', 'session', 'sku', 'upload_grant', 'user')),
	CONSTRAINT "audit_log_target_id_check" CHECK (("target_id" is null or "target_id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "audit_log_request_id_check" CHECK (("request_id" is null or "request_id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "audit_log_reason_check" CHECK (("reason_code" is null or "reason_code" ~ '^[A-Za-z0-9_.:-]{1,120}$')),
	CONSTRAINT "audit_log_details_check" CHECK (jsonb_typeof(details) = 'object' and position('@' in details::text) = 0 and length(details::text) <= 4000)
);
--> statement-breakpoint
CREATE INDEX "audit_log_occurred_idx" ON "audit_log" USING btree ("occurred_at");
--> statement-breakpoint
CREATE INDEX "audit_log_actor_idx" ON "audit_log" USING btree ("actor_id","occurred_at");
--> statement-breakpoint
CREATE INDEX "audit_log_target_idx" ON "audit_log" USING btree ("target_type","target_id","occurred_at");
--> statement-breakpoint
CREATE INDEX "audit_log_request_idx" ON "audit_log" USING btree ("request_id");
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
-- Takes every right on one object from everybody but its owner. Some hosts have default privileges that give
-- the application or Supabase's REST roles rights on each new table, sequence and function.
create function rapt_close(object text) returns void
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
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
-- Closes one table and its sequences to everybody and opens the table to rapt_app as far as its class allows.
-- A migration calls this for each table it adds. A table that somebody else keeps in the schema is never touched.
--   append_only  read and insert
--   derived      read; only triggers write it
--   keep_rows    read, insert and update
--   deletable    read, insert, update and delete
create function rapt_own_table(t regclass, class text) returns void
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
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
  perform rapt_close(format('table %s', t));
  for sequence in
    select s.oid::regclass from pg_depend d join pg_class s on s.oid = d.objid and s.relkind = 'S'
    where d.classid = 'pg_class'::regclass and d.refclassid = 'pg_class'::regclass and d.refobjid = t
  loop
    perform rapt_close(format('sequence %s', sequence));
  end loop;
  if identity is not null then
    execute format('create trigger %I before insert on %s for each row execute function rapt_generated_id(%L)', name || '_generated_id', t, identity);
  end if;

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
select rapt_close('function rapt_own_table(regclass, text)'), rapt_close('function rapt_generated_id()');
--> statement-breakpoint
select rapt_own_table('public.audit_log', 'append_only');
--> statement-breakpoint
grant usage on schema public to rapt_app;
