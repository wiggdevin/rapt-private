-- Where an order stands in its deletion, what it had allowed, and its receipts. src/deletion/ports.ts
-- has the rules. The guards below repeat those that a faulty or forgotten caller could break for good.

-- The only clock of the deletion store, in whole milliseconds. Tests replace this function.
create function rapt_deletion_clock() returns timestamptz
language sql volatile set search_path = pg_catalog, pg_temp as $$
  select date_trunc('milliseconds', clock_timestamp())
$$;
--> statement-breakpoint
CREATE TABLE "order_fences" (
	"order_id" text PRIMARY KEY NOT NULL,
	"deletion_state" text DEFAULT 'ACTIVE' NOT NULL,
	"order_generation" integer DEFAULT 1 NOT NULL,
	"deletion_started_at" timestamp (3) with time zone,
	"horizon_expires_at" timestamp (3) with time zone,
	"external_copies_closed_at" timestamp (3) with time zone,
	CONSTRAINT "order_fences_id_check" CHECK ("order_id" ~ '^[A-Za-z0-9_-]{1,64}$'),
	CONSTRAINT "order_fences_state_check" CHECK ("deletion_state" in ('ACTIVE', 'DELETING', 'DELETED')),
	CONSTRAINT "order_fences_started_check" CHECK ((deletion_state = 'ACTIVE') = (deletion_started_at is null) and (deletion_state = 'ACTIVE') = (horizon_expires_at is null)),
	CONSTRAINT "order_fences_closed_check" CHECK (deletion_state <> 'ACTIVE' or external_copies_closed_at is null),
	CONSTRAINT "order_fences_horizon_check" CHECK (horizon_expires_at >= deletion_started_at)
);
--> statement-breakpoint
CREATE TABLE "staging_grants" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "staging_grants_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"order_id" text NOT NULL,
	"order_generation" integer NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"limits" jsonb NOT NULL,
	CONSTRAINT "staging_grants_limits_check" CHECK (case when jsonb_typeof(limits) = 'object' and limits ?& array['maxTokenLifeSeconds', 'maxJobRuntimeSeconds', 'maxUploadTransferSeconds', 'clockSkewSeconds', 'transactionDelaySeconds'] and limits - array['maxTokenLifeSeconds', 'maxJobRuntimeSeconds', 'maxUploadTransferSeconds', 'clockSkewSeconds', 'transactionDelaySeconds'] = '{}' and (limits -> 'maxTokenLifeSeconds')::text ~ '^[1-9][0-9]{0,7}$' and (limits -> 'maxJobRuntimeSeconds')::text ~ '^(0|[1-9][0-9]{0,7})$' and (limits -> 'maxUploadTransferSeconds')::text ~ '^[1-9][0-9]{0,7}$' and (limits -> 'clockSkewSeconds')::text ~ '^(0|[1-9][0-9]{0,7})$' and (limits -> 'transactionDelaySeconds')::text ~ '^[1-9][0-9]{0,7}$' then (limits ->> 'maxTokenLifeSeconds')::integer + (limits ->> 'maxJobRuntimeSeconds')::integer + (limits ->> 'maxUploadTransferSeconds')::integer + (limits ->> 'clockSkewSeconds')::integer + (limits ->> 'transactionDelaySeconds')::integer <= 31536000 else false end),
	CONSTRAINT "staging_grants_expires_check" CHECK (expires_at >= '1970-01-01 00:00:00+00' and expires_at < '9999-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "media_promotions" (
	"order_id" text NOT NULL,
	"promotion_id" text NOT NULL,
	"order_generation" integer,
	"final_key" text,
	"registered_at" timestamp (3) with time zone,
	"released_at" timestamp (3) with time zone,
	CONSTRAINT "media_promotions_order_id_promotion_id_pk" PRIMARY KEY("order_id","promotion_id"),
	CONSTRAINT "media_promotions_id_check" CHECK (("promotion_id" is null or "promotion_id" ~ '^[A-Za-z0-9_.:-]{1,120}$')),
	CONSTRAINT "media_promotions_registered_check" CHECK (num_nonnulls(final_key, registered_at, order_generation) in (0, 3) and (final_key is not null or released_at is not null)),
	CONSTRAINT "media_promotions_key_check" CHECK (starts_with(final_key, 'orders/' || order_id || '/') and substr(final_key, length('orders/' || order_id || '/') + 1) ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$')
);
--> statement-breakpoint
CREATE TABLE "external_copies" (
	"copy_id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"kind" text NOT NULL,
	"registered_at" timestamp (3) with time zone NOT NULL,
	"confirmed_at" timestamp (3) with time zone,
	"confirmed_by" text,
	"evidence_ref" text,
	CONSTRAINT "external_copies_id_check" CHECK (("copy_id" is null or "copy_id" ~ '^[A-Za-z0-9_.:-]{1,120}$')),
	CONSTRAINT "external_copies_kind_check" CHECK ("kind" in ('ai_vendor', 'downloaded_print_composite', 'print_vendor')),
	CONSTRAINT "external_copies_confirmed_check" CHECK (num_nonnulls(confirmed_at, confirmed_by, evidence_ref) in (0, 3)),
	CONSTRAINT "external_copies_confirmed_by_check" CHECK (("confirmed_by" is null or "confirmed_by" ~ '^[A-Za-z0-9_.:-]{1,120}$')),
	CONSTRAINT "external_copies_evidence_check" CHECK (("evidence_ref" is null or "evidence_ref" ~ '^[A-Za-z0-9_.:-]{1,120}$'))
);
--> statement-breakpoint
CREATE TABLE "deletion_receipt_revisions" (
	"order_id" text NOT NULL,
	"revision" integer NOT NULL,
	"receipt_id" text NOT NULL,
	"order_generation" integer NOT NULL,
	"status" text NOT NULL,
	"internal_prefix_empty_verified_at" timestamp (3) with time zone,
	"horizon_satisfied" boolean NOT NULL,
	"ai_vendor" text NOT NULL,
	"downloaded_print_composite" text NOT NULL,
	"print_vendor" text NOT NULL,
	"issued_at" timestamp (3) with time zone NOT NULL,
	"finalized_at" timestamp (3) with time zone,
	"corrects_revision" integer,
	"correction_opened_at" timestamp (3) with time zone,
	CONSTRAINT "deletion_receipt_revisions_order_id_revision_pk" PRIMARY KEY("order_id","revision"),
	CONSTRAINT "deletion_receipt_revisions_receipt_id_check" CHECK ("receipt_id" ~ '^[A-Za-z0-9_.:-]{1,128}$'),
	CONSTRAINT "deletion_receipt_revisions_status_check" CHECK ("status" in ('PROVISIONAL', 'FINAL')),
	CONSTRAINT "deletion_receipt_revisions_ai_vendor_check" CHECK ("ai_vendor" in ('not_applicable', 'outstanding', 'confirmed')),
	CONSTRAINT "deletion_receipt_revisions_downloaded_print_composite_check" CHECK ("downloaded_print_composite" in ('not_applicable', 'outstanding', 'confirmed')),
	CONSTRAINT "deletion_receipt_revisions_print_vendor_check" CHECK ("print_vendor" in ('not_applicable', 'outstanding', 'confirmed')),
	CONSTRAINT "deletion_receipt_revisions_final_check" CHECK ((status = 'FINAL') = (finalized_at is not null) and (status <> 'FINAL' or (horizon_satisfied and internal_prefix_empty_verified_at is not null and 'outstanding' not in (ai_vendor, downloaded_print_composite, print_vendor)))),
	CONSTRAINT "deletion_receipt_revisions_correction_check" CHECK (num_nonnulls(corrects_revision, correction_opened_at) in (0, 2) and corrects_revision < revision)
);
--> statement-breakpoint
ALTER TABLE "staging_grants" ADD CONSTRAINT "staging_grants_order_id_order_fences_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."order_fences"("order_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "media_promotions" ADD CONSTRAINT "media_promotions_order_id_order_fences_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."order_fences"("order_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "external_copies" ADD CONSTRAINT "external_copies_order_id_order_fences_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."order_fences"("order_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "deletion_receipt_revisions" ADD CONSTRAINT "deletion_receipt_revisions_order_id_order_fences_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."order_fences"("order_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "staging_grants_order_idx" ON "staging_grants" USING btree ("order_id");
--> statement-breakpoint
CREATE INDEX "external_copies_order_idx" ON "external_copies" USING btree ("order_id");
--> statement-breakpoint
-- A value that is set stays. The arguments name the columns that may change again.
create function rapt_write_once() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  k text;
  v jsonb;
begin
  for k, v in select * from jsonb_each(to_jsonb(old)) loop
    -- Not `k <> all (tg_argv)`: without arguments that is null, and nothing would be refused.
    if array_position(tg_argv, k) is null and v <> 'null' and v is distinct from to_jsonb(new) -> k then
      perform rapt_refuse('write_once', format('%s.%s is written once', tg_table_name, k));
    end if;
  end loop;
  return new;
end $$;
--> statement-breakpoint
create function rapt_order_fence_rules() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.deletion_state <> 'ACTIVE' or new.order_generation <> 1 then
      perform rapt_refuse('fence_starts_active', 'an order starts ACTIVE at generation 1');
    end if;
    return new;
  end if;
  if (old.deletion_state, new.deletion_state) not in (('ACTIVE', 'ACTIVE'), ('ACTIVE', 'DELETING'), ('DELETING', 'DELETING'), ('DELETED', 'DELETED')) then
    -- DELETING to DELETED follows with the sweeps that have to prove it.
    perform rapt_refuse('fence_moves_forward', format('an order does not go from %s to %s', old.deletion_state, new.deletion_state));
  end if;
  if new.order_generation <> old.order_generation + (old.deletion_state <> new.deletion_state and new.deletion_state = 'DELETING')::int then
    perform rapt_refuse('fence_generation', 'the generation goes up by one when the deletion starts, and only then');
  end if;
  if new.horizon_expires_at < old.horizon_expires_at
    or (old.deletion_state = 'DELETED' and new.horizon_expires_at <> old.horizon_expires_at) then
    perform rapt_refuse('fence_horizon', 'the horizon only moves later, and not after DELETED');
  end if;
  return new;
end $$;
--> statement-breakpoint
-- The lock makes a start of the deletion wait for this write, or this write for that start.
create function rapt_needs_active_order() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  fence order_fences;
begin
  perform rapt_require_read_committed();
  select * into fence from order_fences where order_id = new.order_id for update;
  if fence.deletion_state is distinct from 'ACTIVE' or fence.order_generation is distinct from new.order_generation then
    perform rapt_refuse('order_not_active', format('%s needs an ACTIVE order at its current generation', tg_table_name));
  end if;
  return new;
end $$;
--> statement-breakpoint
create function rapt_receipt_revision_rules() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  fence order_fences;
  last deletion_receipt_revisions;
begin
  perform rapt_require_read_committed();
  select * into fence from order_fences where order_id = new.order_id for update;
  select * into last from deletion_receipt_revisions where order_id = new.order_id order by revision desc limit 1;
  if new.revision <> coalesce(last.revision, 0) + 1 or new.issued_at < last.issued_at or new.receipt_id <> last.receipt_id then
    perform rapt_refuse('receipt_revision_order', 'a revision follows the last one of the same receipt, in number and in time');
  end if;
  if fence.deletion_state is not distinct from 'ACTIVE' or new.order_generation is distinct from fence.order_generation then
    perform rapt_refuse('receipt_needs_deletion', 'a receipt belongs to the deletion of its order');
  end if;
  if new.revision = 1 and (new.status <> 'PROVISIONAL' or new.issued_at <> fence.deletion_started_at) then
    perform rapt_refuse('receipt_first', 'revision 1 is PROVISIONAL and issued when the deletion started');
  end if;
  if new.corrects_revision is distinct from (case when last.status = 'FINAL' then last.revision else last.corrects_revision end)
    or new.correction_opened_at is distinct from (case when last.status = 'FINAL' then new.issued_at else last.correction_opened_at end) then
    perform rapt_refuse('receipt_correction', 'a revision names the FINAL one that it corrects and when that was opened, and only that');
  end if;
  if new.status = 'FINAL' and (last.status is distinct from 'PROVISIONAL' or fence.deletion_state <> 'DELETED'
    or exists (select 1 from external_copies where order_id = new.order_id and confirmed_at is null)) then
    perform rapt_refuse('receipt_final', 'FINAL needs a DELETED order, every copy confirmed, and a PROVISIONAL one before it');
  end if;
  -- isSendableDeletionReceipt believes these two values, so they may not be there before anything was proven.
  if (new.horizon_satisfied or new.internal_prefix_empty_verified_at is not null) and (new.revision = 1
    or fence.deletion_state <> 'DELETED' or new.internal_prefix_empty_verified_at < fence.deletion_started_at) then
    perform rapt_refuse('receipt_unproven', 'only the receipt of a DELETED order says that our storage is empty, and since when');
  end if;
  -- The verification time does go back to null, when media was found again. The horizon has still passed.
  if last.horizon_satisfied and not new.horizon_satisfied then
    perform rapt_refuse('receipt_horizon', 'a horizon that has passed stays passed');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger order_fences_rules before insert or update on order_fences
  for each row execute function rapt_order_fence_rules();
--> statement-breakpoint
create trigger order_fences_write_once before update on order_fences
  for each row execute function rapt_write_once('deletion_state', 'order_generation', 'horizon_expires_at');
--> statement-breakpoint
create trigger staging_grants_active before insert on staging_grants
  for each row execute function rapt_needs_active_order();
--> statement-breakpoint
create trigger media_promotions_active before insert on media_promotions
  for each row when (new.final_key is not null) execute function rapt_needs_active_order();
--> statement-breakpoint
create trigger media_promotions_write_once before update on media_promotions
  for each row execute function rapt_write_once();
--> statement-breakpoint
create trigger external_copies_write_once before update on external_copies
  for each row execute function rapt_write_once();
--> statement-breakpoint
create trigger deletion_receipt_revisions_rules before insert on deletion_receipt_revisions
  for each row execute function rapt_receipt_revision_rules();
--> statement-breakpoint
select rapt_own_table('public.order_fences', 'keep_rows'),
  rapt_own_table('public.staging_grants', 'append_only'),
  rapt_own_table('public.media_promotions', 'keep_rows'),
  rapt_own_table('public.external_copies', 'keep_rows'),
  rapt_own_table('public.deletion_receipt_revisions', 'append_only');
--> statement-breakpoint
-- What identifies a row is never updated by the application.
revoke update on order_fences, media_promotions, external_copies from rapt_app;
--> statement-breakpoint
grant update (deletion_state, order_generation, deletion_started_at, horizon_expires_at, external_copies_closed_at) on order_fences to rapt_app;
--> statement-breakpoint
grant update (released_at) on media_promotions to rapt_app;
--> statement-breakpoint
grant update (confirmed_at, confirmed_by, evidence_ref) on external_copies to rapt_app;
