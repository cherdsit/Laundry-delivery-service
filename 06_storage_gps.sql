-- Rider tools: private photo bucket + rider location sharing. Run after 01-05.

-- ---------- photos (Supabase Storage) ----------------------------------
-- Files are stored as  <order id>/<stage>-<timestamp>.jpg  and the first path segment decides who may touch them.
create or replace function photo_order_id(p_name text) returns bigint
language sql immutable as $$ select case when split_part(p_name, '/', 1) ~ '^[0-9]{1,18}$' then split_part(p_name, '/', 1)::bigint end $$;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('order-photos', 'order-photos', false, 5242880, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;

create policy "rider uploads photos for own jobs" on storage.objects for insert to authenticated
  with check (bucket_id = 'order-photos' and exists (select 1 from orders o where o.id = photo_order_id(name) and o.rider_id = auth.uid()));
create policy "order parties read photos" on storage.objects for select to authenticated
  using (bucket_id = 'order-photos' and exists (select 1 from orders o where o.id = photo_order_id(name)
         and (o.customer_id = auth.uid() or o.rider_id = auth.uid() or is_staffish())));

-- ---------- rider location -----------------------------------------------
create table rider_locations (
  rider_id    uuid primary key references profiles(id) on delete cascade,
  lat         double precision not null check (lat between -90 and 90),
  lng         double precision not null check (lng between -180 and 180),
  accuracy_m  real,
  updated_at  timestamptz not null default now()
);
alter table rider_locations enable row level security;
create policy rider_loc_staff on rider_locations for select using (is_staffish());
revoke insert, update, delete on rider_locations from anon, authenticated;     -- writes only through the function below

-- A rider can only report while they have an active job (no tracking when off duty). Calls closer than 5 s are ignored.
create or replace function rider_report_location(p_lat double precision, p_lng double precision, p_accuracy real default null)
returns void language plpgsql security definer set search_path = public as $$
begin
  if app_role() is distinct from 'rider' then raise exception 'riders only'; end if;
  if p_lat is null or p_lng is null or p_lat not between -90 and 90 or p_lng not between -180 and 180 then raise exception 'invalid position'; end if;
  if not exists (select 1 from orders where rider_id = auth.uid() and status not in ('completed', 'cancelled')) then raise exception 'no active job'; end if;
  if exists (select 1 from rider_locations where rider_id = auth.uid() and updated_at > now() - interval '5 seconds') then return; end if;
  insert into rider_locations (rider_id, lat, lng, accuracy_m, updated_at) values (auth.uid(), p_lat, p_lng, p_accuracy, now())
  on conflict (rider_id) do update set lat = excluded.lat, lng = excluded.lng, accuracy_m = excluded.accuracy_m, updated_at = excluded.updated_at;
end $$;

-- The customer sees the rider's position only for their own order, and only while the rider is on the road for it.
create or replace function get_rider_position(p_order_id bigint)
returns table (lat double precision, lng double precision, accuracy_m real, updated_at timestamptz, age_sec integer)
language plpgsql stable security definer set search_path = public as $$
declare o orders%rowtype;
begin
  select * into o from orders where id = p_order_id;
  if not found or not (o.customer_id = auth.uid() or is_staffish()) then raise exception 'not allowed'; end if;
  if o.rider_id is null or o.status not in ('driver_assigned', 'picking_up', 'picked_up', 'out_for_delivery') then return; end if;
  return query select l.lat, l.lng, l.accuracy_m, l.updated_at, extract(epoch from (now() - l.updated_at))::integer from rider_locations l where l.rider_id = o.rider_id;
end $$;

revoke all on function rider_report_location(double precision, double precision, real) from public, anon;
revoke all on function get_rider_position(bigint) from public, anon;
grant execute on function rider_report_location(double precision, double precision, real) to authenticated;
grant execute on function get_rider_position(bigint) to authenticated;
