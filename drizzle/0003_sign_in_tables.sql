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
	CONSTRAINT "auth_users_email_lowercase_check" CHECK (email = lower(email))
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
	CONSTRAINT "auth_passkeys_human_only_check" CHECK (user_kind = 'human')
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
	CONSTRAINT "auth_sessions_human_only_check" CHECK (user_kind = 'human')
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
	CONSTRAINT "auth_accounts_no_password_check" CHECK (password is null and provider_id <> 'credential')
);
--> statement-breakpoint
CREATE TABLE "auth_verifications" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_rate_limits" (
	"key" text PRIMARY KEY NOT NULL,
	"count" integer NOT NULL,
	"window_ends_at" timestamp with time zone NOT NULL,
	CONSTRAINT "auth_rate_limits_count_check" CHECK (count >= 1)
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
	CONSTRAINT "auth_enrollment_invites_human_only_check" CHECK (user_kind = 'human')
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
-- Enrolment ---------------------------------------------------------------------------------------
-- An invite is spent before its passkey is stored, in two transactions. Whatever happens in between,
-- the passkey must still answer to an invite that counts at the moment it is stored.
--
-- A new invite cancels every other unfinished one of that person, spent ones too. They stay cancelled,
-- so it makes no difference later whether the new invite was used, expired or deleted. Both triggers
-- take the same lock on the person, so an enrolment and a recovery cannot pass each other unseen.
create function rapt_auth_invites_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    if (new.id, new.token_sha256, new.user_id, new.user_kind, new.created_by, new.created_at, new.expires_at)
       is distinct from
       (old.id, old.token_sha256, old.user_id, old.user_kind, old.created_by, old.created_at, old.expires_at) then
      perform rapt_refuse('auth_enrollment_invites_frozen', 'an invite cannot change whom it is for or how long it lasts');
    end if;
    if new is distinct from old and (old.cancelled_at is not null or old.enrolled_at is not null) then
      perform rapt_refuse('auth_enrollment_invites_final', 'a cancelled or used invite is final');
    end if;
    if old.consumed_at is not null
       and (new.consumed_at, new.credential_id) is distinct from (old.consumed_at, old.credential_id) then
      perform rapt_refuse('auth_enrollment_invites_final', 'an invite is spent once, on one credential');
    end if;
    return new;
  end if;

  if num_nonnulls(new.consumed_at, new.credential_id, new.cancelled_at, new.enrolled_at) > 0 then
    perform rapt_refuse('auth_enrollment_invites_start_open', 'a new invite starts open');
  end if;
  perform rapt_require_read_committed();
  -- Both people, always in the same order. The creator too, so that ending their access and an invite
  -- they are just issuing cannot pass each other.
  perform 1 from auth_users where id in (new.user_id, new.created_by) order by id for no key update;
  if not exists (select 1 from auth_users where id = new.user_id and disabled_at is null) then
    perform rapt_refuse('auth_enrollment_invites_enabled_user', 'only an enabled user can be invited');
  end if;
  if new.created_by is null then
    -- Nobody vouches for the first owner or for a recovery. The application has every other right on
    -- this table, so what counts is owning it.
    if not (select pg_has_role(current_user, relowner, 'usage') from pg_class where oid = tg_relid) then
      perform rapt_refuse('auth_enrollment_invites_operator_only', 'only the owner of the table can store an invite without a creator');
    end if;
    if exists (select 1 from auth_passkeys where user_id = new.user_id) then
      perform rapt_refuse('auth_enrollment_invites_no_passkeys', 'remove the passkeys of this person first');
    end if;
  elsif not exists (select 1 from auth_users u join auth_passkeys p on p.user_id = u.id
                    where u.id = new.created_by and u.role = 'owner' and u.disabled_at is null) then
    -- Otherwise the application could name anybody, even the invited person.
    perform rapt_refuse('auth_enrollment_invites_creator', 'only an enabled owner with a passkey can invite');
  end if;
  update auth_enrollment_invites set cancelled_at = clock_timestamp()
    where user_id = new.user_id and cancelled_at is null and enrolled_at is null;
  return new;
end $$;
--> statement-breakpoint
create trigger auth_enrollment_invites_guard before insert or update on auth_enrollment_invites
  for each row execute function rapt_auth_invites_guard();
--> statement-breakpoint
-- The audit row is written here, so a passkey and its record commit together or not at all.
create function rapt_auth_passkeys_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  user_role text;
  invite text;
begin
  if tg_op = 'UPDATE' then
    if (new.id, new.user_id, new.user_kind, new.credential_id, new.public_key)
       is distinct from (old.id, old.user_id, old.user_kind, old.credential_id, old.public_key) then
      perform rapt_refuse('auth_passkeys_frozen', 'a passkey cannot become another one; enrol a new one');
    end if;
    -- Two sign-ins can finish out of order; a counter that went back would hide a cloned key.
    new.counter := greatest(old.counter, new.counter);
    return new;
  end if;
  perform rapt_require_read_committed();
  select role into user_role from auth_users where id = new.user_id and disabled_at is null for no key update;
  if user_role is null then
    perform rapt_refuse('auth_passkeys_enabled_user', 'only an enabled user can enrol a passkey');
  end if;
  update auth_enrollment_invites set enrolled_at = clock_timestamp()
    where user_id = new.user_id and credential_id = new.credential_id
      and cancelled_at is null and enrolled_at is null and expires_at > clock_timestamp()
    returning id into invite;
  if invite is null then
    perform rapt_refuse('auth_passkeys_invite_required', 'no invite that still counts was spent on this passkey');
  end if;
  insert into audit_log (actor_id, actor_kind, actor_role, action, outcome, target_type, target_id, details)
    values (new.user_id, 'human', user_role, 'auth.enroll_passkey', 'allowed', 'passkey', new.id,
            jsonb_build_object('invite_id', invite));
  return new;
end $$;
--> statement-breakpoint
create trigger auth_passkeys_guard before insert or update on auth_passkeys
  for each row execute function rapt_auth_passkeys_guard();
--> statement-breakpoint
select rapt_own_table(('public.' || t)::regclass, 'deletable') from unnest(array[
  'auth_accounts', 'auth_enrollment_invites', 'auth_passkeys', 'auth_rate_limits', 'auth_sessions', 'auth_users',
  'auth_verifications']) t;
