-- Bind a card to the exact edition on its order line.
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_id_order_edition_key" UNIQUE("id","order_id","edition_id");
--> statement-breakpoint
CREATE TABLE "card_batches" (
	"id" text PRIMARY KEY NOT NULL,
	"edition_id" text NOT NULL,
	"key_id" text NOT NULL,
	"quantity" integer NOT NULL,
	"minted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_batches_id_edition_key" UNIQUE("id","edition_id","key_id"),
	CONSTRAINT "card_batches_id_check" CHECK (("id" is null or "id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "card_batches_key_check" CHECK (("key_id" is null or "key_id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "card_batches_times_check" CHECK (minted_at >= '1970-01-01 00:00:00+00' and minted_at < '10000-01-01 00:00:00+00'),
	CONSTRAINT "card_batches_quantity_check" CHECK (quantity > 0)
);
--> statement-breakpoint
CREATE TABLE "card_entitlements" (
	"copy_id" text PRIMARY KEY NOT NULL,
	"order_id" text,
	"order_item_id" text,
	"order_generation" integer,
	"edition_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"key_id" text NOT NULL,
	"secret_hmac_hex" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"personalized_media_prefix" text,
	"restricted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_entitlements_generation_check" CHECK ((order_id is null) = (order_generation is null)),
	CONSTRAINT "card_entitlements_item_check" CHECK (order_item_id is null or order_id is not null),
	CONSTRAINT "card_entitlements_id_check" CHECK (("copy_id" is null or "copy_id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "card_entitlements_times_check" CHECK (least(restricted_at, created_at, updated_at) >= '1970-01-01 00:00:00+00' and greatest(restricted_at, created_at, updated_at) < '10000-01-01 00:00:00+00'),
	CONSTRAINT "card_entitlements_status_check" CHECK ("status" in ('active', 'pending_durable', 'withdrawn')),
	CONSTRAINT "card_entitlements_hmac_check" CHECK ("secret_hmac_hex" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "card_entitlements_media_prefix_check" CHECK (personalized_media_prefix is null or (order_id is not null and starts_with(personalized_media_prefix, 'orders/' || order_id || '/') and personalized_media_prefix ~ '^([A-Za-z0-9_-]+/)+$'))
);
--> statement-breakpoint
CREATE TABLE "consumed_approvals" (
	"approval_id" text PRIMARY KEY NOT NULL,
	"edition_id" text NOT NULL,
	"release_epoch" integer NOT NULL,
	"git_sha" text NOT NULL,
	"deployment_id" text NOT NULL,
	"env_config_digest" text NOT NULL,
	"bundle_sha256" text NOT NULL,
	"release_rev" integer NOT NULL,
	"rights_rev" integer NOT NULL,
	"receipt_id" text NOT NULL,
	"nonce" text NOT NULL,
	"consumed_by" text NOT NULL,
	"consumed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "consumed_approvals_actor_check" CHECK (("consumed_by" is null or "consumed_by" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "consumed_approvals_times_check" CHECK (consumed_at >= '1970-01-01 00:00:00+00' and consumed_at < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "edition_pointers" (
	"edition_id" text PRIMARY KEY NOT NULL,
	"design_id" text NOT NULL,
	"bundle_sha256" text NOT NULL,
	"bundle_url" text NOT NULL,
	"min_shell_version" text NOT NULL,
	"generic_public" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"publication_rev" integer DEFAULT 1 NOT NULL,
	"rights_rev" integer DEFAULT 1 NOT NULL,
	"release_epoch" integer DEFAULT 1 NOT NULL,
	"restricted_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "edition_pointers_id_check" CHECK (("edition_id" is null or "edition_id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "edition_pointers_design_check" CHECK (("design_id" is null or "design_id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "edition_pointers_url_check" CHECK (length(bundle_url) <= 512 and bundle_url ~ '^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~/-]*)?$'),
	CONSTRAINT "edition_pointers_version_check" CHECK (min_shell_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
	CONSTRAINT "edition_pointers_times_check" CHECK (least(restricted_at, updated_at) >= '1970-01-01 00:00:00+00' and greatest(restricted_at, updated_at) < '10000-01-01 00:00:00+00'),
	CONSTRAINT "edition_pointers_status_check" CHECK ("status" in ('active', 'pending_durable', 'withdrawn')),
	CONSTRAINT "edition_pointers_bundle_sha256_check" CHECK ("bundle_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "edition_pointers_revisions_check" CHECK (publication_rev >= 0 and rights_rev >= 0 and release_epoch >= 0)
);
--> statement-breakpoint
CREATE TABLE "publication_approvals" (
	"approval_id" text PRIMARY KEY NOT NULL,
	"edition_id" text NOT NULL,
	"release_epoch" integer NOT NULL,
	"git_sha" text NOT NULL,
	"deployment_id" text NOT NULL,
	"env_config_digest" text NOT NULL,
	"bundle_sha256" text NOT NULL,
	"release_rev" integer NOT NULL,
	"rights_rev" integer NOT NULL,
	"receipt_id" text NOT NULL,
	"pre_signed_rollback_targets" jsonb NOT NULL,
	"nonce" text NOT NULL,
	"status" text DEFAULT 'proposed' NOT NULL,
	"proposer_id" text NOT NULL,
	"approver_id" text,
	"approver_kind" text DEFAULT 'human' NOT NULL,
	"envelope_digest" text,
	"signature" jsonb,
	"proposed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_by" text,
	"revoked_by_kind" text DEFAULT 'human' NOT NULL,
	CONSTRAINT "publication_approvals_envelope_key" UNIQUE("approval_id","edition_id","release_epoch","git_sha","deployment_id","env_config_digest","bundle_sha256","release_rev","rights_rev","receipt_id","nonce"),
	CONSTRAINT "publication_approvals_id_check" CHECK (("approval_id" is null or "approval_id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "publication_approvals_edition_check" CHECK (("edition_id" is null or "edition_id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "publication_approvals_deployment_check" CHECK (("deployment_id" is null or "deployment_id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "publication_approvals_receipt_check" CHECK (("receipt_id" is null or "receipt_id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "publication_approvals_nonce_check" CHECK (nonce ~ '^[A-Za-z0-9_-]{1,128}$'),
	CONSTRAINT "publication_approvals_digest_check" CHECK ("envelope_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "publication_approvals_times_check" CHECK (least(proposed_at, decided_at, expires_at, revoked_at) >= '1970-01-01 00:00:00+00' and greatest(proposed_at, decided_at, expires_at, revoked_at) < '10000-01-01 00:00:00+00'),
	CONSTRAINT "publication_approvals_revoker_kind_check" CHECK (revoked_by_kind = 'human'),
	CONSTRAINT "publication_approvals_status_check" CHECK ("status" in ('proposed', 'approved', 'denied', 'revoked')),
	CONSTRAINT "publication_approvals_approver_kind_check" CHECK (approver_kind = 'human'),
	CONSTRAINT "publication_approvals_separation_check" CHECK (approver_id is null or approver_id <> proposer_id),
	CONSTRAINT "publication_approvals_shape_check" CHECK (case status
        when 'proposed' then approver_id is null and decided_at is null and expires_at is null and signature is null and envelope_digest is null
        when 'denied' then approver_id is not null and decided_at is not null and signature is null and envelope_digest is null and expires_at is null
        else approver_id is not null and decided_at is not null and signature is not null and envelope_digest is not null and expires_at is not null
      end),
	CONSTRAINT "publication_approvals_revoked_check" CHECK ((status = 'revoked') = (revoked_at is not null) and (status = 'revoked') = (revoked_by is not null)),
	CONSTRAINT "publication_approvals_expiry_check" CHECK (expires_at is null or (expires_at > decided_at and expires_at <= decided_at + interval '4 hours')),
	CONSTRAINT "publication_approvals_git_sha_check" CHECK (git_sha ~ '^[0-9a-f]{7,64}$'),
	CONSTRAINT "publication_approvals_env_digest_check" CHECK ("env_config_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "publication_approvals_bundle_sha256_check" CHECK ("bundle_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "publication_approvals_revisions_check" CHECK (release_epoch >= 0 and release_rev >= 0 and rights_rev >= 0),
	CONSTRAINT "publication_approvals_rollback_targets_check" CHECK (jsonb_typeof(pre_signed_rollback_targets) = 'array' and not jsonb_path_exists(pre_signed_rollback_targets,
        '$[*] ? (@.type() != "string" || !(@ like_regex "^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$"))')),
	CONSTRAINT "publication_approvals_signature_check" CHECK (signature is null or (jsonb_typeof(signature) = 'object' and signature ? 'credentialId'
        and signature - array['credentialId', 'publicKey', 'authenticatorData', 'clientDataJSON', 'signature'] = '{}'::jsonb
        and not jsonb_path_exists(signature, '$.* ? (@.type() != "string" || !(@ like_regex "^[A-Za-z0-9_+/-]+=*$"))')))
);
--> statement-breakpoint
CREATE TABLE "reinstatements" (
	"id" text PRIMARY KEY NOT NULL,
	"subject_kind" text NOT NULL,
	"subject_id" text NOT NULL,
	"decided_by" text NOT NULL,
	"decided_by_kind" text DEFAULT 'human' NOT NULL,
	"decision_ref" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"transaction_id" text DEFAULT '' NOT NULL,
	CONSTRAINT "reinstatements_id_check" CHECK (("id" is null or "id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "reinstatements_subject_check" CHECK (("subject_id" is null or "subject_id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "reinstatements_times_check" CHECK (created_at >= '1970-01-01 00:00:00+00' and created_at < '10000-01-01 00:00:00+00'),
	CONSTRAINT "reinstatements_subject_kind_check" CHECK ("subject_kind" in ('edition', 'copy')),
	CONSTRAINT "reinstatements_human_only_check" CHECK (decided_by_kind = 'human'),
	CONSTRAINT "reinstatements_decision_ref_check" CHECK (("decision_ref" is null or "decision_ref" ~ '^[A-Za-z0-9_.:-]{1,120}$'))
);
--> statement-breakpoint
ALTER TABLE "card_batches" ADD CONSTRAINT "card_batches_edition_id_edition_pointers_edition_id_fk" FOREIGN KEY ("edition_id") REFERENCES "public"."edition_pointers"("edition_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "card_entitlements" ADD CONSTRAINT "card_entitlements_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "card_entitlements" ADD CONSTRAINT "card_entitlements_edition_id_edition_pointers_edition_id_fk" FOREIGN KEY ("edition_id") REFERENCES "public"."edition_pointers"("edition_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "card_entitlements" ADD CONSTRAINT "card_entitlements_item_fk" FOREIGN KEY ("order_item_id","order_id","edition_id") REFERENCES "public"."order_items"("id","order_id","edition_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "card_entitlements" ADD CONSTRAINT "card_entitlements_batch_fk" FOREIGN KEY ("batch_id","edition_id","key_id") REFERENCES "public"."card_batches"("id","edition_id","key_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "consumed_approvals" ADD CONSTRAINT "consumed_approvals_envelope_fk" FOREIGN KEY ("approval_id","edition_id","release_epoch","git_sha","deployment_id","env_config_digest","bundle_sha256","release_rev","rights_rev","receipt_id","nonce") REFERENCES "public"."publication_approvals"("approval_id","edition_id","release_epoch","git_sha","deployment_id","env_config_digest","bundle_sha256","release_rev","rights_rev","receipt_id","nonce") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "publication_approvals" ADD CONSTRAINT "publication_approvals_proposer_id_auth_users_id_fk" FOREIGN KEY ("proposer_id") REFERENCES "public"."auth_users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "publication_approvals" ADD CONSTRAINT "publication_approvals_human_approver_fk" FOREIGN KEY ("approver_id","approver_kind") REFERENCES "public"."auth_users"("id","principal_kind") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "publication_approvals" ADD CONSTRAINT "publication_approvals_human_revoker_fk" FOREIGN KEY ("revoked_by","revoked_by_kind") REFERENCES "public"."auth_users"("id","principal_kind") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "reinstatements" ADD CONSTRAINT "reinstatements_human_owner_fk" FOREIGN KEY ("decided_by","decided_by_kind") REFERENCES "public"."auth_users"("id","principal_kind") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "card_batches_edition_idx" ON "card_batches" USING btree ("edition_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "card_entitlements_hmac_idx" ON "card_entitlements" USING btree ("key_id","secret_hmac_hex");
--> statement-breakpoint
CREATE INDEX "card_entitlements_order_idx" ON "card_entitlements" USING btree ("order_id");
--> statement-breakpoint
CREATE INDEX "card_entitlements_item_idx" ON "card_entitlements" USING btree ("order_item_id");
--> statement-breakpoint
CREATE INDEX "card_entitlements_edition_idx" ON "card_entitlements" USING btree ("edition_id");
--> statement-breakpoint
CREATE INDEX "card_entitlements_batch_idx" ON "card_entitlements" USING btree ("batch_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "consumed_approvals_nonce_idx" ON "consumed_approvals" USING btree ("nonce");
--> statement-breakpoint
CREATE UNIQUE INDEX "publication_approvals_nonce_idx" ON "publication_approvals" USING btree ("nonce");
--> statement-breakpoint
CREATE INDEX "publication_approvals_edition_idx" ON "publication_approvals" USING btree ("edition_id","proposed_at");
--> statement-breakpoint
CREATE INDEX "publication_approvals_approver_idx" ON "publication_approvals" USING btree ("approver_id") WHERE status = 'approved';
--> statement-breakpoint
CREATE INDEX "publication_approvals_open_idx" ON "publication_approvals" USING btree ("proposed_at") WHERE status = 'proposed';
--> statement-breakpoint
CREATE INDEX "reinstatements_subject_idx" ON "reinstatements" USING btree ("subject_kind","subject_id","created_at");
--> statement-breakpoint
CREATE INDEX "reinstatements_decided_by_idx" ON "reinstatements" USING btree ("decided_by");
--> statement-breakpoint
create function public.rapt_edition_pointer_guard() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if new.edition_id <> old.edition_id
     or new.publication_rev < old.publication_rev
     or new.rights_rev < old.rights_rev
     or new.release_epoch < old.release_epoch then
    perform public.rapt_refuse('edition_pointers_monotonic', 'edition revisions and the release epoch only move forward');
  end if;
  if new.bundle_sha256 <> old.bundle_sha256 and new.publication_rev = old.publication_rev then
    perform public.rapt_refuse('edition_pointers_monotonic', 'a new bundle needs a new publication_rev');
  end if;
  if new.design_id <> old.design_id then
    perform public.rapt_refuse('edition_pointers_frozen', 'an edition cannot change its design');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger edition_pointers_guard before update on public.edition_pointers
  for each row execute function public.rapt_edition_pointer_guard();
--> statement-breakpoint
create function public.rapt_reinstatement_guard() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  perform public.rapt_require_read_committed();
  perform 1 from public.auth_users where id = new.decided_by and role = 'owner' and disabled_at is null for share;
  if not found then
    perform public.rapt_refuse('reinstatements_current_owner', 'only an enabled owner can decide to reinstate');
  end if;
  new.created_at := clock_timestamp();
  new.transaction_id := pg_current_xact_id()::text;
  return new;
end $$;
--> statement-breakpoint
create trigger reinstatements_guard before insert on public.reinstatements
  for each row execute function public.rapt_reinstatement_guard();
--> statement-breakpoint
-- Editions and cards share one rule. Restricting (`pending_durable`, `withdrawn`) is always possible.
-- Coming back from a restriction needs an owner's decision, newer than it, from this transaction. A
-- row created as `pending_durable` was never on, so its first activation is an ordinary publication.
create function public.rapt_restriction_guard() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  subject text := to_jsonb(new) ->> (tg_argv[0] || '_id');
begin
  if tg_op = 'INSERT' then
    new.restricted_at := case when new.status = 'withdrawn' then clock_timestamp() end;
    return new;
  end if;
  new.restricted_at := old.restricted_at;
  if new.status = old.status then
    return new; -- public.rapt_restricted_again handles a status that was written once more
  end if;
  if new.status = 'withdrawn' or old.status = 'active' then
    new.restricted_at := clock_timestamp();
    return new;
  end if;
  if old.restricted_at is not null and not exists (
    select 1 from public.reinstatements r join public.auth_users u on u.id = r.decided_by
    where u.role = 'owner' and u.disabled_at is null and subject_kind = tg_argv[0] and subject_id = subject
      and r.created_at > old.restricted_at and transaction_id = pg_current_xact_id()::text
  ) then
    perform public.rapt_refuse('reinstatement_required', format('this %s is restricted; an owner must reinstate it', tg_argv[0]));
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger edition_pointers_restriction before insert or update on public.edition_pointers
  for each row execute function public.rapt_restriction_guard('edition');
--> statement-breakpoint
create trigger card_entitlements_restriction before insert or update on public.card_entitlements
  for each row execute function public.rapt_restriction_guard('copy');
--> statement-breakpoint
-- Restricting something that is already off is a new decision, so an older reinstatement no longer
-- counts. An update of other columns is not. These run after the two triggers above (by name).
create function public.rapt_restricted_again() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  new.restricted_at := clock_timestamp();
  return new;
end $$;
--> statement-breakpoint
create trigger edition_pointers_restriction_again before update of status on public.edition_pointers
  for each row when (new.status = old.status and old.status <> 'active' and old.restricted_at is not null)
  execute function public.rapt_restricted_again();
--> statement-breakpoint
create trigger card_entitlements_restriction_again before update of status on public.card_entitlements
  for each row when (new.status = old.status and old.status <> 'active' and old.restricted_at is not null)
  execute function public.rapt_restricted_again();
--> statement-breakpoint
create function public.rapt_card_entitlement_guard() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  activating boolean;
begin
  if tg_op = 'INSERT' then
    new.created_at := clock_timestamp();
    new.updated_at := new.created_at;
    activating := new.status = 'active' or new.personalized_media_prefix is not null;
  else
    if (new.copy_id, new.order_id, new.order_item_id, new.order_generation, new.edition_id, new.batch_id, new.key_id, new.secret_hmac_hex, new.created_at)
       is distinct from
       (old.copy_id, old.order_id, old.order_item_id, old.order_generation, old.edition_id, old.batch_id, old.key_id, old.secret_hmac_hex, old.created_at) then
      perform public.rapt_refuse('card_entitlements_frozen', 'a card cannot change its identity or order');
    end if;
    activating := (new.status = 'active' and old.status <> 'active')
      or (new.personalized_media_prefix is not null and new.personalized_media_prefix is distinct from old.personalized_media_prefix);
  end if;

  -- A new link needs the live generation even if it starts off. Restricting and clearing media stay possible.
  if new.order_id is not null and (tg_op = 'INSERT' or activating) then
    perform public.rapt_require_read_committed();
    perform 1 from public.orders where id = new.order_id for share;
    perform 1 from public.order_fences where order_id = new.order_id and deletion_state = 'ACTIVE'
      and order_generation = new.order_generation for share;
    if not found then
      perform public.rapt_refuse('order_not_active', 'a card needs the current generation of an ACTIVE order');
    end if;
    if activating and not public.rapt_orders_may_play_or_print(new.order_id) then
      perform public.rapt_refuse('card_entitlements_order_ineligible', 'the order may not play or print');
    end if;
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger card_entitlements_guard before insert or update on public.card_entitlements
  for each row execute function public.rapt_card_entitlement_guard();
--> statement-breakpoint
-- True while the approver is an enabled owner who still has the passkey that signed. The locks make
-- disabling a person or removing a passkey wait for this transaction, or this one see it.
create function public.rapt_approver_is_current(approver text, assertion jsonb) returns boolean
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  perform public.rapt_require_read_committed();
  perform 1 from public.auth_users where id = approver and role = 'owner' and disabled_at is null for share;
  if not found then
    return false;
  end if;
  perform 1 from public.auth_passkeys
    where user_id = approver and credential_id = assertion ->> 'credentialId'
      and (not (assertion ? 'publicKey') or public_key = assertion ->> 'publicKey') for key share;
  return found;
end $$;
--> statement-breakpoint
create function public.rapt_publication_approval_guard() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    new.proposed_at := clock_timestamp();
    if new.status <> 'proposed' then
      perform public.rapt_refuse('publication_approvals_start_proposed', 'an approval starts as a proposal');
    end if;
    return new;
  end if;
  if old.status = 'approved' and new.status = 'revoked' then
    if (to_jsonb(new) - array['status', 'revoked_at', 'revoked_by'])
       is distinct from (to_jsonb(old) - array['status', 'revoked_at', 'revoked_by']) then
      perform public.rapt_refuse('publication_approvals_envelope_frozen', 'a revocation changes nothing else');
    end if;
    -- A consumption in progress holds this row FOR SHARE, so by now it has committed or gone.
    perform public.rapt_require_read_committed();
    if exists (select 1 from public.consumed_approvals where approval_id = new.approval_id) then
      perform public.rapt_refuse('publication_approvals_consumed', 'a spent approval cannot be withdrawn');
    end if;
    new.revoked_at := clock_timestamp();
    return new;
  end if;
  if old.status <> 'proposed' or new.status = 'revoked' then
    perform public.rapt_refuse('publication_approvals_final', format('a %s approval cannot change', old.status));
  end if;
  if (new.approval_id, new.edition_id, new.release_epoch, new.git_sha, new.deployment_id, new.env_config_digest,
      new.bundle_sha256, new.release_rev, new.rights_rev, new.receipt_id, new.pre_signed_rollback_targets,
      new.nonce, new.proposer_id, new.proposed_at)
     is distinct from
     (old.approval_id, old.edition_id, old.release_epoch, old.git_sha, old.deployment_id, old.env_config_digest,
      old.bundle_sha256, old.release_rev, old.rights_rev, old.receipt_id, old.pre_signed_rollback_targets,
      old.nonce, old.proposer_id, old.proposed_at) then
    perform public.rapt_refuse('publication_approvals_envelope_frozen', 'the proposed envelope cannot change');
  end if;
  if new.status = 'approved' then
    if not public.rapt_approver_is_current(new.approver_id, new.signature) then
      perform public.rapt_refuse('publication_approvals_current_owner', 'only an enabled owner can approve, with a passkey they still have');
    end if;
  end if;
  if new.status in ('approved', 'denied') then
    new.decided_at := clock_timestamp();
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger publication_approvals_guard before insert or update on public.publication_approvals
  for each row execute function public.rapt_publication_approval_guard();
--> statement-breakpoint
create function public.rapt_consume_approval_guard() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  approval_expiry timestamptz;
  approver text;
  assertion jsonb;
begin
  -- Read the immutable signer without a row lock. Access removal takes the user, then the
  -- passkey, then withdraws approvals. Never hold an approval while waiting for either auth row.
  perform public.rapt_require_read_committed();
  select approver_id, signature into approver, assertion from public.publication_approvals
    where approval_id = new.approval_id and status = 'approved';
  if not found then
    perform public.rapt_refuse('consumed_approvals_must_be_approved', 'this approval is not approved');
  end if;
  if not public.rapt_approver_is_current(approver, assertion) then
    perform public.rapt_refuse('consumed_approvals_approver_current', 'the approver is no longer an enabled owner with that passkey');
  end if;
  -- A withdrawal could have won while we waited. Recheck under the final lock.
  select expires_at into approval_expiry from public.publication_approvals
    where approval_id = new.approval_id and status = 'approved' for share;
  if not found then
    perform public.rapt_refuse('consumed_approvals_must_be_approved', 'this approval was withdrawn');
  end if;
  new.consumed_at := clock_timestamp();
  if new.consumed_at >= approval_expiry then
    perform public.rapt_refuse('consumed_approvals_not_expired', 'this approval has expired');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger consumed_approvals_guard before insert on public.consumed_approvals
  for each row execute function public.rapt_consume_approval_guard();
--> statement-breakpoint

select public.rapt_own_table('public.edition_pointers', 'keep_rows'),
  public.rapt_own_table('public.card_batches', 'append_only'),
  public.rapt_own_table('public.card_entitlements', 'keep_rows'),
  public.rapt_own_table('public.reinstatements', 'append_only'),
  public.rapt_own_table('public.publication_approvals', 'keep_rows'),
  public.rapt_own_table('public.consumed_approvals', 'append_only');
--> statement-breakpoint
revoke update on public.edition_pointers, public.card_entitlements, public.publication_approvals from rapt_app;
--> statement-breakpoint
grant update (bundle_sha256, bundle_url, min_shell_version, generic_public, status, publication_rev, rights_rev, release_epoch)
  on public.edition_pointers to rapt_app;
--> statement-breakpoint
grant update (status, personalized_media_prefix) on public.card_entitlements to rapt_app;
--> statement-breakpoint
grant update (status, approver_id, envelope_digest, signature, expires_at, revoked_by)
  on public.publication_approvals to rapt_app;
