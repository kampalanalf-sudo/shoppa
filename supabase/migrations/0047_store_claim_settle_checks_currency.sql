-- 0047_store_claim_settle_checks_currency.sql
--
-- 0044 compared the settled AMOUNT to the order's amount but never the CURRENCY.
-- A payment that settled in a different currency at the same numeric figure would
-- therefore have been accepted and credited 1:1 as shillings.
--
-- The store product is invoiced in UGX, so this is defence in depth rather than a
-- live hole -- but "the provider said 5000" is not the same statement as "the
-- provider said UGX 5000", and this is a money path.
--
-- On a mismatch the claim is recorded as refused, exactly like an amount mismatch:
-- a genuine payment of the wrong size is not a deposit for this order and is left
-- to support, with the reference, rather than credited.

create or replace function public.store_claim_settle(
  p_reference text,
  p_paid_amount bigint,
  p_currency text,
  p_provider text,
  p_outcome text
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_row store_claims;
  v_currency text;
begin
  select * into v_row from store_claims where reference = p_reference for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'unknown_reference');
  end if;
  if v_row.status in ('claimed', 'refused') then
    return jsonb_build_object('ok', true, 'replay', true, 'status', v_row.status);
  end if;

  if p_outcome = 'refused' then
    update store_claims set status = 'refused', settled_by = 'provider_status',
      settled_at = now() where reference = p_reference;
    return jsonb_build_object('ok', true, 'status', 'refused');
  end if;

  -- The provider's figure must be the order's figure. A UGX 1 payment cannot
  -- settle a UGX 5,000 top-up, however genuine the payment is.
  if p_paid_amount is null or p_paid_amount <> v_row.paid_amount then
    update store_claims set status = 'refused', settled_by = 'provider_status',
      settled_at = now() where reference = p_reference;
    return jsonb_build_object(
      'ok', false, 'status', 'refused', 'reason', 'amount_mismatch',
      'expected', v_row.paid_amount, 'settled', p_paid_amount
    );
  end if;

  -- ...and it must be in the order's currency. A missing currency from the
  -- provider falls back to the order's, so a sparse response cannot strand a
  -- real payment; only an explicitly different currency refuses.
  v_currency := upper(coalesce(nullif(trim(p_currency), ''), v_row.paid_currency));
  if v_currency is distinct from upper(v_row.paid_currency) then
    update store_claims set status = 'refused', settled_by = 'provider_status',
      settled_at = now() where reference = p_reference;
    return jsonb_build_object(
      'ok', false, 'status', 'refused', 'reason', 'currency_mismatch',
      'expected_currency', v_row.paid_currency, 'settled_currency', v_currency
    );
  end if;

  update store_claims
     set status = 'verified', paid_amount = p_paid_amount,
         paid_currency = v_currency,
         provider = p_provider, settled_by = 'provider_status', settled_at = now()
   where reference = p_reference;

  return jsonb_build_object('ok', true, 'status', 'verified');
end $function$;

revoke all on function public.store_claim_settle(text, bigint, text, text, text) from public;
revoke all on function public.store_claim_settle(text, bigint, text, text, text) from anon;
revoke all on function public.store_claim_settle(text, bigint, text, text, text) from authenticated;
grant execute on function public.store_claim_settle(text, bigint, text, text, text) to service_role;
