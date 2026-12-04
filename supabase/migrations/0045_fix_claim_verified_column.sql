-- 0045_fix_claim_verified_column.sql
--
-- 0044's `claim_store_topup_verified` wrote `store_topup_id` into store_claims. No
-- such column exists, so the function compiled -- PL/pgSQL resolves column names
-- at RUN time -- and then failed the moment a real payment reached the positive
-- path. Every refusal worked; only the success case was broken.
--
-- This is the second time in this project that a SECURITY DEFINER function compiled
-- against a column that does not exist. It is why the positive path is probed
-- against the live database and not only the refusals.
--
-- The column is not needed: the claim is keyed by `reference`, which is what
-- apply_store_topup_by_user keys store_topups on too.

create or replace function public.claim_store_topup_verified(p_reference text)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_uid    uuid := auth.uid();
  v_claim  store_claims;
  v_result jsonb;
begin
  if v_uid is null then raise exception 'not signed in' using errcode = '28000'; end if;

  select * into v_claim from store_claims where reference = p_reference for update;
  if not found then raise exception 'unknown reference' using errcode = 'P0002'; end if;
  if v_claim.user_id is distinct from v_uid then
    raise exception 'this payment is not for your account' using errcode = '42501';
  end if;
  if v_claim.status = 'claimed' then
    return jsonb_build_object('ok', true, 'credited', true, 'replay', true);
  end if;
  if v_claim.status = 'refused' then
    raise exception 'this payment did not match the order and cannot be claimed'
      using errcode = 'P0001';
  end if;
  if v_claim.status <> 'verified' then
    raise exception 'this payment has not been confirmed yet' using errcode = 'P0001';
  end if;

  v_result := apply_store_topup_by_user(
    p_reference       := p_reference,
    p_user            := v_uid,
    p_amount          := v_claim.paid_amount,
    p_expected_amount := v_claim.paid_amount,
    p_currency        := v_claim.paid_currency,
    p_provider        := coalesce(v_claim.provider, 'store'),
    p_provider_ref    := p_reference,
    p_buyer_phone     := null
  );

  if (v_result->>'credited')::boolean is not true
     and (v_result->>'replay')::boolean is not true then
    return v_result;
  end if;

  update store_claims
     set status = 'claimed', claimed_by = v_uid
   where reference = p_reference;

  return v_result;
end
$function$;

grant execute on function public.claim_store_topup_verified(text) to authenticated;
