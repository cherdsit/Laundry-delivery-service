-- =====================================================================
-- Server-side order logic. Run AFTER laundry_schema.sql and supabase_extras.sql.
-- Goal: the app can no longer write prices or statuses directly. Every
-- change goes through a function that checks who is calling and what is allowed.
-- =====================================================================

-- 0) Close the direct-write holes left in the first schema ---------------
drop policy if exists orders_create on orders;
drop policy if exists orders_update on orders;
drop policy if exists items_write   on order_items;

-- A vendor can read the addresses of its own orders (needed for pickup).
create policy addr_vendor_read on addresses for select using (
  exists (select 1 from orders o
          where (o.pickup_address_id = addresses.id or o.dropoff_address_id = addresses.id)
            and o.vendor_id in (select my_vendor_ids()))
);

-- Vendor staff may edit their shop, but never commission, status or rating.
-- Calls with no signed-in user (SQL editor, service role) and admins are not restricted.
-- The review trigger sets a transaction-local flag so rating updates still work.
create or replace function guard_vendor_columns() returns trigger as $$
begin
  if auth.uid() is not null
     and not is_admin()
     and current_setting('app.vendor_guard_bypass', true) is distinct from '1'
     and (   new.commission_rate is distinct from old.commission_rate
          or new.status          is distinct from old.status
          or new.rating_avg      is distinct from old.rating_avg
          or new.rating_count    is distinct from old.rating_count) then
    raise exception 'only an admin can change commission, status or rating';
  end if;
  return new;
end;
$$ language plpgsql security definer;

create or replace function refresh_vendor_rating() returns trigger as $$
begin
  perform set_config('app.vendor_guard_bypass', '1', true);
  update vendors v set
    rating_avg   = coalesce((select round(avg(rating)::numeric, 2) from reviews where vendor_id = new.vendor_id), 0),
    rating_count = (select count(*) from reviews where vendor_id = new.vendor_id)
  where v.id = new.vendor_id;
  perform set_config('app.vendor_guard_bypass', '0', true);
  return new;
end;
$$ language plpgsql security definer;

drop trigger if exists trg_vendors_guard on vendors;
create trigger trg_vendors_guard before update on vendors
  for each row execute function guard_vendor_columns();

-- Reviews: only the customer of a COMPLETED order, for that order's own vendor.
-- (The first schema only checked customer_id, so anyone could rate any vendor.)
drop policy if exists reviews_insert on reviews;
create policy reviews_insert on reviews for insert with check (
  customer_id = auth.uid()
  and exists (select 1 from orders o
              where o.id = reviews.order_id
                and o.customer_id = auth.uid()
                and o.vendor_id = reviews.vendor_id
                and o.status = 'completed')
);

-- 1) Helper -----------------------------------------------------------
create or replace function is_staff_of(p_vendor_id bigint) returns boolean as $$
  select exists (select 1 from vendor_staff
                 where vendor_id = p_vendor_id and user_id = auth.uid());
$$ language sql stable security definer set search_path = public;

-- 2) Customer: create an order. Prices are read from vendor_services. ---
-- Delivery fee is fixed at 40 baht (4000 satang) here. Move it to a settings table later.
-- Assumption: express_surcharge is a flat amount in satang added once per order.
create or replace function create_order(
  p_vendor_id bigint, p_service_id bigint, p_qty numeric, p_express boolean,
  p_address_text text, p_lat double precision, p_lng double precision,
  p_slot_start timestamptz, p_slot_end timestamptz
) returns bigint
language plpgsql security definer set search_path = public as $$
declare
  v_uid   uuid := auth.uid();
  vs      vendor_services%rowtype;
  v_addr  bigint;
  v_order bigint;
  v_base  integer;
  v_sur   integer;
  v_fee   constant integer := 4000;
begin
  if v_uid is null then raise exception 'not signed in'; end if;
  if p_qty is null or p_qty <= 0 or p_qty > 200 then raise exception 'invalid quantity'; end if;
  if p_slot_end <= p_slot_start or p_slot_start < now() then raise exception 'invalid pickup slot'; end if;
  if coalesce(trim(p_address_text), '') = '' then raise exception 'address required'; end if;
  if not exists (select 1 from vendors
                 where id = p_vendor_id and status = 'active' and is_accepting_orders) then
    raise exception 'vendor unavailable';
  end if;

  select * into vs from vendor_services
   where vendor_id = p_vendor_id and service_id = p_service_id and is_active;
  if not found then raise exception 'service not offered by this vendor'; end if;

  v_base := greatest(round(vs.price * p_qty)::integer, vs.min_charge);
  v_sur  := case when coalesce(p_express, false) then vs.express_surcharge else 0 end;

  insert into addresses (customer_id, label, address_text, lat, lng)
  values (v_uid, 'pickup/dropoff', trim(p_address_text), p_lat, p_lng)
  returning id into v_addr;

  insert into orders (customer_id, vendor_id, pickup_address_id, dropoff_address_id,
                      is_express, pickup_slot_start, pickup_slot_end,
                      estimated_price, delivery_fee)
  values (v_uid, p_vendor_id, v_addr, v_addr, coalesce(p_express, false),
          p_slot_start, p_slot_end, v_base + v_sur + v_fee, v_fee)
  returning id into v_order;

  insert into order_items (order_id, service_id, est_qty, unit_price, subtotal)
  values (v_order, p_service_id, p_qty, vs.price, v_base);

  return v_order;
end;
$$;

-- 3) Vendor: move an order forward one step ----------------------------
-- Pilot assumption: the shop also performs the driver steps (own riders).
-- Weighing and price confirmation have their own functions below.
create or replace function vendor_advance_order(p_order_id bigint)
returns order_status
language plpgsql security definer set search_path = public as $$
declare
  o   orders%rowtype;
  nxt order_status;
begin
  select * into o from orders where id = p_order_id for update;
  if not found or not is_staff_of(o.vendor_id) then raise exception 'not allowed'; end if;

  nxt := (case o.status
    when 'pending_vendor'   then 'vendor_accepted'
    when 'vendor_accepted'  then 'driver_assigned'
    when 'driver_assigned'  then 'picking_up'
    when 'picking_up'       then 'picked_up'
    when 'picked_up'        then 'at_laundry'
    when 'washing'          then 'ready'
    when 'ready'            then 'out_for_delivery'
    when 'out_for_delivery' then 'delivered'
    else null end)::order_status;

  if nxt is null then raise exception 'cannot advance from status %', o.status; end if;
  update orders set status = nxt where id = o.id;
  return nxt;
end;
$$;

create or replace function vendor_reject_order(p_order_id bigint)
returns void
language plpgsql security definer set search_path = public as $$
declare o orders%rowtype;
begin
  select * into o from orders where id = p_order_id for update;
  if not found or not is_staff_of(o.vendor_id) then raise exception 'not allowed'; end if;
  if o.status <> 'pending_vendor' then raise exception 'only new orders can be rejected'; end if;
  update orders set status = 'rejected' where id = o.id;
end;
$$;

-- 4) Vendor: record the real weight/count, which sets the final price ---
create or replace function vendor_record_weight(p_order_id bigint, p_actual_qty numeric)
returns integer
language plpgsql security definer set search_path = public as $$
declare
  o      orders%rowtype;
  it     order_items%rowtype;
  vs     vendor_services%rowtype;
  v_base integer;
  v_sur  integer;
  v_final integer;
begin
  select * into o from orders where id = p_order_id for update;
  if not found or not is_staff_of(o.vendor_id) then raise exception 'not allowed'; end if;
  if o.status <> 'at_laundry' then raise exception 'order is not at the laundry yet'; end if;
  if p_actual_qty is null or p_actual_qty <= 0 or p_actual_qty > 200 then
    raise exception 'invalid quantity';
  end if;

  -- MVP: one item line per order.
  select * into it from order_items where order_id = o.id order by id limit 1;
  select * into vs from vendor_services where vendor_id = o.vendor_id and service_id = it.service_id;

  v_base  := greatest(round(it.unit_price * p_actual_qty)::integer, coalesce(vs.min_charge, 0));
  v_sur   := case when o.is_express then coalesce(vs.express_surcharge, 0) else 0 end;
  v_final := v_base + v_sur + o.delivery_fee - o.discount;

  update order_items set actual_qty = p_actual_qty, subtotal = v_base where id = it.id;
  update orders set final_price = v_final, status = 'price_confirmation' where id = o.id;
  return v_final;
end;
$$;

-- 5) Customer: confirm the final price, or cancel a new order -----------
create or replace function customer_confirm_price(p_order_id bigint)
returns void
language plpgsql security definer set search_path = public as $$
declare o orders%rowtype;
begin
  select * into o from orders where id = p_order_id for update;
  if not found or o.customer_id <> auth.uid() then raise exception 'not allowed'; end if;
  if o.status <> 'price_confirmation' then raise exception 'nothing to confirm'; end if;
  update orders set status = 'washing' where id = o.id;
end;
$$;

create or replace function customer_cancel_order(p_order_id bigint)
returns void
language plpgsql security definer set search_path = public as $$
declare o orders%rowtype;
begin
  select * into o from orders where id = p_order_id for update;
  if not found or o.customer_id <> auth.uid() then raise exception 'not allowed'; end if;
  if o.status <> 'pending_vendor' then raise exception 'only orders waiting for the shop can be cancelled'; end if;
  update orders set status = 'cancelled' where id = o.id;
end;
$$;

-- 6) Only signed-in users may call these --------------------------------
revoke all on function create_order(bigint,bigint,numeric,boolean,text,double precision,double precision,timestamptz,timestamptz) from public, anon;
revoke all on function vendor_advance_order(bigint)        from public, anon;
revoke all on function vendor_reject_order(bigint)         from public, anon;
revoke all on function vendor_record_weight(bigint,numeric) from public, anon;
revoke all on function customer_confirm_price(bigint)      from public, anon;
revoke all on function customer_cancel_order(bigint)       from public, anon;
grant execute on function create_order(bigint,bigint,numeric,boolean,text,double precision,double precision,timestamptz,timestamptz) to authenticated;
grant execute on function vendor_advance_order(bigint)        to authenticated;
grant execute on function vendor_reject_order(bigint)         to authenticated;
grant execute on function vendor_record_weight(bigint,numeric) to authenticated;
grant execute on function customer_confirm_price(bigint)      to authenticated;
grant execute on function customer_cancel_order(bigint)       to authenticated;

-- 7) How to create a vendor login (run by you, the admin) ---------------
-- a) Create the user in Supabase: Authentication > Users > Add user (email + password).
-- b) Then run, with that user's UUID and the shop's id:
--    update users set role = 'vendor_staff', name = 'Shop staff' where id = '<auth-user-uuid>';
--    insert into vendor_staff (vendor_id, user_id) values (<vendor-id>, '<auth-user-uuid>');
