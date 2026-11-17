-- =====================================================================
-- Server-side logic. Apps never write orders/bookings directly.
-- =====================================================================
create or replace function set_updated_at() returns trigger language plpgsql as
$$ begin new.updated_at = now(); return new; end $$;
create trigger trg_profiles_updated before update on profiles for each row execute function set_updated_at();
create trigger trg_orders_updated   before update on orders   for each row execute function set_updated_at();

-- A new auth user (created by the LINE login function) gets a customer profile.
create or replace function handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into profiles (id, display_name, line_user_id)
  values (new.id, new.raw_user_meta_data ->> 'display_name', new.raw_user_meta_data ->> 'line_user_id')
  on conflict (id) do nothing;
  return new;
end $$;
create trigger on_auth_user_created after insert on auth.users for each row execute function handle_new_user();

-- Nobody but the owner (or the SQL editor / service role) may change roles or LINE ids.
create or replace function guard_profile() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and app_role() is distinct from 'owner'
     and (new.role is distinct from old.role or new.line_user_id is distinct from old.line_user_id) then
    raise exception 'role and LINE id can only be changed by the owner';
  end if;
  return new;
end $$;
create trigger trg_profiles_guard before update on profiles for each row execute function guard_profile();

-- ---------- helpers ---------------------------------------------------
create or replace function haversine_km(a1 double precision, o1 double precision, a2 double precision, o2 double precision)
returns double precision language sql immutable as $$
  select 2 * 6371 * asin(sqrt(sin(radians(a2 - a1) / 2) ^ 2 + cos(radians(a1)) * cos(radians(a2)) * sin(radians(o2 - o1) / 2) ^ 2))
$$;

-- Minutes for the rider to drive one leg between the shop and an address.
create or replace function leg_minutes(p_address bigint) returns integer
language sql stable security definer set search_path = public as $$
  select greatest(6, round(haversine_km(s.lat, s.lng, a.lat, a.lng) * s.road_factor * s.rider_min_per_km))::integer
  from shop_settings s, addresses a where s.id = 1 and a.id = p_address
$$;

-- ---------- status log + LINE notification queue ------------------------
create or replace function on_order_status() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_line text; v_txt text; m_name text; r record;
begin
  if tg_op = 'UPDATE' and new.status = old.status then return new; end if;
  insert into order_status_history (order_id, status, changed_by) values (new.id, new.status, auth.uid());
  select line_user_id into v_line from profiles where id = new.customer_id;
  select name into m_name from machines where id = new.machine_id;
  -- Only the five moments customers care about (keeps LINE message quota low).
  v_txt := case new.status
    when 'booked'           then 'จอง' || m_name || 'แล้ว กำลังเรียกไรเดอร์ไปรับผ้า'
    when 'picked_up'        then 'ไรเดอร์รับผ้าแล้ว กำลังนำไปร้าน'
    when 'ready'            then 'ผ้าของคุณเสร็จแล้ว รอไรเดอร์ส่งกลับ'
    when 'out_for_delivery' then 'ไรเดอร์กำลังนำผ้าไปส่ง'
    when 'delivered'        then 'ส่งถึงแล้ว กรุณาชำระเงิน ' || (new.total_satang / 100) || ' บาท'
    else null end;
  if v_txt is not null and v_line is not null then
    insert into notification_outbox (order_id, recipient_line_id, kind, payload)
    values (new.id, v_line, 'status', jsonb_build_object('order_id', new.id, 'status', new.status, 'text', v_txt));
  end if;
  if new.status = 'booked' then
    for r in select line_user_id from profiles where role = 'rider' and line_user_id is not null loop
      insert into notification_outbox (order_id, recipient_line_id, kind, payload)
      values (new.id, r.line_user_id, 'new_job', jsonb_build_object('order_id', new.id, 'text', 'มีงานรับผ้าใหม่ ' || m_name));
    end loop;
  end if;
  return new;
end $$;
create trigger trg_orders_status after insert or update of status on orders for each row execute function on_order_status();

-- ---------- customer: machine board + booking ---------------------------
create or replace function get_machine_board()
returns table (machine_id smallint, name text, capacity_kg smallint, state text, free_in_min integer, mine boolean)
language sql stable security definer set search_path = public as $$
  select m.id, m.name, m.capacity_kg,
    case when not m.is_active then 'maint'
         when exists (select 1 from machine_bookings b left join orders o on o.id = b.order_id
                      where b.machine_id = m.id and b.status = 'active'
                        and ((b.kind = 'walkin' and lower(b.during) <= now()) or o.status = 'washing')) then 'running'
         when exists (select 1 from machine_bookings b where b.machine_id = m.id and b.status = 'active') then 'reserved'
         else 'free' end,
    coalesce(ceil(greatest(0, extract(epoch from ((select max(upper(b.during)) from machine_bookings b
              where b.machine_id = m.id and b.status = 'active') - now())) / 60)), 0)::integer,
    exists (select 1 from machine_bookings b join orders o on o.id = b.order_id
            where b.machine_id = m.id and b.status = 'active' and o.customer_id = auth.uid())
  from machines m order by m.id
$$;

create or replace function create_booking(
  p_service service_kind, p_capacity smallint, p_tier smallint, p_machine smallint, p_est_kg numeric, p_address bigint)
returns table (new_order_id bigint, start_at timestamptz, end_at timestamptz, wait_min integer)
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid(); s shop_settings%rowtype; m machines%rowtype; sp service_prices%rowtype;
  v_leg integer; v_arrive timestamptz; v_free timestamptz; v_start timestamptz; v_end timestamptz; v_order bigint;
begin
  if v_uid is null or app_role() is distinct from 'customer' then raise exception 'customers only'; end if;
  select * into s from shop_settings where id = 1;
  if p_est_kg is null or p_est_kg <= 0 then raise exception 'invalid weight'; end if;
  if not exists (select 1 from addresses where id = p_address and customer_id = v_uid) then raise exception 'address not found'; end if;
  if (select count(*) from orders where customer_id = v_uid and status not in ('completed', 'cancelled')) >= s.max_active_orders_per_customer then
    raise exception 'too many active orders'; end if;
  select * into m from machines where id = p_machine for update;     -- serialises bookings per machine
  if not found or not m.is_active then raise exception 'machine unavailable'; end if;
  if m.capacity_kg <> p_capacity then raise exception 'machine size mismatch'; end if;
  if p_est_kg > m.capacity_kg then raise exception 'load exceeds machine capacity'; end if;
  select * into sp from service_prices where service = p_service and capacity_kg = p_capacity and tier = p_tier;
  if not found then raise exception 'unknown service option'; end if;

  v_leg    := leg_minutes(p_address);
  v_arrive := now() + make_interval(mins => 2 + 2 + 2 * v_leg);          -- accept + pickup + ride to shop
  v_free   := coalesce((select max(upper(during)) from machine_bookings where machine_id = p_machine and status = 'active'), now());
  v_start  := greatest(v_arrive, v_free);                                -- queue behind earlier bookings
  v_end    := v_start + make_interval(mins => s.load_min + sp.duration_min + s.fold_min);

  insert into orders (customer_id, machine_id, address_id, service, capacity_kg, tier, duration_min, est_kg, price_satang, delivery_fee_satang)
  values (v_uid, p_machine, p_address, p_service, p_capacity, p_tier, sp.duration_min, p_est_kg, sp.price_satang, s.delivery_fee_satang)
  returning id into v_order;
  insert into machine_bookings (machine_id, order_id, during) values (p_machine, v_order, tstzrange(v_start, v_end));
  return query select v_order, v_start, v_end, greatest(0, ceil(extract(epoch from (v_free - v_arrive)) / 60))::integer;
end $$;

create or replace function cancel_order(p_order_id bigint) returns void
language plpgsql security definer set search_path = public as $$
declare o orders%rowtype;
begin
  select * into o from orders where id = p_order_id for update;
  if not found or o.customer_id <> auth.uid() then raise exception 'not allowed'; end if;
  if o.status <> 'booked' then raise exception 'only orders waiting for a rider can be cancelled'; end if;
  update orders set status = 'cancelled' where id = o.id;
  update machine_bookings set status = 'cancelled' where order_id = o.id;
end $$;

-- ---------- rider ------------------------------------------------------
create or replace function rider_job_list()
returns table (order_id bigint, status order_status, service service_kind, capacity_kg smallint, duration_min smallint,
               total_satang integer, machine_name text, customer_name text, phone text, address_text text, lat double precision, lng double precision, created_at timestamptz)
language plpgsql stable security definer set search_path = public as $$
begin
  if app_role() is distinct from 'rider' then raise exception 'riders only'; end if;
  return query
    select o.id, o.status, o.service, o.capacity_kg, o.duration_min, o.total_satang, m.name, p.display_name, p.phone, a.address_text, a.lat, a.lng, o.created_at
    from orders o join machines m on m.id = o.machine_id join profiles p on p.id = o.customer_id join addresses a on a.id = o.address_id
    where (o.status = 'booked' and o.rider_id is null) or (o.rider_id = auth.uid() and o.status not in ('completed', 'cancelled'))
    order by o.created_at;
end $$;

create or replace function rider_accept_job(p_order_id bigint) returns void
language plpgsql security definer set search_path = public as $$
declare o orders%rowtype;
begin
  if app_role() is distinct from 'rider' then raise exception 'riders only'; end if;
  select * into o from orders where id = p_order_id for update;      -- first rider to lock wins
  if not found then raise exception 'order not found'; end if;
  if o.status <> 'booked' or o.rider_id is not null then raise exception 'job already taken'; end if;
  update orders set rider_id = auth.uid(), status = 'driver_assigned' where id = o.id;
end $$;

-- ---------- one step forward, checked by role --------------------------
create or replace function advance_order(p_order_id bigint) returns order_status
language plpgsql security definer set search_path = public as $$
declare o orders%rowtype; r user_role := app_role(); nxt order_status; need text; s shop_settings%rowtype;
begin
  if auth.uid() is null or r is null then raise exception 'not signed in'; end if;
  select * into o from orders where id = p_order_id for update;
  if not found then raise exception 'order not found'; end if;
  select * into s from shop_settings where id = 1;
  case o.status
    when 'driver_assigned'   then nxt := 'picking_up';       need := 'rider';
    when 'picking_up'        then nxt := 'picked_up';        need := 'rider';
    when 'picked_up'         then nxt := 'loading';          need := 'staff';
    when 'loading'           then nxt := 'washing';          need := 'staff';
    when 'washing'           then nxt := 'ready';            need := 'staff';
    when 'ready'             then nxt := 'out_for_delivery'; need := 'rider';
    when 'out_for_delivery'  then nxt := 'delivered';        need := 'rider';
    else raise exception 'cannot advance from status %', o.status;
  end case;
  if not (r = 'owner' or r::text = need) then raise exception 'not allowed for role %', r; end if;
  if need = 'rider' and r = 'rider' and o.rider_id is distinct from auth.uid() then raise exception 'not your job'; end if;
  if s.require_photos then
    if nxt = 'picked_up' and not exists (select 1 from order_photos where order_id = o.id and stage = 'pickup') then raise exception 'pickup photo required'; end if;
    if nxt = 'delivered' and not exists (select 1 from order_photos where order_id = o.id and stage = 'delivery') then raise exception 'delivery photo required'; end if;
  end if;
  if nxt = 'loading' and exists (            -- the machine is still busy with an earlier booking
      select 1 from machine_bookings me join machine_bookings x on x.machine_id = me.machine_id and x.status = 'active' and x.id <> me.id and lower(x.during) < lower(me.during)
      where me.order_id = o.id) then
    raise exception 'machine still in use by a previous booking';
  end if;
  update orders set status = nxt where id = o.id;
  if nxt = 'ready' then                      -- free the machine as soon as the cycle is really done
    update machine_bookings set status = 'done', during = tstzrange(lower(during), greatest(now(), lower(during) + interval '1 second')) where order_id = o.id;
  end if;
  return nxt;
end $$;

-- ---------- staff: self-service (walk-in) customers --------------------
create or replace function staff_start_walkin(p_machine smallint, p_minutes integer) returns bigint
language plpgsql security definer set search_path = public as $$
declare m machines%rowtype; v_id bigint;
begin
  if not is_staffish() then raise exception 'staff only'; end if;
  if p_minutes is null or p_minutes <= 0 or p_minutes > 240 then raise exception 'invalid minutes'; end if;
  select * into m from machines where id = p_machine for update;
  if not found or not m.is_active then raise exception 'machine unavailable'; end if;
  begin
    insert into machine_bookings (machine_id, kind, during) values (p_machine, 'walkin', tstzrange(now(), now() + make_interval(mins => p_minutes))) returning id into v_id;
  exception when exclusion_violation then raise exception 'machine is reserved or in use during that time';
  end;
  return v_id;
end $$;

create or replace function staff_end_walkin(p_booking bigint) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_staffish() then raise exception 'staff only'; end if;
  update machine_bookings set status = 'done', during = tstzrange(lower(during), greatest(now(), lower(during) + interval '1 second'))
   where id = p_booking and kind = 'walkin' and status = 'active';
  if not found then raise exception 'walk-in booking not found'; end if;
end $$;

-- ---------- owner ------------------------------------------------------
create or replace function owner_set_machine_active(p_machine smallint, p_active boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if app_role() is distinct from 'owner' then raise exception 'owner only'; end if;
  if not p_active and exists (select 1 from machine_bookings where machine_id = p_machine and status = 'active') then
    raise exception 'machine has active bookings'; end if;
  update machines set is_active = p_active where id = p_machine;
end $$;

create or replace function owner_update_price(p_service service_kind, p_capacity smallint, p_tier smallint, p_duration smallint, p_price_satang integer) returns void
language plpgsql security definer set search_path = public as $$
begin
  if app_role() is distinct from 'owner' then raise exception 'owner only'; end if;
  update service_prices set duration_min = p_duration, price_satang = p_price_satang where service = p_service and capacity_kg = p_capacity and tier = p_tier;
  if not found then raise exception 'unknown service option'; end if;
end $$;                                         -- existing orders keep the price they were booked at

-- ---------- payment webhook (service role only) -------------------------
create or replace function mark_order_paid(p_order_id bigint, p_provider_ref text, p_amount_satang integer) returns text
language plpgsql security definer set search_path = public as $$
declare o orders%rowtype;
begin
  select * into o from orders where id = p_order_id for update;
  if not found then return 'needs_review:order not found'; end if;
  update payments set status = 'paid', paid_at = coalesce(paid_at, now()) where provider_ref = p_provider_ref;
  if not found then insert into payments (order_id, amount_satang, provider_ref, status, paid_at) values (o.id, p_amount_satang, p_provider_ref, 'paid', now()); end if;
  if o.status = 'completed' then return 'already_completed'; end if;
  if o.status <> 'delivered' then return 'needs_review:order status is ' || o.status; end if;
  if p_amount_satang <> o.total_satang then return 'needs_review:amount ' || p_amount_satang || ' does not match ' || o.total_satang; end if;
  update orders set status = 'completed' where id = o.id;
  return 'completed';
end $$;

-- ---------- who may call what ------------------------------------------
revoke all on function mark_order_paid(bigint, text, integer) from public, anon, authenticated;
grant execute on function mark_order_paid(bigint, text, integer) to service_role;
do $$ declare f text; begin
  foreach f in array array['get_machine_board()','create_booking(service_kind,smallint,smallint,smallint,numeric,bigint)','cancel_order(bigint)',
     'rider_job_list()','rider_accept_job(bigint)','advance_order(bigint)','staff_start_walkin(smallint,integer)','staff_end_walkin(bigint)',
     'owner_set_machine_active(smallint,boolean)','owner_update_price(service_kind,smallint,smallint,smallint,integer)']
  loop execute format('revoke all on function %s from public, anon', f); execute format('grant execute on function %s to authenticated', f); end loop;
end $$;
