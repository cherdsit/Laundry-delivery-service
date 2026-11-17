-- =====================================================================
-- Laundry delivery platform (multi-vendor marketplace)
-- PostgreSQL / Supabase. Money is stored in satang (integer, 100 = 1 THB).
-- Run top to bottom in the Supabase SQL editor.
-- =====================================================================

-- ---------- Enums ----------------------------------------------------
create type user_role      as enum ('customer', 'vendor_staff', 'driver', 'admin');
create type vendor_status  as enum ('pending', 'active', 'suspended');
create type pricing_type   as enum ('per_kg', 'per_item');
create type order_status   as enum (
  'pending_vendor',      -- waiting for the shop to accept
  'vendor_accepted',
  'driver_assigned',
  'picking_up',
  'picked_up',
  'at_laundry',
  'price_confirmation',  -- actual weight/items measured, customer confirms
  'washing',
  'ready',
  'out_for_delivery',
  'delivered',
  'completed',
  'cancelled',
  'rejected'
);
create type delivery_type   as enum ('pickup', 'return');
create type delivery_status as enum ('pending', 'assigned', 'in_progress', 'completed', 'failed');
create type payment_method  as enum ('promptpay', 'card', 'cash');
create type payment_status  as enum ('pending', 'paid', 'failed', 'refunded');
create type payout_status   as enum ('pending', 'processing', 'paid');
create type claim_status    as enum ('open', 'investigating', 'approved', 'rejected', 'paid');
create type photo_stage     as enum ('pickup', 'at_laundry', 'delivered');

-- ---------- Helpers --------------------------------------------------
create or replace function set_updated_at() returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

-- ---------- Users ----------------------------------------------------
-- id matches Supabase auth.users so login works out of the box.
create table users (
  id          uuid primary key references auth.users(id) on delete cascade,
  role        user_role not null default 'customer',
  name        text,
  phone       text unique,
  email       text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table addresses (
  id           bigint generated always as identity primary key,
  customer_id  uuid not null references users(id) on delete cascade,
  label        text,                       -- home, office ...
  address_text text not null,
  lat          double precision not null,
  lng          double precision not null,
  note         text,
  created_at   timestamptz not null default now()
);
create index on addresses (customer_id);

-- ---------- Vendors --------------------------------------------------
create table vendors (
  id                 bigint generated always as identity primary key,
  name               text not null,
  address_text       text not null,
  lat                double precision not null,
  lng                double precision not null,
  status             vendor_status not null default 'pending',
  commission_rate    numeric(5,2) not null default 15.00
                     check (commission_rate between 0 and 100),   -- percent
  rating_avg         numeric(3,2) not null default 0,
  rating_count       integer not null default 0,
  is_accepting_orders boolean not null default true,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create index on vendors (status, is_accepting_orders);
create index on vendors (lat, lng);   -- switch to PostGIS geography for large scale

create table vendor_staff (
  vendor_id bigint not null references vendors(id) on delete cascade,
  user_id   uuid   not null references users(id)   on delete cascade,
  primary key (vendor_id, user_id)
);

create table vendor_hours (
  vendor_id  bigint   not null references vendors(id) on delete cascade,
  weekday    smallint not null check (weekday between 0 and 6),  -- 0 = Sunday
  open_time  time not null,
  close_time time not null,
  primary key (vendor_id, weekday)
);

create table services (
  id           bigint generated always as identity primary key,
  name         text not null unique,       -- wash+dry+fold, dry clean, iron only ...
  pricing_type pricing_type not null,
  is_active    boolean not null default true
);

create table vendor_services (
  vendor_id          bigint not null references vendors(id)  on delete cascade,
  service_id         bigint not null references services(id) on delete cascade,
  price              integer not null check (price >= 0),   -- satang per kg or per item
  min_charge         integer not null default 0,
  express_surcharge  integer not null default 0,
  turnaround_hours   integer not null default 48,
  is_active          boolean not null default true,
  primary key (vendor_id, service_id)
);

-- ---------- Drivers --------------------------------------------------
create table drivers (
  user_id      uuid primary key references users(id) on delete cascade,
  vendor_id    bigint references vendors(id) on delete set null,  -- null = platform driver
  vehicle_type text,
  is_online    boolean not null default false,
  current_lat  double precision,
  current_lng  double precision,
  updated_at   timestamptz not null default now()
);
create index on drivers (is_online, vendor_id);

-- ---------- Orders ---------------------------------------------------
create table orders (
  id                 bigint generated always as identity primary key,
  customer_id        uuid   not null references users(id),
  vendor_id          bigint not null references vendors(id),
  pickup_address_id  bigint not null references addresses(id),
  dropoff_address_id bigint not null references addresses(id),
  status             order_status not null default 'pending_vendor',
  is_express         boolean not null default false,
  pickup_slot_start  timestamptz not null,
  pickup_slot_end    timestamptz not null,
  estimated_price    integer not null default 0,   -- satang, at order time
  final_price        integer,                      -- satang, after weighing
  delivery_fee       integer not null default 0,
  discount           integer not null default 0,
  customer_note      text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  check (pickup_slot_end > pickup_slot_start)
);
create index on orders (vendor_id, status);
create index on orders (customer_id, created_at desc);
create index on orders (status, created_at);

create table order_items (
  id            bigint generated always as identity primary key,
  order_id      bigint not null references orders(id) on delete cascade,
  service_id    bigint not null references services(id),
  est_qty       numeric(8,2) not null,      -- estimated kg or item count
  actual_qty    numeric(8,2),               -- filled after weighing
  unit_price    integer not null,           -- snapshot of price at order time
  subtotal      integer not null default 0
);
create index on order_items (order_id);

-- Timeline shown to the customer; also an audit trail.
create table order_status_history (
  id          bigint generated always as identity primary key,
  order_id    bigint not null references orders(id) on delete cascade,
  status      order_status not null,
  changed_by  uuid references users(id),
  note        text,
  created_at  timestamptz not null default now()
);
create index on order_status_history (order_id, created_at);

create table deliveries (
  id            bigint generated always as identity primary key,
  order_id      bigint not null references orders(id) on delete cascade,
  type          delivery_type not null,
  driver_id     uuid references drivers(user_id),
  status        delivery_status not null default 'pending',
  scheduled_at  timestamptz,
  completed_at  timestamptz,
  unique (order_id, type)
);
create index on deliveries (driver_id, status);

create table order_photos (
  id        bigint generated always as identity primary key,
  order_id  bigint not null references orders(id) on delete cascade,
  stage     photo_stage not null,
  url       text not null,
  taken_by  uuid references users(id),
  created_at timestamptz not null default now()
);
create index on order_photos (order_id);

-- Auto-log every status change.
create or replace function log_order_status() returns trigger as $$
begin
  if tg_op = 'INSERT' or new.status is distinct from old.status then
    insert into order_status_history (order_id, status, changed_by)
    values (new.id, new.status, auth.uid());
  end if;
  return new;
end;
$$ language plpgsql security definer;

create trigger trg_orders_status_log
  after insert or update of status on orders
  for each row execute function log_order_status();

-- ---------- Payments and payouts -------------------------------------
create table payments (
  id            bigint generated always as identity primary key,
  order_id      bigint not null references orders(id),
  method        payment_method not null,
  amount        integer not null check (amount >= 0),
  provider_ref  text,                       -- Omise / Stripe charge id
  status        payment_status not null default 'pending',
  created_at    timestamptz not null default now(),
  paid_at       timestamptz
);
create index on payments (order_id);

create table payouts (
  id            bigint generated always as identity primary key,
  vendor_id     bigint not null references vendors(id),
  period_start  date not null,
  period_end    date not null,
  gross         integer not null,
  commission    integer not null,
  net           integer not null,
  status        payout_status not null default 'pending',
  paid_at       timestamptz,
  created_at    timestamptz not null default now()
);
create index on payouts (vendor_id, period_end);

create table payout_items (
  payout_id  bigint not null references payouts(id) on delete cascade,
  order_id   bigint not null references orders(id),
  amount     integer not null,
  primary key (payout_id, order_id)
);

-- ---------- Trust ----------------------------------------------------
create table reviews (
  id           bigint generated always as identity primary key,
  order_id     bigint not null unique references orders(id),
  customer_id  uuid   not null references users(id),
  vendor_id    bigint not null references vendors(id),
  rating       smallint not null check (rating between 1 and 5),
  comment      text,
  created_at   timestamptz not null default now()
);
create index on reviews (vendor_id);

create table claims (
  id                  bigint generated always as identity primary key,
  order_id            bigint not null references orders(id),
  customer_id         uuid   not null references users(id),
  reason              text not null,
  photo_urls          text[] not null default '{}',
  status              claim_status not null default 'open',
  compensation_amount integer,
  created_at          timestamptz not null default now()
);
create index on claims (order_id);

-- Keep vendor rating up to date.
create or replace function refresh_vendor_rating() returns trigger as $$
begin
  update vendors v set
    rating_avg   = coalesce((select round(avg(rating)::numeric, 2) from reviews where vendor_id = new.vendor_id), 0),
    rating_count = (select count(*) from reviews where vendor_id = new.vendor_id)
  where v.id = new.vendor_id;
  return new;
end;
$$ language plpgsql security definer;

create trigger trg_reviews_rating
  after insert or update on reviews
  for each row execute function refresh_vendor_rating();

-- ---------- updated_at triggers --------------------------------------
create trigger trg_users_updated    before update on users    for each row execute function set_updated_at();
create trigger trg_vendors_updated  before update on vendors  for each row execute function set_updated_at();
create trigger trg_orders_updated   before update on orders   for each row execute function set_updated_at();
create trigger trg_drivers_updated  before update on drivers  for each row execute function set_updated_at();

-- =====================================================================
-- Row Level Security (starter policies; review before production)
-- =====================================================================
create or replace function is_admin() returns boolean as $$
  select exists (select 1 from users where id = auth.uid() and role = 'admin');
$$ language sql stable security definer;

create or replace function my_vendor_ids() returns setof bigint as $$
  select vendor_id from vendor_staff where user_id = auth.uid();
$$ language sql stable security definer;

-- Used by the orders policy. Must be security definer: a policy on orders that queried
-- deliveries directly would loop forever, because the deliveries policy queries orders.
create or replace function is_driver_of_order(p_order_id bigint) returns boolean as $$
  select exists (select 1 from deliveries where order_id = p_order_id and driver_id = auth.uid());
$$ language sql stable security definer set search_path = public;

alter table users                 enable row level security;
alter table addresses             enable row level security;
alter table vendors               enable row level security;
alter table vendor_staff          enable row level security;
alter table vendor_hours          enable row level security;
alter table services              enable row level security;
alter table vendor_services       enable row level security;
alter table drivers               enable row level security;
alter table orders                enable row level security;
alter table order_items           enable row level security;
alter table order_status_history  enable row level security;
alter table deliveries            enable row level security;
alter table order_photos          enable row level security;
alter table payments              enable row level security;
alter table payouts               enable row level security;
alter table payout_items          enable row level security;
alter table reviews               enable row level security;
alter table claims                enable row level security;

-- Users: see and edit self; admin sees all.
create policy users_self  on users for select using (id = auth.uid() or is_admin());
create policy users_edit  on users for update using (id = auth.uid() or is_admin());

-- Addresses: owner only.
create policy addr_owner on addresses for all
  using (customer_id = auth.uid() or is_admin())
  with check (customer_id = auth.uid());

-- Public catalog: anyone signed in can browse active vendors and prices.
create policy vendors_browse on vendors for select
  using (status = 'active' or id in (select my_vendor_ids()) or is_admin());
create policy vendors_manage on vendors for update
  using (id in (select my_vendor_ids()) or is_admin());
create policy hours_browse   on vendor_hours for select using (true);
create policy hours_manage   on vendor_hours for all
  using (vendor_id in (select my_vendor_ids()) or is_admin());
create policy services_read  on services for select using (true);
create policy vservices_read on vendor_services for select using (true);
create policy vservices_manage on vendor_services for all
  using (vendor_id in (select my_vendor_ids()) or is_admin());
create policy staff_read on vendor_staff for select
  using (user_id = auth.uid() or is_admin());

-- Drivers: see and update own row.
create policy drivers_self on drivers for all
  using (user_id = auth.uid() or is_admin())
  with check (user_id = auth.uid() or is_admin());

-- Orders: customer, the vendor, an assigned driver, or admin.
create policy orders_read on orders for select using (
  customer_id = auth.uid()
  or vendor_id in (select my_vendor_ids())
  or is_driver_of_order(orders.id)
  or is_admin()
);
create policy orders_create on orders for insert with check (customer_id = auth.uid());
create policy orders_update on orders for update using (
  vendor_id in (select my_vendor_ids())
  or is_driver_of_order(orders.id)
  or customer_id = auth.uid()
  or is_admin()
);

-- Child tables follow the parent order's visibility.
create policy items_read on order_items for select
  using (exists (select 1 from orders o where o.id = order_id));
create policy items_write on order_items for all
  using (exists (select 1 from orders o where o.id = order_id
         and (o.customer_id = auth.uid() or o.vendor_id in (select my_vendor_ids()) or is_admin())));
create policy history_read on order_status_history for select
  using (exists (select 1 from orders o where o.id = order_id));
create policy deliveries_read on deliveries for select
  using (driver_id = auth.uid() or exists (select 1 from orders o where o.id = order_id));
create policy deliveries_update on deliveries for update
  using (driver_id = auth.uid() or is_admin());
create policy photos_read on order_photos for select
  using (exists (select 1 from orders o where o.id = order_id));
create policy photos_insert on order_photos for insert
  with check (taken_by = auth.uid());

-- Payments: customer sees own; writes happen server-side (service role / webhook).
create policy payments_read on payments for select
  using (exists (select 1 from orders o where o.id = order_id and (o.customer_id = auth.uid() or is_admin())));

-- Payouts: vendor sees own, admin manages.
create policy payouts_read on payouts for select
  using (vendor_id in (select my_vendor_ids()) or is_admin());
create policy payout_items_read on payout_items for select
  using (exists (select 1 from payouts p where p.id = payout_id
         and (p.vendor_id in (select my_vendor_ids()) or is_admin())));

-- Reviews: public read; customer writes for own order.
create policy reviews_read   on reviews for select using (true);
create policy reviews_insert on reviews for insert with check (customer_id = auth.uid());

-- Claims: customer + admin.
create policy claims_read   on claims for select using (customer_id = auth.uid() or is_admin());
create policy claims_insert on claims for insert with check (customer_id = auth.uid());

-- ---------- Seed: starter services ------------------------------------
insert into services (name, pricing_type) values
  ('Wash, dry and fold', 'per_kg'),
  ('Dry clean',          'per_item'),
  ('Iron only',          'per_item'),
  ('Comforter / duvet',  'per_item'),
  ('Shoes',              'per_item');
