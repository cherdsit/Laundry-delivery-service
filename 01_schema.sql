-- =====================================================================
-- Laundry shop v2: ONE shop, all-in-one machines, own riders, LINE login.
-- Money is stored in satang (100 = 1 THB). Run files 01, 02, 03 in order
-- in the Supabase SQL editor.
-- =====================================================================
create extension if not exists btree_gist;

create type user_role      as enum ('customer', 'rider', 'staff', 'owner');
create type service_kind   as enum ('washdry', 'dry');            -- ซัก-อบ / อบอย่างเดียว
create type order_status   as enum ('booked','driver_assigned','picking_up','picked_up',
                                     'loading','washing','ready','out_for_delivery',
                                     'delivered','completed','cancelled');
create type booking_status as enum ('active', 'done', 'cancelled');
create type payment_status as enum ('pending', 'paid', 'failed', 'refunded');

-- People. id = Supabase auth user. line_user_id comes from LINE Login (LIFF).
create table profiles (
  id            uuid primary key references auth.users(id) on delete cascade,
  role          user_role not null default 'customer',
  display_name  text,
  phone         text,
  line_user_id  text unique,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

-- Exactly one row: the shop.
create table shop_settings (
  id                  smallint primary key default 1 check (id = 1),
  name                text not null,
  address_text        text,
  lat                 double precision not null,
  lng                 double precision not null,
  delivery_fee_satang integer not null default 4000 check (delivery_fee_satang >= 0),
  road_factor         numeric not null default 1.25,   -- straight-line km -> road km (assumption)
  rider_min_per_km    numeric not null default 5,      -- rider minutes per km (assumption)
  load_min            integer not null default 2,      -- minutes to load the machine
  fold_min            integer not null default 10,     -- minutes to fold / check after the cycle
  require_photos      boolean not null default false,  -- rider must upload pickup/delivery photo
  max_active_orders_per_customer integer not null default 3
);

create table addresses (
  id           bigint generated always as identity primary key,
  customer_id  uuid not null references profiles(id) on delete cascade,
  label        text,
  address_text text not null,
  lat          double precision not null,
  lng          double precision not null,
  created_at   timestamptz not null default now()
);
create index on addresses (customer_id);

create table machines (
  id           smallint generated always as identity primary key,
  name         text not null,
  capacity_kg  smallint not null check (capacity_kg in (17, 27)),
  is_active    boolean not null default true
);

-- Price and run time per load. tier 1..3 = the three options the shop offers.
create table service_prices (
  service      service_kind not null,
  capacity_kg  smallint not null check (capacity_kg in (17, 27)),
  tier         smallint not null check (tier between 1 and 3),
  duration_min smallint not null check (duration_min > 0),
  price_satang integer  not null check (price_satang >= 0),
  primary key (service, capacity_kg, tier)
);

create table orders (
  id                  bigint generated always as identity primary key,
  customer_id         uuid not null references profiles(id),
  rider_id            uuid references profiles(id),
  machine_id          smallint not null references machines(id),
  address_id          bigint not null references addresses(id),
  service             service_kind not null,
  capacity_kg         smallint not null,
  tier                smallint not null,
  duration_min        smallint not null,           -- snapshot at booking time
  est_kg              numeric(5,1) not null check (est_kg > 0),
  price_satang        integer not null,            -- snapshot at booking time
  delivery_fee_satang integer not null,
  total_satang        integer generated always as (price_satang + delivery_fee_satang) stored,
  status              order_status not null default 'booked',
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create index on orders (customer_id, created_at desc);
create index on orders (status);
create index on orders (rider_id) where rider_id is not null;

create table order_status_history (
  id         bigint generated always as identity primary key,
  order_id   bigint not null references orders(id) on delete cascade,
  status     order_status not null,
  changed_by uuid,
  created_at timestamptz not null default now()
);
create index on order_status_history (order_id, created_at);

-- A machine can never be double-booked: overlapping active windows are rejected by the database.
-- kind 'walkin' = a self-service customer the staff registered (no order).
create table machine_bookings (
  id         bigint generated always as identity primary key,
  machine_id smallint not null references machines(id),
  order_id   bigint unique references orders(id) on delete cascade,
  kind       text not null default 'order' check (kind in ('order', 'walkin')),
  during     tstzrange not null,
  status     booking_status not null default 'active',
  created_at timestamptz not null default now(),
  check (not isempty(during)),
  check ((kind = 'order') = (order_id is not null)),
  constraint no_double_booking exclude using gist (machine_id with =, during with &&) where (status = 'active')
);
create index on machine_bookings (machine_id, status);

create table order_photos (
  id           bigint generated always as identity primary key,
  order_id     bigint not null references orders(id) on delete cascade,
  stage        text not null check (stage in ('pickup', 'delivery')),
  storage_path text not null,
  taken_by     uuid references profiles(id),
  created_at   timestamptz not null default now()
);
create index on order_photos (order_id);

create table payments (
  id           bigint generated always as identity primary key,
  order_id     bigint not null references orders(id),
  provider_ref text unique,
  method       text not null default 'promptpay',
  amount_satang integer not null check (amount_satang >= 0),
  status       payment_status not null default 'pending',
  created_at   timestamptz not null default now(),
  paid_at      timestamptz
);
create index on payments (order_id);

-- Messages waiting to be pushed to LINE. A worker (Edge Function) sends them and sets sent_at.
create table notification_outbox (
  id                 bigint generated always as identity primary key,
  order_id           bigint references orders(id) on delete cascade,
  recipient_line_id  text not null,
  kind               text not null,                 -- 'status' | 'new_job'
  payload            jsonb not null,
  created_at         timestamptz not null default now(),
  sent_at            timestamptz,
  attempts           integer not null default 0,
  last_error         text
);
create index on notification_outbox (id) where sent_at is null;

-- ---------- Row level security ---------------------------------------
alter table profiles              enable row level security;
alter table shop_settings         enable row level security;
alter table addresses             enable row level security;
alter table machines              enable row level security;
alter table service_prices        enable row level security;
alter table orders                enable row level security;
alter table order_status_history  enable row level security;
alter table machine_bookings      enable row level security;
alter table order_photos          enable row level security;
alter table payments              enable row level security;
alter table notification_outbox   enable row level security;

create or replace function app_role() returns user_role
language sql stable security definer set search_path = public as
$$ select role from profiles where id = auth.uid() $$;

create or replace function is_staffish() returns boolean
language sql stable security definer set search_path = public as
$$ select coalesce(app_role() in ('staff', 'owner'), false) $$;

-- profiles: see yourself (staff/owner see everyone); edit only your display name / phone.
create policy profiles_read on profiles for select using (id = auth.uid() or is_staffish());
create policy profiles_edit on profiles for update using (id = auth.uid()) with check (id = auth.uid());

-- public reference data: any signed-in user may read; changes go through owner functions.
create policy shop_read    on shop_settings  for select using (auth.uid() is not null);
create policy machines_read on machines      for select using (auth.uid() is not null);
create policy prices_read  on service_prices for select using (auth.uid() is not null);

-- addresses: owner of the address; staff/owner read; a rider reads addresses of open or own jobs.
create policy addr_own   on addresses for all using (customer_id = auth.uid()) with check (customer_id = auth.uid());
create policy addr_staff on addresses for select using (is_staffish());
create policy addr_rider on addresses for select using (
  app_role() = 'rider' and exists (select 1 from orders o where o.address_id = addresses.id
    and (o.rider_id = auth.uid() or (o.status = 'booked' and o.rider_id is null))));

-- orders: customer sees own; staff/owner all; rider sees open jobs and own jobs. No direct writes.
create policy orders_read on orders for select using (
  customer_id = auth.uid() or is_staffish()
  or (app_role() = 'rider' and (rider_id = auth.uid() or (status = 'booked' and rider_id is null))));
create policy history_read on order_status_history for select
  using (exists (select 1 from orders o where o.id = order_id));
create policy photos_read on order_photos for select
  using (exists (select 1 from orders o where o.id = order_id));
create policy photos_add on order_photos for insert
  with check (taken_by = auth.uid() and exists (select 1 from orders o where o.id = order_id and o.rider_id = auth.uid()));
create policy payments_read on payments for select
  using (is_staffish() or exists (select 1 from orders o where o.id = order_id and o.customer_id = auth.uid()));
create policy bookings_staff on machine_bookings for select using (is_staffish());
-- notification_outbox: no policy at all, so only the service role can touch it.
revoke all on notification_outbox from anon, authenticated;
