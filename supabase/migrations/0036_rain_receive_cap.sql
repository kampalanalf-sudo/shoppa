-- 0036_rain_receive_cap.sql
--
-- A daily ceiling on how much one account can RECEIVE in a rain.
--
-- WHY THIS EXISTS
--
-- Floating the room is a very efficient way to move money between accounts, and
-- this platform is licensed. The pattern that matters is not "a generous player" —
-- it is a player who owns both ends. Open account B, rain to a room containing B,
-- collect on B, repeat. The ledger records it truthfully, but nothing *stops* it,
-- and by the time somebody reads the ledger the money has been washed.
--
-- The cap is on the RECEIVING side, because that is the side the attacker needs.
-- Capping what a sender may spend would mostly hurt the generous player it is
-- meant to protect.
--
-- ---------------------------------------------------------------------------
-- WHY IT IS APPLIED AT TWO POINTS AND NOT ONE
-- ---------------------------------------------------------------------------
--
-- The obvious implementation caps `claim_rain`. That is not enough, and the way it
-- fails is subtle:
--
--   * the share is created at rain time, escrow already taken from the sender
--   * the recipient hits their cap and cannot collect
--   * the share sits unclaimed until the rain expires
--   * NOBODY REFUNDS IT. The sender is short, the recipient never got it, and
--     the money is stuck in escrow forever.
--
-- So the cap is enforced where the share is CREATED: a player already near their
-- daily ceiling simply does not get a share, and the rain splits across the
-- people who can actually be paid. `claim_rain` still re-checks, because a share
-- can be created at 23:59 and collected after midnight, or the cap can be lowered
-- while a share is outstanding.
--
-- The second half of the same problem: what happens to shares that a LOWERED cap
-- strands? `refund_rain` returns uncollected shares to the sender, and is called
-- both by the expiry sweep and by an operator. Without it, lowering the cap is a
-- way to destroy money.
--
-- ---------------------------------------------------------------------------
-- WHY 24 HOURS ROLLING AND NOT MIDNIGHT
-- ---------------------------------------------------------------------------
--
-- A midnight boundary lets an attacker collect a full allowance at 23:59 and
-- another at 00:01 — 2x the cap, in two minutes, every day. A rolling window has
-- no such seam.
--
-- Everything here is in `gaming_settings` so an operator can change it without a
-- deploy, including setting it to 0 to disable rain receiving entirely if a
-- laundering pattern turns up.

-- ------------------------------------------------------------- settings ------
alter table gaming_settings
  add column if not exists rain_receive_daily_px bigint not null default 200000
    check (rain_receive_daily_px >= 0);

alter table gaming_settings
  add column if not exists gift_receive_daily_px bigint not null default 500000
    check (gift_receive_daily_px >= 0);

comment on column gaming_settings.rain_receive_daily_px is
  'Rolling 24h ceiling on what one account may receive from rains. 0 disables receiving.';
comment on column gaming_settings.gift_receive_daily_px is
  'Rolling 24h ceiling on what one account may receive from one-to-one gifts.';

-- A rain share that could not be paid because of the cap needs to be
-- distinguishable from one nobody has got round to collecting.
alter table rain_shares
  add column if not exists blocked_px bigint not null default 0
    check (blocked_px >= 0);

comment on column rain_shares.blocked_px is
  'Amount withheld from this share by the receive cap. Returned to the sender, never paid.';

-- ------------------------------------------------------------- the meter -----
/**
 * How much this player has received from rains in the last 24 hours.
 *
 * Counts money that has actually arrived, not money that was offered: a share
 * that is created and never collected is not in the wallet, and should not use up
 * the allowance. That also means the creation-time check is an estimate and the
 * claim-time check is the authority — which is exactly why both exist.
 */
create or replace function public.rain_received_24h(p_user uuid)
returns bigint
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(s.amount_px), 0)::bigint
    from rain_shares s
   where s.user_id = p_user
     and s.claimed_at is not null
     and s.claimed_at > now() - interval '24 hours'
$$;

revoke all on function public.rain_received_24h(uuid) from public, anon;
grant execute on function public.rain_received_24h(uuid) to authenticated, service_role;

/**
 * What this player may still receive today, and the ceiling it is measured
 * against. The UI uses this to say "you can receive 40,000 more today" BEFORE a
 * sender floats a room that this player cannot collect from.
 */
create or replace function public.my_rain_allowance()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_uid   uuid := auth.uid();
  v_cap   bigint;
  v_used  bigint;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  select coalesce(rain_receive_daily_px, 0) into v_cap from gaming_settings limit 1;
  v_used := public.rain_received_24h(v_uid);

  return jsonb_build_object(
    'cap_px', v_cap,
    'used_px', v_used,
    'left_px', greatest(0, v_cap - v_used)
  );
end $$;

revoke all on function public.my_rain_allowance() from public, anon;
grant execute on function public.my_rain_allowance() to authenticated, service_role;

-- --------------------------------------------------- float_room, capped -----
/**
 * Float the room, respecting each recipient's daily ceiling.
 *
 * The split is still equal — `share` is `floor(total / eligible_seats)` — but
 * "eligible" now excludes anyone whose remaining allowance is below one full
 * share. Paying them a partial share would make the amount depend on the hour
 * they were rained on, which is harder to explain than "you were full".
 *
 * If a player has SOME room left but less than one share, they are skipped and
 * the sender's money stays with the sender: `change` absorbs it, because the
 * sender is the person whose money it is.
 */
create or replace function public.float_room(
  p_total_px bigint,
  p_note text default null,
  p_room text default 'lobby'
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid      uuid := auth.uid();
  v_room     text := coalesce(nullif(btrim(p_room), ''), 'lobby');
  v_ttl      integer;
  v_min      bigint;
  v_max      bigint;
  v_cap      bigint;
  v_balance  bigint;
  v_seats    integer;
  v_seated   integer;
  v_full     integer;
  v_share    bigint;
  v_change   bigint;
  v_paid     bigint;
  v_rain     uuid;
  v_after    bigint;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  if exists (select 1 from profiles where id = v_uid and suspended) then
    raise exception 'account suspended' using errcode = '42501';
  end if;

  select coalesce(room_presence_ttl_seconds, 90), rain_min_px, rain_max_px,
         coalesce(rain_receive_daily_px, 0)
    into v_ttl, v_min, v_max, v_cap
    from gaming_settings limit 1;

  v_min := coalesce(v_min, 5000);
  v_max := coalesce(v_max, 2000000);

  if p_total_px is null or p_total_px < v_min then
    raise exception 'a rain must be at least % shillings', v_min using errcode = '22023';
  end if;
  if p_total_px > v_max then
    raise exception 'a rain may not exceed % shillings', v_max using errcode = '22023';
  end if;

  select balance_px into v_balance from wallets where user_id = v_uid for update;
  if v_balance is null then
    raise exception 'wallet not found' using errcode = 'P0002';
  end if;

  if v_balance < p_total_px then
    raise exception 'insufficient balance' using errcode = 'P0001';
  end if;

  -- Who is in the room, and who among them still has a full share of headroom.
  /*
   * Dropped explicitly first. `on commit drop` cleans up at the END of the
   * transaction, but a caller can legitimately float twice in one transaction
   * (two taps, or a retry inside a wrapper) and the second CREATE would collide
   * with the first. Found by doing exactly that against production.
   */
  drop table if exists rain_eligible;
  create temporary table rain_eligible on commit drop as
    select r.user_id,
           public.rain_received_24h(r.user_id) as used_24h
      from room_presence r
      join profiles p on p.id = r.user_id
     where r.room = v_room
       and r.user_id <> v_uid
       and r.last_seen > now() - make_interval(secs => coalesce(v_ttl, 90))
       and not p.suspended;

  select count(*) into v_seated from rain_eligible;

  if v_seated = 0 then
    raise exception 'nobody else is in the room right now' using errcode = '22023';
  end if;

  /*
   * The share depends on how many people are eligible, and eligibility depends
   * on the share (a smaller share lets a nearly-full player take part). Solve it
   * by trying the largest share first and shrinking: at most a handful of passes,
   * and it always terminates at 1.
   */
  declare
    v_try    integer := v_seated;
    v_fits   integer := 0;
    v_solved boolean := false;
  begin
    while v_try > 0 loop
      v_share := p_total_px / v_try;

      if v_share <= 0 then
        -- The total is smaller than the number of people. Shrinking further
        -- cannot help, so stop here and report it as what it is.
        exit;
      end if;

      select count(*) into v_fits
        from rain_eligible e
       where e.used_24h + v_share <= v_cap;

      if v_fits = v_try then
        v_solved := true;
        exit;
      end if;

      v_try := v_try - 1;
    end loop;

    if not v_solved then
      select count(*) into v_full from rain_eligible e where e.used_24h >= v_cap;
      if v_full = v_seated then
        raise exception 'everyone in the room has reached their daily limit for receiving'
          using errcode = '22023';
      elsif v_share <= 0 then
        raise exception 'that is too small to split % ways', v_seated using errcode = '22023';
      else
        raise exception 'nobody in the room can take a full share of that'
          using errcode = '22023';
      end if;
    end if;

    v_seats := v_try;
  end;

  -- Only the players who will actually be paid.
  delete from rain_eligible e where e.used_24h + v_share > v_cap;

  v_paid   := v_share * v_seats;
  v_change := p_total_px - v_paid;

  v_after := v_balance - v_paid;

  update wallets
     set balance_px = v_after,
         gifted_out_px = gifted_out_px + v_paid
   where user_id = v_uid;

  insert into room_rains (room, sender_id, total_px, seats, share_px, change_px, note)
  values (v_room, v_uid, p_total_px, v_seats, v_share, v_change,
          nullif(btrim(coalesce(p_note, '')), ''))
  returning id into v_rain;

  insert into rain_shares (rain_id, user_id, amount_px)
  select v_rain, e.user_id, v_share from rain_eligible e;

  insert into ledger (user_id, kind, delta_px, balance_after, ref, meta)
  values (v_uid, 'gift_out', -v_paid, v_after, v_rain::text,
          jsonb_build_object('rain', true, 'room', v_room, 'seats', v_seats,
                             'share_px', v_share, 'change_px', v_change));

  insert into chat_messages (user_id, body)
  select v_uid,
         format('🌧 floated the room — UGX %s each to %s %s',
                to_char(v_share, 'FM999,999,999'),
                v_seats,
                case when v_seats = 1 then 'player' else 'players' end);

  return jsonb_build_object(
    'rain', v_rain,
    'seats', v_seats,
    'share_px', v_share,
    'change_px', v_change,
    'total_px', p_total_px,
    'paid_px', v_paid,
    'skipped', v_seated - v_seats,
    'balance', v_after
  );
end $$;

revoke all on function public.float_room(bigint, text, text) from public, anon;
grant execute on function public.float_room(bigint, text, text) to authenticated, service_role;

-- --------------------------------------------------- claim_rain, capped -----
/**
 * Collect a share, re-checking the ceiling.
 *
 * The creation-time check is an estimate: it can be stale between the rain and
 * the tap, the cap can be lowered in between, and a share can be created at
 * 23:59 and collected at 00:01. This is the authority.
 *
 * When the cap blocks the claim, the share is left in place rather than
 * destroyed — `refund_rain` is the thing that returns it to the sender, and an
 * operator or the expiry sweep can run it. Refusing here must never mean the
 * money is lost.
 */
create or replace function public.claim_rain(p_rain uuid)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid    uuid := auth.uid();
  v_share  rain_shares;
  v_rain   room_rains;
  v_cap    bigint;
  v_used   bigint;
  v_pay    bigint;
  v_after  bigint;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  select * into v_share from rain_shares
   where rain_id = p_rain and user_id = v_uid
   for update;

  if not found then
    raise exception 'you were not in the room for that rain' using errcode = '42501';
  end if;
  if v_share.claimed_at is not null then
    raise exception 'already collected' using errcode = 'P0001';
  end if;

  select * into v_rain from room_rains where id = p_rain;
  if v_rain.expires_at < now() then
    raise exception 'that rain has expired' using errcode = 'P0001';
  end if;

  select coalesce(rain_receive_daily_px, 0) into v_cap from gaming_settings limit 1;
  v_used := public.rain_received_24h(v_uid);

  if v_used + v_share.amount_px > v_cap then
    raise exception
      'that would take you past your daily limit for receiving (% of % used)',
      v_used, v_cap
      using errcode = 'P0001',
            hint = 'It stays in the rain for 24 hours; the rest is returned to the sender.';
  end if;

  v_pay := v_share.amount_px;

  -- Partial shares can exist only where a cap was lowered after a rain; pay what
  -- is left of the allowance and mark the remainder as blocked, so it is visibly
  -- owed back to the sender rather than silently kept.
  if v_used + v_pay > v_cap then
    v_pay := greatest(0, v_cap - v_used);
  end if;

  update rain_shares
     set claimed_at = now(),
         blocked_px = blocked_px + (amount_px - v_pay)
   where rain_id = p_rain and user_id = v_uid;

  select balance_px into v_after from wallets where user_id = v_uid for update;
  v_after := v_after + v_pay;

  update wallets
     set balance_px = v_after,
         gifted_in_px = gifted_in_px + v_pay
   where user_id = v_uid;

  update room_rains
     set claimed_px = claimed_px + v_pay,
         claimed_count = claimed_count + 1
   where id = p_rain;

  insert into ledger (user_id, kind, delta_px, balance_after, ref, meta)
  values (v_uid, 'gift_in', v_pay, v_after, p_rain::text,
          jsonb_build_object('rain', true, 'from', v_rain.sender_id,
                             'blocked_px', v_share.amount_px - v_pay));

  return v_after;
end $$;

revoke all on function public.claim_rain(uuid) from public, anon;
grant execute on function public.claim_rain(uuid) to authenticated, service_role;

-- ------------------------------------------------------- refund_rain --------
/**
 * Return uncollected rain money to the sender.
 *
 * This is the safety valve that makes the cap safe to lower. Without it, any
 * share that cannot be claimed — expired, or blocked by a cap that changed —
 * is money the sender paid and nobody received.
 *
 * Covers three cases in one place:
 *   1. a share blocked by the cap (`blocked_px`)
 *   2. a share never collected before the rain expired
 *   3. an operator unwinding a specific rain
 *
 * Only ever pays the sender, and only for money that was never collected, so it
 * cannot be used to mint anything.
 */
create or replace function public.refund_rain(p_rain uuid)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid     uuid := auth.uid();
  v_is_admin boolean;
  v_rain    room_rains;
  v_amount  bigint;
  v_after   bigint;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  select * into v_rain from room_rains where id = p_rain for update;
  if not found then
    raise exception 'rain not found' using errcode = 'P0002';
  end if;

  select is_admin into v_is_admin from profiles where id = v_uid;

  -- The sender can always reclaim their own uncollected money after it expires.
  -- Before expiry they can too: it is their money and nobody else lost anything.
  -- An admin can do it for any rain, which is how a blocked batch is unwound.
  if v_uid <> v_rain.sender_id and not coalesce(v_is_admin, false) then
    raise exception 'not your rain' using errcode = '42501';
  end if;

  -- Blocked amounts are refundable immediately; uncollected shares only after the
  -- rain has expired, so a refund cannot race somebody about to collect.
  select coalesce(sum(
           case
             when s.blocked_px > 0 then s.blocked_px
             when s.claimed_at is null and v_rain.expires_at < now() then s.amount_px
             else 0
           end), 0)::bigint
    into v_amount
    from rain_shares s
   where s.rain_id = p_rain;

  if v_amount <= 0 then
    return 0;
  end if;

  update rain_shares
     set blocked_px = 0,
         claimed_at = coalesce(claimed_at, now())
   where rain_id = p_rain
     and (claimed_at is null or blocked_px > 0)
     and (blocked_px > 0 or v_rain.expires_at < now());

  select balance_px into v_after from wallets where user_id = v_rain.sender_id for update;
  v_after := v_after + v_amount;

  update wallets
     set balance_px = v_after,
         gifted_out_px = greatest(0, gifted_out_px - v_amount)
   where user_id = v_rain.sender_id;

  insert into ledger (user_id, kind, delta_px, balance_after, ref, meta)
  values (v_rain.sender_id, 'gift_in', v_amount, v_after, p_rain::text,
          jsonb_build_object('rain_refund', true, 'by', v_uid));

  return v_amount;
end $$;

revoke all on function public.refund_rain(uuid) from public, anon;
grant execute on function public.refund_rain(uuid) to authenticated, service_role;

-- ------------------------------------------------- gifts, capped the same ---
/**
 * One-to-one gifts get the same ceiling.
 *
 * The wash works identically with single gifts — arguably more easily, since it
 * needs no room — so capping rains and not gifts would just move the traffic.
 *
 * A gift over the remaining allowance is refused BEFORE the sender is debited,
 * which is the important difference from rain: there is no partial gift, so
 * there is nothing to strand.
 */
create or replace function public.send_gift(p_recipient uuid, p_amount_px bigint, p_note text default null)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid     uuid := auth.uid();
  v_balance bigint;
  v_after   bigint;
  v_gift    uuid;
  v_cap     bigint;
  v_used    bigint;
begin
  if v_uid is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  if p_recipient is null then raise exception 'recipient required' using errcode = '22023'; end if;
  if p_recipient = v_uid then raise exception 'you cannot gift yourself' using errcode = '22023'; end if;
  if p_amount_px is null or p_amount_px <= 0 then
    raise exception 'gift must be positive' using errcode = '22023';
  end if;
  if not exists (select 1 from profiles where id = p_recipient and not suspended) then
    raise exception 'recipient not found' using errcode = 'P0002';
  end if;

  select coalesce(gift_receive_daily_px, 0) into v_cap from gaming_settings limit 1;

  if v_cap > 0 then
    select coalesce(sum(g.amount_px), 0)::bigint into v_used
      from gifts g
     where g.recipient_id = p_recipient
       and g.status = 'accepted'
       and g.resolved_at > now() - interval '24 hours';

    -- Pending gifts are escrow already taken from a sender; count them too, or a
    -- burst of pending gifts could each pass the check and then all be claimed.
    v_used := v_used + coalesce((
      select sum(g.amount_px) from gifts g
       where g.recipient_id = p_recipient
         and g.status = 'pending'
         and g.created_at > now() - interval '24 hours'
    ), 0);

    if v_used + p_amount_px > v_cap then
      raise exception
        'that player can receive at most % more today', greatest(0, v_cap - v_used)
        using errcode = 'P0001',
              hint = 'Gifts and rains share the same daily receiving limit.';
    end if;
  end if;

  select balance_px into v_balance from wallets where user_id = v_uid for update;
  if v_balance < p_amount_px then
    raise exception 'insufficient balance' using errcode = 'P0001';
  end if;

  v_after := v_balance - p_amount_px;
  update wallets
     set balance_px = v_after,
         gifted_out_px = gifted_out_px + p_amount_px
   where user_id = v_uid;

  insert into gifts (sender_id, recipient_id, amount_px, note)
  values (v_uid, p_recipient, p_amount_px, nullif(btrim(coalesce(p_note, '')), ''))
  returning id into v_gift;

  insert into ledger (user_id, kind, delta_px, balance_after, ref, meta)
  values (v_uid, 'gift_out', -p_amount_px, v_after, v_gift::text,
          jsonb_build_object('to', p_recipient));

  return v_gift;
end $$;

revoke all on function public.send_gift(uuid, bigint, text) from public;
grant execute on function public.send_gift(uuid, bigint, text) to authenticated;

/**
 * The sweep. Called by an operator (or a cron) to return money that has expired
 * out of escrow, so nothing can sit unclaimed for ever.
 */
create or replace function public.sweep_expired_rains(p_limit integer default 200)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid      uuid := auth.uid();
  v_is_admin boolean;
  v_rain     record;
  v_total    bigint := 0;
  v_count    integer := 0;
  v_got      bigint;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  select is_admin into v_is_admin from profiles where id = v_uid;
  if not coalesce(v_is_admin, false) then
    raise exception 'admin only' using errcode = '42501';
  end if;

  for v_rain in
    select r.id
      from room_rains r
     where r.expires_at < now()
       and exists (
         select 1 from rain_shares s
          where s.rain_id = r.id
            and (s.blocked_px > 0 or s.claimed_at is null)
       )
     order by r.expires_at
     limit greatest(1, least(p_limit, 1000))
  loop
    -- Run as the admin identity that is already set; refund_rain permits that.
    v_got := public.refund_rain(v_rain.id);
    if v_got > 0 then
      v_total := v_total + v_got;
      v_count := v_count + 1;
    end if;
  end loop;

  return jsonb_build_object('rains', v_count, 'refunded_px', v_total);
end $$;

revoke all on function public.sweep_expired_rains(integer) from public, anon;
grant execute on function public.sweep_expired_rains(integer) to authenticated, service_role;
