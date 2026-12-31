-- Customers, orders, their lines, and where the card goes.
CREATE TABLE "customers" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"name" text,
	"stripe_customer_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customers_id_check" CHECK (("id" is null or "id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "customers_email_lowercase_check" CHECK (email = lower(email)),
	CONSTRAINT "customers_email_filled_check" CHECK (email ~ '[^[:space:]]'),
	CONSTRAINT "customers_stripe_customer_check" CHECK ("stripe_customer_id" ~ '^[A-Za-z0-9_]{1,255}$'),
	CONSTRAINT "customers_times_check" CHECK (least(created_at, updated_at) >= '1970-01-01 00:00:00+00' and greatest(created_at, updated_at) < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" text PRIMARY KEY NOT NULL,
	"customer_id" text NOT NULL,
	"status" text DEFAULT 'pending_payment' NOT NULL,
	"stripe_checkout_session_id" text,
	"currency" text DEFAULT 'USD' NOT NULL,
	"subtotal_cents" integer DEFAULT 0 NOT NULL,
	"discount_cents" integer DEFAULT 0 NOT NULL,
	"shipping_cents" integer DEFAULT 0 NOT NULL,
	"tax_cents" integer DEFAULT 0 NOT NULL,
	"total_cents" integer DEFAULT 0 NOT NULL,
	"fulfillment_mode" text DEFAULT 'ship_to_buyer_blank_envelope' NOT NULL,
	"paid_at" timestamp with time zone,
	"photo_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "orders_id_check" CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'),
	CONSTRAINT "orders_status_check" CHECK ("status" in ('pending_payment', 'payment_failed', 'paid', 'generating', 'qa_flagged', 'printing', 'shipped', 'delivered', 'refunded', 'canceled')),
	CONSTRAINT "orders_paid_check" CHECK ((status = 'canceled' or (status in ('pending_payment', 'payment_failed')) = (paid_at is null)) and (paid_at is null or total_cents > 0)),
	CONSTRAINT "orders_stripe_session_check" CHECK ("stripe_checkout_session_id" ~ '^[A-Za-z0-9_]{1,255}$'),
	CONSTRAINT "orders_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "orders_money_check" CHECK (least(subtotal_cents, discount_cents, shipping_cents, tax_cents, total_cents) >= 0 and total_cents = subtotal_cents::bigint - discount_cents + shipping_cents + tax_cents),
	CONSTRAINT "orders_fulfillment_mode_check" CHECK ("fulfillment_mode" in ('ship_to_buyer_blank_envelope', 'direct_gift_mail')),
	CONSTRAINT "orders_times_check" CHECK (least(paid_at, photo_expires_at, created_at, updated_at) >= '1970-01-01 00:00:00+00' and greatest(paid_at, photo_expires_at, created_at, updated_at) < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "order_items" (
	"id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"line_number" integer NOT NULL,
	"sku" text NOT NULL,
	"edition_id" text NOT NULL,
	"quantity" integer NOT NULL,
	"unit_price_cents" integer NOT NULL,
	"personalized" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_items_id_check" CHECK (("id" is null or "id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')),
	CONSTRAINT "order_items_quantity_check" CHECK (line_number between 1 and 100 and quantity between 1 and 100),
	CONSTRAINT "order_items_price_check" CHECK (unit_price_cents >= 0),
	CONSTRAINT "order_items_times_check" CHECK (least(created_at, updated_at) >= '1970-01-01 00:00:00+00' and greatest(created_at, updated_at) < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
CREATE TABLE "order_recipients" (
	"order_id" text PRIMARY KEY NOT NULL,
	"recipient_name" text NOT NULL,
	"address_line1" text NOT NULL,
	"address_line2" text,
	"city" text NOT NULL,
	"state" text,
	"postal_code" text NOT NULL,
	"country_code" text NOT NULL,
	"recipient_email" text,
	"recipient_phone" text,
	"gift_from_name" text,
	"gift_message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_recipients_country_check" CHECK (country_code ~ '^[A-Z]{2}$'),
	CONSTRAINT "order_recipients_filled_check" CHECK (recipient_name ~ '[^[:space:]]' and address_line1 ~ '[^[:space:]]'),
	CONSTRAINT "order_recipients_message_length_check" CHECK (length(gift_message) <= 1000),
	CONSTRAINT "order_recipients_times_check" CHECK (least(created_at, updated_at) >= '1970-01-01 00:00:00+00' and greatest(created_at, updated_at) < '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_id_order_fences_order_id_fk" FOREIGN KEY ("id") REFERENCES "public"."order_fences"("order_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_sku_edition_fk" FOREIGN KEY ("sku","edition_id") REFERENCES "public"."print_inventory"("sku","edition_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "order_recipients" ADD CONSTRAINT "order_recipients_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "customers_email_idx" ON "customers" USING btree ("email");
--> statement-breakpoint
CREATE UNIQUE INDEX "customers_stripe_customer_idx" ON "customers" USING btree ("stripe_customer_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "orders_stripe_session_idx" ON "orders" USING btree ("stripe_checkout_session_id");
--> statement-breakpoint
CREATE INDEX "orders_customer_idx" ON "orders" USING btree ("customer_id","created_at");
--> statement-breakpoint
CREATE INDEX "orders_status_idx" ON "orders" USING btree ("status","created_at");
--> statement-breakpoint
CREATE INDEX "orders_created_idx" ON "orders" USING btree ("created_at");
--> statement-breakpoint
CREATE INDEX "orders_photo_expiry_idx" ON "orders" USING btree ("photo_expires_at") WHERE photo_expires_at is not null;
--> statement-breakpoint
CREATE UNIQUE INDEX "order_items_line_idx" ON "order_items" USING btree ("order_id","line_number");
--> statement-breakpoint
CREATE INDEX "order_items_sku_idx" ON "order_items" USING btree ("sku","edition_id");
--> statement-breakpoint
-- The order comes first, then its fence, then its lines and its recipient: everything here locks in that order.
create function rapt_orders_need_active(target text) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  state text;
begin
  perform public.rapt_require_read_committed();
  -- The lock makes a start of the deletion wait for this write, or this write for that start.
  select deletion_state into state from public.order_fences where order_id = target for update;
  if state is distinct from 'ACTIVE' then
    perform public.rapt_refuse('order_not_active', 'this needs an order that is ACTIVE');
  end if;
end $$;
--> statement-breakpoint
create function rapt_orders_dates() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  new.created_at := clock_timestamp();
  new.updated_at := new.created_at;
  return new;
end $$;
--> statement-breakpoint
create function rapt_orders_guard() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  subtotal numeric := 0;
  total bigint;
  sale_changed boolean;
begin
  if tg_op = 'INSERT' then
    if new.status <> 'pending_payment' or num_nonnulls(new.paid_at, new.stripe_checkout_session_id) > 0 then
      perform public.rapt_refuse('orders_start_unpaid', 'a new order waits for payment and has no checkout page');
    end if;
    if new.subtotal_cents <> 0 or new.total_cents <> 0 then
      perform public.rapt_refuse('orders_totals_derived', 'the database works out the subtotal and the total');
    end if;
    perform public.rapt_orders_need_active(new.id);
  else
    if new.status <> old.status and not (case old.status
      when 'pending_payment' then new.status in ('paid', 'payment_failed', 'canceled')
      when 'paid' then new.status in ('generating', 'qa_flagged', 'printing', 'shipped', 'canceled', 'refunded')
      when 'generating' then new.status in ('qa_flagged', 'printing', 'canceled', 'refunded')
      when 'qa_flagged' then new.status in ('generating', 'printing', 'canceled', 'refunded')
      when 'printing' then new.status in ('qa_flagged', 'shipped', 'canceled', 'refunded')
      when 'shipped' then new.status in ('delivered', 'canceled', 'refunded')
      when 'delivered' then new.status in ('canceled', 'refunded')
      when 'canceled' then new.status = 'refunded'
      else false
    end) then
      -- Without the new status: it is not checked yet, so it can be any text.
      perform public.rapt_refuse('orders_status_transition', format('an order that is %s does not go there', old.status));
    end if;
    -- Always from the lines, so that no write can leave another subtotal behind.
    select coalesce(sum(quantity * unit_price_cents::bigint), 0) into subtotal from public.order_items where order_id = old.id;
    sale_changed := subtotal <> old.subtotal_cents
      or (new.discount_cents, new.shipping_cents, new.tax_cents, new.fulfillment_mode, new.stripe_checkout_session_id)
        is distinct from (old.discount_cents, old.shipping_cents, old.tax_cents, old.fulfillment_mode, old.stripe_checkout_session_id);
    if sale_changed and (old.status <> 'pending_payment' or old.stripe_checkout_session_id is not null) then
      perform public.rapt_refuse('orders_frozen', 'what was sold changes only before the payment and before the checkout page is opened');
    end if;
    if sale_changed or (new.status <> old.status and new.status in ('paid', 'generating', 'qa_flagged', 'printing')) then
      perform public.rapt_orders_need_active(old.id);
    end if;
    if old.status = 'pending_payment' and new.status = 'paid' then
      if not exists (select 1 from public.order_items where order_id = old.id) then
        perform public.rapt_refuse('orders_paid_needs_lines', 'an order without lines is not paid');
      end if;
      new.paid_at := clock_timestamp();
    end if;
  end if;
  -- What does not fit an integer becomes -1, which orders_money_check refuses.
  new.subtotal_cents := case when subtotal > 2147483647 then -1 else subtotal end;
  total := new.subtotal_cents::bigint - new.discount_cents + new.shipping_cents + new.tax_cents;
  new.total_cents := case when total between 0 and 2147483647 then total else -1 end;
  return new;
end $$;
--> statement-breakpoint
create trigger orders_guard before insert or update on orders
  for each row execute function rapt_orders_guard();
--> statement-breakpoint
create trigger orders_write_once before update on orders
  for each row execute function rapt_write_once('status', 'subtotal_cents', 'discount_cents', 'shipping_cents', 'tax_cents',
    'total_cents', 'fulfillment_mode', 'photo_expires_at', 'updated_at');
--> statement-breakpoint
create function rapt_orders_line_guard() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  target text := case when tg_op = 'INSERT' then new.order_id else old.order_id end;
  sold public.orders;
  sku_currency text;
begin
  select * into sold from public.orders where id = target for no key update;
  perform public.rapt_orders_need_active(target);
  if sold.status is distinct from 'pending_payment' or sold.stripe_checkout_session_id is not null then
    perform public.rapt_refuse('order_items_frozen', 'lines change only before the payment and before the checkout page is opened');
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  if tg_op = 'INSERT' then
    select currency into sku_currency from public.print_inventory where sku = new.sku;
    -- The foreign key looks only at the end of the statement, which can still add the SKU, in any currency.
    if sku_currency is null then
      perform public.rapt_refuse('order_items_sku_first', 'a line needs a SKU that is there before it');
    end if;
    if sku_currency is distinct from sold.currency then
      perform public.rapt_refuse('order_items_currency', 'this SKU is not sold in the currency of the order');
    end if;
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger order_items_guard before insert or update or delete on order_items
  for each row execute function rapt_orders_line_guard();
--> statement-breakpoint
create trigger order_items_write_once before update on order_items
  for each row execute function rapt_write_once('quantity', 'unit_price_cents', 'personalized', 'updated_at');
--> statement-breakpoint
-- Any update of the order works out its amounts again.
create function rapt_orders_line_changed() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  update public.orders set discount_cents = discount_cents
    where id = case when tg_op = 'DELETE' then old.order_id else new.order_id end;
  return null;
end $$;
--> statement-breakpoint
create trigger order_items_changed after insert or update or delete on order_items
  for each row execute function rapt_orders_line_changed();
--> statement-breakpoint
create function rapt_orders_recipient_guard() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  state text;
begin
  if tg_op = 'DELETE' then
    -- Without a lock: an order that has come this far does not go back.
    if exists (select 1 from public.orders o join public.order_fences f on f.order_id = o.id where o.id = old.order_id
      and f.deletion_state = 'ACTIVE' and o.status not in ('delivered', 'payment_failed', 'canceled', 'refunded')) then
      perform public.rapt_refuse('order_recipients_needed', 'the address stays until the order is delivered, stopped or being deleted');
    end if;
    return old;
  end if;
  if tg_op = 'UPDATE' and new.order_id <> old.order_id then
    perform public.rapt_refuse('write_once', 'order_recipients.order_id is written once');
  end if;
  -- Before any wait: this row is locked already, and the end of a deletion locks the fence and then this row.
  if exists (select 1 from public.order_fences where order_id = new.order_id and deletion_state <> 'ACTIVE') then
    perform public.rapt_refuse('order_not_active', 'this needs an order that is ACTIVE');
  end if;
  select status into state from public.orders where id = new.order_id for no key update;
  perform public.rapt_orders_need_active(new.order_id);
  if state is null or state not in ('pending_payment', 'paid', 'generating', 'qa_flagged', 'printing') then
    perform public.rapt_refuse('order_recipients_closed', 'an address is written only until the order is shipped or stopped');
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger order_recipients_guard before insert or update or delete on order_recipients
  for each row execute function rapt_orders_recipient_guard();
--> statement-breakpoint
create function rapt_orders_forget_recipient() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  delete from public.order_recipients where order_id = new.order_id;
  return null;
end $$;
--> statement-breakpoint
create trigger order_fences_forget_recipient after update on order_fences
  for each row when (new.deletion_state = 'DELETED' and old.deletion_state <> 'DELETED')
  execute function rapt_orders_forget_recipient();
--> statement-breakpoint
create trigger customers_dates before insert on customers for each row execute function rapt_orders_dates();
--> statement-breakpoint
create trigger orders_dates before insert on orders for each row execute function rapt_orders_dates();
--> statement-breakpoint
create trigger order_items_dates before insert on order_items for each row execute function rapt_orders_dates();
--> statement-breakpoint
create trigger order_recipients_dates before insert on order_recipients for each row execute function rapt_orders_dates();
--> statement-breakpoint
-- One row for each write of the application. The arguments are the action, the kind of target, the column with its
-- id, and the columns that `details` shows. Only they reach the log, so no argument may name personal data.
create function rapt_orders_audit() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  derived constant text[] := array['subtotal_cents', 'total_cents', 'updated_at'];
  was jsonb;
  r jsonb;
  shown jsonb;
begin
  if tg_op <> 'INSERT' then was := to_jsonb(old); end if;
  r := case when tg_op = 'DELETE' then was else to_jsonb(new) end;
  if tg_op = 'UPDATE' and r - derived = was - derived then
    return null; -- Nothing new, or new totals: the row of the line says why.
  end if;
  select coalesce(jsonb_object_agg(case k when 'unit_price_cents' then 'amount_cents' when 'total_cents' then 'amount_cents'
      when 'fulfillment_mode' then 'kind' else k end, r -> k), '{}') into shown from unnest(tg_argv[3:]) k;
  if tg_op = 'UPDATE' and was -> 'status' <> r -> 'status' then
    shown := shown || jsonb_build_object('from_status', was -> 'status');
  end if;
  insert into public.audit_log (actor_id, actor_kind, action, outcome, target_type, target_id, details)
    values ('database', 'system', format(tg_argv[0], case tg_op when 'INSERT' then 'add' when 'UPDATE' then 'change' else 'remove' end),
      'allowed', tg_argv[1], r ->> tg_argv[2], shown);
  return null;
end $$;
--> statement-breakpoint
create trigger customers_audit after insert or update on customers
  for each row execute function rapt_orders_audit('customer.%s', 'customer', 'id');
--> statement-breakpoint
create trigger orders_audit after insert or update on orders
  for each row execute function rapt_orders_audit('order.%s', 'order', 'id', 'customer_id', 'status', 'fulfillment_mode', 'total_cents', 'currency');
--> statement-breakpoint
create trigger order_items_audit after insert or update or delete on order_items
  for each row execute function rapt_orders_audit('order.%s_line', 'order_item', 'id', 'order_id', 'line_number', 'sku', 'edition_id',
    'quantity', 'unit_price_cents', 'personalized');
--> statement-breakpoint
create trigger order_recipients_audit after insert or update or delete on order_recipients
  for each row execute function rapt_orders_audit('order.%s_recipient', 'order', 'order_id');
--> statement-breakpoint
select rapt_own_table('public.customers', 'keep_rows'),
  rapt_own_table('public.orders', 'keep_rows'),
  rapt_own_table('public.order_items', 'deletable'),
  rapt_own_table('public.order_recipients', 'deletable');
--> statement-breakpoint
-- What identifies a row, the derived amounts and the times are never updated by the application.
revoke update on customers, orders, order_items, order_recipients from rapt_app;
--> statement-breakpoint
grant update (email, name, stripe_customer_id) on customers to rapt_app;
--> statement-breakpoint
grant update (status, stripe_checkout_session_id, discount_cents, shipping_cents, tax_cents, fulfillment_mode, photo_expires_at)
  on orders to rapt_app;
--> statement-breakpoint
grant update (quantity, unit_price_cents, personalized) on order_items to rapt_app;
--> statement-breakpoint
grant update (recipient_name, address_line1, address_line2, city, state, postal_code, country_code, recipient_email, recipient_phone,
  gift_from_name, gift_message) on order_recipients to rapt_app;
