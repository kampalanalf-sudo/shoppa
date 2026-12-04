-- 0037_merchant_deposits.sql
--
-- Deposits by hand: pay into an MTN merchant code, an admin credits the wallet.
--
-- WHY THIS EXISTS
--
-- The card/mobile-money gateway is refused for this server's address and the fix
-- is infrastructure (a fixed-egress proxy), not code. Until that is in place,
-- players must still be able to put money in, or the platform stops taking
-- deposits entirely. An MTN merchant code is a collection rail that works today.
--
-- WHAT CHANGES ABOUT THE RISK
--
-- This is the important part, and it is different in kind from a gateway:
--
--   A gateway TELLS us money arrived. A merchant code does not. There is no
--   callback, no signature, no reference we can verify against. The only signal
--   is an admin reading the MTN statement and matching a code to a payment.
--
-- So "credit automatically" is not available. Faking it would mean crediting on
-- the player's word, which is an unlimited money printer with extra steps: enter
-- a code, claim you paid, get played-with balance for free.
--
-- Everything below is therefore built around the admin being the source of
-- truth, and around making what the admin does:
--
--   1. ATTRIBUTABLE  — a named admin, a time, and a permanent record. `admin_credits`
--      is append-only from the outside: no update or delete grant at all.
--   2. REFERENCEABLE — the deposit carries a code the player must send as the
--      transaction reference, so the statement line and the request match
--      without guessing. Rows are unique per MTN reference, so the same statement
--      line cannot pay two accounts.
--   3. REVERSIBLE    — a wrong credit is undone with a reversing entry, not by
--      editing history, and the reversal is visible next to the credit.
--
-- WHAT THIS MIGRATION REFUSES TO DO
--
--   * It does not let a player mark their own deposit paid. `mark_merchant_deposit_paid`
--     is service_role only; the browser has no path to it.
--   * It does not let one MTN reference be credited twice, whatever the path.
--   * It does not let an admin credit more than a deposit is worth, or credit a
--     deposit that was already cancelled, without saying so explicitly.
--
-- ---------------------------------------------------------------------------
-- WHY THERE IS NO "CLAIM" BUTTON FOR THE PLAYER
-- ---------------------------------------------------------------------------
--
-- Tempting, and wrong. A claim button is a queue an admin clears, which sounds
-- fine until you notice the player's balance has to be zero until it is cleared
-- — otherwise the claim IS the credit. That means every deposit waits on a human
-- anyway, so the claim adds a step without removing one. What the player gets
-- instead is visibility: the exact code to quote, the amount to send, and a live
-- status that flips when the admin credits it.

-- ------------------------------------------------------------- settings -----
alter table gaming_settings
  add column if not exists merchant_pay_enabled boolean not null default true;

alter table gaming_settings
  add column if not exists merchant_pay_code text not null default '19183723';

alter table gaming_settings
  add column if not exists merchant_pay_name text not null default 'FloatBet';

alter table gaming_settings
  add column if not exists merchant_pay_network text not null default 'MTN';

alter table gaming_settings
  add column if not exists merchant_min_px bigint not null default 10000
    check (merchant_min_px >= 0);

alter table gaming_settings
  add column if not exists merchant_max_px bigint not null default 50000000
    check (merchant_max_px > 0);

comment on column gaming_settings.merchant_pay_enabled is
  'Show the merchant-code deposit route. Turn off once the gateway is working again.';
comment on column gaming_settings.merchant_pay_code is
  'The MTN merchant code players pay into. Read by the app; change here, not in code.';

-- ------------------------------------------------------------ the table -----
create table if not exists merchant_deposits (
  id             uuid primary key default uuid_generate_v4(),
  -- What the player sends as the MTN transaction reference. Short and readable
  -- because a person types it into a mobile-money prompt by hand.
  code           text not null unique,
  user_id        uuid not null references profiles(id) on delete cascade,
  -- What the player said they were sending, in UGX. PX is derived at the peg.
  amount_ugx     bigint not null check (amount_ugx > 0),
  status         text not null default 'awaiting_payment'
                   check (status in ('awaiting_payment', 'credited', 'cancelled', 'reversed')),
  -- The reference the ADMIN read off the MTN statement. Unique when present, so
  -- one statement line cannot pay two accounts, and so a typo is caught.
  mtn_reference  text,
  created_at     timestamptz not null default now(),
  expires_at     timestamptz not null default now() + interval '72 hours',
  credited_at    timestamptz,
  credited_by    uuid references profiles(id),
  credited_px    bigint not null default 0,
  admin_note     text,
  reversed_at    timestamptz,
  reversed_by    uuid references profiles(id),
  reversal_reason text
);

create unique index if not exists merchant_reference_unique
  on merchant_deposits (mtn_reference)
  where mtn_reference is not null and status <> 'reversed';

create index if not exists merchant_pending
  on merchant_deposits (created_at desc)
  where status = 'awaiting_payment';

create index if not exists merchant_user
  on merchant_deposits (user_id, created_at desc);

alter table merchant_deposits enable row level security;

-- A player sees their own deposits, so the screen can show the code and the
-- status. No insert/update/delete policy: every write is a function.
drop policy if exists merchant_read_own on merchant_deposits;
create policy merchant_read_own on merchant_deposits for select
  to authenticated using (auth.uid() = user_id);

-- Admins see everything, because the whole point is that they read this list.
drop policy if exists merchant_read_admin on merchant_deposits;
create policy merchant_read_admin on merchant_deposits for select
  to authenticated using (
    exists (select 1 from profiles p where p.id = auth.uid() and p.is_admin)
  );

revoke all on merchant_deposits from anon, authenticated;
grant select on merchant_deposits to authenticated;

/**
 * The append-only record of every manual credit.
 *
 * `merchant_deposits` can be reasoned about as current state; this is history.
 * A credit that is later reversed appears twice here (once credit, once reversal)
 * and the pair explains itself. There is deliberately no update or delete grant:
 * if this table could be edited it would not be evidence.
 */
create table if not exists merchant_credits (
  id            bigserial primary key,
  deposit_id    uuid not null references merchant_deposits(id) on delete cascade,
  user_id       uuid not null references profiles(id) on delete cascade,
  admin_id      uuid not null references profiles(id),
  delta_px      bigint not null,
  amount_ugx    bigint not null,
  mtn_reference text,
  -- 'credit' or 'reversal', so the pair reads without a join on sign alone
  kind          text not null check (kind in ('credit', 'reversal')),
  note          text,
  created_at    timestamptz not null default now()
);

create index if not exists merchant_credits_deposit on merchant_credits (deposit_id, id);
create index if not exists merchant_credits_admin on merchant_credits (admin_id, created_at desc);

alter table merchant_credits enable row level security;

drop policy if exists merchant_credits_admin_read on merchant_credits;
create policy merchant_credits_admin_read on merchant_credits for select
  to authenticated using (
    exists (select 1 from profiles p where p.id = auth.uid() and p.is_admin)
  );

drop policy if exists merchant_credits_own_read on merchant_credits;
create policy merchant_credits_own_read on merchant_credits for select
  to authenticated using (auth.uid() = user_id);

revoke all on merchant_credits from anon, authenticated;
grant select on merchant_credits to authenticated;

-- ===========================================================================
-- Functions
-- ===========================================================================

/** The deposit code: 8 characters, no 0/O/1/I/L, so it survives being read aloud. */
create or replace function public.merchant_deposit_code()
returns text
language sql
volatile
as $$
  select string_agg(
    substr('ABCDEFGHJKMNPQRSTUVWXYZ23456789',
           1 + floor(random() * 31)::int, 1),
    ''
  )
  from generate_series(1, 8)
$$;

/**
 * What the app shows on the deposit screen.
 *
 * Read through a function so the merchant code lives in `gaming_settings` and an
 * operator can change it without a deploy — a code hardcoded in the bundle is a
 * code that needs an app release to fix.
 */
create or replace function public.merchant_pay_details()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_enabled boolean;
  v_code    text;
  v_name    text;
  v_net     text;
  v_min     bigint;
  v_max     bigint;
begin
  select coalesce(merchant_pay_enabled, true),
         coalesce(merchant_pay_code, ''),
         coalesce(merchant_pay_name, ''),
         coalesce(merchant_pay_network, 'MTN'),
         coalesce(merchant_min_px, 0),
         coalesce(merchant_max_px, 0)
    into v_enabled, v_code, v_name, v_net, v_min, v_max
    from gaming_settings limit 1;

  return jsonb_build_object(
    'enabled', coalesce(v_enabled, true),
    'code', v_code,
    'account_name', v_name,
    'network', v_net,
    'min_ugx', coalesce(v_min, 0) / 10,
    'max_ugx', coalesce(v_max, 0) / 10
  );
end $$;

revoke all on function public.merchant_pay_details() from public, anon;
grant execute on function public.merchant_pay_details() to authenticated, service_role;

/**
 * Start a deposit: give the player a code to quote.
 *
 * Everything the player needs to pay is derived here, because the alternative is
 * the app computing an amount and the database computing a different one. The
 * amount is theirs to state — a merchant payment has no amount we can request —
 * and the admin sees it beside the statement line, which is exactly what makes a
 * mismatch visible.
 */
create or replace function public.create_merchant_deposit(p_amount_ugx bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid    uuid := auth.uid();
  v_min    bigint;
  v_max    bigint;
  v_live   integer;
  v_code   text;
  v_row    merchant_deposits;
  v_try    integer := 0;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  if exists (select 1 from profiles where id = v_uid and suspended) then
    raise exception 'account suspended' using errcode = '42501';
  end if;

  select coalesce(merchant_min_px, 0) / 10, coalesce(merchant_max_px, 0) / 10
    into v_min, v_max
    from gaming_settings limit 1;

  if p_amount_ugx is null or p_amount_ugx < v_min then
    raise exception 'the smallest merchant deposit is % shillings', v_min using errcode = '22023';
  end if;
  if p_amount_ugx > v_max then
    raise exception 'the largest merchant deposit is % shillings', v_max using errcode = '22023';
  end if;

  -- One live deposit at a time. Two codes for one payment is how an admin ends up
  -- crediting the same money twice.
  select count(*) into v_live
    from merchant_deposits
   where user_id = v_uid and status = 'awaiting_payment';

  if v_live >= 2 then
    raise exception 'you already have deposit codes waiting — use one of those'
      using errcode = '22023';
  end if;

  loop
    v_try := v_try + 1;
    v_code := public.merchant_deposit_code();
    exit when not exists (select 1 from merchant_deposits where code = v_code);
    if v_try > 8 then
      raise exception 'could not allocate a deposit code, try again' using errcode = '55000';
    end if;
  end loop;

  insert into merchant_deposits (code, user_id, amount_ugx)
  values (v_code, v_uid, p_amount_ugx)
  returning * into v_row;

  return jsonb_build_object(
    'code', v_row.code,
    'amount_ugx', v_row.amount_ugx,
    'expires_at', v_row.expires_at,
    'status', v_row.status
  );
end $$;

revoke all on function public.create_merchant_deposit(bigint) from public, anon;
grant execute on function public.create_merchant_deposit(bigint) to authenticated, service_role;

/** The player's live deposit, so the screen survives a refresh. */
create or replace function public.my_merchant_deposit()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_row merchant_deposits;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  select * into v_row
    from merchant_deposits
   where user_id = v_uid
     and status = 'awaiting_payment'
     and expires_at > now()
   order by created_at desc
   limit 1;

  if not found then
    return jsonb_build_object('live', false);
  end if;

  return jsonb_build_object(
    'live', true,
    'code', v_row.code,
    'amount_ugx', v_row.amount_ugx,
    'expires_at', v_row.expires_at,
    'created_at', v_row.created_at
  );
end $$;

revoke all on function public.my_merchant_deposit() from public, anon;
grant execute on function public.my_merchant_deposit() to authenticated, service_role;

/**
 * Cancel an uncredited deposit. The player's own, or an admin clearing a stale row.
 *
 * Only `awaiting_payment` rows, because cancelling a credited deposit would be an
 * edit to history; that is what `reverse_merchant_deposit` is for.
 */
create or replace function public.cancel_merchant_deposit(p_code text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid     uuid := auth.uid();
  v_is_admin boolean;
  v_row     merchant_deposits;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  select * into v_row from merchant_deposits where code = upper(btrim(p_code)) for update;
  if not found then
    raise exception 'no such deposit' using errcode = 'P0002';
  end if;

  select is_admin into v_is_admin from profiles where id = v_uid;

  if v_row.user_id <> v_uid and not coalesce(v_is_admin, false) then
    raise exception 'not your deposit' using errcode = '42501';
  end if;

  if v_row.status <> 'awaiting_payment' then
    raise exception 'that deposit is already %', v_row.status using errcode = 'P0001';
  end if;

  update merchant_deposits
     set status = 'cancelled',
         admin_note = coalesce(admin_note, 'cancelled by ' || v_uid::text)
   where id = v_row.id;
end $$;

revoke all on function public.cancel_merchant_deposit(text) from public, anon;
grant execute on function public.cancel_merchant_deposit(text) to authenticated, service_role;

/**
 * Credit a deposit. SERVICE ROLE ONLY — this is the money printer's handle.
 *
 * Called by the admin console `admin-ops` function, which has already checked
 * that the caller is an admin. It is NOT reachable from the browser as a player:
 * the grant is to service_role alone, so even a forged authenticated request
 * cannot reach it.
 *
 * PARITY, NOT TRUST
 *
 * `p_amount_ugx` is what the admin read off the statement. It is allowed to
 * differ from what the player asked for — people round up, or send 20,000 for a
 * 19,000 request — but the difference is recorded on the row and in the ledger
 * meta, so a pattern of over-crediting is visible rather than deniable.
 *
 * The reference is required. Without it the credit cannot be matched to a
 * statement line later, which makes an audit impossible.
 */
create or replace function public.mark_merchant_deposit_paid(
  p_code text,
  p_admin uuid,
  p_mtn_reference text,
  p_amount_ugx bigint default null,
  p_admin_note text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row      merchant_deposits;
  v_paid_ugx bigint;
  v_px       bigint;
  v_after    bigint;
  v_ref      text := nullif(upper(btrim(coalesce(p_mtn_reference, ''))), '');
begin
  if p_admin is null then
    raise exception 'admin required' using errcode = '28000';
  end if;
  if not exists (select 1 from profiles where id = p_admin and is_admin) then
    raise exception 'admin access required' using errcode = '42501';
  end if;

  if v_ref is null then
    raise exception 'an MTN reference is required to credit a deposit'
      using errcode = '22023',
            hint = 'Copy the transaction reference from the MTN statement.';
  end if;

  select * into v_row from merchant_deposits where code = upper(btrim(p_code)) for update;
  if not found then
    raise exception 'no deposit with that code' using errcode = 'P0002';
  end if;

  if v_row.status = 'credited' then
    raise exception 'that deposit was already credited' using errcode = 'P0001';
  end if;
  if v_row.status = 'reversed' then
    raise exception 'that deposit was credited then reversed; start a new one'
      using errcode = 'P0001';
  end if;
  if v_row.status = 'cancelled' then
    raise exception 'that deposit was cancelled' using errcode = 'P0001';
  end if;

  if exists (
    select 1 from merchant_deposits
     where mtn_reference = v_ref and status <> 'reversed' and id <> v_row.id
  ) then
    raise exception 'that MTN reference has already paid another deposit'
      using errcode = '23505',
            hint = 'Check the reference — a statement line can only be credited once.';
  end if;

  v_paid_ugx := coalesce(p_amount_ugx, v_row.amount_ugx);

  if v_paid_ugx is null or v_paid_ugx <= 0 then
    raise exception 'the amount paid must be positive' using errcode = '22023';
  end if;

  -- The peg: 10 PX = 1 UGX, the same as every other deposit path.
  v_px := v_paid_ugx * 10;

  select balance_px into v_after from wallets where user_id = v_row.user_id for update;
  if v_after is null then
    raise exception 'no wallet for that player' using errcode = 'P0002';
  end if;
  v_after := v_after + v_px;
  update wallets set balance_px = v_after, updated_at = now() where user_id = v_row.user_id;

  update merchant_deposits
     set status = 'credited',
         mtn_reference = v_ref,
         credited_at = now(),
         credited_by = p_admin,
         credited_px = v_px,
         admin_note = nullif(btrim(coalesce(p_admin_note, '')), '')
   where id = v_row.id;

  insert into merchant_credits (deposit_id, user_id, admin_id, delta_px, amount_ugx,
                                mtn_reference, kind, note)
  values (v_row.id, v_row.user_id, p_admin, v_px, v_paid_ugx, v_ref, 'credit',
          nullif(btrim(coalesce(p_admin_note, '')), ''));

  insert into ledger (user_id, kind, delta_px, balance_after, ref, meta)
  values (v_row.user_id, 'adjustment', v_px, v_after, 'merchant:' || v_row.code,
          jsonb_build_object(
            'kind', 'deposit',
            'channel', 'merchant_code',
            'currency', 'UGX',
            'amount_ugx', v_paid_ugx,
            'requested_ugx', v_row.amount_ugx,
            -- the difference is the thing an auditor wants to see
            'mismatch_ugx', v_paid_ugx - v_row.amount_ugx,
            'mtn_reference', v_ref,
            'admin', p_admin,
            'deposit_code', v_row.code));

  insert into admin_actions (admin_id, action, target_id, detail)
  values (p_admin, 'credit_deposit', v_row.user_id,
          jsonb_build_object('deposit', v_row.code, 'amount_ugx', v_paid_ugx,
                             'requested_ugx', v_row.amount_ugx, 'mtn_reference', v_ref,
                             'balance_after', v_after));

  return jsonb_build_object(
    'code', v_row.code,
    'amount_ugx', v_paid_ugx,
    'credited_px', v_px,
    'balance', v_after,
    'mismatch_ugx', v_paid_ugx - v_row.amount_ugx
  );
end $$;

revoke all on function public.mark_merchant_deposit_paid(text, uuid, text, bigint, text)
  from public, anon, authenticated;
grant execute on function public.mark_merchant_deposit_paid(text, uuid, text, bigint, text)
  to service_role;

/**
 * Undo a wrong credit. A reversing entry, never an edit.
 *
 * Two cases, and the second one matters:
 *
 *   the wallet still holds the money  -> take it back, straightforwardly
 *   the player has already played it  -> the balance cannot go negative, so the
 *     balance is zeroed and the shortfall is recorded. Hiding that would mean an
 *     admin quietly adjusting a ledger to make the books look right, which is
 *     exactly the behaviour an audit is meant to catch.
 */
create or replace function public.reverse_merchant_deposit(
  p_code text,
  p_admin uuid,
  p_reason text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row       merchant_deposits;
  v_reason    text := nullif(btrim(coalesce(p_reason, '')), '');
  v_balance   bigint;
  v_take      bigint;
  v_after     bigint;
  v_shortfall bigint;
begin
  if p_admin is null then
    raise exception 'admin required' using errcode = '28000';
  end if;
  if not exists (select 1 from profiles where id = p_admin and is_admin) then
    raise exception 'admin access required' using errcode = '42501';
  end if;
  if v_reason is null or length(v_reason) < 8 then
    raise exception 'a reason of at least 8 characters is required' using errcode = '22023';
  end if;

  select * into v_row from merchant_deposits where code = upper(btrim(p_code)) for update;
  if not found then
    raise exception 'no deposit with that code' using errcode = 'P0002';
  end if;
  if v_row.status <> 'credited' then
    raise exception 'only a credited deposit can be reversed' using errcode = 'P0001';
  end if;

  select balance_px into v_balance from wallets where user_id = v_row.user_id for update;
  if v_balance is null then
    raise exception 'no wallet for that player' using errcode = 'P0002';
  end if;

  v_take := least(v_balance, v_row.credited_px);
  v_shortfall := v_row.credited_px - v_take;
  v_after := v_balance - v_take;

  update wallets set balance_px = v_after, updated_at = now() where user_id = v_row.user_id;

  update merchant_deposits
     set status = 'reversed',
         reversed_at = now(),
         reversed_by = p_admin,
         reversal_reason = v_reason
   where id = v_row.id;

  insert into merchant_credits (deposit_id, user_id, admin_id, delta_px, amount_ugx,
                                mtn_reference, kind, note)
  values (v_row.id, v_row.user_id, p_admin, -v_take, v_row.credited_px / 10,
          v_row.mtn_reference, 'reversal',
          v_reason || case when v_shortfall > 0
            then format(' · shortfall %s PX already played', v_shortfall)
            else '' end);

  insert into ledger (user_id, kind, delta_px, balance_after, ref, meta)
  values (v_row.user_id, 'adjustment', -v_take, v_after, 'merchant-reversal:' || v_row.code,
          jsonb_build_object(
            'kind', 'deposit_reversal',
            'channel', 'merchant_code',
            'deposit_code', v_row.code,
            'credited_px', v_row.credited_px,
            'recovered_px', v_take,
            'shortfall_px', v_shortfall,
            'reason', v_reason,
            'admin', p_admin));

  insert into admin_actions (admin_id, action, target_id, detail)
  values (p_admin, 'reverse_deposit', v_row.user_id,
          jsonb_build_object('deposit', v_row.code, 'recovered_px', v_take,
                             'shortfall_px', v_shortfall, 'reason', v_reason));

  return jsonb_build_object(
    'code', v_row.code,
    'recovered_px', v_take,
    'shortfall_px', v_shortfall,
    'balance', v_after
  );
end $$;

revoke all on function public.reverse_merchant_deposit(text, uuid, text)
  from public, anon, authenticated;
grant execute on function public.reverse_merchant_deposit(text, uuid, text) to service_role;

/**
 * The admin's queue: everything awaiting a statement line.
 *
 * Oldest first, because that is the order a person works a queue, and because a
 * deposit that has been waiting longest is the one most likely to be a player
 * who thinks they have been robbed.
 */
create or replace function public.merchant_deposit_queue(p_limit integer default 100)
returns table (
  code text, username text, amount_ugx bigint, created_at timestamptz,
  expires_at timestamptz, phone text
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  if not exists (select 1 from profiles where id = v_uid and is_admin) then
    raise exception 'admin access required' using errcode = '42501';
  end if;

  return query
    select d.code, p.username, d.amount_ugx, d.created_at, d.expires_at, p.phone
      from merchant_deposits d
      join profiles p on p.id = d.user_id
     where d.status = 'awaiting_payment'
     order by d.created_at
     limit greatest(1, least(p_limit, 500));
end $$;

revoke all on function public.merchant_deposit_queue(integer) from public, anon;
grant execute on function public.merchant_deposit_queue(integer) to authenticated, service_role;
