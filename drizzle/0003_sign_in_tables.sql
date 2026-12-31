-- Sign-in: people, passkeys, sessions and the invites that let a passkey in.
CREATE TABLE "auth_users" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"role" text NOT NULL,
	"principal_kind" text GENERATED ALWAYS AS (case when role = 'agent' then 'agent' else 'human' end) STORED NOT NULL,
	"disabled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_users_id_kind_key" UNIQUE("id","principal_kind"),
	CONSTRAINT "auth_users_role_check" CHECK ("role" in ('owner', 'operator', 'agent')),
	CONSTRAINT "auth_users_email_lowercase_check" CHECK (email = lower(email)),
	CONSTRAINT "auth_users_id_check" CHECK (("id" is null or "id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "auth_users_times_check" CHECK (least(disabled_at, created_at, updated_at) >= '1970-01-01 00:00:00+00' and greatest(disabled_at, created_at, updated_at) < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "auth_passkeys" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text,
	"public_key" text NOT NULL,
	"user_id" text NOT NULL,
	"user_kind" text DEFAULT 'human' NOT NULL,
	"credential_id" text NOT NULL,
	"counter" bigint NOT NULL,
	"device_type" text NOT NULL,
	"backed_up" boolean NOT NULL,
	"transports" text,
	"aaguid" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_passkeys_id_user_key" UNIQUE("id","user_id"),
	CONSTRAINT "auth_passkeys_human_only_check" CHECK (user_kind = 'human'),
	CONSTRAINT "auth_passkeys_id_check" CHECK (("id" is null or "id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "auth_passkeys_key_check" CHECK (credential_id <> '' and public_key <> '' and counter >= 0),
	CONSTRAINT "auth_passkeys_times_check" CHECK (created_at >= '1970-01-01 00:00:00+00' and created_at < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "auth_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"token" text NOT NULL,
	"user_id" text NOT NULL,
	"user_kind" text DEFAULT 'human' NOT NULL,
	"passkey_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_sessions_human_only_check" CHECK (user_kind = 'human'),
	CONSTRAINT "auth_sessions_times_check" CHECK (least(expires_at, last_seen_at, created_at, updated_at) >= '1970-01-01 00:00:00+00' and greatest(expires_at, last_seen_at, created_at, updated_at) < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "auth_accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token_expires_at" timestamp with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_accounts_no_password_check" CHECK (password is null and provider_id <> 'credential'),
	CONSTRAINT "auth_accounts_times_check" CHECK (least(access_token_expires_at, refresh_token_expires_at, created_at, updated_at) >= '1970-01-01 00:00:00+00' and greatest(access_token_expires_at, refresh_token_expires_at, created_at, updated_at) < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "auth_verifications" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_verifications_times_check" CHECK (least(expires_at, created_at, updated_at) >= '1970-01-01 00:00:00+00' and greatest(expires_at, created_at, updated_at) < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "auth_rate_limits" (
	"key" text PRIMARY KEY NOT NULL,
	"count" integer NOT NULL,
	"window_ends_at" timestamp with time zone NOT NULL,
	CONSTRAINT "auth_rate_limits_count_check" CHECK (count >= 1),
	CONSTRAINT "auth_rate_limits_times_check" CHECK (window_ends_at >= '1970-01-01 00:00:00+00' and window_ends_at < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "auth_enrollment_invites" (
	"id" text PRIMARY KEY NOT NULL,
	"token_sha256" text NOT NULL,
	"user_id" text NOT NULL,
	"user_kind" text DEFAULT 'human' NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"credential_id" text,
	"cancelled_at" timestamp with time zone,
	"enrolled_at" timestamp with time zone,
	CONSTRAINT "auth_enrollment_invites_token_check" CHECK ("token_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "auth_enrollment_invites_expiry_check" CHECK (expires_at > created_at and expires_at <= created_at + interval '24 hours'),
	CONSTRAINT "auth_enrollment_invites_spent_check" CHECK ((consumed_at is null) = (credential_id is null)),
	CONSTRAINT "auth_enrollment_invites_enrolled_check" CHECK (enrolled_at is null or (consumed_at is not null and cancelled_at is null)),
	CONSTRAINT "auth_enrollment_invites_human_only_check" CHECK (user_kind = 'human'),
	CONSTRAINT "auth_enrollment_invites_id_check" CHECK (("id" is null or "id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "auth_enrollment_invites_credential_check" CHECK (credential_id <> ''),
	CONSTRAINT "auth_enrollment_invites_times_check" CHECK (least(created_at, expires_at, consumed_at, cancelled_at, enrolled_at) >= '1970-01-01 00:00:00+00' and greatest(created_at, expires_at, consumed_at, cancelled_at, enrolled_at) < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
ALTER TABLE "auth_passkeys" ADD CONSTRAINT "auth_passkeys_human_user_fk" FOREIGN KEY ("user_id","user_kind") REFERENCES "public"."auth_users"("id","principal_kind") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_passkey_fk" FOREIGN KEY ("passkey_id","user_id") REFERENCES "public"."auth_passkeys"("id","user_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_human_user_fk" FOREIGN KEY ("user_id","user_kind") REFERENCES "public"."auth_users"("id","principal_kind") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "auth_accounts" ADD CONSTRAINT "auth_accounts_user_id_auth_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "auth_enrollment_invites" ADD CONSTRAINT "auth_enrollment_invites_created_by_auth_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."auth_users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "auth_enrollment_invites" ADD CONSTRAINT "auth_enrollment_invites_human_user_fk" FOREIGN KEY ("user_id","user_kind") REFERENCES "public"."auth_users"("id","principal_kind") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "auth_users_email_idx" ON "auth_users" USING btree ("email");
--> statement-breakpoint
CREATE UNIQUE INDEX "auth_passkeys_credential_idx" ON "auth_passkeys" USING btree ("credential_id");
--> statement-breakpoint
CREATE INDEX "auth_passkeys_user_idx" ON "auth_passkeys" USING btree ("user_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "auth_sessions_token_idx" ON "auth_sessions" USING btree ("token");
--> statement-breakpoint
CREATE INDEX "auth_sessions_user_idx" ON "auth_sessions" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX "auth_sessions_passkey_idx" ON "auth_sessions" USING btree ("passkey_id");
--> statement-breakpoint
CREATE INDEX "auth_sessions_expires_idx" ON "auth_sessions" USING btree ("expires_at");
--> statement-breakpoint
CREATE INDEX "auth_accounts_user_idx" ON "auth_accounts" USING btree ("user_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "auth_accounts_provider_idx" ON "auth_accounts" USING btree ("provider_id","account_id");
--> statement-breakpoint
CREATE INDEX "auth_verifications_identifier_idx" ON "auth_verifications" USING btree ("identifier");
--> statement-breakpoint
CREATE INDEX "auth_verifications_expires_idx" ON "auth_verifications" USING btree ("expires_at");
--> statement-breakpoint
CREATE INDEX "auth_rate_limits_window_idx" ON "auth_rate_limits" USING btree ("window_ends_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "auth_enrollment_invites_token_idx" ON "auth_enrollment_invites" USING btree ("token_sha256");
--> statement-breakpoint
CREATE INDEX "auth_enrollment_invites_user_idx" ON "auth_enrollment_invites" USING btree ("user_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "auth_enrollment_invites_enrolled_idx" ON "auth_enrollment_invites" USING btree ("user_id","credential_id") WHERE enrolled_at is not null;
--> statement-breakpoint
-- Enrolment ---------------------------------------------------------------------------------------
-- An invite is spent before its passkey is stored, in two transactions. Whatever happens in between,
-- the passkey must still answer to an invite that counts at the moment it is stored.
--
-- A new invite cancels every other unfinished one of that person, spent ones too. They stay cancelled,
-- so it makes no difference later whether the new invite was used, expired or deleted. Both guards
-- take the same lock on the person, so an enrolment and a recovery cannot pass each other unseen.
-- What goes to other rows is written after the insert, so only for a row that is really stored.
create function rapt_auth_invites_guard() returns trigger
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
create trigger auth_enrollment_invites_guard before insert or update on auth_enrollment_invites
  for each row execute function rapt_auth_invites_guard();
--> statement-breakpoint
-- Of several invites for one person in one statement, one stays open.
create function rapt_auth_invites_cancel_others() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  update public.auth_enrollment_invites set cancelled_at = clock_timestamp()
    where user_id = new.user_id and id <> new.id and cancelled_at is null and enrolled_at is null
      and exists (select 1 from public.auth_enrollment_invites where id = new.id and cancelled_at is null);
  return null;
end $$;
--> statement-breakpoint
create trigger auth_enrollment_invites_cancel_others after insert on auth_enrollment_invites
  for each row execute function rapt_auth_invites_cancel_others();
--> statement-breakpoint
create function rapt_auth_passkeys_guard() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    if (new.id, new.user_id, new.user_kind, new.credential_id, new.public_key, new.device_type, new.backed_up, new.created_at)
       is distinct from
       (old.id, old.user_id, old.user_kind, old.credential_id, old.public_key, old.device_type, old.backed_up, old.created_at) then
      perform public.rapt_refuse('auth_passkeys_frozen', 'a passkey cannot become another one; enrol a new one');
    end if;
    -- Two sign-ins can finish out of order; a counter that went back would hide a cloned key.
    new.counter := greatest(old.counter, new.counter);
    return new;
  end if;
  perform public.rapt_require_read_committed();
  perform 1 from public.auth_users where id = new.user_id and disabled_at is null for no key update;
  if not found then
    perform public.rapt_refuse('auth_passkeys_enabled_user', 'only an enabled user can enrol a passkey');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger auth_passkeys_guard before insert or update on auth_passkeys
  for each row execute function rapt_auth_passkeys_guard();
--> statement-breakpoint
-- Runs only for a passkey that is stored. It uses the invite and writes the audit row, so the three
-- commit together or not at all.
create function rapt_auth_passkeys_use_invite() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  invite text;
begin
  update public.auth_enrollment_invites set enrolled_at = clock_timestamp()
    where user_id = new.user_id and credential_id = new.credential_id
      and cancelled_at is null and enrolled_at is null and expires_at > clock_timestamp()
    returning id into invite;
  if invite is null then
    perform public.rapt_refuse('auth_passkeys_invite_required', 'no invite that still counts was spent on this passkey');
  end if;
  insert into public.audit_log (actor_id, actor_kind, actor_role, action, outcome, target_type, target_id, details)
    select id, 'human', role, 'auth.enroll_passkey', 'allowed', 'passkey', new.id, jsonb_build_object('invite_id', invite)
    from public.auth_users where id = new.user_id;
  return null;
end $$;
--> statement-breakpoint
create trigger auth_passkeys_use_invite after insert on auth_passkeys
  for each row execute function rapt_auth_passkeys_use_invite();
--> statement-breakpoint
-- The database cannot tell who adds a person or changes a role or somebody's access, so it names itself and no person.
create function rapt_auth_users_audit() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  insert into public.audit_log (actor_id, actor_kind, action, outcome, target_type, target_id, details)
    select 'database', 'system', action, 'allowed', 'user', new.id,
      jsonb_strip_nulls(jsonb_build_object('from_status', was, 'to_status', becomes))
    from (values
      ('auth.add_user', tg_op = 'INSERT', null, new.role),
      ('auth.change_role', tg_op = 'UPDATE' and old.role is distinct from new.role, old.role, new.role),
      ('auth.change_access', tg_op = 'UPDATE' and old.disabled_at is distinct from new.disabled_at,
        case when old.disabled_at is null then 'enabled' else 'disabled' end,
        case when new.disabled_at is null then 'enabled' else 'disabled' end)
    ) as change (action, happened, was, becomes) where happened;
  return null;
end $$;
--> statement-breakpoint
create trigger auth_users_audit after insert or update on auth_users
  for each row execute function rapt_auth_users_audit();
--> statement-breakpoint
select rapt_own_table(('public.' || t)::regclass, 'deletable') from unnest(array[
  'auth_accounts', 'auth_enrollment_invites', 'auth_passkeys', 'auth_rate_limits', 'auth_sessions',
  'auth_verifications']) t;
--> statement-breakpoint
select rapt_own_table('public.auth_users', 'keep_rows');
--> statement-breakpoint
-- The audit log refers to a person by id, so the application never updates that. A column added later needs a grant.
revoke update on auth_users from rapt_app;
--> statement-breakpoint
grant update (name, email, email_verified, image, role, disabled_at, updated_at) on auth_users to rapt_app;
