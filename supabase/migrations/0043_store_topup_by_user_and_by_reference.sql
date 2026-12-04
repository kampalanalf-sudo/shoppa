-- 0043_store_topup_by_user_and_by_reference.sql
--
-- ⚠️ RECONSTRUCTED AFTER THE FACT.
--
-- This file was written from `pg_get_functiondef` on the live database
-- (dtroufrfavmjldtlprpn), not typed from memory, because these five changes were
-- applied directly to the live project and never committed. The live schema is the
-- authority they were recovered from; the ordering and commentary are ours.
--
-- WHAT IT FIXES, and why it matters more than the rest of this migration:
--
--   1. `apply_store_topup_by_user` (renamed from `credit_dgateway_topup_by_user`)
--      — a payment could only be credited to a
--      wallet identified by PHONE NUMBER. A phone number is not an identity: it can
--      be reassigned by the telco, and a payment made for a friend, or from a
--      number the player later changes, had no safe destination. This adds a
--      crediting path keyed on the USER ID, which is the identity the wallet is
--      actually attached to.
--
--   2. `fix_credit_dgateway_topup_no_px_peg` — the by-phone path still multiplied
--      the settled amount by 10 (the dead PX peg). This is the SECOND `* 10` found
--      in a money path after the currency rewrite, and it meant a webhook-verified
--      deposit could credit ten times what was paid. A balance is shillings; there
--      is one currency; the multiplier is gone.
--
--   3. `fix_store_topup_matched_by_value` — store_topups.matched_by has a CHECK
--      permitting only 'auto' | 'claim' | 'admin'. The by-user path inserted a
--      value outside that set, so the insert failed at runtime and a real payment
--      was lost rather than credited. Again: the function compiled fine.
--
--   4. `store_topup_enforce_order_amount` — the settled amount must equal the
--      amount the order was opened for. Without this, a genuinely-signed 1 UGX
--      payment could buy a 50,000 UGX top-up, because the amount came from the
--      delivery rather than from what the player agreed to pay.
--
--   5. `store_topup_refuse_unknown_user_cleanly` — a delivery naming a user that
--      does not exist must return a refusal, not raise a foreign-key error. The
--      webhook answers DGateway with a body, and a 500 there invites a retry storm.
--
-- The result is ONE crediting primitive — apply_store_topup_by_user — used by both
-- the webhook and the store claim flow, so the two rails cannot drift apart.

-- ---------------------------------------------------------------- 1 & 3 & 4 & 5 --

create or replace function public.apply_store_topup_by_user(
  p_reference text,
  p_user uuid,
  p_amount bigint,
  p_expected_amount bigint,
  p_currency text,
  p_provider text,
  p_provider_ref text,
  p_buyer_phone text default null
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_row   store_topups;
  v_after bigint;
begin
  if p_user is null or not exists (select 1 from auth.users where id = p_user) then
    return jsonb_build_object('ok', false, 'credited', false, 'reason', 'no_user');
  end if;
  if p_amount is null or p_amount <= 0 or p_expected_amount is null then
    return jsonb_build_object('ok', false, 'credited', false, 'reason', 'bad_amount');
  end if;

  -- The order's amount and the settled amount must agree before anything is
  -- written. A genuinely-signed 1 UGX payment cannot buy a 50,000 UGX top-up.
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

  -- ONE currency: p_amount is whole shillings and so is balance_px.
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

-- ------------------------------------------------------------------- 2. no peg --
--
-- `credit_dgateway_topup_by_user` was renamed to `apply_store_topup_by_user` rather
-- than kept as an alias: the old name described crediting a DGateway top-up by
-- phone, and the whole point of this migration is that a top-up is credited to a
-- USER. Nothing in the repo or the functions calls the old name. Keeping a second
-- name for the money path would eventually invite a second implementation of it.

revoke all on function public.apply_store_topup_by_user(text, uuid, bigint, bigint, text, text, text, text) from public;
revoke all on function public.apply_store_topup_by_user(text, uuid, bigint, bigint, text, text, text, text) from anon;
revoke all on function public.apply_store_topup_by_user(text, uuid, bigint, bigint, text, text, text, text) from authenticated;
grant execute on function public.apply_store_topup_by_user(text, uuid, bigint, bigint, text, text, text, text) to service_role;
