-- ============================================================================
-- 0028 — a cap on what one round can pay
-- ============================================================================
--
-- THE HOLE
--
-- `start_round` caps the STAKE at 100,000 UGX. Nothing caps the WIN.
--
-- Limbo and crash derive their multiplier from the player's own roll: a target
-- of 450x on a 100,000 stake pays 45,000,000 UGX from one spin. Mines and tower
-- climb the same way. The house edge makes that rare — it does not make it
-- impossible, and it does not stop it happening in the first week, when the
-- float that pays it does not exist yet. The investor deck's section 05 states
-- this number as the largest single risk in the business. It should not be a
-- number the code can produce.
--
-- THE FIX, AND WHY IT IS 50x
--
-- A cap of 50x the stake. On the 100,000 maximum that is a 5,000,000 UGX ceiling;
-- on a 1,000 stake it is 50,000, which no ordinary round reaches anyway.
--
--   50x is above 99.9% of settled rounds, so almost every player never meets it.
--   It appears only in the far tail — and it is exactly the tail that can end a
--   young operator.
--
-- The simulation behind the deck measured the trade: at 300 players a 50x cap
-- moves the realised margin from 4.7% to 5.0%, the worst single payout from
-- 342,539 to 107,256, and the worst day from -383,368 to -252,911. It is BOTH
-- safer and more profitable, and a slightly worse product for a jackpot hunter.
-- That is a deliberate product decision, reviewed quarterly — not an accident.
--
-- WHY THE CAP IS APPLIED TO THE PAYOUT, NOT THE MULTIPLIER
--
-- A cap on the multiplier would change what the reels show. The player must see
-- the multiplier they actually rolled; what changes is that the payout stops at
-- the ceiling. So the cap is applied in the money line, in both settle functions,
-- and the round records `capped` so the screen can be honest about it rather than
-- silently paying less than the board animates.
-- ============================================================================

-- --------------------------------------------------------------- the setting --

create table if not exists payout_limits (
  id          boolean primary key default true check (id),
  -- the largest multiple of the stake a single round may pay
  max_win_multiple numeric not null default 50 check (max_win_multiple >= 1 and max_win_multiple <= 10000),
  updated_at  timestamptz not null default now()
);
insert into payout_limits (id) values (true) on conflict (id) do nothing;
alter table payout_limits enable row level security;

create or replace function public.max_win_multiple() returns numeric
language sql stable security definer set search_path = public as $$
  select coalesce((select max_win_multiple from payout_limits where id), 50::numeric)
$$;

revoke all on function public.max_win_multiple() from public, anon;
grant execute on function public.max_win_multiple() to authenticated, service_role;

/**
 * The most this round can pay, in shillings.
 *
 * Kept as a function so the settle paths, the player's screen and the admin
 * console all ask the same question and get the same answer.
 */
create or replace function public.max_win_px(p_wager bigint) returns bigint
language sql stable security definer set search_path = public as $$
  select floor(p_wager * public.max_win_multiple())::bigint
$$;

revoke all on function public.max_win_px(bigint) from public, anon;
grant execute on function public.max_win_px(bigint) to authenticated, service_role;

-- ------------------------------------------------------- the settle functions --
-- Replaced in full, because a cap bolted onto one path and not the other is
-- exactly how a player finds the game that still pays uncapped.

create or replace function public.settle_round_server(
  p_round bigint,
  p_multiplier numeric,
  p_u double precision,
  p_detail text
) returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_round   rounds;
  v_mult    numeric := coalesce(p_multiplier, 0);
  v_rate    numeric := 1;
  v_scale   numeric;
  v_payout  bigint;
  v_cap     bigint;
  v_capped  boolean := false;
  v_after   bigint;
  v_params  jsonb;
  v_mode    text;
  v_target  numeric;
  v_roll    numeric;
  v_chance  numeric;
begin
  if v_mult < 0 then raise exception 'multiplier cannot be negative' using errcode = '22023'; end if;
  if v_mult > 1000000 then raise exception 'multiplier out of range' using errcode = '22023'; end if;

  select * into v_round from rounds where id = p_round for update;
  if not found then raise exception 'no such round' using errcode = 'P0002'; end if;
  if v_round.status <> 'open' then raise exception 'round already settled' using errcode = '23505'; end if;

  v_rate := coalesce(v_round.payout_rate, 1);
  if v_rate <= 0 or v_rate > 1 then
    raise exception 'round has an unusable payout rate' using errcode = '22023';
  end if;

  v_params := coalesce(v_round.params, '{}'::jsonb);

  if v_round.game = 'dice' then
    v_mode := coalesce(v_params->>'mode', 'under');
    v_target := coalesce((v_params->>'target')::numeric, 50);
    if v_target < 2 or v_target > 98 then
      raise exception 'dice target must be between 2 and 98' using errcode = '22023';
    end if;
    v_roll := floor(greatest(0, least(0.999999999, coalesce(p_u, 0))) * 10000) / 100;
    v_chance := case when v_mode = 'under' then v_target else 100 - v_target end;
    if (v_mode = 'under' and v_roll < v_target) or (v_mode = 'over' and v_roll > v_target) then
      v_mult := floor((100 / v_chance) * public.payout_scale('dice') * 100) / 100;
    else
      v_mult := 0;
    end if;
    p_detail := format('Rolled %s / %s %s', to_char(v_roll, 'FM990.00'), v_mode,
                       trim(to_char(v_target, 'FM990.00')));
  elsif v_rate < 1 and v_mult > 0 then
    v_scale := public.payout_scale(v_round.game);
    v_mult := floor(v_mult * v_scale * 100) / 100;
  end if;

  v_payout := floor(v_round.wager_px * v_mult + 1e-9)::bigint;

  -- THE CAP. The multiplier above is what the player rolled and is what the
  -- board animates; the money stops here.
  v_cap := public.max_win_px(v_round.wager_px);
  if v_payout > v_cap then
    v_payout := v_cap;
    v_capped := true;
    p_detail := coalesce(p_detail, '') ||
                format(' (capped at %sx)', trim(to_char(public.max_win_multiple(), 'FM999990')));
  end if;

  select balance_px into v_after from wallets where user_id = v_round.user_id for update;
  v_after := v_after + v_payout;
  update wallets set balance_px = v_after, won_px = won_px + v_payout where user_id = v_round.user_id;

  update rounds
     set payout_px = v_payout, multiplier = v_mult, u = coalesce(p_u, u), detail = coalesce(p_detail, ''),
         status = 'settled', settled_at = now()
   where id = p_round;

  if v_payout > 0 then
    insert into ledger (user_id, kind, delta_px, balance_after, ref, meta)
    values (v_round.user_id, 'win', v_payout, v_after, v_round.game,
            jsonb_build_object('game', v_round.game, 'multiplier', v_mult, 'rate', v_rate,
                               'round', p_round, 'capped', v_capped));
  end if;

  return jsonb_build_object('payout', v_payout, 'balance', v_after, 'multiplier', v_mult,
                            'rate', v_rate, 'capped', v_capped, 'cap_px', v_cap);
end $$;

revoke all on function public.settle_round_server(bigint, numeric, double precision, text) from public, anon;
grant execute on function public.settle_round_server(bigint, numeric, double precision, text) to authenticated, service_role;

create or replace function public.settle_board_round(
  p_round bigint,
  p_multiplier numeric,
  p_detail text default ''
) returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_round  rounds;
  v_mult   numeric := coalesce(p_multiplier, 0);
  v_payout bigint;
  v_cap    bigint;
  v_capped boolean := false;
  v_after  bigint;
begin
  if v_mult < 0 then raise exception 'multiplier cannot be negative' using errcode = '22023'; end if;
  if v_mult > 1000000 then raise exception 'multiplier out of range' using errcode = '22023'; end if;

  select * into v_round from rounds where id = p_round for update;
  if not found then raise exception 'no such round' using errcode = 'P0002'; end if;
  if v_round.status <> 'open' then raise exception 'round already settled' using errcode = '23505'; end if;

  v_payout := floor(v_round.wager_px * v_mult + 1e-9)::bigint;

  v_cap := public.max_win_px(v_round.wager_px);
  if v_payout > v_cap then
    v_payout := v_cap;
    v_capped := true;
    p_detail := coalesce(p_detail, '') ||
                format(' (capped at %sx)', trim(to_char(public.max_win_multiple(), 'FM999990')));
  end if;

  select balance_px into v_after from wallets where user_id = v_round.user_id for update;
  v_after := v_after + v_payout;
  update wallets set balance_px = v_after, won_px = won_px + v_payout where user_id = v_round.user_id;

  update rounds
     set payout_px = v_payout, multiplier = v_mult, detail = coalesce(p_detail, ''),
         status = 'settled', settled_at = now()
   where id = p_round;

  if v_payout > 0 then
    insert into ledger (user_id, kind, delta_px, balance_after, ref, meta)
    values (v_round.user_id, 'win', v_payout, v_after, v_round.game,
            jsonb_build_object('game', v_round.game, 'multiplier', v_mult,
                               'round', p_round, 'capped', v_capped));
  end if;

  return jsonb_build_object('payout', v_payout, 'balance', v_after, 'multiplier', v_mult,
                            'capped', v_capped, 'cap_px', v_cap);
end $$;

revoke all on function public.settle_board_round(bigint, numeric, text) from public, anon;
grant execute on function public.settle_board_round(bigint, numeric, text) to authenticated, service_role;

-- ------------------------------------------------------------- the operator knob --

create or replace function public.set_max_win_multiple(p_multiple numeric)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_multiple is null or p_multiple < 1 or p_multiple > 10000 then
    raise exception 'the max win must be between 1x and 10,000x' using errcode = '22023';
  end if;
  update payout_limits set max_win_multiple = p_multiple, updated_at = now() where id;
  return p_multiple;
end $$;

revoke all on function public.set_max_win_multiple(numeric) from public, anon, authenticated;
grant execute on function public.set_max_win_multiple(numeric) to service_role;
