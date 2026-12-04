-- ============================================================================
-- 0033 — the cashout age gate: 25, and the same check as the rest of the app
-- ============================================================================
--
-- WHAT WAS WRONG
--
-- Production's `request_cashout` refused a cashout unless `age_confirmed`, with
-- the message "confirm you are 18 or older before cashing out". Both halves were
-- wrong.
--
-- The AGE was wrong. Uganda's Lotteries and Gaming Act sets the minimum at 25.
-- The signup form enforces 25, `player_age_ok()` checks 25, and the
-- responsible-play page says 25. The cashout screen said 18 — the one place in
-- the product that disagreed, on the last screen before money leaves. Fixed in
-- the app copy too (Auth.tsx, Cashout.tsx).
--
-- The CHECK was wrong. `age_confirmed` is a box the player ticked.
-- `player_age_ok()` prefers a real date of birth and falls back to the box, which
-- is what every gate in 0029/0032 uses. Checking the box alone meant an account
-- with a date of birth proving it is under 25 could still cash out, while one
-- whose date proved it was over 25 but who had unticked the box could not.
--
-- WHAT DID NOT CHANGE
--
-- The float withholding, the 1,000 UGX minimum, the momo phone requirement and
-- the `cashout_hold` ledger row are all exactly as deployed. Verified after
-- applying: one overload, `player_age_ok` present, `float_accrued_levy` and
-- `cashout_hold` intact, no "18 or older" string left.
--
-- ---------------------------------------------------------------------------
-- READ THIS BEFORE EDITING
--
-- The live signature is `(p_kind cashout_kind, p_amount_px bigint, ...)` — the
-- ENUM COMES FIRST, and it is a user-defined type, not text.
--
-- My first draft wrote `(p_amount_px bigint, p_kind text, ...)`. Postgres would
-- have treated that as a DIFFERENT function and created a second overload
-- alongside the live one, so `request_cashout(bigint, text, ...)` calls would have
-- hit the new gate while the app's `request_cashout(cashout_kind, bigint, ...)`
-- calls kept hitting the old one. The migration would have reported success and
-- changed nothing that mattered.
--
-- The version below is what was actually applied to production: an in-place
-- regex patch of the live body, guarded by assertions that it found exactly one
-- age gate and that no "18 or older" message survived. Retyping a 40-line
-- function with a custom enum in its signature is how that class of silent
-- no-op happens.
-- ---------------------------------------------------------------------------

do $do$
declare
  v_src text;
  v_new text;
  v_hits int;
begin
  select prosrc into v_src
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'request_cashout';

  if v_src is null then
    raise exception 'request_cashout not found';
  end if;

  if position('player_age_ok' in v_src) > 0 then
    raise exception 'request_cashout already uses player_age_ok; nothing to do';
  end if;

  v_hits := (length(v_src) - length(replace(v_src, 'not v_profile.age_confirmed', '')))
            / length('not v_profile.age_confirmed');
  if v_hits <> 1 then
    raise exception 'expected exactly one age_confirmed gate, found %', v_hits;
  end if;

  v_new := regexp_replace(
    v_src,
    'if not v_profile\.age_confirmed then\s+raise exception ''confirm you are 18 or older before cashing out''[^;]*;\s+end if;',
    'if not public.player_age_ok(v_uid) then
    raise exception ''you must be 25 or older to cash out''
      using errcode = ''42501'',
            hint = ''Confirm your date of birth in Account settings.'';
  end if;'
  );

  if v_new = v_src then
    raise exception 'regex did not match; refusing to patch blind';
  end if;
  if position('18 or older' in v_new) > 0 then
    raise exception 'an 18+ message survived the patch';
  end if;

  -- recreate under the TRUE signature: the enum first
  execute format(
    'create or replace function public.request_cashout(p_kind cashout_kind, p_amount_px bigint, p_phone text default null, p_rail text default null, p_asset text default null, p_address text default null) returns uuid language plpgsql security definer set search_path = public, extensions as %L',
    v_new
  );
end $do$;

-- After applying, this must return a single row with args starting
-- "p_kind cashout_kind":
--
--   select count(*) as overloads, pg_get_function_identity_arguments(min(oid))
--     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--    where n.nspname = 'public' and p.proname = 'request_cashout';
