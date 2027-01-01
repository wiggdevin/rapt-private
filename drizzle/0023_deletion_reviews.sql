-- Media of a finished deletion turned up again, and a person found out why (docs/deletion/fence.md, "Media that turns up
-- later"). Only then does the worker look at the storage again and finish the receipt.
CREATE TABLE "deletion_reviews" (
	"order_id" text NOT NULL,
	"sweep_seq" integer NOT NULL,
	"reviewed_by" text NOT NULL,
	"evidence_ref" text NOT NULL,
	"reviewed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deletion_reviews_order_id_sweep_seq_pk" PRIMARY KEY("order_id","sweep_seq"),
	CONSTRAINT "deletion_reviews_reviewed_by_check" CHECK (("reviewed_by" is null or "reviewed_by" ~ '^[A-Za-z0-9_.:-]{1,120}$')),
	CONSTRAINT "deletion_reviews_evidence_check" CHECK (("evidence_ref" is null or "evidence_ref" ~ '^[A-Za-z0-9_.:-]{1,120}$'))
);
--> statement-breakpoint
ALTER TABLE "deletion_reviews" ADD CONSTRAINT "deletion_reviews_sweep_fk" FOREIGN KEY ("order_id","sweep_seq") REFERENCES "public"."deletion_sweeps"("order_id","seq") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
select public.rapt_own_table('public.deletion_reviews', 'append_only');
