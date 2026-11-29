-- ============================================================================
-- 0032 — the age and exclusion gate, in the database
-- ============================================================================
--
-- WHY THIS EXISTS EVEN THOUGH THE EDGE FUNCTION HAS THE SAME CHECK
--
-- 0029 built `play_status()` and the `play` edge function learned to call it
-- before opening a round: 403 for an under-25 or self-excluded player, 503 if the
-- check itself fails. That code is committed and correct.
--
-- It is also not live. Edge functions deploy from `main` by a workflow, and the
-- play path had not been redeployed, so on production the age gate was a
-- committed line in a file nobody was running. The float ledger was in exactly
-- that position earlier today, and the same fix applies: put the rule in Postgres
-- and no stale deployment can skip it, no future refactor can forget it.
--
-- A gate that lives only in the mobile client and an edge function has two ways to
-- be absent. `start_round` and `start_board_round` are the only ways to open a
-- round, so they are the right and the sufficient place to enforce it.
--
-- WHAT A PLAYER SEES
--
-- A raise, not a boolean, so the client cannot mistake a refusal for a network
-- blip and retry it:
--
--   42501  under 25 / self-excluded — final, do not retry
--   28000  not authenticated
--
-- WHAT THIS DOES NOT DO
--
--   * It does not touch settling. A round already open when a player self-excludes
--     settles normally: the stake was taken in good faith, and voiding it would be
--     a worse answer than paying it.
--   * It does not touch `request_float` or cashouts, which have their own gates.
--     A second opinion about age in three places is how three answers drift.
--
-- ---------------------------------------------------------------------------
-- READ THIS BEFORE EDITING THE TWO FUNCTIONS BELOW
--
-- They are NOT the bodies in 0020 and 0021. Production had drifted ahead of both,
-- and the deployed versions are the correct ones. The differences:
--
--   * nonce = max(nonce) + 1 on production; 0020's `v_seed.rotation * 1000000 +
--     ...` rotation scheme is not deployed at all;
--   * start_board_round writes the `board` jsonb on insert and returns mines and
--     difficulty, which 0021's copy does not.
--
-- Applying the repo copies would have silently reverted those fixes to the
-- betting path. My first draft of this migration did exactly that, because I
-- reconstructed `start_round` from memory and got the seed derivation, the nonce,
-- the ledger row, three error codes and the return shape wrong — `create or
-- replace` accepts all of that, compiles, and breaks every bet at runtime.
--
-- The bodies below are the DEPLOYED ones, with exactly one line added each:
--
--     perform public.assert_may_play(v_uid);
--
-- inserted after the suspension check and before `abandon_stale_rounds`. That is
-- verified rather than asserted — see the checksum note at the foot of this file.
-- ---------------------------------------------------------------------------

/**
 * The gate both round-opening functions call.
 *
 * One function rather than two copies, because the failure mode of two copies is
 * that one of them gets edited.
 */
create or replace function public.assert_may_play(p_user uuid)
returns void
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if p_user is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  -- Exclusion first: a player who has asked the house to stop is answered with
  -- the thing they asked for, not with a lecture about their date of birth.
  if public.blocked_for_play(p_user) then
    raise exception 'your account is self-excluded from play'
      using errcode = '42501',
            hint = 'This is a setting you chose. It can be lifted from Responsible Play.';
  end if;

  if not public.player_age_ok(p_user) then
    raise exception 'you must be 25 or older to play'
      using errcode = '42501',
            hint = 'Confirm your date of birth in Account settings.';
  end if;
end $$;

comment on function public.assert_may_play(uuid) is
  'Raises 42501 if the player is under 25 or self-excluded. Called by every round-opening function.';

revoke all on function public.assert_may_play(uuid) from public, anon;
grant execute on function public.assert_may_play(uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- start_round — the arcade path. Deployed body + the gate line.
-- ---------------------------------------------------------------------------
create or replace function public.start_round(
  p_game text,
  p_wager_px bigint,
  p_params jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$

declare
  v_uid uuid := auth.uid();
  v_balance bigint;
  v_after bigint;
  v_seed fair_seeds;
  v_nonce bigint;
  v_round bigint;
  v_open bigint;
  v_max bigint;
begin
  if v_uid is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  if p_wager_px is null or p_wager_px <= 0 then
    raise exception 'wager must be positive' using errcode = '22023';
  end if;
  if p_wager_px < 100 then raise exception 'minimum bet is 100 UGX' using errcode = '22023'; end if;
  if p_wager_px > 100000 then raise exception 'maximum bet is 100,000 UGX' using errcode = '22023'; end if;
  if exists (select 1 from profiles where id = v_uid and suspended) then
    raise exception 'account suspended' using errcode = '42501';
  end if;

  perform public.assert_may_play(v_uid);
  perform public.abandon_stale_rounds(v_uid);
  select count(*) into v_open from rounds where user_id = v_uid and status = 'open';
  if v_open > 0 then raise exception 'finish your last round first' using errcode = '55000'; end if;

  select * into v_seed from fair_seeds where user_id = v_uid for update;
  if not found then
    insert into fair_seeds (user_id, server_seed, server_hash)
    values (v_uid, encode(gen_random_bytes(32), 'hex'), '')
    returning * into v_seed;
    update fair_seeds
       set server_hash = encode(digest(server_seed, 'sha256'), 'hex')
     where user_id = v_uid
     returning * into v_seed;
  end if;

  select balance_px into v_balance from wallets where user_id = v_uid for update;
  if v_balance is null then raise exception 'wallet missing' using errcode = 'P0002'; end if;
  if v_balance < p_wager_px then raise exception 'insufficient balance' using errcode = 'P0001'; end if;

  v_after := v_balance - p_wager_px;
  update wallets
     set balance_px = v_after,
         wagered_px = wagered_px + p_wager_px
   where user_id = v_uid;

  select coalesce(max(nonce), 0) into v_max from rounds where user_id = v_uid;
  v_nonce := v_max + 1;

  insert into rounds (user_id, game, wager_px, payout_px, multiplier, nonce,
                      client_seed, server_seed_hash, detail, status, params)
  values (v_uid, p_game, p_wager_px, 0, 0, v_nonce,
          'server', v_seed.server_hash, '', 'open', p_params)
  returning id into v_round;

  insert into ledger (user_id, kind, delta_px, balance_after, ref, meta)
  values (v_uid, 'bet', -p_wager_px, v_after, p_game,
          jsonb_build_object('game', p_game, 'round', v_round));

  return jsonb_build_object('round', v_round, 'nonce', v_nonce,
                            'server_hash', v_seed.server_hash, 'balance', v_after);
end;
$$;

revoke all on function public.start_round(text, bigint, jsonb) from public, anon;
grant execute on function public.start_round(text, bigint, jsonb) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- start_board_round — Mines and Tower. Deployed body + the gate line.
--
-- The signature is (text, bigint, integer, integer), not a jsonb of params: my
-- first draft granted on a jsonb signature that does not exist, which the
-- migration accepted and which would have left the deployed function with its
-- old grants.
-- ---------------------------------------------------------------------------
create or replace function public.start_board_round(
  p_game text,
  p_wager_px bigint,
  p_mines integer default 3,
  p_difficulty integer default 1
) returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$

declare
  v_uid uuid := auth.uid();
  v_balance bigint;
  v_after bigint;
  v_seed fair_seeds;
  v_nonce bigint;
  v_round bigint;
  v_open bigint;
  v_max bigint;
begin
  if v_uid is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  if p_game not in ('mines','tower') then raise exception 'not a board game' using errcode = '22023'; end if;
  if p_wager_px is null or p_wager_px <= 0 then raise exception 'wager must be positive' using errcode = '22023'; end if;
  if p_wager_px < 100 then raise exception 'minimum bet is 100 UGX' using errcode = '22023'; end if;
  if p_wager_px > 100000 then raise exception 'maximum bet is 100,000 UGX' using errcode = '22023'; end if;
  if p_game = 'mines' and p_mines not in (1,3,5,10,15,20,24) then
    raise exception 'choose 1, 3, 5, 10, 15, 20 or 24 mines' using errcode = '22023';
  end if;
  if p_game = 'tower' and p_difficulty not in (1,2,3) then
    raise exception 'difficulty must be 1, 2 or 3' using errcode = '22023';
  end if;
  if exists (select 1 from profiles where id = v_uid and suspended) then
    raise exception 'account suspended' using errcode = '42501';
  end if;

  perform public.assert_may_play(v_uid);
  perform public.abandon_stale_rounds(v_uid);
  select count(*) into v_open from rounds where user_id = v_uid and status = 'open';
  if v_open > 0 then raise exception 'finish your last round first' using errcode = '55000'; end if;

  select * into v_seed from fair_seeds where user_id = v_uid for update;
  if not found then
    insert into fair_seeds (user_id, server_seed, server_hash)
    values (v_uid, encode(gen_random_bytes(32), 'hex'), '')
    returning * into v_seed;
    update fair_seeds set server_hash = encode(digest(server_seed,'sha256'),'hex')
     where user_id = v_uid returning * into v_seed;
  end if;

  select balance_px into v_balance from wallets where user_id = v_uid for update;
  if v_balance is null then raise exception 'wallet missing' using errcode = 'P0002'; end if;
  if v_balance < p_wager_px then raise exception 'insufficient balance' using errcode = 'P0001'; end if;

  v_after := v_balance - p_wager_px;
  update wallets set balance_px = v_after, wagered_px = wagered_px + p_wager_px where user_id = v_uid;

  select coalesce(max(nonce),0) into v_max from rounds where user_id = v_uid;

  insert into rounds (user_id, game, wager_px, payout_px, multiplier, nonce,
                      client_seed, server_seed_hash, detail, status, params, board)
  values (v_uid, p_game, p_wager_px, 0, 0, v_max + 1, 'server', v_seed.server_hash,
          '', 'open',
          jsonb_build_object('mines', p_mines, 'difficulty', p_difficulty),
          jsonb_build_object('picks', '[]'::jsonb, 'levels', 0))
  returning id into v_round;

  insert into ledger (user_id, kind, delta_px, balance_after, ref, meta)
  values (v_uid, 'bet', -p_wager_px, v_after, p_game,
          jsonb_build_object('game', p_game, 'round', v_round));

  return jsonb_build_object('round', v_round, 'nonce', v_max + 1,
    'server_hash', v_seed.server_hash, 'balance', v_after,
    'mines', p_mines, 'difficulty', p_difficulty);
end;
$$;

revoke all on function public.start_board_round(text, bigint, integer, integer) from public, anon;
grant execute on function public.start_board_round(text, bigint, integer, integer) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- CHECKSUM NOTE — how to prove this migration changed nothing else
--
-- The pre-gate bodies had these md5s on production (2026-11-14):
--
--   start_round         fc15562fc2360e998cfc469f1d1110f0
--   start_board_round   8d0f4ff16034506e78e8b8f04394a6aa
--
-- After applying, this must return true for both, which proves the only change
-- to each function body is the single gate line:
--
--   select proname,
--          md5(replace(prosrc, chr(10) || '  perform public.assert_may_play(v_uid);', ''))
--            = case proname when 'start_round' then 'fc15562fc2360e998cfc469f1d1110f0'
--                           else '8d0f4ff16034506e78e8b8f04394a6aa' end as only_the_gate
--     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--    where n.nspname = 'public'
--      and p.proname in ('start_round', 'start_board_round');
-- ---------------------------------------------------------------------------
