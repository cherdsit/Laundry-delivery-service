-- =====================================================================
-- Payment support. Run AFTER server_functions.sql.
-- Used by the Edge Functions create-payment and stripe-webhook (service role only).
-- =====================================================================

-- One row per Stripe PaymentIntent.
create unique index if not exists payments_provider_ref_uq
  on payments (provider_ref) where provider_ref is not null;

-- Called by the webhook after Stripe confirms money was received.
-- Safe to call more than once for the same payment (Stripe retries webhooks).
-- Returns 'completed', 'already_completed' or 'needs_review:<reason>'.
-- On a mismatch the money is still recorded as paid, but the order is left alone for a human to check.
create or replace function mark_order_paid(
  p_order_id bigint, p_provider_ref text, p_amount integer
) returns text
language plpgsql security definer set search_path = public as $$
declare o orders%rowtype;
begin
  select * into o from orders where id = p_order_id for update;
  if not found then return 'needs_review:order not found'; end if;

  -- Record the payment as paid (create the row if the app never wrote one).
  update payments set status = 'paid', paid_at = coalesce(paid_at, now())
   where provider_ref = p_provider_ref;
  if not found then
    insert into payments (order_id, method, amount, provider_ref, status, paid_at)
    values (o.id, 'promptpay', p_amount, p_provider_ref, 'paid', now());
  end if;

  if o.status = 'completed' then return 'already_completed'; end if;
  if o.status <> 'delivered' then return 'needs_review:order status is ' || o.status; end if;
  if o.final_price is null or p_amount <> o.final_price then
    return 'needs_review:amount ' || p_amount || ' does not match final price ' || coalesce(o.final_price::text, 'null');
  end if;

  update orders set status = 'completed' where id = o.id;
  return 'completed';
end;
$$;

revoke all on function mark_order_paid(bigint, text, integer) from public, anon, authenticated;
grant execute on function mark_order_paid(bigint, text, integer) to service_role;

-- Admin check: money received but the order is not completed (refund or fix by hand).
create or replace view payments_needing_review as
select p.id as payment_id, p.order_id, p.amount, p.provider_ref, p.paid_at,
       o.status as order_status, o.final_price
from payments p join orders o on o.id = p.order_id
where p.status = 'paid' and o.status <> 'completed';
revoke all on payments_needing_review from public, anon, authenticated;
