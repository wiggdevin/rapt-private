ALTER TABLE "customers" ADD COLUMN "erased_at" timestamp with time zone,
	ADD CONSTRAINT "customers_erased_check" CHECK ((erased_at >= '1970-01-01 00:00:00+00' and erased_at < '10000-01-01 00:00:00+00') and
      case when erased_at is null then email !~ '@erased[.]invalid$'
      else email = 'erased-' || encode(convert_to(id, 'UTF8'), 'hex') || '@erased.invalid'
        and name is null and stripe_customer_id is null end);
--> statement-breakpoint
CREATE TABLE "content_approvals" (
	"id" text PRIMARY KEY NOT NULL,
	"revision_id" text NOT NULL,
	"author_id" text NOT NULL,
	"reviewer_id" text NOT NULL,
	"reviewer_kind" text DEFAULT 'human' NOT NULL,
	"decision" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "content_approvals_revision_key" UNIQUE("revision_id"),
	CONSTRAINT "content_approvals_id_check" CHECK (("id" is null or "id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "content_approvals_human_check" CHECK (reviewer_kind = 'human' and reviewer_id <> author_id),
	CONSTRAINT "content_approvals_decision_check" CHECK ("decision" in ('approved', 'rejected')),
	CONSTRAINT "content_approvals_times_check" CHECK (created_at >= '1970-01-01 00:00:00+00' and created_at < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "content_items" (
	"id" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "content_items_id_check" CHECK (("id" is null or "id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "content_items_title_check" CHECK (title ~ '[^[:space:]]'),
	CONSTRAINT "content_items_times_check" CHECK (least(created_at, updated_at) >= '1970-01-01 00:00:00+00' and greatest(created_at, updated_at) < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "content_posts" (
	"id" text PRIMARY KEY NOT NULL,
	"revision_id" text NOT NULL,
	"channel" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"scheduled_at" timestamp with time zone,
	"published_at" timestamp with time zone,
	"post_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "content_posts_id_check" CHECK (("id" is null or "id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "content_posts_channel_check" CHECK (("channel" is null or "channel" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "content_posts_status_check" CHECK ("status" in ('draft', 'scheduled', 'publishing', 'published', 'failed', 'canceled')),
	CONSTRAINT "content_posts_publication_check" CHECK ((status <> 'scheduled' or scheduled_at is not null)
      and (status = 'published') = (published_at is not null) and (post_url is null or status = 'published')),
	CONSTRAINT "content_posts_url_check" CHECK (length(post_url) <= 512 and post_url ~ '^https://[A-Za-z0-9-]+([.][A-Za-z0-9-]+)+(/[A-Za-z0-9._~@:/?=&%+-]*)?$'),
	CONSTRAINT "content_posts_times_check" CHECK (least(scheduled_at, published_at, created_at, updated_at) >= '1970-01-01 00:00:00+00' and greatest(scheduled_at, published_at, created_at, updated_at) < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "content_revisions" (
	"id" text PRIMARY KEY NOT NULL,
	"item_id" text NOT NULL,
	"author_id" text NOT NULL,
	"body" text NOT NULL,
	"asset_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "content_revisions_author_key" UNIQUE("id","author_id"),
	CONSTRAINT "content_revisions_id_check" CHECK (("id" is null or "id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "content_revisions_body_check" CHECK (body ~ '[^[:space:]]'),
	CONSTRAINT "content_revisions_url_check" CHECK (length(asset_url) <= 512 and asset_url ~ '^https://[A-Za-z0-9-]+([.][A-Za-z0-9-]+)+(/[A-Za-z0-9._~/-]*)?$'),
	CONSTRAINT "content_revisions_times_check" CHECK (created_at >= '1970-01-01 00:00:00+00' and created_at < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "crm_contact_tags" (
	"contact_id" text NOT NULL,
	"tag_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "crm_contact_tags_contact_id_tag_id_pk" PRIMARY KEY("contact_id","tag_id"),
	CONSTRAINT "crm_contact_tags_times_check" CHECK (created_at >= '1970-01-01 00:00:00+00' and created_at < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "crm_contacts" (
	"id" text PRIMARY KEY NOT NULL,
	"customer_id" text,
	"kind" text NOT NULL,
	"display_name" text,
	"email" text,
	"email_hmac_hex" text,
	"company" text,
	"owner_id" text,
	"erased_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "crm_contacts_id_check" CHECK (("id" is null or "id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "crm_contacts_kind_check" CHECK ("kind" in ('customer', 'retailer', 'press', 'partner', 'other')),
	CONSTRAINT "crm_contacts_name_check" CHECK (display_name ~ '[^[:space:]]' and company ~ '[^[:space:]]'),
	CONSTRAINT "crm_contacts_address_check" CHECK ((email is null) = (email_hmac_hex is null) and (email is null or customer_id is null)
      and length(email) <= 254 and email = lower(email) and email ~ '^[^@[:space:]]+@[^@[:space:]]+$'),
	CONSTRAINT "crm_contacts_hmac_check" CHECK ("email_hmac_hex" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "crm_contacts_erased_check" CHECK (erased_at is null or num_nonnulls(display_name, company, email, email_hmac_hex) = 0),
	CONSTRAINT "crm_contacts_times_check" CHECK (least(erased_at, created_at, updated_at) >= '1970-01-01 00:00:00+00' and greatest(erased_at, created_at, updated_at) < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "crm_interactions" (
	"id" text PRIMARY KEY NOT NULL,
	"contact_id" text NOT NULL,
	"order_id" text,
	"channel" text NOT NULL,
	"direction" text NOT NULL,
	"summary" text NOT NULL,
	"actor_id" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "crm_interactions_id_check" CHECK (("id" is null or "id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "crm_interactions_channel_check" CHECK ("channel" in ('email', 'phone', 'meeting', 'social', 'support', 'other')),
	CONSTRAINT "crm_interactions_direction_check" CHECK ("direction" in ('inbound', 'outbound', 'internal')),
	CONSTRAINT "crm_interactions_summary_check" CHECK (length(summary) between 1 and 2000 and summary ~ '[^[:space:]]'),
	CONSTRAINT "crm_interactions_times_check" CHECK (least(occurred_at, created_at) >= '1970-01-01 00:00:00+00' and greatest(occurred_at, created_at) < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "crm_notes" (
	"id" text PRIMARY KEY NOT NULL,
	"contact_id" text NOT NULL,
	"author_id" text,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "crm_notes_id_check" CHECK (("id" is null or "id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "crm_notes_body_check" CHECK (body ~ '[^[:space:]]'),
	CONSTRAINT "crm_notes_times_check" CHECK (least(created_at, updated_at) >= '1970-01-01 00:00:00+00' and greatest(created_at, updated_at) < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "crm_tags" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "crm_tags_id_check" CHECK (("id" is null or "id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "crm_tags_name_check" CHECK (name = lower(name) and length(name) between 1 and 60 and name ~ '[^[:space:]]'),
	CONSTRAINT "crm_tags_times_check" CHECK (created_at >= '1970-01-01 00:00:00+00' and created_at < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "erased_email_hashes" (
	"email_hmac_hex" text PRIMARY KEY NOT NULL,
	"erased_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "erased_email_hashes_hmac_check" CHECK ("email_hmac_hex" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "erased_email_hashes_times_check" CHECK (erased_at >= '1970-01-01 00:00:00+00' and erased_at < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
ALTER TABLE "content_approvals" ADD CONSTRAINT "content_approvals_author_fk" FOREIGN KEY ("revision_id","author_id") REFERENCES "public"."content_revisions"("id","author_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "content_approvals" ADD CONSTRAINT "content_approvals_reviewer_fk" FOREIGN KEY ("reviewer_id","reviewer_kind") REFERENCES "public"."auth_users"("id","principal_kind") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "content_posts" ADD CONSTRAINT "content_posts_revision_id_content_revisions_id_fk" FOREIGN KEY ("revision_id") REFERENCES "public"."content_revisions"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "content_revisions" ADD CONSTRAINT "content_revisions_item_id_content_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."content_items"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "content_revisions" ADD CONSTRAINT "content_revisions_author_id_auth_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."auth_users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "crm_contact_tags" ADD CONSTRAINT "crm_contact_tags_contact_id_crm_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."crm_contacts"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "crm_contact_tags" ADD CONSTRAINT "crm_contact_tags_tag_id_crm_tags_id_fk" FOREIGN KEY ("tag_id") REFERENCES "public"."crm_tags"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "crm_contacts" ADD CONSTRAINT "crm_contacts_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "crm_contacts" ADD CONSTRAINT "crm_contacts_owner_id_auth_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."auth_users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "crm_interactions" ADD CONSTRAINT "crm_interactions_contact_id_crm_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."crm_contacts"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "crm_interactions" ADD CONSTRAINT "crm_interactions_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "crm_interactions" ADD CONSTRAINT "crm_interactions_actor_id_auth_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."auth_users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "crm_notes" ADD CONSTRAINT "crm_notes_contact_id_crm_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."crm_contacts"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "crm_notes" ADD CONSTRAINT "crm_notes_author_id_auth_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."auth_users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "content_posts_schedule_idx" ON "content_posts" USING btree ("scheduled_at") WHERE status = 'scheduled';
--> statement-breakpoint
CREATE INDEX "content_revisions_item_idx" ON "content_revisions" USING btree ("item_id","created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "crm_contacts_customer_idx" ON "crm_contacts" USING btree ("customer_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "crm_contacts_email_idx" ON "crm_contacts" USING btree ("email");
--> statement-breakpoint
CREATE INDEX "crm_contacts_hmac_idx" ON "crm_contacts" USING btree ("email_hmac_hex");
--> statement-breakpoint
CREATE INDEX "crm_interactions_contact_idx" ON "crm_interactions" USING btree ("contact_id","occurred_at");
--> statement-breakpoint
CREATE INDEX "crm_interactions_order_idx" ON "crm_interactions" USING btree ("order_id");
--> statement-breakpoint
CREATE INDEX "crm_notes_contact_idx" ON "crm_notes" USING btree ("contact_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "crm_tags_name_idx" ON "crm_tags" USING btree ("name");
--> statement-breakpoint
CREATE INDEX "email_outbox_hmac_idx" ON "email_outbox" USING btree ("recipient_email_hmac") WHERE recipient_email_hmac is not null;
--> statement-breakpoint
-- Block 6. The buyer (when known) comes before the address. A writer may
-- already hold a contact or delivery row needed by a sweep, so never wait
-- for a parent or an advisory lock. Keep both locks through commit.
create function public.rapt_crm_live(buyer text, digest text) returns void
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  perform public.rapt_require_read_committed();
  if buyer is not null then
    perform 1 from public.customers where id = buyer and erased_at is null for share nowait;
    if not found then
      perform public.rapt_refuse('customer_erased', 'a live customer is required');
    end if;
  end if;
  if digest is not null then
    if not pg_try_advisory_xact_lock_shared(6, hashtext(digest)) then
      raise serialization_failure using message = 'address erasure in progress';
    end if;
    if exists (select 1 from public.erased_email_hashes where email_hmac_hex = digest) then
      perform public.rapt_refuse('email_erased', 'the address was erased');
    end if;
  end if;
exception when lock_not_available then
  raise serialization_failure using message = 'customer is changing';
end $$;
--> statement-breakpoint
create function public.rapt_crm_hash_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  perform public.rapt_require_read_committed();
  if not pg_try_advisory_xact_lock(6, hashtext(new.email_hmac_hex)) then
    raise serialization_failure using message = 'address in use';
  end if;
  new.erased_at := clock_timestamp();
  return new;
end $$;
--> statement-breakpoint
create trigger erased_email_hashes_guard before insert on public.erased_email_hashes
  for each row execute function public.rapt_crm_hash_guard();
--> statement-breakpoint
-- Direct insertion of a digest also erases an address without a customer.
create function public.rapt_crm_hash_sweep() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  update public.crm_contacts set erased_at = new.erased_at
    where id in (select id from public.crm_contacts where email_hmac_hex = new.email_hmac_hex
      and erased_at is null for update nowait);
  update public.email_outbox set status = 'canceled'
    where id in (select id from public.email_outbox where recipient_email_hmac = new.email_hmac_hex
      and status in ('pending', 'sending') for update nowait);
  return null;
exception when lock_not_available then
  raise serialization_failure using message = 'delivery or contact is changing';
end $$;
--> statement-breakpoint
create trigger erased_email_hashes_sweep after insert on public.erased_email_hashes
  for each row execute function public.rapt_crm_hash_sweep();
--> statement-breakpoint
-- Only the trigger writes erased_at. The invoker passes a non-address
-- instruction through the existing email grant. It is never stored. Even a
-- direct UPDATE has to fence the digest. Encoding the id preserves uniqueness
-- for ids that differ only by case.
create function public.rapt_crm_customer_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
  digest text;
begin
  if tg_op = 'INSERT' then
    if new.erased_at is not null or starts_with(new.email, '!erase-customer:') then
      perform public.rapt_refuse('customers_erased_check', 'a customer starts live');
    end if;
    return new;
  end if;
  if new.erased_at is distinct from old.erased_at or old.erased_at is not null then
    perform public.rapt_refuse('customers_erased_check', 'customer erasure is final');
  end if;
  digest := substring(new.email from '^!erase-customer:([0-9a-f]{64})$');
  if digest is not null then
    insert into public.erased_email_hashes (email_hmac_hex) values (digest) on conflict do nothing;
    if exists (select 1 from public.crm_contacts where email = old.email and email_hmac_hex <> digest)
       or exists (select 1 from public.email_outbox where recipient_email = old.email and recipient_email_hmac <> digest) then
      perform public.rapt_refuse('customer_erasure_digest', 'the contact or delivery and customer address digests disagree');
    end if;
    new.email := 'erased-' || encode(convert_to(old.id, 'UTF8'), 'hex') || '@erased.invalid';
    new.name := null;
    new.stripe_customer_id := null;
    new.erased_at := clock_timestamp();
  elsif starts_with(new.email, '!erase-customer:') then
    perform public.rapt_refuse('erased_email_hashes_hmac_check', 'supply the keyed address digest');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger customers_erasure_guard before insert or update on public.customers
  for each row execute function public.rapt_crm_customer_guard();
--> statement-breakpoint
create function public.rapt_erase_customer(p_customer_id text, p_email_hmac_hex text) returns void
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  perform public.rapt_require_read_committed();
  if p_email_hmac_hex is null or p_email_hmac_hex !~ '^[0-9a-f]{64}$' then
    perform public.rapt_refuse('erased_email_hashes_hmac_check', 'supply the keyed address digest');
  end if;
  perform 1 from public.customers where id = p_customer_id for update nowait;
  if not found then
    perform public.rapt_refuse('customer_missing', 'unknown customer');
  end if;
  update public.customers set email = '!erase-customer:' || p_email_hmac_hex
    where id = p_customer_id and erased_at is null;
exception when lock_not_available then
  raise serialization_failure using message = 'customer in use';
end $$;
--> statement-breakpoint
create function public.rapt_crm_customer_sweep() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  update public.crm_contacts set erased_at = new.erased_at
    where id in (select id from public.crm_contacts where customer_id = new.id
      and erased_at is null for update nowait);
  -- Gifts and support cases can involve two different buyers. Do not wait
  -- on the other buyer's sweep while holding locks from the address sweep.
  update public.crm_interactions set summary = '[erased]'
    where id in (select id from public.crm_interactions where summary <> '[erased]'
      and order_id in (select id from public.orders where customer_id = new.id) for update nowait);
  update public.email_outbox set status = 'canceled'
    where id in (select id from public.email_outbox where status in ('pending', 'sending') and
      (customer_id = new.id or order_id in (select id from public.orders where customer_id = new.id)) for update nowait);
  delete from public.order_recipients
    where order_id in (select r.order_id from public.order_recipients r
      join public.orders o on o.id = r.order_id where o.customer_id = new.id for update of r nowait);
  return null;
exception when lock_not_available then
  raise serialization_failure using message = 'customer records are changing';
end $$;
--> statement-breakpoint
create trigger customers_erasure_sweep after update on public.customers
  for each row when (old.erased_at is null and new.erased_at is not null)
  execute function public.rapt_crm_customer_sweep();
--> statement-breakpoint
create function public.rapt_crm_contact_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  perform public.rapt_require_read_committed();
  if tg_op = 'UPDATE' then
    if old.erased_at is not null then
      perform public.rapt_refuse('crm_contacts_erased_check', 'contact erasure is final');
    end if;
    if new.erased_at is not null then
      if new.customer_id is distinct from old.customer_id then
        perform public.rapt_refuse('write_once', 'the customer cannot change during erasure');
      end if;
      if old.customer_id is null and old.email is not null
         and not exists (select 1 from public.erased_email_hashes where email_hmac_hex = old.email_hmac_hex)
         and exists (select 1 from public.customers where email = old.email and erased_at is null) then
        perform public.rapt_refuse('crm_contacts_use_customer_erasure', 'erase the customer record with this address instead');
      end if;
      new.erased_at := clock_timestamp();
      new.display_name := null;
      new.email := null;
      new.email_hmac_hex := null;
      new.company := null;
      return new;
    end if;
    if old.email is not null and (old.email, old.email_hmac_hex) is distinct from (new.email, new.email_hmac_hex) then
      perform public.rapt_refuse('crm_contacts_address_frozen', 'erase the old address before replacing a contact');
    end if;
  elsif new.erased_at is not null then
    perform public.rapt_refuse('crm_contacts_erased_check', 'a contact starts live');
  end if;
  perform public.rapt_crm_live(new.customer_id, new.email_hmac_hex);
  return new;
end $$;
--> statement-breakpoint
create trigger crm_contacts_guard before insert or update on public.crm_contacts
  for each row execute function public.rapt_crm_contact_guard();
--> statement-breakpoint
create trigger crm_contacts_write_once before update on public.crm_contacts
  for each row execute function public.rapt_write_once('kind', 'display_name', 'company', 'email', 'email_hmac_hex', 'owner_id', 'updated_at');
--> statement-breakpoint
create function public.rapt_crm_contact_sweep() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  if old.email_hmac_hex is not null then
    insert into public.erased_email_hashes (email_hmac_hex) values (old.email_hmac_hex) on conflict do nothing;
  end if;
  delete from public.crm_notes
    where id in (select id from public.crm_notes where contact_id = new.id for update nowait);
  -- Join table grants no UPDATE privilege; child inserts lock crm_contacts FOR SHARE NOWAIT first.
  delete from public.crm_contact_tags where contact_id = new.id;
  update public.crm_interactions set summary = '[erased]'
    where id in (select id from public.crm_interactions where contact_id = new.id and summary <> '[erased]' for update nowait);
  return null;
exception when lock_not_available then
  raise serialization_failure using message = 'contact records are changing';
end $$;
--> statement-breakpoint
create trigger crm_contacts_sweep after update on public.crm_contacts
  for each row when (old.erased_at is null and new.erased_at is not null)
  execute function public.rapt_crm_contact_sweep();
--> statement-breakpoint
-- A child write and erasure must also serialize when the contact has no address.
create function public.rapt_crm_child_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  perform public.rapt_require_read_committed();
  if tg_table_name = 'crm_interactions' then
    if tg_op = 'UPDATE' and old.summary = '[erased]' and new.summary <> '[erased]' then
      perform public.rapt_refuse('crm_interactions_erased', 'redacted text cannot be restored');
    end if;
    if tg_op = 'UPDATE' and new.summary = '[erased]' and new.order_id is not distinct from old.order_id then return new; end if;
    if new.order_id is not null then
      perform public.rapt_crm_live(o.customer_id, null) from public.orders o where o.id = new.order_id;
      if not found then
        perform public.rapt_refuse('crm_interactions_order', 'the order must already exist');
      end if;
    end if;
  end if;
  perform 1 from public.crm_contacts where id = new.contact_id and erased_at is null for share nowait;
  if not found then
    perform public.rapt_refuse('crm_contact_erased', 'a live contact is required');
  end if;
  return new;
exception when lock_not_available then
  raise serialization_failure using message = 'contact is changing';
end $$;
--> statement-breakpoint
create trigger crm_notes_guard before insert or update on public.crm_notes
  for each row execute function public.rapt_crm_child_guard();
--> statement-breakpoint
create trigger crm_notes_write_once before update on public.crm_notes
  for each row execute function public.rapt_write_once('body', 'updated_at');
--> statement-breakpoint
create trigger crm_contact_tags_guard before insert or update on public.crm_contact_tags
  for each row execute function public.rapt_crm_child_guard();
--> statement-breakpoint
create trigger crm_interactions_guard before insert or update on public.crm_interactions
  for each row execute function public.rapt_crm_child_guard();
--> statement-breakpoint
create trigger crm_interactions_write_once before update on public.crm_interactions
  for each row execute function public.rapt_write_once('summary');
--> statement-breakpoint
-- The order's customer never changes. Even a gift delivery with no
-- customer_id on the envelope shares the buyer's erasure fence.
create function public.rapt_email_privacy() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  perform public.rapt_crm_live(o.customer_id, new.recipient_email_hmac) from public.orders o where o.id = new.order_id;
  if not found then
    perform public.rapt_refuse('email_outbox_generation_check', 'mail needs an existing order');
  end if;
  return new;
end $$;
--> statement-breakpoint
-- Outside the temporary eligibility subtransaction in 0012. A live
-- enqueue, claim or retry holds the locks even with immediate constraints.
create trigger email_outbox_privacy before insert or update on public.email_outbox
  for each row when (new.status in ('pending', 'sending')) execute function public.rapt_email_privacy();
--> statement-breakpoint
create function public.rapt_email_fence_sweep() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  update public.email_outbox set status = 'canceled'
    where order_id = new.order_id and status in ('pending', 'sending')
      and template_name <> case new.deletion_state when 'DELETING' then 'deletion_request_received' else 'deletion_receipt' end;
  return null;
end $$;
--> statement-breakpoint
create trigger order_fences_cancel_mail after update on public.order_fences
  for each row when (old.deletion_state <> new.deletion_state and new.deletion_state in ('DELETING', 'DELETED'))
  execute function public.rapt_email_fence_sweep();
--> statement-breakpoint
-- Orders already at a deletion fence when this migration lands.
update public.email_outbox m set status = 'canceled' from public.order_fences f
  where m.order_id = f.order_id and m.status in ('pending', 'sending') and
    ((f.deletion_state = 'DELETING' and m.template_name <> 'deletion_request_received')
      or (f.deletion_state = 'DELETED' and m.template_name <> 'deletion_receipt'));
--> statement-breakpoint
-- Keep 0005's order -> fence locking and order_fences_forget_recipient.
-- Erasure also permits removal during fulfillment and prevents reinsertion.
create or replace function public.rapt_orders_recipient_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
  state text;
begin
  if tg_op = 'DELETE' then
    -- Without a lock: an order that has come this far does not go back.
    if exists (select 1 from public.orders o join public.order_fences f on f.order_id = o.id
      join public.customers c on c.id = o.customer_id where o.id = old.order_id and c.erased_at is null
      and f.deletion_state = 'ACTIVE' and o.status not in ('delivered', 'payment_failed', 'canceled', 'refunded')) then
      perform public.rapt_refuse('order_recipients_needed', 'the address stays until the order is delivered, stopped or being deleted');
    end if;
    return old;
  end if;
  if tg_op = 'UPDATE' and new.order_id <> old.order_id then
    perform public.rapt_refuse('write_once', 'order_recipients.order_id is written once');
  end if;
  -- Before any wait: this row is locked already, and the end of a deletion locks the fence and then this row.
  if exists (select 1 from public.order_fences where order_id = new.order_id and deletion_state <> 'ACTIVE') then
    perform public.rapt_refuse('order_not_active', 'this needs an order that is ACTIVE');
  end if;
  select status into state from public.orders where id = new.order_id for no key update;
  perform public.rapt_orders_need_active(new.order_id);
  if state is null or state not in ('pending_payment', 'paid', 'generating', 'qa_flagged', 'printing') then
    perform public.rapt_refuse('order_recipients_closed', 'an address is written only until the order is shipped or stopped');
  end if;
  perform public.rapt_crm_live(o.customer_id, null) from public.orders o where o.id = new.order_id;
  return new;
end $$;
--> statement-breakpoint
create function public.rapt_content_approval_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  perform public.rapt_require_read_committed();
  perform 1 from public.auth_users where id = new.reviewer_id and disabled_at is null for share;
  if not found then
    perform public.rapt_refuse('content_approvals_enabled_reviewer', 'approval requires an enabled human reviewer');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger content_approvals_guard before insert on public.content_approvals
  for each row execute function public.rapt_content_approval_guard();
--> statement-breakpoint
-- The decision and the revision are immutable. The two composite foreign
-- keys prove who wrote that revision and who can review it.
create function public.rapt_content_post_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'UPDATE' and old.status = 'published' then
    perform public.rapt_refuse('content_posts_terminal', 'a published post cannot move back or change');
  end if;
  if new.status in ('scheduled', 'publishing', 'published') and not exists (
    select 1 from public.content_approvals where revision_id = new.revision_id and decision = 'approved'
  ) then
    perform public.rapt_refuse('content_posts_approved', 'publication requires approval of this revision');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger content_posts_guard before insert or update on public.content_posts
  for each row execute function public.rapt_content_post_guard();
--> statement-breakpoint
select public.rapt_own_table('public.erased_email_hashes', 'append_only'),
  public.rapt_own_table('public.crm_contacts', 'keep_rows'),
  public.rapt_own_table('public.crm_notes', 'deletable'),
  public.rapt_own_table('public.crm_tags', 'keep_rows'),
  public.rapt_own_table('public.crm_contact_tags', 'deletable'),
  public.rapt_own_table('public.crm_interactions', 'keep_rows'),
  public.rapt_own_table('public.content_items', 'keep_rows'),
  public.rapt_own_table('public.content_revisions', 'append_only'),
  public.rapt_own_table('public.content_approvals', 'append_only'),
  public.rapt_own_table('public.content_posts', 'keep_rows');
--> statement-breakpoint
revoke update on public.crm_contacts, public.crm_notes, public.crm_tags, public.crm_contact_tags,
  public.crm_interactions, public.content_items, public.content_posts from rapt_app;
--> statement-breakpoint
grant update (customer_id, kind, display_name, email, email_hmac_hex, company, owner_id, erased_at) on public.crm_contacts to rapt_app;
--> statement-breakpoint
grant update (body) on public.crm_notes to rapt_app;
--> statement-breakpoint
grant update (name) on public.crm_tags to rapt_app;
--> statement-breakpoint
grant update (order_id, summary) on public.crm_interactions to rapt_app;
--> statement-breakpoint
grant update (title) on public.content_items to rapt_app;
--> statement-breakpoint
grant update (status, scheduled_at, published_at, post_url) on public.content_posts to rapt_app;
--> statement-breakpoint
select public.rapt_close('function public.rapt_erase_customer(text, text)');
--> statement-breakpoint
grant execute on function public.rapt_erase_customer(text, text) to rapt_app;
