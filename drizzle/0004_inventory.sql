-- Inventory: what is sold, what is in stock, and who holds it.
CREATE TABLE "print_inventory" (
	"sku" text PRIMARY KEY NOT NULL,
	"edition_id" text NOT NULL,
	"vendor" text NOT NULL,
	"stock_mode" text DEFAULT 'pod_unlimited' NOT NULL,
	"on_hand_qty" integer DEFAULT 0 NOT NULL,
	"reserved_qty" integer DEFAULT 0 NOT NULL,
	"reorder_threshold" integer DEFAULT 50 NOT NULL,
	"unit_cost_cents" integer NOT NULL,
	"retail_price_cents" integer NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "print_inventory_sku_edition_key" UNIQUE("sku","edition_id"),
	CONSTRAINT "print_inventory_vendor_check" CHECK ("vendor" in ('prodigi', 'truesense', 'cardly', 'local_la')),
	CONSTRAINT "print_inventory_stock_mode_check" CHECK ("stock_mode" in ('pod_unlimited', 'physical_stock')),
	CONSTRAINT "print_inventory_quantities_check" CHECK (reserved_qty >= 0 and on_hand_qty >= reserved_qty and reorder_threshold >= 0 and (stock_mode = 'physical_stock' or on_hand_qty = 0)),
	CONSTRAINT "print_inventory_money_check" CHECK (unit_cost_cents >= 0 and retail_price_cents >= 0),
	CONSTRAINT "print_inventory_currency_check" CHECK (currency ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
CREATE TABLE "inventory_reservations" (
	"id" text PRIMARY KEY NOT NULL,
	"sku" text NOT NULL,
	"reference" text NOT NULL,
	"quantity" integer NOT NULL,
	"status" text DEFAULT 'held' NOT NULL,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	CONSTRAINT "inventory_reservations_status_check" CHECK ("status" in ('held', 'committed', 'released')),
	CONSTRAINT "inventory_reservations_quantity_check" CHECK (quantity > 0),
	CONSTRAINT "inventory_reservations_settled_check" CHECK ((status = 'held') = (settled_at is null))
);
--> statement-breakpoint
CREATE TABLE "inventory_movements" (
	"id" text PRIMARY KEY NOT NULL,
	"sku" text NOT NULL,
	"delta" integer NOT NULL,
	"kind" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"reason_code" text,
	"actor_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inventory_movements_kind_check" CHECK ("kind" in ('received', 'sold', 'damaged', 'adjustment', 'returned')),
	CONSTRAINT "inventory_movements_delta_check" CHECK (delta <> 0 and (kind not in ('received', 'returned') or delta > 0) and (kind not in ('sold', 'damaged') or delta < 0)),
	CONSTRAINT "inventory_movements_reason_check" CHECK (("reason_code" is null or "reason_code" ~ '^[A-Za-z0-9_.:-]{1,120}$'))
);
--> statement-breakpoint
ALTER TABLE "inventory_reservations" ADD CONSTRAINT "inventory_reservations_sku_print_inventory_sku_fk" FOREIGN KEY ("sku") REFERENCES "public"."print_inventory"("sku") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_sku_print_inventory_sku_fk" FOREIGN KEY ("sku") REFERENCES "public"."print_inventory"("sku") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "print_inventory_edition_idx" ON "print_inventory" USING btree ("edition_id");
--> statement-breakpoint
CREATE INDEX "print_inventory_reorder_idx" ON "print_inventory" USING btree ("sku") WHERE stock_mode = 'physical_stock' and active and on_hand_qty - reserved_qty <= reorder_threshold;
--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_reservations_reference_idx" ON "inventory_reservations" USING btree ("reference","sku") WHERE status <> 'released';
--> statement-breakpoint
CREATE INDEX "inventory_reservations_sku_idx" ON "inventory_reservations" USING btree ("sku");
--> statement-breakpoint
CREATE INDEX "inventory_reservations_expiry_idx" ON "inventory_reservations" USING btree ("expires_at") WHERE status = 'held';
--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_movements_idempotency_idx" ON "inventory_movements" USING btree ("idempotency_key");
--> statement-breakpoint
CREATE INDEX "inventory_movements_sku_idx" ON "inventory_movements" USING btree ("sku","created_at");
--> statement-breakpoint
-- Closes a function that runs with its owner's rights to everybody. Postgres lets PUBLIC execute a new
-- function, and Supabase grants it to its REST roles by name. A migration calls this for each one it adds.
create function rapt_close_function(f regprocedure) returns void
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  public_role text;
begin
  execute format('revoke all on function %s from public', f);
  foreach public_role in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = public_role) then
      execute format('revoke all on function %s from %I', f, public_role);
    end if;
  end loop;
end $$;
--> statement-breakpoint
-- Inventory: quantities change only through movements and reservations ------------------------
-- rapt_app has no UPDATE on the two quantity columns (see the grants below). The two apply
-- functions run as their owner instead, and nobody else may attach them to a table of their own.
create function rapt_inventory_quantity_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.on_hand_qty <> 0 or new.reserved_qty <> 0 then
      perform rapt_refuse('print_inventory_quantities_derived', 'a new SKU starts at 0; insert a received movement');
    end if;
    return new;
  end if;
  -- Depth 1 is a direct UPDATE; the movement and reservation triggers run it at depth 2 or more.
  if (new.on_hand_qty, new.reserved_qty) is distinct from (old.on_hand_qty, old.reserved_qty)
     and pg_trigger_depth() < 2 then
    perform rapt_refuse('print_inventory_quantities_derived',
      'change stock through inventory_movements or inventory_reservations');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger print_inventory_quantity_guard before insert or update on print_inventory
  for each row execute function rapt_inventory_quantity_guard();
--> statement-breakpoint
create function rapt_apply_inventory_movement() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  update print_inventory set on_hand_qty = on_hand_qty + new.delta
    where sku = new.sku and stock_mode = 'physical_stock';
  if not found then
    perform rapt_refuse('inventory_physical_stock_only', 'only physical_stock SKUs have stock');
  end if;
  return null;
end $$;
--> statement-breakpoint
select rapt_close_function('public.rapt_apply_inventory_movement()');
--> statement-breakpoint
create trigger inventory_movements_apply after insert on inventory_movements
  for each row execute function rapt_apply_inventory_movement();
--> statement-breakpoint
create function rapt_apply_inventory_reservation() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.status <> 'held' then
      perform rapt_refuse('inventory_reservations_start_held', 'a reservation starts as held');
    end if;
    update print_inventory set reserved_qty = reserved_qty + new.quantity
      where sku = new.sku and stock_mode = 'physical_stock';
    if not found then
      perform rapt_refuse('inventory_physical_stock_only', 'only physical_stock SKUs are reserved');
    end if;
    return null;
  end if;
  if (new.id, new.sku, new.reference, new.quantity)
     is distinct from (old.id, old.sku, old.reference, old.quantity) then
    perform rapt_refuse('inventory_reservations_frozen', 'release a reservation and make a new one');
  end if;
  if old.status <> 'held' and (new.settled_at, new.expires_at, new.created_at)
     is distinct from (old.settled_at, old.expires_at, old.created_at) then
    perform rapt_refuse('inventory_reservations_final', format('a %s reservation is final', old.status));
  end if;
  if new.status = old.status then
    return null;
  end if;
  if old.status <> 'held' then
    perform rapt_refuse('inventory_reservations_final', format('a %s reservation is final', old.status));
  end if;
  update print_inventory set reserved_qty = reserved_qty - old.quantity where sku = old.sku;
  if new.status = 'committed' then
    insert into inventory_movements (id, sku, delta, kind, idempotency_key)
      values ('mov_' || new.id, new.sku, -new.quantity, 'sold', 'reservation:' || new.id);
  end if;
  return null;
end $$;
--> statement-breakpoint
select rapt_close_function('public.rapt_apply_inventory_reservation()');
--> statement-breakpoint
create trigger inventory_reservations_apply after insert or update on inventory_reservations
  for each row execute function rapt_apply_inventory_reservation();
--> statement-breakpoint
select rapt_own_table('public.inventory_movements', 'append_only');
--> statement-breakpoint
select rapt_own_table('public.inventory_reservations', 'keep_rows');
--> statement-breakpoint
select rapt_own_table('public.print_inventory', 'deletable');
--> statement-breakpoint
-- The application reads the two quantities and never writes them. A column added later needs a grant.
revoke update on print_inventory from rapt_app;
--> statement-breakpoint
grant update (edition_id, vendor, stock_mode, reorder_threshold, unit_cost_cents, retail_price_cents, currency, active)
  on print_inventory to rapt_app;
