-- Owner and staff tools used by the staff and owner apps. Run after 01-06.

-- ---------- staff ----------------------------------------------------------
create or replace function staff_walkins()
returns table (booking_id bigint, machine_id smallint, started_at timestamptz, ends_at timestamptz)
language plpgsql stable security definer set search_path = public as $$
begin
  if not is_staffish() then raise exception 'staff only'; end if;
  return query select b.id, b.machine_id, lower(b.during), upper(b.during) from machine_bookings b
               where b.kind = 'walkin' and b.status = 'active' order by b.machine_id;
end $$;

-- ---------- owner ----------------------------------------------------------
create or replace function owner_set_role(p_user uuid, p_role user_role) returns void
language plpgsql security definer set search_path = public as $$
begin
  if app_role() is distinct from 'owner' then raise exception 'owner only'; end if;
  if p_user = auth.uid() then raise exception 'cannot change your own role'; end if;   -- avoids locking the shop out of its owner
  update profiles set role = p_role where id = p_user;
  if not found then raise exception 'user not found'; end if;
end $$;

-- People list for the owner. Shows whether a LINE account is linked without exposing the LINE id itself.
create or replace function owner_list_people()
returns table (id uuid, display_name text, role user_role, phone text, has_line boolean, created_at timestamptz)
language plpgsql stable security definer set search_path = public as $$
begin
  if app_role() is distinct from 'owner' then raise exception 'owner only'; end if;
  return query select p.id, p.display_name, p.role, p.phone, p.line_user_id is not null, p.created_at from profiles p order by p.created_at desc limit 300;
end $$;

-- Orders created, completed, cancelled and money actually received per day (Bangkok time).
create or replace function owner_summary(p_days integer default 14)
returns table (day date, orders integer, completed integer, cancelled integer, revenue_satang bigint)
language plpgsql stable security definer set search_path = public as $$
declare v_days integer := least(greatest(coalesce(p_days, 14), 1), 90); v_today date := (now() at time zone 'Asia/Bangkok')::date;
begin
  if app_role() is distinct from 'owner' then raise exception 'owner only'; end if;
  return query
  select d::date,
    (select count(*) from orders o where (o.created_at at time zone 'Asia/Bangkok')::date = d::date)::integer,
    (select count(*) from orders o where o.status = 'completed' and (o.created_at at time zone 'Asia/Bangkok')::date = d::date)::integer,
    (select count(*) from orders o where o.status = 'cancelled' and (o.created_at at time zone 'Asia/Bangkok')::date = d::date)::integer,
    coalesce((select sum(p.amount_satang) from payments p where p.status = 'paid' and (p.paid_at at time zone 'Asia/Bangkok')::date = d::date), 0)::bigint
  from generate_series(v_today - (v_days - 1), v_today, interval '1 day') d order by d desc;
end $$;

-- Things a human should look at.
create or replace function owner_attention()
returns table (stuck_notifications integer, payments_to_review integer, long_unpaid integer)
language plpgsql stable security definer set search_path = public as $$
begin
  if app_role() is distinct from 'owner' then raise exception 'owner only'; end if;
  return query select
    (select count(*) from notification_outbox where sent_at is null and attempts >= 5)::integer,
    -- orders whose money does not add up: received but order not closed, or the paid total differs from the order total
    -- (a second payment on a finished order, an over- or under-payment)
    (select count(*) from orders o where exists (select 1 from payments p where p.order_id = o.id and p.status = 'paid')
       and (o.status <> 'completed' or (select sum(p.amount_satang) from payments p where p.order_id = o.id and p.status = 'paid') <> o.total_satang))::integer,
    (select count(*) from orders where status = 'delivered' and updated_at < now() - interval '24 hours')::integer;
end $$;

create or replace function owner_update_settings(p_name text, p_address text, p_lat double precision, p_lng double precision,
                                                 p_fee_satang integer, p_require_photos boolean, p_max_active integer) returns void
language plpgsql security definer set search_path = public as $$
begin
  if app_role() is distinct from 'owner' then raise exception 'owner only'; end if;
  if coalesce(trim(p_name), '') = '' then raise exception 'shop name required'; end if;
  if p_lat is null or p_lng is null or p_lat not between -90 and 90 or p_lng not between -180 and 180 then raise exception 'invalid coordinates'; end if;
  if p_fee_satang is null or p_fee_satang < 0 or p_fee_satang > 100000 then raise exception 'invalid delivery fee'; end if;
  if p_max_active is null or p_max_active < 1 or p_max_active > 20 then raise exception 'invalid order limit'; end if;
  update shop_settings set name = trim(p_name), address_text = p_address, lat = p_lat, lng = p_lng,
         delivery_fee_satang = p_fee_satang, require_photos = coalesce(p_require_photos, false), max_active_orders_per_customer = p_max_active where id = 1;
end $$;

do $$ declare f text; begin
  foreach f in array array['staff_walkins()','owner_set_role(uuid,user_role)','owner_list_people()','owner_summary(integer)','owner_attention()',
     'owner_update_settings(text,text,double precision,double precision,integer,boolean,integer)']
  loop execute format('revoke all on function %s from public, anon', f); execute format('grant execute on function %s to authenticated', f); end loop;
end $$;
