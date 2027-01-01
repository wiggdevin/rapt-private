-- What the ledger answered for each card that is off for good (docs/db/cards.md, "Withdrawn cards").
CREATE TABLE "card_withdrawals" (
	"copy_id" text NOT NULL,
	"round" integer NOT NULL,
	"ledger_seq" bigint NOT NULL,
	"head_hash" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_withdrawals_copy_id_round_pk" PRIMARY KEY("copy_id","round"),
	CONSTRAINT "card_withdrawals_head_hash_key" UNIQUE("head_hash"),
	CONSTRAINT "card_withdrawals_numbers_check" CHECK (round > 0 and ledger_seq > 0),
	CONSTRAINT "card_withdrawals_hash_check" CHECK ("head_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "card_withdrawals_times_check" CHECK (recorded_at >= '1970-01-01 00:00:00+00' and recorded_at < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
ALTER TABLE "card_withdrawals" ADD CONSTRAINT "card_withdrawals_copy_id_card_entitlements_copy_id_fk" FOREIGN KEY ("copy_id") REFERENCES "public"."card_entitlements"("copy_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "card_entitlements_restricted_idx" ON "card_entitlements" USING btree ("order_id") WHERE order_id is not null and status <> 'active' and restricted_at is not null;
--> statement-breakpoint
-- The first finding is 1. An order without one cannot have a review.
ALTER TABLE "deletion_reviews" ADD CONSTRAINT "deletion_reviews_finding_check" CHECK (finding > 0);
--> statement-breakpoint
select public.rapt_own_table('public.card_withdrawals', 'append_only');
