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
	CONSTRAINT "print_inventory_sku_check" CHECK (("sku" is null or "sku" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "print_inventory_edition_check" CHECK (("edition_id" is null or "edition_id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "print_inventory_times_check" CHECK (least(created_at, updated_at) >= '1970-01-01 00:00:00+00' and greatest(created_at, updated_at) < '10000-01-01 00:00:00+00'),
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
	CONSTRAINT "inventory_reservations_settled_check" CHECK ((status = 'held') = (settled_at is null)),
	CONSTRAINT "inventory_reservations_id_check" CHECK (("id" is null or "id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "inventory_reservations_reference_check" CHECK (("reference" is null or "reference" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "inventory_reservations_times_check" CHECK (least(expires_at, created_at, settled_at) >= '1970-01-01 00:00:00+00' and greatest(expires_at, created_at, settled_at) < '10000-01-01 00:00:00+00')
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
	CONSTRAINT "inventory_movements_actor_check" CHECK (("actor_id" is null or "actor_id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "inventory_movements_kind_check" CHECK ("kind" in ('received', 'sold', 'damaged', 'adjustment', 'returned')),
	CONSTRAINT "inventory_movements_delta_check" CHECK (delta <> 0 and (kind not in ('received', 'returned') or delta > 0) and (kind not in ('sold', 'damaged') or delta < 0)),
	CONSTRAINT "inventory_movements_reason_check" CHECK (("reason_code" is null or "reason_code" ~ '^[A-Za-z0-9_.:-]{1,120}$'))
);
--> statement-breakpoint
ALTER TABLE "inventory_reservations" ADD CONSTRAINT "inventory_reservations_sku_print_inventory_sku_fk" FOREIGN KEY ("sku") REFERENCES "public"."print_inventory"("sku") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_sku_print_inventory_sku_fk" FOREIGN KEY ("sku") REFERENCES "public"."print_inventory"("sku") ON DELETE restrict ON UPDATE no action;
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
-- Inventory: quantities change only through movements and reservations ------------------------
-- rapt_app has no UPDATE on the two quantity columns (see the grants below). The two apply
-- functions run as their owner instead, and nobody else may attach them to a table of their own.
create function rapt_inventory_quantity_guard() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.on_hand_qty <> 0 or new.reserved_qty <> 0 then
      perform public.rapt_refuse('print_inventory_quantities_derived', 'a new SKU starts at 0; insert a received movement');
    end if;
    new.created_at := clock_timestamp(); new.updated_at := new.created_at;
    return new;
  end if;
  -- Depth 1 is a direct UPDATE; the movement and reservation triggers run it at depth 2 or more.
  if (new.on_hand_qty, new.reserved_qty) is distinct from (old.on_hand_qty, old.reserved_qty)
     and pg_trigger_depth() < 2 then
    perform public.rapt_refuse('print_inventory_quantities_derived',
      'change stock through inventory_movements or inventory_reservations');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger print_inventory_quantity_guard before insert or update on print_inventory
  for each row execute function rapt_inventory_quantity_guard();
--> statement-breakpoint
-- The ledger and the holds are dated by the database, whatever the caller says.
create function rapt_inventory_stamp() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := clock_timestamp();
  elsif old.status = 'held' and new.status <> 'held' then
    new.settled_at := clock_timestamp();
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger inventory_movements_stamp before insert on inventory_movements
  for each row execute function rapt_inventory_stamp();
--> statement-breakpoint
create trigger inventory_reservations_stamp before insert or update on inventory_reservations
  for each row execute function rapt_inventory_stamp();
--> statement-breakpoint
-- The movement of a committed hold has a name of its own, so that nothing can be in its way. Only the
-- function that settles holds may use it: that one runs as the owner, inside another trigger.
create function rapt_inventory_reserved_names() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if pg_trigger_depth() < 2 or not (select pg_has_role(current_user, relowner, 'usage') from pg_class where oid = tg_relid) then
    perform public.rapt_refuse('inventory_movements_reserved_names', 'ids with mov_ and keys with reservation: belong to committed holds');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger inventory_movements_reserved_names before insert on inventory_movements
  for each row when (new.id like 'mov\_%' or new.idempotency_key like 'reservation:%')
  execute function rapt_inventory_reserved_names();
--> statement-breakpoint
-- A sum in the two functions below could exceed an integer. What does not fit becomes -1 instead, which
-- print_inventory_quantities_check refuses.
create function rapt_apply_inventory_movement() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  update public.print_inventory set on_hand_qty = case when new.delta > 2147483647 - on_hand_qty then -1 else on_hand_qty + new.delta end
    where sku = new.sku and stock_mode = 'physical_stock';
  if not found then
    perform public.rapt_refuse('inventory_physical_stock_only', 'only physical_stock SKUs have stock');
  end if;
  return null;
end $$;
--> statement-breakpoint
select rapt_close('function rapt_apply_inventory_movement()');
--> statement-breakpoint
create trigger inventory_movements_apply after insert on inventory_movements
  for each row execute function rapt_apply_inventory_movement();
--> statement-breakpoint
create function rapt_apply_inventory_reservation() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.status <> 'held' then
      perform public.rapt_refuse('inventory_reservations_start_held', 'a reservation starts as held');
    end if;
    update public.print_inventory
      set reserved_qty = case when new.quantity > on_hand_qty - reserved_qty then -1 else reserved_qty + new.quantity end
      where sku = new.sku and stock_mode = 'physical_stock';
    if not found then
      perform public.rapt_refuse('inventory_physical_stock_only', 'only physical_stock SKUs are reserved');
    end if;
    return null;
  end if;
  if (new.id, new.sku, new.reference, new.quantity, new.created_at)
     is distinct from (old.id, old.sku, old.reference, old.quantity, old.created_at) then
    perform public.rapt_refuse('inventory_reservations_frozen', 'release a reservation and make a new one');
  end if;
  if old.status <> 'held' and (new.settled_at, new.expires_at) is distinct from (old.settled_at, old.expires_at) then
    perform public.rapt_refuse('inventory_reservations_final', format('a %s reservation is final', old.status));
  end if;
  if new.status = old.status then
    return null;
  end if;
  if old.status <> 'held' then
    perform public.rapt_refuse('inventory_reservations_final', format('a %s reservation is final', old.status));
  end if;
  update public.print_inventory set reserved_qty = reserved_qty - old.quantity where sku = old.sku;
  if new.status = 'committed' then
    insert into public.inventory_movements (id, sku, delta, kind, idempotency_key)
      values ('mov_' || new.id, new.sku, -new.quantity, 'sold', 'reservation:' || new.id);
  end if;
  return null;
end $$;
--> statement-breakpoint
select rapt_close('function rapt_apply_inventory_reservation()');
--> statement-breakpoint
create trigger inventory_reservations_apply after insert or update on inventory_reservations
  for each row execute function rapt_apply_inventory_reservation();
--> statement-breakpoint
-- Quantities leave their trace in the ledger and the holds. What the application writes to a SKU itself
-- leaves one here: the values after the write, or the last ones of a SKU that is removed.
create function rapt_inventory_audit() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  s public.print_inventory := case when tg_op = 'DELETE' then old else new end;
begin
  if tg_op = 'UPDATE' and (new.sku, new.edition_id, new.vendor, new.stock_mode, new.retail_price_cents, new.currency, new.active)
     is not distinct from (old.sku, old.edition_id, old.vendor, old.stock_mode, old.retail_price_cents, old.currency, old.active) then
    return null;
  end if;
  insert into public.audit_log (actor_id, actor_kind, action, outcome, target_type, target_id, details)
    values ('database', 'system', case tg_op when 'INSERT' then 'inventory.add_sku' when 'UPDATE' then 'inventory.change_sku' else 'inventory.remove_sku' end,
      'allowed', 'sku', s.sku, jsonb_build_object('edition_id', s.edition_id, 'vendor', s.vendor, 'kind', s.stock_mode,
        'status', case when s.active then 'active' else 'inactive' end, 'amount_cents', s.retail_price_cents, 'currency', s.currency));
  return null;
end $$;
--> statement-breakpoint
create trigger print_inventory_audit after insert or update or delete on print_inventory
  for each row execute function rapt_inventory_audit();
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
