-- Outbox support for the LINE sender. Run after 01-03.
alter table notification_outbox add column if not exists retry_key  uuid not null default gen_random_uuid();  -- sent as X-Line-Retry-Key
alter table notification_outbox add column if not exists claimed_at timestamptz;
create unique index if not exists notification_outbox_retry_key_uq on notification_outbox (retry_key);

-- Hands a batch of unsent rows to ONE worker at a time (rows locked by another worker are skipped).
-- A claimed row is leased for 2 minutes; after 5 attempts it is left alone for a human to look at (attempts >= 5).
create or replace function claim_outbox(p_limit integer default 50) returns setof notification_outbox
language sql security definer set search_path = public as $$
  update notification_outbox o set attempts = o.attempts + 1, claimed_at = now()
  where o.id in (
    select id from notification_outbox
    where sent_at is null and attempts < 5 and (claimed_at is null or claimed_at < now() - interval '2 minutes')
    order by id limit least(greatest(p_limit, 1), 100) for update skip locked)
  returning o.*
$$;
revoke all on function claim_outbox(integer) from public, anon, authenticated;
grant execute on function claim_outbox(integer) to service_role;

-- For the owner/dev: messages that never went out.
create or replace view outbox_problems as
  select id, order_id, kind, attempts, last_error, created_at from notification_outbox where sent_at is null and attempts >= 5;
revoke all on outbox_problems from anon, authenticated;
