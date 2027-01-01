-- Media of a finished deletion turned up again, and a person found out why (docs/deletion/fence.md, "Media that turns up
-- later"). Only then does the worker look at the storage again and finish the receipt.
CREATE TABLE "deletion_reviews" (
	"order_id" text NOT NULL,
	"finding" integer NOT NULL,
	"reviewed_by" text NOT NULL,
	"evidence_ref" text NOT NULL,
	"reviewed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deletion_reviews_order_id_finding_pk" PRIMARY KEY("order_id","finding"),
	CONSTRAINT "deletion_reviews_reviewed_by_check" CHECK (("reviewed_by" is null or "reviewed_by" ~ '^[A-Za-z0-9_.:-]{1,120}$')),
	CONSTRAINT "deletion_reviews_evidence_check" CHECK (("evidence_ref" is null or "evidence_ref" ~ '^[A-Za-z0-9_.:-]{1,120}$')),
	CONSTRAINT "deletion_reviews_times_check" CHECK (reviewed_at >= '1970-01-01 00:00:00+00' and reviewed_at < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
ALTER TABLE "deletion_reviews" ADD CONSTRAINT "deletion_reviews_order_id_order_fences_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."order_fences"("order_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "print_artworks_order_idx" ON "print_artworks" USING btree ("order_id");
--> statement-breakpoint
-- A finding has the number of sweeps that had left media by then. Two sweeps can run at once and finish in any order, so the
-- number of the sweep itself would not do. Nobody can answer for one that is still to come.
create function public.rapt_deletion_review_rules() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  perform public.rapt_require_read_committed();
  perform 1 from public.order_fences where order_id = new.order_id for update;
  if new.finding <> (select count(*) from public.deletion_sweeps where order_id = new.order_id and leftovers > 0) then
    perform public.rapt_refuse('deletion_reviews_latest', 'a review is for the last finding');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger deletion_reviews_rules before insert on public.deletion_reviews
  for each row execute function public.rapt_deletion_review_rules();
--> statement-breakpoint
select public.rapt_own_table('public.deletion_reviews', 'append_only'), public.rapt_close('function public.rapt_deletion_review_rules()');
