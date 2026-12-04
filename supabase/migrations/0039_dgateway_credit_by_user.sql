-- 0039_dgateway_credit_by_user.sql
--
-- WHY THIS EXISTS
--
-- The DGateway webhook credits the wallet the money was collected for. It called
-- `apply_store_topup`, on the belief — written in a comment in the handler — that
-- the function could credit "by the user id already on the order".
--
-- It cannot. `apply_store_topup` has no user parameter at all: it resolves the
-- wallet ONLY by matching `p_buyer_email` against auth.users. Called with a null
-- email it records the row as parked with reason 'no_checkout_email' and returns
-- {"credited": false}. The handler did not read that flag, so every deposit would
-- have been taken, marked completed, and credited to nobody.
--
-- The same shape as the merchant-code bug fixed earlier: a crediting path whose
-- failure mode is silence.
--
-- WHAT THIS DOES
--
--   1. The user is an EXPLICIT argument. There is no inference to get wrong and no
--      email to match — the order row already names who paid.
--   2. The settled amount is checked against the ORDER's amount before anything is
--      written. This is done inside the function, on its own arguments, so it does
--      not depend on the handler being correct. A genuinely-signed 1 UGX payment
--      cannot buy a 50,000 UGX top-up.
--   3. Idempotent twice over: the status write, and a unique ledger ref. A lost
--      status write cannot become a double credit.
--   4. Refusals are DATA (`{credited:false, reason}`), never exceptions. An
--      exception in a webhook becomes a 502, and a 502 makes DGateway retry
--      forever — which is wrong for an amount mismatch or a deleted account.
--
-- CURRENCY: one currency only. `balance_px` is a whole number of SHILLINGS, 1:1.
-- PX is gone (see src/lib/currency.ts). There is NO peg and NO factor here. Every
-- historical bug in this area came from a multiplier: `apply_gateway_result` once
-- credited `amount * 10` after the peg moved to 100 and shorted every top-up by a
-- tenth. Do not reintroduce one.
--
-- Apply this BEFORE the DGateway secrets are set. Deposits refuse while the API key
-- is absent, so there is a clean window in which to apply it.

create or replace function public.apply_store_topup_by_user(
  p_reference text,
  p_user uuid,
  p_amount bigint,
  p_expected_amount bigint,
  p_currency text,
  p_provider text,
  p_provider_ref text,
  p_buyer_phone text default null
) returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_row   store_topups;
  v_after bigint;
begin
  -- A deleted or bogus account is refused as data. Nothing has a foreign key to
  -- break, and nothing retries forever.
  if p_user is null or not exists (select 1 from auth.users where id = p_user) then
    return jsonb_build_object('ok', false, 'credited', false, 'reason', 'no_user');
  end if;
  if p_amount is null or p_amount <= 0 or p_expected_amount is null then
    return jsonb_build_object('ok', false, 'credited', false, 'reason', 'bad_amount');
  end if;

  -- The order's amount and the settled amount must agree BEFORE anything is
  -- written. Checked on this function's own arguments, so a wrong amount cannot
  -- be credited by a caller that forgot to compare them.
  if p_amount <> p_expected_amount then
    return jsonb_build_object(
      'ok', false, 'credited', false, 'reason', 'amount_mismatch',
      'expected', p_expected_amount, 'settled', p_amount
    );
  end if;

  select * into v_row from store_topups where reference = p_reference for update;
  if found and v_row.status in ('completed', 'failed') then
    return jsonb_build_object(
      'ok', true, 'credited', false, 'replay', true,
      'status', v_row.status, 'store_topup_id', v_row.id
    );
  end if;

  insert into store_topups (
    reference, status, amount, currency, quantity, product_slug, store_slug,
    buyer_phone, provider, provider_ref, matched_by, user_id, settled_at
  ) values (
    p_reference, 'pending', p_amount, upper(coalesce(p_currency, 'UGX')), 1,
    'wallet-topup', 'topup', p_buyer_phone, p_provider, p_provider_ref,
    -- The check allows only 'auto' | 'claim' | 'admin'. 'auto' is also the honest
    -- answer: no person matched this and nobody claimed it.
    'auto', p_user, null
  )
  on conflict (reference) do update
    set provider_ref = coalesce(excluded.provider_ref, store_topups.provider_ref)
    returning * into v_row;

  if v_row.user_id is distinct from p_user then
    return jsonb_build_object('ok', false, 'credited', false, 'reason', 'user_mismatch');
  end if;
  if v_row.amount is distinct from p_amount then
    return jsonb_build_object(
      'ok', false, 'credited', false, 'reason', 'amount_mismatch',
      'expected', v_row.amount, 'settled', p_amount
    );
  end if;

  if v_row.status = 'completed' then
    return jsonb_build_object(
      'ok', true, 'credited', false, 'replay', true,
      'status', 'completed', 'store_topup_id', v_row.id
    );
  end if;
  if exists (select 1 from ledger where ref = p_reference and kind = 'adjustment') then
    update store_topups set status = 'completed', settled_at = now() where id = v_row.id;
    return jsonb_build_object(
      'ok', true, 'credited', false, 'replay', true,
      'status', 'completed', 'store_topup_id', v_row.id
    );
  end if;

  select balance_px into v_after from wallets where user_id = p_user for update;
  if v_after is null then
    return jsonb_build_object('ok', false, 'credited', false, 'reason', 'wallet_missing');
  end if;

  -- ONE currency. p_amount is whole shillings and so is balance_px.
  v_after := v_after + p_amount;
  update wallets set balance_px = v_after where user_id = p_user;

  insert into ledger (user_id, kind, delta_px, balance_after, ref, meta)
  values (p_user, 'adjustment', p_amount, v_after, p_reference,
          jsonb_build_object(
            'kind', 'store_deposit', 'channel', 'dgateway',
            'product_slug', 'wallet-topup', 'quantity', 1,
            'currency', upper(coalesce(p_currency, 'UGX')), 'amount', p_amount,
            'provider', p_provider, 'provider_ref', p_provider_ref));

  update store_topups set status = 'completed', settled_at = now() where id = v_row.id;

  return jsonb_build_object(
    'ok', true, 'credited', true, 'px', p_amount,
    'balance', v_after, 'store_topup_id', v_row.id
  );
end $function$;

revoke all on function public.apply_store_topup_by_user(text, uuid, bigint, bigint, text, text, text, text) from public;
grant execute on function public.apply_store_topup_by_user(text, uuid, bigint, bigint, text, text, text, text) to service_role;

-- Verification, run once by hand against the live database and rolled back:
--   +5,000 credited exactly once; replay credited nothing; a settled 1 against an
--   ordered 5,000 was refused with no row written; an unknown user was refused
--   with reason 'no_user'. Residue afterwards: zero rows, balance unmoved.
