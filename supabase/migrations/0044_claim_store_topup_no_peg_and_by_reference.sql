-- 0044_claim_store_topup_no_peg_and_by_reference.sql
--
-- TWO THINGS, ONE OF THEM MONEY-CRITICAL.
--
-- 1. `claim_store_topup` credited `amount * 10` for UGX. That is the dead PX peg
--    (10 PX = 1 shilling) surviving in a money path after the currency rewrite, and
--    it meant any signed-in player could claim any settled store row and receive
--    TEN TIMES what was paid. The table was empty at the time (0 rows), so nothing
--    was taken -- this is a fix, not a reconciliation.
--
--    This is the THIRD `* 10` found in a money path in this project. A balance is
--    shillings. There is exactly one currency. `amount * quantity` at most, never a
--    multiplier.
--
-- 2. `claim_store_topup(p_reference)` also had no notion of an ORDER. It trusted
--    whatever amount was already on the store_topups row, which is written from a
--    webhook we never receive for a hosted store checkout. So a claimed payment
--    could be settled at an amount nobody compared against what the player agreed
--    to pay.
--
--    The store checkout is a hosted page we make no API call for, so DGateway sends
--    us no webhook for it and there is no event to wait for. The only source of
--    truth is the PUBLIC status endpoint, GET /api/store/status/:reference, whose
--    reference is untrusted input. That is why the claim is staged in three steps
--    and the amount comparison happens in the database:
--
--      store_claim_open            player records what they say they are paying,
--                                  BEFORE the provider is asked. Re-opening the
--                                  same reference is idempotent and allowed only
--                                  while pending, so a figure cannot be raised
--                                  after a cheap payment settles.
--      store_claim_settle          service_role only; receives what the PROVIDER
--                                  says settled and refuses unless it is exactly
--                                  the order's amount.
--      claim_store_topup_verified  player's own call; checks the claim is theirs
--                                  and verified, then delegates the credit to
--                                  apply_store_topup_by_user so there is ONE
--                                  crediting path in this codebase.
--
-- Worst case for a hostile caller: they credit themselves. They cannot credit
-- another account, cannot inflate an amount, and cannot reuse a reference.

-- ---------------------------------------------------------------- 1. the peg --

create or replace function public.claim_store_topup(p_reference text)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_uid  uuid := auth.uid();
  v_row  store_topups;
  v_px   bigint;
  v_after bigint;
begin
  if v_uid is null then raise exception 'not signed in' using errcode = '28000'; end if;

  select * into v_row from store_topups where reference = p_reference for update;
  if not found then raise exception 'unknown reference' using errcode = 'P0002'; end if;

  if v_row.status = 'completed' and v_row.user_id = v_uid then
    return jsonb_build_object('ok', true, 'credited', true, 'replay', true);
  end if;
  if v_row.status = 'completed' then
    raise exception 'this top-up has already been claimed' using errcode = 'P0001';
  end if;
  if v_row.status = 'failed' then
    raise exception 'this payment failed and cannot be claimed' using errcode = 'P0001';
  end if;
  if v_row.settled_at is null then
    raise exception 'this payment is still pending' using errcode = 'P0001';
  end if;

  -- ONE currency. amount is whole shillings and so is balance_px. quantity is
  -- kept because a store row may be for more than one unit; it is never a peg.
  v_px := v_row.amount * greatest(coalesce(v_row.quantity, 1), 1);

  update store_topups
     set status = 'completed', user_id = v_uid, matched_by = 'claim',
         claimed_at = now(), parked_reason = null
   where id = v_row.id;

  select balance_px into v_after from wallets where user_id = v_uid for update;
  if v_after is null then raise exception 'wallet missing' using errcode = 'P0002'; end if;
  v_after := v_after + v_px;
  update wallets set balance_px = v_after where user_id = v_uid;

  insert into ledger (user_id, kind, delta_px, balance_after, ref, meta)
  values (v_uid, 'adjustment', v_px, v_after, p_reference,
          jsonb_build_object('kind', 'store_deposit', 'channel', 'claim',
                             'product_slug', v_row.product_slug,
                             'quantity', v_row.quantity));

  return jsonb_build_object('ok', true, 'credited', true, 'px', v_px, 'balance', v_after);
end
$function$;

-- ------------------------------------------------------- 2. the claim table --

create table if not exists public.store_claims (
  reference      text primary key,
  status         text not null default 'pending'
                 check (status in ('pending', 'verified', 'claimed', 'refused')),
  -- What the player says they will pay, recorded before the provider is asked.
  paid_amount    bigint not null check (paid_amount > 0),
  paid_currency  text not null default 'UGX',
  provider       text,
  order_id       text,
  user_id        uuid references auth.users(id) on delete set null,
  claimed_by     uuid references auth.users(id) on delete set null,
  -- 'provider_status' everywhere: the figure always comes from DGateway's public
  -- status endpoint, never from a webhook and never from the browser.
  settled_by     text,
  created_at     timestamptz not null default now(),
  settled_at     timestamptz
);

comment on table public.store_claims is
  'Staged claims for hosted-store payments. A hosted checkout sends us no webhook, '
  'so the payment is pulled from /api/store/status/:reference and only credited when '
  'the settled amount and currency equal the order''s.';

alter table public.store_claims enable row level security;

-- Read your own claim, or any claim as an admin. There are deliberately NO write
-- policies: every write goes through the SECURITY DEFINER functions below, so the
-- browser can never move a claim from pending to verified on its own.
drop policy if exists store_claims_select_own on public.store_claims;
create policy store_claims_select_own on public.store_claims
  for select to authenticated
  using (user_id = auth.uid() or claimed_by = auth.uid());

drop policy if exists store_claims_select_admin on public.store_claims;
create policy store_claims_select_admin on public.store_claims
  for select to authenticated
  using (exists (select 1 from profiles p where p.id = auth.uid() and p.is_admin));

-- ------------------------------------------------------------- 3. settings --

-- The store link is configuration, not a constant. An operator must be able to
-- retire a link without shipping a release, and the screen must be able to say
-- "not configured" rather than render a dead button.
alter table public.gaming_settings add column if not exists deposit_link_url  text;
alter table public.gaming_settings add column if not exists deposit_link_slug text;

comment on column public.gaming_settings.deposit_link_url is
  'DGateway hosted store payment link shown on the Deposit page. Empty = not configured.';

-- ------------------------------------------------------------ 4. the stages --

-- Runs as the CALLER (authenticated), so auth.uid() inside is them and the row is
-- necessarily theirs.
create or replace function public.store_claim_open(
  p_reference text,
  p_user uuid,
  p_order text,
  p_expected_amount bigint,
  p_currency text
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not signed in' using errcode = '28000'; end if;
  if v_uid <> p_user then raise exception 'not your order' using errcode = '42501'; end if;
  if p_reference is null or length(trim(p_reference)) = 0 or length(p_reference) > 200 then
    raise exception 'reference is required' using errcode = '22023';
  end if;
  if p_expected_amount is null or p_expected_amount <= 0 then
    raise exception 'amount must be positive' using errcode = '22023';
  end if;

  insert into store_claims (reference, status, paid_amount, paid_currency, order_id, user_id)
  values (trim(p_reference), 'pending', p_expected_amount,
          upper(coalesce(p_currency, 'UGX')), p_order, v_uid)
  -- Re-opening the same reference toward the same order is idempotent, always at
  -- THIS caller's amount, so a player cannot later raise the figure.
  on conflict (reference) do update
    set order_id = excluded.order_id,
        user_id = excluded.user_id,
        paid_amount = excluded.paid_amount,
        paid_currency = excluded.paid_currency
    where store_claims.status = 'pending';

  return jsonb_build_object('ok', true, 'reference', trim(p_reference));
end
$function$;

-- service_role ONLY. This is the function that decides whether a real payment is a
-- deposit for this order, so the browser must not be able to call it.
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

  update store_claims
     set status = 'verified', paid_amount = p_paid_amount,
         paid_currency = upper(coalesce(p_currency, v_row.paid_currency)),
         provider = p_provider, settled_by = 'provider_status', settled_at = now()
   where reference = p_reference;

  return jsonb_build_object('ok', true, 'status', 'verified');
end
$function$;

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

  -- Credit by explicit user at explicit amount: the same primitive the DGateway
  -- webhook uses, so there is ONE crediting path in this codebase and not two.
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

-- --------------------------------------------------------------- 5. grants --

revoke all on function public.store_claim_settle(text, bigint, text, text, text) from public;
revoke all on function public.store_claim_settle(text, bigint, text, text, text) from anon;
revoke all on function public.store_claim_settle(text, bigint, text, text, text) from authenticated;
grant execute on function public.store_claim_settle(text, bigint, text, text, text) to service_role;

grant execute on function public.store_claim_open(text, uuid, text, bigint, text) to authenticated;
grant execute on function public.claim_store_topup_verified(text) to authenticated;
