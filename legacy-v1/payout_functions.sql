-- =====================================================================
-- Weekly vendor payouts. Run AFTER payment_functions.sql.
-- Flow: admin creates a payout run for a date range -> system groups every paid,
-- completed, not-yet-paid-out order per vendor and deducts commission -> admin
-- transfers the money by hand and records the transfer reference.
-- =====================================================================

-- Assumption (matches the unit-economics sheet): the shop earns the laundry fee
-- (final price - delivery fee + discount) minus commission. The delivery fee stays
-- with the platform, and platform-funded discounts are not deducted from the shop.
-- Change the "gross" formula in create_payout_run if your deal with shops differs.

alter table payout_items add column if not exists gross      integer;
alter table payout_items add column if not exists commission integer;
alter table payouts      add column if not exists transfer_ref text;

-- An order can be paid out only once, ever.
create unique index if not exists payout_items_order_uq on payout_items (order_id);

-- Where to send the money. Kept apart from "vendors" because every signed-in user can read vendors.
create table if not exists vendor_bank_accounts (
  vendor_id    bigint primary key references vendors(id) on delete cascade,
  bank_name    text not null,
  account_name text not null,
  account_no   text not null,
  updated_at   timestamptz not null default now()
);
alter table vendor_bank_accounts enable row level security;
drop policy if exists bank_staff_read  on vendor_bank_accounts;
drop policy if exists bank_staff_write on vendor_bank_accounts;
create policy bank_staff_read  on vendor_bank_accounts for select
  using (is_staff_of(vendor_id) or is_admin());
create policy bank_staff_write on vendor_bank_accounts for all
  using (is_staff_of(vendor_id) or is_admin())
  with check (is_staff_of(vendor_id) or is_admin());

-- 1) Create payouts for a period (admin only). Safe to run again: orders already
--    in a payout are skipped. Orders with an open claim are held back.
create or replace function create_payout_run(p_start date, p_end date)
returns table (payout_id bigint, vendor_id bigint, order_count bigint, net integer)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
begin
  if not is_admin() then raise exception 'admin only'; end if;
  if p_start is null or p_end is null or p_end < p_start then raise exception 'invalid period'; end if;

  perform pg_advisory_xact_lock(7001);   -- one payout run at a time

  create temp table _elig on commit drop as
  select o.id as order_id, o.vendor_id as vid,
         (o.final_price - o.delivery_fee + o.discount) as gross,
         round((o.final_price - o.delivery_fee + o.discount) * v.commission_rate / 100.0)::integer as comm,
         null::bigint as pid
  from orders o
  join vendors v on v.id = o.vendor_id
  where o.status = 'completed'
    and o.final_price is not null
    and exists (select 1 from payments p
                where p.order_id = o.id and p.status = 'paid'
                  and (p.paid_at at time zone 'Asia/Bangkok')::date between p_start and p_end)
    and not exists (select 1 from payout_items pi where pi.order_id = o.id)
    and not exists (select 1 from claims c
                    where c.order_id = o.id and c.status in ('open', 'investigating'));

  with ins as (
    insert into payouts (vendor_id, period_start, period_end, gross, commission, net)
    select e.vid, p_start, p_end, sum(e.gross), sum(e.comm), sum(e.gross - e.comm)
    from _elig e group by e.vid
    returning id, payouts.vendor_id
  )
  update _elig e set pid = ins.id from ins where ins.vendor_id = e.vid;

  insert into payout_items (payout_id, order_id, amount, gross, commission)
  select e.pid, e.order_id, e.gross - e.comm, e.gross, e.comm from _elig e;

  return query
    select e.pid, e.vid, count(*), sum(e.gross - e.comm)::integer
    from _elig e group by e.pid, e.vid order by e.vid;
end;
$$;

-- 2) Record that the transfer was made.
create or replace function admin_mark_payout_paid(p_payout_id bigint, p_transfer_ref text)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_admin() then raise exception 'admin only'; end if;
  update payouts set status = 'paid', paid_at = now(), transfer_ref = nullif(trim(p_transfer_ref), '')
   where id = p_payout_id and status in ('pending', 'processing');
  if not found then raise exception 'payout not found or already paid'; end if;
end;
$$;

-- 3) Undo a payout that has not been paid yet (its orders become eligible again).
create or replace function admin_cancel_payout(p_payout_id bigint)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_admin() then raise exception 'admin only'; end if;
  if not exists (select 1 from payouts where id = p_payout_id and status = 'pending') then
    raise exception 'only pending payouts can be cancelled';
  end if;
  delete from payout_items where payout_id = p_payout_id;
  delete from payouts where id = p_payout_id;
end;
$$;

-- 4) Admin-only view of payments that need a human (replaces direct view access).
create or replace function admin_payments_needing_review()
returns table (payment_id bigint, order_id bigint, amount integer, provider_ref text,
               paid_at timestamptz, order_status order_status, final_price integer)
language plpgsql security definer set search_path = public as $$
begin
  if not is_admin() then raise exception 'admin only'; end if;
  return query select v.payment_id, v.order_id, v.amount, v.provider_ref, v.paid_at, v.order_status, v.final_price
               from payments_needing_review v;
end;
$$;

revoke all on function create_payout_run(date, date)            from public, anon;
revoke all on function admin_mark_payout_paid(bigint, text)     from public, anon;
revoke all on function admin_cancel_payout(bigint)              from public, anon;
revoke all on function admin_payments_needing_review()          from public, anon;
grant execute on function create_payout_run(date, date)         to authenticated;
grant execute on function admin_mark_payout_paid(bigint, text)  to authenticated;
grant execute on function admin_cancel_payout(bigint)           to authenticated;
grant execute on function admin_payments_needing_review()       to authenticated;

-- Make yourself an admin (run once, with your auth user's UUID):
--   update users set role = 'admin' where id = '<your-auth-user-uuid>';
