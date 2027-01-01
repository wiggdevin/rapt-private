-- The file that was drawn for each card, before it goes to a printer.
CREATE TABLE "print_artworks" (
	"copy_id" text NOT NULL,
	"revision" integer NOT NULL,
	"order_id" text NOT NULL,
	"order_generation" integer NOT NULL,
	"content_sha256" text NOT NULL,
	"placement" jsonb NOT NULL,
	"recipe" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "print_artworks_copy_id_revision_pk" PRIMARY KEY("copy_id","revision"),
	CONSTRAINT "print_artworks_content_key" UNIQUE("content_sha256"),
	CONSTRAINT "print_artworks_revision_check" CHECK (revision between 1 and 100),
	CONSTRAINT "print_artworks_content_check" CHECK ("content_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "print_artworks_recipe_check" CHECK ("recipe" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "print_artworks_placement_check" CHECK (jsonb_typeof(placement) = 'object')
);
--> statement-breakpoint
ALTER TABLE "print_artworks" ADD CONSTRAINT "print_artworks_copy_id_card_entitlements_copy_id_fk" FOREIGN KEY ("copy_id") REFERENCES "public"."card_entitlements"("copy_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "print_artworks" ADD CONSTRAINT "print_artworks_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- It locks the order's fence, so two workers add the artwork of an order one after the other, and none during a deletion.
create trigger print_artworks_active_order before insert on public.print_artworks
  for each row execute function public.rapt_needs_active_order();
--> statement-breakpoint
create function public.rapt_print_artworks_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
  edition text;
begin
  -- The edition of a card never changes, so it is read first and the locks are taken in the usual order.
  select edition_id into edition from public.card_entitlements where copy_id = new.copy_id;
  perform 1 from public.edition_pointers where edition_id = edition and status = 'active' for share;
  if edition is not null and not found then
    perform public.rapt_refuse('print_artworks_edition_restricted', 'artwork needs an active edition');
  end if;
  perform 1 from public.card_entitlements where copy_id = new.copy_id and order_id = new.order_id
    and order_generation = new.order_generation and status = 'active' for share;
  if not found then
    perform public.rapt_refuse('print_artworks_card_ineligible', 'artwork needs an active card of this order');
  end if;
  -- One that is there already is left to the primary key, so a second worker can pass over it.
  if new.revision > 1 + (select coalesce(max(revision), 0) from public.print_artworks where copy_id = new.copy_id) then
    perform public.rapt_refuse('print_artworks_revision_order', 'a revision follows the last one');
  end if;
  new.created_at := now();
  return new;
end $$;
--> statement-breakpoint
create trigger print_artworks_guard before insert on public.print_artworks
  for each row execute function public.rapt_print_artworks_guard();
--> statement-breakpoint
select public.rapt_own_table('public.print_artworks', 'append_only');
