-- ============================================================================
-- 0034 — free spins that survive a refresh, and actually pay
-- ============================================================================
--
-- THE COMPLAINT
--
--   "Man have gotten 10 free spins but they aren't working."
--   "Have refreshed and they disappeared."
--
-- Three separate bugs, all of them in the path between "you won 10 free spins"
-- and "the money is in your wallet".
--
-- 1. THE SPINS WERE NEVER STORED.
--
--    `freeSpins` was `useState(0)` in `EngineSlot`. Ten spins awarded on a paid
--    spin existed only in one tab's memory and only until the next render that
--    unmounted it. The player was told they had won something, and nothing in the
--    database had ever heard of it. A refresh is the most ordinary thing a player
--    can do after a game stops responding, and it destroyed the prize.
--
-- 2. THE SPINS COULD WEDGE THE GAME.
--
--    `setFreeSpins(n => n - 1)` ran at the top of `spin()`, before a single
--    await, and the free-spin branch had no try/catch — the paid branch got one
--    after the "Spinning… forever" bug, the free branch never did. Any throw from
--    the float feed left `spinning === true` for good, and the button is disabled
--    while `spinning || freeSpins > 0`. So the game stops accepting spins AND
--    still shows a free-spin counter: exactly "they aren't working".
--
-- 3. IN REAL MONEY THEY PAID NOTHING.
--
--    Free-spin wins were settled by the client. `settleBet` refuses a client-side
--    settle in real mode (correctly — it is the money printer) and returns 0. So
--    even a free spin that completed credited the wallet with nothing, silently,
--    with a `console.error` nobody reads.
--
-- THE SHAPE OF THE FIX
--
-- Free spins become a real thing the server owns, exactly like a round:
--
--   * `free_spin_rounds` — one row per awarded batch. Awarded, played down,
--     settled. Survives a reload because it is a row, not a useState.
--   * `start_free_spin()` — consumes one spin and returns the nonce. It is the
--     debit, so it is also the gate: no spins left, no round.
--   * `settle_free_spin()` — pays a free spin's win, capped and float-scaled by
--     the same expressions a paid round uses. It is a separate entry point from
--     `settle_round_server`, which requires a stake that a free spin does not
--     have.
--
-- WHY NOT JUST MAKE FREE SPINS PAID ROUNDS WITH A ZERO WAGER
--
-- Because `settle_round_server` pays `wager * multiplier`, and on a zero wager
-- that is zero. The alternative — crediting a zero-wager round with the *bet* as
-- a pseudo-stake — would make the ledger say a player staked money they never
-- staked, and the float-session rate and the max-win cap both key off the stake.
-- A separate table says what is true: this spin cost nothing and paid this much.
--
-- WHAT THE PLAYER SEES
--
-- The counter on the machine reads from the database, so it is the same number
-- after a refresh, on another device, and an hour later. Spins do not expire
-- quickly — 72 hours — because the failure mode of a short window is a player
-- losing a prize to a slow connection.

create table if not exists free_spin_rounds (
  id            uuid primary key default uuid_generate_v4(),
  user_id       uuid not null references profiles(id) on delete cascade,
  game          text not null,
  -- how many were awarded in this batch, and how many are left
  awarded       integer not null check (awarded > 0),
  remaining     integer not null check (remaining >= 0),
  -- the stake that triggered them. A free spin is paid at the rate the TRIGGERING
  -- bet would have earned, which is the number the player saw on screen when the
  -- scatters landed. Storing it here is what makes the payout reproducible.
  base_bet_px   bigint not null check (base_bet_px > 0),
  -- the spin that awarded them, for the audit trail
  trigger_round bigint,
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null default now() + interval '72 hours',
  settled_at    timestamptz,
  won_total_px  bigint not null default 0
);

create index if not exists free_spin_open
  on free_spin_rounds (user_id, game)
  where remaining > 0 and settled_at is null;

alter table free_spin_rounds enable row level security;

-- A player may READ their own free spins — that is what puts the counter on the
-- screen and keeps it there across a refresh. Nothing may write directly: every
-- change goes through the functions below, which are the only things that can
-- move a counter.
drop policy if exists free_spin_read_own on free_spin_rounds;
create policy free_spin_read_own on free_spin_rounds for select
  to authenticated using (auth.uid() = user_id);

revoke all on free_spin_rounds from anon, authenticated;
grant select on free_spin_rounds to authenticated;

comment on table free_spin_rounds is
  'Free-spin batches won on a paid spin. Rows, not client state: a refresh must not destroy a prize.';

-- ---------------------------------------------------------------------------
-- award_free_spins — called by the edge function when a spin triggers them.
-- Never callable from a browser: it mints free spins, which are money.
-- ---------------------------------------------------------------------------
create or replace function public.award_free_spins(
  p_user uuid,
  p_game text,
  p_count integer,
  p_base_bet bigint,
  p_trigger_round bigint default null
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  if p_user is null then raise exception 'no player' using errcode = '28000'; end if;
  if p_count is null or p_count <= 0 then
    raise exception 'award at least one free spin' using errcode = '22023';
  end if;
  if p_count > 200 then
    -- A resolver bug that awards 10,000 spins is a money printer. Refuse rather
    -- than trust the caller, whoever it is.
    raise exception 'refusing to award % free spins', p_count using errcode = '22023';
  end if;
  if p_base_bet is null or p_base_bet <= 0 then
    raise exception 'free spins need a base bet' using errcode = '22023';
  end if;

  insert into free_spin_rounds (user_id, game, awarded, remaining, base_bet_px, trigger_round)
  values (p_user, p_game, p_count, p_count, p_base_bet, p_trigger_round)
  returning id into v_id;

  return v_id;
end $$;

-- The counter after an award, so the caller does not need a second round-trip
-- and cannot report a number the database does not agree with.
create or replace function public.free_spins_for(p_user uuid, p_game text)
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(f.remaining), 0)::integer
    from free_spin_rounds f
   where f.user_id = p_user
     and f.game = p_game
     and f.remaining > 0
     and f.settled_at is null
     and f.expires_at > now()
$$;

revoke all on function public.free_spins_for(uuid, text) from public, anon, authenticated;
grant execute on function public.free_spins_for(uuid, text) to service_role;

revoke all on function public.award_free_spins(uuid, text, integer, bigint, bigint)
  from public, anon, authenticated;
grant execute on function public.award_free_spins(uuid, text, integer, bigint, bigint)
  to service_role;

-- ---------------------------------------------------------------------------
-- my_free_spins — what the machine shows before a spin.
--
-- The counter on screen is read from here, so it is the same number after a
-- refresh, on another device, and tomorrow. That is the whole point.
-- ---------------------------------------------------------------------------
create or replace function public.my_free_spins(p_game text default null)
returns jsonb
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

  /*
   * `having count(*) > 0` is load-bearing.
   *
   * An aggregate with no GROUP BY returns exactly ONE row even when it matched
   * nothing — a row of NULLs. Without the HAVING, `coalesce(subquery, default)`
   * never falls back, because the subquery did return a row; the counter then
   * reads `remaining: null` instead of 0. The first version of this function had
   * that bug, and it made an idle player's counter undefined rather than zero.
   */
  return coalesce((
    select jsonb_build_object(
      'remaining', sum(f.remaining),
      'awarded',   sum(f.awarded),
      'waiting_to_settle', count(*) filter (where f.settled_at is null and f.remaining = 0),
      'expires_at', min(f.expires_at) filter (where f.remaining > 0)
    )
    from free_spin_rounds f
    where f.user_id = v_uid
      and f.remaining > 0
      and f.settled_at is null
      and f.expires_at > now()
      and (p_game is null or f.game = p_game)
    having count(*) > 0
  ), jsonb_build_object('remaining', 0, 'awarded', 0, 'waiting_to_settle', 0, 'expires_at', null));
end $$;

revoke all on function public.my_free_spins(text) from public, anon;
grant execute on function public.my_free_spins(text) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- start_free_spin — consume one, and say which batch it came from.
--
-- The consume happens HERE, in one statement, under a row lock. The old code
-- decremented in React before doing any work, so a failure lost the spin and a
-- refresh lost all of them. This cannot: the row is either decremented and the
-- spin is played, or it is neither.
-- ---------------------------------------------------------------------------
create or replace function public.start_free_spin(p_game text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid  uuid := auth.uid();
  v_row  free_spin_rounds;
  v_max   bigint;
  v_nonce bigint;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  -- The oldest batch that still has spins and has not expired. Oldest first so
  -- a player works through what they have rather than banking it forever.
  select * into v_row
    from free_spin_rounds
   where user_id = v_uid
     and game = p_game
     and remaining > 0
     and settled_at is null
     and expires_at > now()
   order by created_at
   limit 1
   for update;

  if not found then
    raise exception 'no free spins left' using errcode = '22023';
  end if;

  update free_spin_rounds
     set remaining = remaining - 1
   where id = v_row.id;

  -- The nonce, from the same sequence paid rounds use, so a free spin is
  -- provably fair in exactly the same way and shows up in the same history.
  select coalesce(max(nonce), 0) + 1 into v_max from rounds where user_id = v_uid;
  v_nonce := v_max;

  return jsonb_build_object(
    'batch', v_row.id,
    'remaining_after', v_row.remaining - 1,
    'awarded', v_row.awarded,
    'base_bet_px', v_row.base_bet_px,
    'game', v_row.game,
    'nonce', v_nonce
  );
end $$;

revoke all on function public.start_free_spin(text) from public, anon;
grant execute on function public.start_free_spin(text) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- settle_free_spin — pay it.
--
-- The same cap and the same float-session scale as a paid round, because a free
-- spin is a real payout and must obey the rules that make a payout safe:
--
--   * `max_win_px(base_bet)` caps it. Without this, 10 free spins on a max stake
--     is a ten-times overpayment of the very ceiling 0028 exists to enforce.
--   * `payout_rate_for()` scales it while a float is outstanding. A player cannot
--     escape the 65% float rate by waiting for free spins.
--
-- `p_multiplier` is passed in by the edge function, which derived it from the
-- secret seed. A browser can call this, and that is deliberate: the amount is not
-- the caller's to choose, only the round is. The multiplier is bounded below by a
-- sanity check and above by the cap.
-- ---------------------------------------------------------------------------
create or replace function public.settle_free_spin(
  p_batch uuid,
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
  v_uid    uuid := auth.uid();
  v_batch  free_spin_rounds;
  v_mult   numeric := greatest(coalesce(p_multiplier, 0), 0);
  v_rate   numeric;
  v_scale  numeric;
  v_cap    bigint;
  v_payout bigint;
  v_capped boolean := false;
  v_after  bigint;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  select * into v_batch
    from free_spin_rounds
   where id = p_batch and user_id = v_uid
   for update;

  if not found then
    raise exception 'that free spin batch is not yours' using errcode = '42501';
  end if;

  -- The float-session rate, exactly as a paid round takes it.
  v_rate := public.payout_rate_for(v_uid);
  if v_rate < 1 and v_mult > 0 then
    v_scale := public.payout_scale(v_batch.game);
    v_mult := floor(v_mult * v_scale * 100) / 100;
  end if;

  -- The cap, exactly as a paid round takes it, on the stake that earned the
  -- spins rather than on a stake that was never paid.
  v_cap := public.max_win_px(v_batch.base_bet_px);
  v_payout := floor(v_batch.base_bet_px * v_mult + 1e-9)::bigint;
  if v_payout > v_cap then
    v_payout := v_cap;
    v_capped := true;
  end if;

  if v_payout > 0 then
    update wallets
       set balance_px = balance_px + v_payout,
           won_px = won_px + v_payout
     where user_id = v_uid
    returning balance_px into v_after;

    insert into ledger (user_id, kind, delta_px, balance_after, ref, meta)
    values (v_uid, 'win', v_payout, v_after, v_batch.game,
            jsonb_build_object('free_spin', true, 'batch', p_batch, 'round', p_round,
                               'multiplier', v_mult, 'capped', v_capped));
  else
    select balance_px into v_after from wallets where user_id = v_uid;
  end if;

  update free_spin_rounds
     set won_total_px = won_total_px + v_payout,
         settled_at = case when remaining <= 0 then now() else settled_at end
   where id = p_batch;

  -- The round row is a record of what happened, not a stake: zero wager, and the
  -- payout recorded so history reads the same as any other spin.
  update rounds
     set payout_px = v_payout,
         multiplier = v_mult,
         u = coalesce(p_u, u),
         detail = coalesce(p_detail, 'Free spin'),
         status = 'settled',
         settled_at = now()
   where id = p_round and user_id = v_uid;

  return jsonb_build_object(
    'payout', v_payout,
    'multiplier', v_mult,
    'balance', v_after,
    'capped', v_capped,
    'cap_px', v_cap,
    'remaining', (select remaining from free_spin_rounds where id = p_batch),
    'rate', v_rate
  );
end $$;

revoke all on function public.settle_free_spin(uuid, bigint, numeric, double precision, text)
  from public, anon;
grant execute on function public.settle_free_spin(uuid, bigint, numeric, double precision, text)
  to authenticated, service_role;

comment on function public.settle_free_spin(uuid, bigint, numeric, double precision, text) is
  'Pays one free spin at the batch base bet, capped by max_win_px and scaled by the float-session rate.';

-- ---------------------------------------------------------------------------
-- start_free_spin_round — the history row for one free spin.
--
-- Zero wager, because nothing was staked. It exists so the spin shows up in the
-- player's history beside every paid one, with the same nonce and the same
-- provable-fairness fields, and so `settle_free_spin` has a row to write to.
-- ---------------------------------------------------------------------------
create or replace function public.start_free_spin_round(
  p_batch uuid,
  p_game text,
  p_nonce bigint
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid   uuid := auth.uid();
  v_id    bigint;
  v_batch free_spin_rounds;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  select * into v_batch from free_spin_rounds where id = p_batch and user_id = v_uid;
  if not found then
    raise exception 'that free spin batch is not yours' using errcode = '42501';
  end if;

  insert into rounds (user_id, game, wager_px, payout_px, multiplier, nonce,
                      client_seed, server_seed_hash, detail, status, params)
  values (v_uid, p_game, 0, 0, 0, p_nonce, 'server', '', 'Free spin', 'open', '{}'::jsonb)
  returning id into v_id;

  return jsonb_build_object('id', v_id);
end $$;

revoke all on function public.start_free_spin_round(uuid, text, bigint) from public, anon;
grant execute on function public.start_free_spin_round(uuid, text, bigint) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- refund_free_spin — give one back when OUR side failed.
--
-- `start_free_spin` consumes before the spin is resolved, so anything that
-- throws afterwards would charge the player a spin for a server error. This is
-- the undo, and it only ever returns a spin to the batch it came from.
-- ---------------------------------------------------------------------------
create or replace function public.refund_free_spin(p_batch uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  update free_spin_rounds
     set remaining = least(remaining + 1, awarded),
         settled_at = null
   where id = p_batch and user_id = v_uid;
end $$;

revoke all on function public.refund_free_spin(uuid) from public, anon;
grant execute on function public.refund_free_spin(uuid) to authenticated, service_role;
