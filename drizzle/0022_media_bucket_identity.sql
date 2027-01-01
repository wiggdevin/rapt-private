-- Which bucket holds the media of this database. In another one, a sweep would find nothing and call everything deleted.
-- Only the owner of the database writes it (docs/deletion/fence.md, "Which bucket").
CREATE TABLE "media_bucket_identity" (
	"only_one" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"identity" text NOT NULL,
	"bucket_sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "media_bucket_identity_one_check" CHECK (only_one),
	CONSTRAINT "media_bucket_identity_value_check" CHECK ("identity" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "media_bucket_identity_bucket_check" CHECK ("bucket_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
select public.rapt_own_table('public.media_bucket_identity', 'derived');
--> statement-breakpoint
CREATE INDEX "order_fences_deleting_idx" ON "order_fences" USING btree ("deletion_started_at") WHERE deletion_state = 'DELETING';
