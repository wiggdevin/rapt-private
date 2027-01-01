-- Where the next sweep of Stripe's events has to begin. One row, so it is the same for every worker and after a restart.
CREATE TABLE "stripe_sweep_cursor" (
	"id" text PRIMARY KEY DEFAULT 'events' NOT NULL,
	"next_from" bigint NOT NULL,
	"lost_from" bigint,
	"lost_before" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stripe_sweep_cursor_id_check" CHECK (id = 'events'),
	CONSTRAINT "stripe_sweep_cursor_from_check" CHECK (next_from between 0 and 253402300799),
	CONSTRAINT "stripe_sweep_cursor_lost_check" CHECK ((lost_from is null and lost_before is null) or (lost_from >= 0 and lost_before > lost_from and lost_before <= 253402300799) is true)
);
--> statement-breakpoint
select rapt_own_table('public.stripe_sweep_cursor', 'keep_rows');
