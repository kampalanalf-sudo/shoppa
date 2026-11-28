-- ============================================================================
-- 0029 — the age is 25, and the float needed brakes
-- ============================================================================
--
-- WHY THIS MIGRATION EXISTS
--
-- 1. THE AGE IS 25, NOT 18.
--
--    The Lotteries and Gaming Act (No. 7 of 2016) reserves casino games, sports
--    betting and bingo for people aged 25 and over. 18 applies only to the
--    National Lottery. The NLGRB states this publicly and its Responsible Gaming
--    Directives 2025 require identity verification at registration.
--
--    Until now the only gate was `profiles.age_confirmed`, a self-declared
--    checkbox written when the product believed the age was 18. `date_of_birth`
--    has been on the table since 0001 and nothing ever read it.
--
--    `player_age_ok()` now reads it. The important detail is the fallback: a
--    player WITH a date of birth is judged against it, and one under 25 is
--    refused outright. A player with NO date of birth falls back to
--    `age_confirmed`, because turning every existing pilot account off in a
--    migration would be its own incident. That fallback is a debt, not a
--    design — it is recorded in pitch/README.md, and the fix is to require a
--    date of birth at registration so it can be dropped.
--
-- 2. THE FLOAT HAD NO BRAKES.
--
--    `float_offer()` already refuses a second float, refuses anyone in arrears
--    and closes borrowing after a write-off. What it did not have was any
--    connection to how much the player is actually staking, and the product had
--    no deposit limit and no self-exclusion anywhere in the schema — only the
--    FAQ text promising them.
--
--    A product whose headline feature is lending money to gamble cannot ship
--    without those, so they are added here and `float_offer()` is taught to
--    respect them: no float to a self-excluded player, and no float to a player
--    who has already hit a limit they set themselves. A credit line that exists
--    to get around a player's own brake is not a credit line, it is a trap.
--
-- WHAT THIS DOES NOT DO
--
--    It does not touch the float's terms. Same ladder (2,000 / 5,000 / 15,000),
--    same 6%/day levy, same 24-hour window, same three instalments, same
--    one-at-a-time rule. This is the harness around the loan, not a redesign
--    of the loan.
--
--    It also adds no trigger on `rounds`. A `before insert` trigger that refuses
--    when `player_age_ok()` is false would block every account with no date of
--    birth the moment it was applied, which is most of a young pilot. The play
--    path is gated in the edge function instead, where a refusal can be a
--    message rather than a 500.
-- ============================================================================

-- --------------------------------------------------------------- age, part 1 --
/**
 * Is this account old enough to gamble in Uganda?
 *
 * Three outcomes, and the middle one is the awkward one:
 *
 *   date_of_birth present, older than 25   -> true
 *   date_of_birth present, younger         -> false   (hard, no override)
 *   date_of_birth absent                   -> `age_confirmed` (legacy fallback)
 *
 * The fallback exists only so this migration does not switch off a running
 * pilot. Once every account has a date of birth it should be deleted, so that
 * the default is "no" rather than "probably fine".
 */
create or replace function public.player_age_ok(p_user uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select case
              when p.date_of_birth is not null
                then p.date_of_birth <= (current_date - interval '25 years')
              else p.age_confirmed
            end
       from profiles p
      where p.id = p_user),
    false)
$$;

comment on function public.player_age_ok(uuid) is
  'True when the account is 25+ per date_of_birth, or (legacy fallback, no DOB on file) age_confirmed.';

revoke all on function public.player_age_ok(uuid) from public, anon;
grant execute on function public.player_age_ok(uuid) to authenticated, service_role;

/** Is this player's age actually evidenced rather than self-declared? */
create or replace function public.player_age_verified(p_user uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((select p.date_of_birth is not null from profiles p where p.id = p_user), false)
$$;

revoke all on function public.player_age_verified(uuid) from public, anon;
grant execute on function public.player_age_verified(uuid) to authenticated, service_role;

-- ------------------------------------------------------------------- limits --
/**
 * A player's own spending brake, in shillings of DEPOSITS.
 *
 * Deposits, not losses, because a player can check a deposit limit against
 * their own phone and cannot check a loss limit against anything. `null` means
 * no limit set, which is different from zero.
 */
create table if not exists play_limits (
  user_id        uuid primary key references profiles(id) on delete cascade,
  daily_limit    bigint check (daily_limit  is null or daily_limit  >= 0),
  weekly_limit   bigint check (weekly_limit is null or weekly_limit >= 0),
  -- a raise waits 24 hours; a cut is instant. See set_play_limits().
  daily_pending  bigint,
  weekly_pending bigint,
  pending_at     timestamptz,
  updated_at     timestamptz not null default now()
);
alter table play_limits enable row level security;

drop policy if exists play_limits_own on play_limits;
create policy play_limits_own on play_limits
  for select using (auth.uid() = user_id);

-- ---------------------------------------------------------------------------
-- IMPORTANT: one of daily_limit / daily_pending may be set while the other is
-- null. `coalesce(daily_pending, daily_limit)` is used when applying a pending
-- raise, so a pending value of exactly 0 must still take effect — hence the
-- `is distinct from null` style checks below rather than coalesce alone.
-- ---------------------------------------------------------------------------

/**
 * Set a deposit limit.
 *
 * CUTTING is immediate. RAISING (or setting one where there was none) waits 24
 * hours. The asymmetry is the whole point: the moment a limit matters is the
 * moment the player wants it gone, and a brake you can release while you are
 * losing is not a brake.
 */
create or replace function public.set_play_limits(
  p_daily  bigint default null,
  p_weekly bigint default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid    uuid := auth.uid();
  v_row    play_limits;
  v_now    timestamptz := now();
  v_d_new  bigint;
  v_w_new  bigint;
  v_d_pend bigint;
  v_w_pend bigint;
  v_pending boolean := false;
begin
  if v_uid is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  if p_daily  is not null and p_daily  < 0 then raise exception 'a limit cannot be negative' using errcode = '22023'; end if;
  if p_weekly is not null and p_weekly < 0 then raise exception 'a limit cannot be negative' using errcode = '22023'; end if;
  if p_daily is null and p_weekly is null then
    raise exception 'nothing to set' using errcode = '22023';
  end if;

  select * into v_row from play_limits where user_id = v_uid;

  if v_row.user_id is null then
    -- First time. A limit where there was none is a tightening, so it is
    -- immediate — the player is restricting themselves, which needs no delay.
    insert into play_limits (user_id, daily_limit, weekly_limit, updated_at)
    values (v_uid, p_daily, p_weekly, v_now);
    return jsonb_build_object('daily', p_daily, 'weekly', p_weekly,
                              'pending', false, 'takes_effect_at', v_now);
  end if;

  v_d_new := v_row.daily_limit;
  v_w_new := v_row.weekly_limit;
  v_d_pend := v_row.daily_pending;
  v_w_pend := v_row.weekly_pending;

  -- daily
  if p_daily is not null then
    if v_row.daily_limit is null or p_daily <= v_row.daily_limit then
      v_d_new := p_daily;              -- cut or first set: now
      v_d_pend := null;
    else
      v_d_pend := p_daily;             -- raise: wait
      v_pending := true;
    end if;
  end if;

  -- weekly
  if p_weekly is not null then
    if v_row.weekly_limit is null or p_weekly <= v_row.weekly_limit then
      v_w_new := p_weekly;
      v_w_pend := null;
    else
      v_w_pend := p_weekly;
      v_pending := true;
    end if;
  end if;

  update play_limits
     set daily_limit    = v_d_new,
         weekly_limit   = v_w_new,
         daily_pending  = v_d_pend,
         weekly_pending = v_w_pend,
         pending_at     = case when v_pending then v_now else null end,
         updated_at     = v_now
   where user_id = v_uid;

  return jsonb_build_object(
    'daily',  v_d_new,
    'weekly', v_w_new,
    'pending', v_pending,
    'pending_daily',  v_d_pend,
    'pending_weekly', v_w_pend,
    'takes_effect_at', case when v_pending then v_now + interval '24 hours' end,
    'note', 'Lowering a limit is immediate. Raising one takes 24 hours.');
end $$;

revoke all on function public.set_play_limits(bigint, bigint) from public, anon;
grant execute on function public.set_play_limits(bigint, bigint) to authenticated, service_role;

/** Apply any pending raise whose 24 hours are up. Idempotent, safe to call often. */
create or replace function public.apply_pending_limits(p_user uuid default auth.uid())
returns void
language sql
security definer
set search_path = public
as $$
  update play_limits
     set daily_limit    = coalesce(daily_pending,  daily_limit),
         weekly_limit   = coalesce(weekly_pending, weekly_limit),
         daily_pending  = null,
         weekly_pending = null,
         pending_at     = null,
         updated_at     = now()
   where user_id = p_user
     and pending_at is not null
     and pending_at <= now() - interval '24 hours'
$$;

revoke all on function public.apply_pending_limits(uuid) from public, anon;
grant execute on function public.apply_pending_limits(uuid) to authenticated, service_role;

/** Deposits are counted the way the player thinks of them: completed collections. */
create or replace function public.deposits_since(p_user uuid, p_since timestamptz)
returns bigint
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(amount), 0)::bigint
    from payment_orders
   where user_id = p_user
     and direction = 'collect'
     and status = 'completed'
     and created_at >= p_since
$$;

revoke all on function public.deposits_since(uuid, timestamptz) from public, anon;
grant execute on function public.deposits_since(uuid, timestamptz) to authenticated, service_role;

/** What is left of the limit, and what is used. `null` limit = no limit. */
create or replace function public.deposit_headroom(p_user uuid default auth.uid())
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_daily  bigint;
  v_weekly bigint;
  v_used_d bigint;
  v_used_w bigint;
begin
  select daily_limit, weekly_limit into v_daily, v_weekly
    from play_limits where user_id = p_user;

  v_used_d := deposits_since(p_user, date_trunc('day', now()));
  v_used_w := deposits_since(p_user, now() - interval '7 days');

  return jsonb_build_object(
    'daily_limit',  v_daily,
    'weekly_limit', v_weekly,
    'daily_used',   v_used_d,
    'weekly_used',  v_used_w,
    'daily_left',   case when v_daily  is null then null else greatest(v_daily  - v_used_d, 0) end,
    'weekly_left',  case when v_weekly is null then null else greatest(v_weekly - v_used_w, 0) end,
    'at_limit',     (v_daily  is not null and v_used_d >= v_daily)
                 or (v_weekly is not null and v_used_w >= v_weekly));
end $$;

revoke all on function public.deposit_headroom(uuid) from public, anon;
grant execute on function public.deposit_headroom(uuid) to authenticated, service_role;

-- ------------------------------------------------------------ self-exclusion --
/**
 * Self-exclusion. `until` null means permanent.
 *
 * Cannot be lifted early by the player: `p_days` must be positive, and there is
 * deliberately no "undo" for the player to call. `lifted_at` exists for an
 * admin resolving a mistake, not for the portal.
 */
create table if not exists self_exclusions (
  id         uuid primary key default uuid_generate_v4(),
  user_id    uuid not null references profiles(id) on delete cascade,
  started_at timestamptz not null default now(),
  until      timestamptz,
  reason     text,
  lifted_at  timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists self_exclusions_user
  on self_exclusions (user_id, started_at desc);
create index if not exists self_exclusions_active
  on self_exclusions (user_id) where lifted_at is null;

alter table self_exclusions enable row level security;

drop policy if exists self_exclusions_own on self_exclusions;
create policy self_exclusions_own on self_exclusions
  for select using (auth.uid() = user_id);

/** Is this player currently excluded? */
create or replace function public.blocked_for_play(p_user uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from self_exclusions e
     where e.user_id = p_user
       and e.lifted_at is null
       and (e.until is null or e.until > now()))
$$;

revoke all on function public.blocked_for_play(uuid) from public, anon;
grant execute on function public.blocked_for_play(uuid) to authenticated, service_role;

/** Start a self-exclusion. `p_days` null = permanent. */
create or replace function public.self_exclude(p_days int default 7, p_reason text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid   uuid := auth.uid();
  v_until timestamptz;
  v_id    uuid;
begin
  if v_uid is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  if p_days is not null and p_days <= 0 then
    raise exception 'a break must be at least one day, or permanent' using errcode = '22023';
  end if;

  v_until := case when p_days is null then null
                  else now() + (p_days || ' days')::interval end;

  insert into self_exclusions (user_id, until, reason)
  values (v_uid, v_until, p_reason) returning id into v_id;

  return jsonb_build_object(
    'exclusion', v_id,
    'until', v_until,
    'permanent', v_until is null,
    'note', 'Playing and borrowing are blocked. Your balance is still yours and can be withdrawn.');
end $$;

revoke all on function public.self_exclude(int, text) from public, anon;
grant execute on function public.self_exclude(int, text) to authenticated, service_role;

-- ------------------------------------------------------- the float, harnessed --
/**
 * `float_offer()` — same ladder, same terms, three new gates.
 *
 * `request_float()` refuses unless this returns eligible, so this function is
 * the single place a float can be authorised. Keeping every gate here means
 * there is one function to read when asking "could this player borrow?".
 *
 * Order matters. Age first (nothing else matters if they are 16), then the
 * existing refusals, then the two new brakes.
 */
create or replace function float_offer()
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_uid     uuid := auth.uid();
  v_profile profiles;
  v_deposited bigint;
  v_limit   bigint := 0;
  v_reason  text;
  v_active  floats;
  v_arrears bigint := 0;
  v_head    jsonb;
begin
  if v_uid is null then raise exception 'not authenticated' using errcode = '28000'; end if;

  select * into v_profile from profiles where id = v_uid;
  if not found then raise exception 'profile missing' using errcode = 'P0002'; end if;

  -- (new) 1. AGE. 25+ under the Lotteries and Gaming Act 2016.
  if not public.player_age_ok(v_uid) then
    return jsonb_build_object(
      'eligible', false, 'limit', 0,
      'reason', 'Gambling in Uganda is for people aged 25 and over, so borrowing is closed until your date of birth is confirmed.',
      'age_ok', false);
  end if;

  -- (new) 2. SELF-EXCLUSION. Someone who has asked to stop should not be offered
  -- credit, which is the single most effective way to spend more after stopping.
  if public.blocked_for_play(v_uid) then
    return jsonb_build_object(
      'eligible', false, 'limit', 0,
      'reason', 'You have taken a break from playing. Borrowing stays closed until it ends.',
      'excluded', true);
  end if;

  -- (new) 3. THEIR OWN DEPOSIT LIMIT. A float is not a way around the brake a
  -- player set for themselves.
  perform public.apply_pending_limits(v_uid);
  v_head := public.deposit_headroom(v_uid);
  if coalesce((v_head->>'at_limit')::boolean, false) then
    return jsonb_build_object(
      'eligible', false, 'limit', 0,
      'reason', 'You have reached the deposit limit you set, so no credit is offered past it.',
      'headroom', v_head);
  end if;

  select coalesce(sum(amount), 0) into v_deposited
    from payment_orders
   where user_id = v_uid and direction = 'collect' and status = 'completed';

  select * into v_active from floats where user_id = v_uid and status = 'active';

  if v_active.id is not null then
    v_arrears := greatest(v_active.owed - v_active.repaid, 0)
                 + float_accrued_levy(v_active.id);
    return jsonb_build_object(
      'eligible', false,
      'limit', 0,
      'reason', 'You already have a float open. Clear it before borrowing again.',
      'active', to_jsonb(v_active),
      'outstanding', v_arrears
    );
  end if;

  if exists (select 1 from floats where user_id = v_uid and status = 'written_off') then
    return jsonb_build_object('eligible', false, 'limit', 0,
      'reason', 'A previous float was written off, so borrowing is closed on this account.');
  end if;

  if v_profile.suspended then
    return jsonb_build_object('eligible', false, 'limit', 0, 'reason', 'Account suspended.');
  end if;

  -- The ladder, unchanged from 0023.
  if v_deposited >= 50000 then
    v_limit := 15000;
  elsif v_deposited > 0 then
    v_limit := 5000;
  else
    v_limit := 2000;
  end if;

  -- Instalments must be whole shillings and non-zero, so a limit under 300 is not
  -- an offer (3 x 100 is the floor the games can actually stake).
  if v_limit < 300 then
    v_limit := 0;
    v_reason := 'The games need at least 100 UGX a spin, so a float smaller than 300 is not useful.';
  end if;

  return jsonb_build_object(
    'eligible', v_limit > 0,
    'limit', v_limit,
    'reason', v_reason,
    'levy_rate', float_levy_rate(),
    'installments', 3,
    'window_hours', 24
  );
end $$;

revoke all on function float_offer() from public, anon;
grant execute on function float_offer() to authenticated, service_role;

-- --------------------------------------------------------------- one round trip --
/**
 * Everything the account screen needs about the player's own brakes, in one
 * call: age status, exclusion status, headroom and the float offer.
 */
create or replace function public.play_status()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  perform public.apply_pending_limits(v_uid);
  return jsonb_build_object(
    'age_ok',       public.player_age_ok(v_uid),
    'age_verified', public.player_age_verified(v_uid),
    'age_required', 25,
    'excluded',     public.blocked_for_play(v_uid),
    'headroom',     public.deposit_headroom(v_uid),
    'limits',       (select to_jsonb(l) from play_limits l where l.user_id = v_uid),
    'float',        public.float_offer());
end $$;

revoke all on function public.play_status() from public, anon;
grant execute on function public.play_status() to authenticated, service_role;

-- --------------------------------------------- signup was discarding the date --
/**
 * `handle_new_user()` — now it keeps the date of birth.
 *
 * This is the bug that made every age gate optional.
 *
 * `Auth.tsx` has always collected a date of birth, validated it, and passed it to
 * `supabase.auth.signUp({ data: { date_of_birth: dob } })`. `handle_new_user()`
 * then read `username`, `full_name` and `avatar_url` out of that metadata and
 * never read `date_of_birth`. The column sat on `profiles` from 0001, always
 * null, read by nothing.
 *
 * So the only thing standing between an under-25 player and the site was
 * `age_confirmed` — a checkbox they ticked themselves. The date was collected,
 * checked in the browser, and thrown away.
 *
 * Everything else in this function is unchanged: same handle derivation, same
 * collision loop, same welcome grant recorded in the ledger.
 */
create or replace function handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_username text;
  v_dob      date;
  v_grant    constant bigint := 10000;
begin
  -- derive a usable handle, falling back to a generated suffix
  v_username := coalesce(
    nullif(regexp_replace(coalesce(new.raw_user_meta_data ->> 'username', ''), '[^a-zA-Z0-9_]', '', 'g'), ''),
    nullif(regexp_replace(split_part(coalesce(new.email, ''), '@', 1), '[^a-zA-Z0-9_]', '', 'g'), ''),
    'player'
  );
  -- enforce the 3..18 shape before the insert, and make it unique
  v_username := substr(v_username, 1, 12);
  if char_length(v_username) < 3 then
    v_username := 'player' || substr(replace(new.id::text, '-', ''), 1, 6);
  end if;
  while exists (select 1 from profiles where lower(username) = lower(v_username)) loop
    v_username := substr(v_username, 1, 10) || floor(random() * 9000 + 1000)::int::text;
  end loop;

  -- (new) the date of birth the signup form already sends. A malformed value is
  -- stored as null rather than failing the signup: an unusable date must not
  -- become an ineligible account, and player_age_ok() treats null as "not
  -- verified" anyway.
  begin
    v_dob := nullif(btrim(coalesce(new.raw_user_meta_data ->> 'date_of_birth', '')), '')::date;
  exception when others then
    v_dob := null;
  end;

  insert into profiles (id, username, display_name, avatar_url, country,
                        date_of_birth, age_confirmed)
  values (
    new.id,
    v_username,
    coalesce(new.raw_user_meta_data ->> 'full_name', new.raw_user_meta_data ->> 'name'),
    new.raw_user_meta_data ->> 'avatar_url',
    coalesce(new.raw_user_meta_data ->> 'country', 'UG'),
    v_dob,
    -- The signup form requires the box before it will submit, so a date on file
    -- means the acknowledgement was made. Without a date, age_confirmed stays
    -- false and the player is asked in onboarding.
    v_dob is not null
  );

  insert into wallets (user_id, balance_px) values (new.id, 0);

  -- the welcome grant, recorded in the ledger like any other money movement
  if v_grant > 0 then
    update wallets set balance_px = balance_px + v_grant where user_id = new.id;
    insert into ledger (user_id, kind, delta_px, balance_after, ref, meta)
    values (new.id, 'grant', v_grant, v_grant, 'welcome', jsonb_build_object('reason', 'new player grant'));
  end if;

  return new;
end $$;

revoke all on function handle_new_user() from public, anon, authenticated;
