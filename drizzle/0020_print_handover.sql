-- A job of this printer that somebody claimed by hand may be there already, and nothing below would know of it. No release ever
-- sent one, so there should be none. If there is, find out what became of it and close it before this runs.
do $$ begin
  -- First, so that a claim which is not committed yet counts as well.
  lock table public.print_jobs in access exclusive mode;
  if exists (select 1 from public.print_jobs where vendor = 'prodigi' and attempts > 0) then
    raise exception 'a prodigi print job was claimed before 0020: settle it first';
  end if;
end $$;
--> statement-breakpoint
-- When a job was first sent to its printer, with what, and how it was stopped there.
ALTER TABLE "print_jobs" ADD COLUMN "handed_over_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "print_jobs" ADD COLUMN "handover_sha256" text;
--> statement-breakpoint
ALTER TABLE "print_jobs" ADD COLUMN "withdrawal" text;
--> statement-breakpoint
ALTER TABLE "print_jobs" ADD COLUMN "withdraw_after" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_handover_check" CHECK (num_nonnulls(handed_over_at, handover_sha256) in (0, 2) and (handover_sha256 is null or "handover_sha256" ~ '^[0-9a-f]{64}$'));
--> statement-breakpoint
ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_withdrawal_check" CHECK ((withdrawal is null or "withdrawal" in ('cancelled', 'refused', 'not_found')) and (handed_over_at is not null or num_nonnulls(withdrawal, withdraw_after) = 0));
--> statement-breakpoint
ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_returned_check" CHECK (last_error_code is distinct from 'cards_returned' or (status = 'cancelled' and handed_over_at is null));
--> statement-breakpoint
ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_handover_times_check" CHECK (least(handed_over_at, withdraw_after) >= '1970-01-01 00:00:00+00' and greatest(handed_over_at, withdraw_after) < '10000-01-01 00:00:00+00');
--> statement-breakpoint
create function public.rapt_print_handover_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if num_nonnulls(new.handed_over_at, new.withdrawal, new.withdraw_after) > 0 then
      perform public.rapt_refuse('print_jobs_start_queued', 'a new print job was never at a printer');
    end if;
    return new;
  end if;
  if old.handed_over_at is not null
     and (new.handed_over_at, new.handover_sha256) is distinct from (old.handed_over_at, old.handover_sha256) then
    perform public.rapt_refuse('print_jobs_frozen', 'the first handover is written once');
  end if;
  if old.withdrawal is not null and new.withdrawal is distinct from old.withdrawal then
    perform public.rapt_refuse('print_jobs_frozen', 'the answer of the printer to a withdrawal is written once');
  end if;
  -- In the same update as a check whether the order may print: print_jobs_guard makes one for every row that stays in
  -- submitting. The links are signed with this time, so it has to be the time of now.
  if old.handed_over_at is null and new.handed_over_at is not null and not (
    old.status = 'submitting' and new.status = 'submitting' and new.attempts = old.attempts
    and new.handed_over_at between clock_timestamp() - interval '10 minutes' and clock_timestamp()
  ) then
    perform public.rapt_refuse('print_jobs_handover', 'only the worker that holds the job hands it over, and now');
  end if;
  return new;
end $$;
--> statement-breakpoint
-- After print_jobs_guard, which comes first by name.
create trigger print_jobs_handover before insert or update on public.print_jobs
  for each row execute function public.rapt_print_handover_guard();
--> statement-breakpoint
grant update (handed_over_at, handover_sha256, withdrawal, withdraw_after) on public.print_jobs to rapt_app;
