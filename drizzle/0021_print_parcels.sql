-- What the printer reports about an order that it took: how far it is, and the parcels that left.
ALTER TABLE "print_jobs" ADD COLUMN "follow_after" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "print_jobs" ADD COLUMN "attention" text;
--> statement-breakpoint
ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_attention_check" CHECK (("attention" in ('asset_download', 'vendor_issues', 'unknown_status')));
--> statement-breakpoint
ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_follow_times_check" CHECK (follow_after >= '1970-01-01 00:00:00+00' and follow_after < '10000-01-01 00:00:00+00');
--> statement-breakpoint
grant update (follow_after, attention) on public.print_jobs to rapt_app;
--> statement-breakpoint
CREATE TABLE "print_parcels" (
	"id" text PRIMARY KEY NOT NULL,
	"print_job_id" text NOT NULL,
	"order_id" text NOT NULL,
	"carrier" text,
	"tracking_number" text,
	"tracking_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "print_parcels_id_check" CHECK ("id" ~ '^parcel_[0-9a-f]{40}$'),
	CONSTRAINT "print_parcels_text_check" CHECK (length(carrier) between 1 and 80 and length(tracking_number) between 1 and 80),
	CONSTRAINT "print_parcels_url_check" CHECK (length(tracking_url) <= 2048 and tracking_url like 'https://%'),
	CONSTRAINT "print_parcels_times_check" CHECK (least(created_at, updated_at) >= '1970-01-01 00:00:00+00' and greatest(created_at, updated_at) < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
-- A tracking number leads to the address, so the parcels go with it, whatever deletes it, and none can come without one.
ALTER TABLE "print_parcels" ADD CONSTRAINT "print_parcels_recipient_fk" FOREIGN KEY ("order_id") REFERENCES "public"."order_recipients"("order_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "print_parcels" ADD CONSTRAINT "print_parcels_job_fk" FOREIGN KEY ("print_job_id","order_id") REFERENCES "public"."print_jobs"("id","order_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "print_parcels_order_idx" ON "print_parcels" USING btree ("order_id");
--> statement-breakpoint
CREATE INDEX "print_parcels_job_idx" ON "print_parcels" USING btree ("print_job_id");
--> statement-breakpoint
select public.rapt_own_table('public.print_parcels', 'deletable');
--> statement-breakpoint
revoke update, delete on public.print_parcels from rapt_app;
--> statement-breakpoint
grant update (carrier, tracking_number, tracking_url) on public.print_parcels to rapt_app;
