-- Where the answers of the print quality check are kept, and what people decided about the unclear ones. The gate in
-- src/qa reads these rows before a card is printed, so the rules that could let a wrong one through are here too.

-- The only clock of the review queue, in whole milliseconds. Tests replace this function.
create function public.rapt_qa_clock() returns timestamptz
language sql volatile set search_path = pg_catalog, pg_temp as $$
  select date_trunc('milliseconds', clock_timestamp())
$$;
--> statement-breakpoint
CREATE TABLE "qa_decisions" (
	"decision_id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"order_generation" integer NOT NULL,
	"asset_sha256" text NOT NULL,
	"asset_kind" text NOT NULL,
	"input_fingerprint" text NOT NULL,
	"outcome" text NOT NULL,
	"reason_codes" jsonb NOT NULL,
	"findings" jsonb NOT NULL,
	"measurements" jsonb NOT NULL,
	"thresholds" jsonb NOT NULL,
	"config_version" text NOT NULL,
	"decision_version" integer NOT NULL,
	"vision_adapter_id" text,
	"vision_adapter_version" text,
	"vision_model_id" text,
	"vision_model_version" text,
	"qr_verifier_id" text,
	"decided_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "qa_decisions_asset_key" UNIQUE("order_id","order_generation","asset_sha256"),
	CONSTRAINT "qa_decisions_id_check" CHECK (("decision_id" is null or "decision_id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "qa_decisions_sha256_check" CHECK ("asset_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "qa_decisions_fingerprint_check" CHECK (input_fingerprint ~ '^[0-9a-f]{1,64}$'),
	CONSTRAINT "qa_decisions_kind_check" CHECK ("asset_kind" in ('print_composite', 'customer_image')),
	CONSTRAINT "qa_decisions_outcome_check" CHECK ("outcome" in ('auto_approve', 'exception', 'reject')),
	CONSTRAINT "qa_decisions_json_check" CHECK (jsonb_typeof(reason_codes) = 'array' and jsonb_typeof(findings) = 'array' and jsonb_typeof(measurements) = 'object' and jsonb_typeof(thresholds) = 'object'),
	CONSTRAINT "qa_decisions_versions_check" CHECK (decision_version > 0 and config_version ~ '^[a-z0-9._+-]{1,80}$'),
	CONSTRAINT "qa_decisions_names_check" CHECK (("vision_adapter_id" is null or "vision_adapter_id" ~ '^[A-Za-z0-9_.:-]{1,120}$') and ("vision_adapter_version" is null or "vision_adapter_version" ~ '^[A-Za-z0-9_.:-]{1,120}$') and ("vision_model_id" is null or "vision_model_id" ~ '^[A-Za-z0-9_.:-]{1,120}$') and ("vision_model_version" is null or "vision_model_version" ~ '^[A-Za-z0-9_.:-]{1,120}$') and ("qr_verifier_id" is null or "qr_verifier_id" ~ '^[A-Za-z0-9_.:-]{1,120}$')),
	CONSTRAINT "qa_decisions_times_check" CHECK (decided_at >= '1970-01-01 00:00:00+00' and decided_at < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "qa_exceptions" (
	"exception_id" text PRIMARY KEY NOT NULL,
	"decision_id" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"claimed_by" text,
	"claimed_at" timestamp (3) with time zone,
	"claim_expires_at" timestamp (3) with time zone,
	"resolution" text,
	"resolved_by" text,
	"resolved_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "qa_exceptions_decision_key" UNIQUE("decision_id"),
	CONSTRAINT "qa_exceptions_id_check" CHECK (exception_id = 'qax_' || decision_id),
	CONSTRAINT "qa_exceptions_status_check" CHECK ("status" in ('open', 'claimed', 'resolved')),
	CONSTRAINT "qa_exceptions_resolution_check" CHECK ("resolution" in ('approve', 'reject', 'request_reupload')),
	CONSTRAINT "qa_exceptions_reviewer_check" CHECK (claimed_by ~ '^[A-Za-z0-9_-]{1,64}$'),
	CONSTRAINT "qa_exceptions_claim_check" CHECK (num_nonnulls(claimed_by, claimed_at, claim_expires_at) = case when status = 'open' then 0 else 3 end),
	CONSTRAINT "qa_exceptions_resolved_check" CHECK (num_nonnulls(resolution, resolved_by, resolved_at) = case when status = 'resolved' then 3 else 0 end),
	CONSTRAINT "qa_exceptions_order_check" CHECK (created_at <= claimed_at and claimed_at < claim_expires_at and claim_expires_at <= claimed_at + interval '24 hours'),
	CONSTRAINT "qa_exceptions_resolver_check" CHECK (resolved_by = claimed_by and claimed_at <= resolved_at and resolved_at < claim_expires_at),
	CONSTRAINT "qa_exceptions_times_check" CHECK (least(claimed_at, claim_expires_at, resolved_at, created_at) >= '1970-01-01 00:00:00+00' and greatest(claimed_at, claim_expires_at, resolved_at, created_at) < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "qa_review_events" (
	"exception_id" text NOT NULL,
	"sequence" integer NOT NULL,
	"kind" text NOT NULL,
	"reviewer_id" text,
	"previous_reviewer_id" text,
	"resolution" text,
	"at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "qa_review_events_exception_id_sequence_pk" PRIMARY KEY("exception_id","sequence"),
	CONSTRAINT "qa_review_events_kind_check" CHECK ("kind" in ('queued', 'claimed', 'claim_extended', 'claim_taken_over', 'resolved')),
	CONSTRAINT "qa_review_events_resolution_check" CHECK ("resolution" in ('approve', 'reject', 'request_reupload'))
);
--> statement-breakpoint
ALTER TABLE "qa_decisions" ADD CONSTRAINT "qa_decisions_order_id_order_fences_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."order_fences"("order_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "qa_exceptions" ADD CONSTRAINT "qa_exceptions_decision_id_qa_decisions_decision_id_fk" FOREIGN KEY ("decision_id") REFERENCES "public"."qa_decisions"("decision_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "qa_review_events" ADD CONSTRAINT "qa_review_events_exception_id_qa_exceptions_exception_id_fk" FOREIGN KEY ("exception_id") REFERENCES "public"."qa_exceptions"("exception_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "qa_exceptions_queue_idx" ON "qa_exceptions" USING btree ("created_at","exception_id") WHERE status in ('open', 'claimed');
--> statement-breakpoint
-- It locks the order's fence, so either the deletion sees the new row or the row sees the deletion.
create trigger qa_decisions_active_order before insert on public.qa_decisions
  for each row execute function public.rapt_needs_active_order();
--> statement-breakpoint
create trigger qa_decisions_fixed before update on public.qa_decisions
  for each row execute function public.rapt_append_only();
--> statement-breakpoint
-- The times are the database's, and the row is locked while this runs, so two reviewers cannot both win.
create function public.rapt_qa_exception_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
  now_ms timestamptz := public.rapt_qa_clock();
  decision public.qa_decisions;
begin
  perform public.rapt_require_read_committed();
  select * into decision from public.qa_decisions where decision_id = new.decision_id;
  if tg_op = 'INSERT' then
    if decision.outcome <> 'exception' then
      perform public.rapt_refuse('qa_exceptions_need_exception', 'only a decision that asks for a person is queued');
    end if;
    if new.status <> 'open' then
      perform public.rapt_refuse('qa_exceptions_start_open', 'an exception starts open');
    end if;
    new.created_at := now_ms;
    return new;
  end if;
  if (new.exception_id, new.decision_id, new.created_at) is distinct from (old.exception_id, old.decision_id, old.created_at) then
    perform public.rapt_refuse('qa_exceptions_frozen', 'an exception keeps its decision and its age');
  end if;
  if old.status = 'resolved' then
    perform public.rapt_refuse('qa_exceptions_resolved', 'what a person decided stays');
  end if;
  if new.status = 'claimed' then
    if old.claimed_by <> new.claimed_by and old.claim_expires_at > now_ms then
      perform public.rapt_refuse('qa_exceptions_claimed', 'another reviewer has it');
    end if;
    -- In seconds: a day has 23 or 25 hours when the clocks change, if the session has such a time zone.
    new.claim_expires_at := now_ms + make_interval(secs => extract(epoch from new.claim_expires_at - new.claimed_at));
    new.claimed_at := now_ms;
  elsif new.status = 'resolved' then
    if old.status <> 'claimed' or new.resolved_by is distinct from old.claimed_by or old.claim_expires_at <= now_ms
      or (new.claimed_by, new.claimed_at, new.claim_expires_at) is distinct from (old.claimed_by, old.claimed_at, old.claim_expires_at) then
      perform public.rapt_refuse('qa_exceptions_not_claimed', 'only the reviewer with a live claim can decide');
    end if;
    -- The codes in src/qa/reasons.ts with humanMayApprove: false. A test compares the two lists.
    if new.resolution = 'approve' and decision.reason_codes ?| array['file_too_large', 'unsupported_format', 'unsupported_encoding',
      'too_many_pixels', 'file_truncated', 'decode_failed', 'asset_hash_mismatch', 'dpi_far_below_minimum', 'image_too_small',
      'image_blank', 'qr_mismatch', 'policy_unsafe_content'] then
      perform public.rapt_refuse('qa_exceptions_approval', 'nobody may approve this');
    end if;
    new.resolved_at := now_ms;
  else
    perform public.rapt_refuse('qa_exceptions_no_reopen', 'a claim runs out, it is not given back');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger qa_exceptions_guard before insert or update on public.qa_exceptions
  for each row execute function public.rapt_qa_exception_guard();
--> statement-breakpoint
-- Runs as the owner, because the application may not write the history. The row it is about is locked, so the numbers
-- have no gaps.
create function public.rapt_qa_review_event() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  event public.qa_review_events;
begin
  event.exception_id := new.exception_id;
  select coalesce(max(sequence), 0) + 1 into event.sequence from public.qa_review_events where exception_id = new.exception_id;
  if tg_op = 'INSERT' then
    event.kind := 'queued';
    event.at := new.created_at;
  elsif new.status = 'resolved' then
    event.kind := 'resolved';
    event.reviewer_id := new.resolved_by;
    event.resolution := new.resolution;
    event.at := new.resolved_at;
  else
    event.reviewer_id := new.claimed_by;
    event.at := new.claimed_at;
    if old.claimed_by <> new.claimed_by then
      event.kind := 'claim_taken_over';
      event.previous_reviewer_id := old.claimed_by;
    elsif old.claim_expires_at > new.claimed_at then
      event.kind := 'claim_extended';
    else
      event.kind := 'claimed';
    end if;
  end if;
  insert into public.qa_review_events select event.*;
  return null;
end $$;
--> statement-breakpoint
create trigger qa_exceptions_history after insert or update on public.qa_exceptions
  for each row execute function public.rapt_qa_review_event();
--> statement-breakpoint
create trigger qa_review_events_fixed before update on public.qa_review_events
  for each row execute function public.rapt_append_only();
--> statement-breakpoint
-- The digest of a photo is tied to a person. Runs as the owner, because the application may not delete a decision.
create function public.rapt_qa_forget_order() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  delete from public.qa_decisions where order_id = new.order_id;
  return null;
end $$;
--> statement-breakpoint
create trigger order_fences_forget_qa after update on public.order_fences
  for each row when (old.deletion_state = 'ACTIVE' and new.deletion_state <> 'ACTIVE')
  execute function public.rapt_qa_forget_order();
--> statement-breakpoint
select public.rapt_close('function public.rapt_qa_review_event()'), public.rapt_close('function public.rapt_qa_forget_order()');
--> statement-breakpoint
select public.rapt_own_table('public.qa_decisions', 'deletable'),
  public.rapt_own_table('public.qa_exceptions', 'deletable'),
  public.rapt_own_table('public.qa_review_events', 'deletable');
--> statement-breakpoint
-- Deletable only for the trigger above.
revoke update, delete on public.qa_decisions, public.qa_exceptions from rapt_app;
--> statement-breakpoint
revoke insert, update, delete on public.qa_review_events from rapt_app;
--> statement-breakpoint
grant update (status, claimed_by, claimed_at, claim_expires_at, resolution, resolved_by, resolved_at) on public.qa_exceptions to rapt_app;
