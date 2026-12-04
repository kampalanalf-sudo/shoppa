-- 0035_chat_room.sql
--
-- The room, the one-to-one line, and floating the whole room ("making it rain").
--
-- WHAT ALREADY EXISTED
--
-- 0001 gave the platform `chat_messages` (one public room, everyone reads) and
-- `send_gift` / `claim_gift` / `refund_gift`, which move real money between two
-- players with escrow on the gift row. `ChatRoom.tsx` already draws that room and
-- those gifts. So this is not a new chat: it is the three things that room could
-- not do.
--
--   1. FLOAT THE ROOM. One player pays, everyone in the room is paid. Nothing in
--      0001 can address "everyone" — a gift has exactly one recipient.
--   2. A ONE-TO-ONE LINE. Every message in 0001 is public, to every authenticated
--      player, for ever. There is no private conversation.
--   3. PRESENCE. "Everyone in the room" is only meaningful if the server can say
--      who is in the room, and it has to be the server, not the browser.
--
-- ---------------------------------------------------------------------------
-- WHY PRESENCE IS A TABLE AND NOT A REALTIME CHANNEL
-- ---------------------------------------------------------------------------
--
-- Supabase Realtime presence is the obvious way to show who is online, and it is
-- the wrong way to decide who gets PAID. Presence is reported by the client. A
-- player who wants to drain a generous one opens fifty tabs, or one script, each
-- announcing a different session, and then collects fifty shares of a 100,000
-- rain. The money would be gone before anybody noticed.
--
-- So the seat is a row: `enter_room()` writes it server-side, `rain` pays the
-- seats that are there at the instant it runs, and a seat has to be HEARTBEAT —
-- a player whose tab was closed two hours ago is not in the room. Realtime can
-- still be used for the cursor-and-typing niceties on top; it just does not
-- decide money.
--
-- TTL is in `gaming_settings` so an operator can shorten it without a deploy. At
-- the default 90 seconds a player's tab has to keep breathing, which is also what
-- makes the 50-tabs attack cost 50 heartbeats a minute from 50 real sessions.
--
-- ---------------------------------------------------------------------------
-- WHAT THIS MIGRATION REFUSES TO DO
-- ---------------------------------------------------------------------------
--
--   * It does not create a second money path. Rain goes through the same escrow
--     shape as `send_gift`: debited from the sender at once, held on the rain
--     row, credited to each recipient when they claim.
--
--   * It does not let a browser name an amount that reaches the wallet. The
--     sender's total is captured server-side, and each share is
--     `floor(total / seats)` computed in the database from the seats it can
--     actually see. The remainder is returned to the sender rather than rounded
--     away — a rain that quietly eats the last 300 shillings is a bug report.
--
--   * It does not pay a player who is not in the room at the moment it runs,
--     and it does not pay the sender themselves (no self-rain farming).
--
--   * It does not let a chat message be inserted as somebody else. 0001's policy
--     checks `auth.uid() = user_id`, which is right for the public room; the same
--     rule is applied to the private line.

-- ------------------------------------------------------------- settings ------
alter table gaming_settings
  add column if not exists room_presence_ttl_seconds integer not null default 90
    check (room_presence_ttl_seconds between 30 and 3600);

alter table gaming_settings
  add column if not exists rain_min_px bigint not null default 5000
    check (rain_min_px > 0);

alter table gaming_settings
  add column if not exists rain_max_px bigint not null default 2000000
    check (rain_max_px > 0);

comment on column gaming_settings.room_presence_ttl_seconds is
  'How long a room seat stays live without a heartbeat. Shorter = harder to fake attendance.';

-- ------------------------------------------------------------- presence ------
create table if not exists room_presence (
  user_id    uuid not null references profiles(id) on delete cascade,
  room       text not null default 'lobby',
  joined_at  timestamptz not null default now(),
  last_seen  timestamptz not null default now(),
  primary key (user_id, room)
);

-- The money query filters on (room, live) so it must not scan the whole table.
create index if not exists room_presence_live
  on room_presence (room, last_seen desc);

alter table room_presence enable row level security;

-- Everyone may see who is in the room: that is the point of a room. Only the
-- SECURITY DEFINER functions below may write, so a browser cannot seat itself
-- or, more importantly, seat fifty friends.
drop policy if exists room_presence_read on room_presence;
create policy room_presence_read on room_presence for select
  to authenticated using (true);

revoke all on room_presence from anon, authenticated;
grant select on room_presence to authenticated;

-- ---------------------------------------------------------- private line -----
-- A one-to-one conversation. `lo` and `hi` are the two participants with the
-- lower UUID first, so (a,b) and (b,a) are the SAME row and a unique index can
-- stop the duplicate that would otherwise split a conversation in two.
create table if not exists dm_threads (
  id              uuid primary key default uuid_generate_v4(),
  lo              uuid not null references profiles(id) on delete cascade,
  hi              uuid not null references profiles(id) on delete cascade,
  created_at      timestamptz not null default now(),
  last_message_at timestamptz not null default now(),
  -- the inbox shows unread; kept here so it is one row to read, not a scan
  lo_read_at      timestamptz,
  hi_read_at      timestamptz,
  constraint dm_ordered check (lo < hi)
);
create unique index if not exists dm_pair on dm_threads (lo, hi);
create index if not exists dm_for_lo on dm_threads (lo, last_message_at desc);
create index if not exists dm_for_hi on dm_threads (hi, last_message_at desc);

create table if not exists dm_messages (
  id         bigserial primary key,
  thread_id  uuid not null references dm_threads(id) on delete cascade,
  sender_id  uuid not null references profiles(id) on delete cascade,
  body       text not null check (char_length(body) between 1 and 1000),
  -- a gift attached to the message, so money is visible in the conversation
  gift_id    uuid references gifts(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists dm_thread_time on dm_messages (thread_id, id);

alter table dm_threads enable row level security;
alter table dm_messages enable row level security;

-- Only the two participants can see or open a line. Not "all authenticated":
-- the point of a private line is that the room cannot read it.
drop policy if exists dm_threads_read on dm_threads;
create policy dm_threads_read on dm_threads for select
  to authenticated using (auth.uid() in (lo, hi));

drop policy if exists dm_threads_open on dm_threads;
create policy dm_threads_open on dm_threads for insert
  to authenticated with check (auth.uid() in (lo, hi));

drop policy if exists dm_messages_read on dm_messages;
create policy dm_messages_read on dm_messages for select
  to authenticated using (
    exists (select 1 from dm_threads t where t.id = thread_id and auth.uid() in (t.lo, t.hi))
  );

-- You may post only as yourself, and only into a thread you are in.
drop policy if exists dm_messages_send on dm_messages;
create policy dm_messages_send on dm_messages for insert
  to authenticated with check (
    auth.uid() = sender_id
    and exists (select 1 from dm_threads t where t.id = thread_id and auth.uid() in (t.lo, t.hi))
  );

/*
 * TABLE PRIVILEGES, which RLS does not grant.
 *
 * A policy says which ROWS a role may see; it does not say the role may touch the
 * table at all. Without these grants the private line is invisible in production
 * no matter how correct the policies are -- the first version of this file had
 * the policies and not the grants, and the test that caught it was the one that
 * switched to the `authenticated` role and was refused outright.
 *
 * The chat client inserts and reads its own messages directly, so it needs
 * select and insert: there is no server hop for a DM, by design, because a chat
 * message is not money. Messages are never updated or deleted by a player, so no
 * grant for those.
 */
revoke all on dm_threads from anon, authenticated;
revoke all on dm_messages from anon, authenticated;
grant select, insert on dm_threads to authenticated;
grant select, insert on dm_messages to authenticated;
grant usage on sequence dm_messages_id_seq to authenticated;

-- The room's own chat needs the same treatment for the same reason, and it is
-- cheap insurance: 0001's policy is already correct, so this is a no-op guard
-- that fails loudly if a future edit loosens it.
--
-- The grants are spelled out for the same reason as the DM ones. A real Supabase
-- project hands `authenticated` table privileges by default, so 0001 has never
-- needed them and works in production; a plain Postgres does not, which is how
-- this was noticed. Saying it explicitly costs nothing and makes the privilege
-- part of what the tests can see.
grant select, insert on chat_messages to authenticated;
grant usage on sequence chat_messages_id_seq to authenticated;

comment on table chat_messages is
  'One public room. Everyone authenticated reads; a player may only post as themselves.';

-- ------------------------------------------------------------------ rain -----
-- A rain is one sender paying N recipients with equal shares. It is NOT N gifts:
-- a gift debits the wallet per row, and N debits means N chances for a partial
-- failure to leave money in limbo. The sender's total leaves once.
create table if not exists room_rains (
  id            uuid primary key default uuid_generate_v4(),
  room          text not null default 'lobby',
  sender_id     uuid not null references profiles(id) on delete cascade,
  total_px      bigint not null check (total_px > 0),
  seats         integer not null check (seats >= 0),
  share_px      bigint not null check (share_px >= 0),
  -- floor division leaves a remainder; it stays with the sender, not the house
  change_px     bigint not null default 0,
  note          text check (note is null or char_length(note) <= 140),
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null default now() + interval '24 hours',
  -- what has actually been collected so far, for the ledger and the UI
  claimed_px    bigint not null default 0,
  claimed_count integer not null default 0
);
create index if not exists rain_room_time on room_rains (room, created_at desc);

-- One row per recipient: what they are owed from one rain, and whether they took
-- it. Escrow lives here, exactly as it does for a gift.
create table if not exists rain_shares (
  rain_id   uuid not null references room_rains(id) on delete cascade,
  user_id   uuid not null references profiles(id) on delete cascade,
  amount_px bigint not null check (amount_px >= 0),
  claimed_at timestamptz,
  primary key (rain_id, user_id)
);
create index if not exists rain_share_open on rain_shares (user_id) where claimed_at is null;

alter table room_rains enable row level security;
alter table rain_shares enable row level security;

-- The whole room may watch a rain happen — that is what makes it a spectacle —
-- but only the sender's own rows are writable, and only through the functions.
drop policy if exists rain_room_read on room_rains;
create policy rain_room_read on room_rains for select to authenticated using (true);

drop policy if exists rain_shares_read on rain_shares;
create policy rain_shares_read on rain_shares for select
  to authenticated using (true);

revoke all on room_rains from anon, authenticated;
revoke all on rain_shares from anon, authenticated;
grant select on room_rains to authenticated;
grant select on rain_shares to authenticated;

-- ledger has a fixed enum; a rain is a gift by another name and reuses the kind
-- rather than widening the type (widening it is a migration on a hot table).
comment on table room_rains is
  'Making it rain: one sender, equal shares to everyone seated in the room at the moment it runs.';

-- ===========================================================================
-- Functions
-- ===========================================================================

/** Take a seat, or refresh the one you have. */
create or replace function public.enter_room(p_room text default 'lobby')
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_ttl integer;
  v_seats integer;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  if exists (select 1 from profiles where id = v_uid and suspended) then
    raise exception 'account suspended' using errcode = '42501';
  end if;

  select coalesce(room_presence_ttl_seconds, 90) into v_ttl from gaming_settings limit 1;

  insert into room_presence (user_id, room, joined_at, last_seen)
  values (v_uid, coalesce(nullif(btrim(p_room), ''), 'lobby'), now(), now())
  on conflict (user_id, room) do update
    set last_seen = now();

  select count(*) into v_seats
    from room_presence
   where room = coalesce(nullif(btrim(p_room), ''), 'lobby')
     and last_seen > now() - make_interval(secs => coalesce(v_ttl, 90));

  return jsonb_build_object('seats', v_seats, 'ttl_seconds', coalesce(v_ttl, 90));
end $$;

revoke all on function public.enter_room(text) from public, anon;
grant execute on function public.enter_room(text) to authenticated, service_role;

/** Leave the room, so a closed tab stops being a recipient at once. */
create or replace function public.leave_room(p_room text default 'lobby')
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
  delete from room_presence
   where user_id = v_uid and room = coalesce(nullif(btrim(p_room), ''), 'lobby');
end $$;

revoke all on function public.leave_room(text) from public, anon;
grant execute on function public.leave_room(text) to authenticated, service_role;

/**
 * Who is in the room, as the server sees it. Signed-in players may call it: the
 * roster is public by design, and it is also what the rain preview uses to show
 * "you are about to split this X ways".
 */
create or replace function public.room_seats(p_room text default 'lobby')
returns table (user_id uuid, username text, avatar_url text, joined_at timestamptz)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_ttl integer;
  v_room text := coalesce(nullif(btrim(p_room), ''), 'lobby');
begin
  if auth.uid() is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  select coalesce(room_presence_ttl_seconds, 90) into v_ttl from gaming_settings limit 1;

  return query
    select p.id, p.username, p.avatar_url, r.joined_at
      from room_presence r
      join profiles p on p.id = r.user_id
     where r.room = v_room
       and r.last_seen > now() - make_interval(secs => coalesce(v_ttl, 90))
       and not p.suspended
     order by r.joined_at;
end $$;

revoke all on function public.room_seats(text) from public, anon;
grant execute on function public.room_seats(text) to authenticated, service_role;

/**
 * Float the room: debit the sender once, hold equal shares for everyone seated.
 *
 * The arithmetic that matters, and why it is here rather than in the browser:
 *
 *   seats  = live seats in the room, EXCLUDING the sender
 *   share  = floor(total / seats)
 *   change = total - share * seats      -> returned to the sender immediately
 *
 * The sender is excluded because paying yourself with your own rain is a loop
 * that only exists to look generous. The change is returned rather than kept
 * because silently rounding a player's money away is theft with extra steps, and
 * 100,000 split 3 ways has 1 shilling left over which is theirs.
 *
 * A rain with no seats is refused BEFORE the debit, so an empty room costs
 * nothing to find out.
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
  v_uid    uuid := auth.uid();
  v_room   text := coalesce(nullif(btrim(p_room), ''), 'lobby');
  v_ttl    integer;
  v_min    bigint;
  v_max    bigint;
  v_balance bigint;
  v_seats  integer;
  v_share  bigint;
  v_change bigint;
  v_rain   uuid;
  v_after  bigint;
  v_meta   record;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  if exists (select 1 from profiles where id = v_uid and suspended) then
    raise exception 'account suspended' using errcode = '42501';
  end if;

  select coalesce(room_presence_ttl_seconds, 90), rain_min_px, rain_max_px
    into v_ttl, v_min, v_max
    from gaming_settings limit 1;

  v_min := coalesce(v_min, 5000);
  v_max := coalesce(v_max, 2000000);

  if p_total_px is null or p_total_px < v_min then
    raise exception 'a rain must be at least % shillings', v_min using errcode = '22023';
  end if;
  if p_total_px > v_max then
    raise exception 'a rain may not exceed % shillings', v_max using errcode = '22023';
  end if;

  -- Lock the sender's wallet first. Two taps in the same second must not both
  -- read the same balance and both succeed.
  select balance_px into v_balance from wallets where user_id = v_uid for update;
  if v_balance is null then
    raise exception 'wallet not found' using errcode = 'P0002';
  end if;

  -- Count the seats NOW, inside the transaction, so the number that was paid for
  -- is the number that exists.
  select count(*) into v_seats
    from room_presence r
    join profiles p on p.id = r.user_id
   where r.room = v_room
     and r.user_id <> v_uid
     and r.last_seen > now() - make_interval(secs => coalesce(v_ttl, 90))
     and not p.suspended;

  if v_seats = 0 then
    raise exception 'nobody else is in the room right now' using errcode = '22023';
  end if;

  if v_balance < p_total_px then
    raise exception 'insufficient balance' using errcode = 'P0001';
  end if;

  v_share  := p_total_px / v_seats;
  v_change := p_total_px - (v_share * v_seats);

  if v_share <= 0 then
    raise exception 'that is too small to split % ways', v_seats using errcode = '22023';
  end if;

  v_after := v_balance - p_total_px + v_change;

  update wallets
     set balance_px = v_after,
         gifted_out_px = gifted_out_px + (p_total_px - v_change)
   where user_id = v_uid;

  insert into room_rains (room, sender_id, total_px, seats, share_px, change_px, note)
  values (v_room, v_uid, p_total_px, v_seats, v_share, v_change,
          nullif(btrim(coalesce(p_note, '')), ''))
  returning id into v_rain;

  insert into rain_shares (rain_id, user_id, amount_px)
  select v_rain, r.user_id, v_share
    from room_presence r
    join profiles p on p.id = r.user_id
   where r.room = v_room
     and r.user_id <> v_uid
     and r.last_seen > now() - make_interval(secs => coalesce(v_ttl, 90))
     and not p.suspended;

  insert into ledger (user_id, kind, delta_px, balance_after, ref, meta)
  values (v_uid, 'gift_out', -(p_total_px - v_change), v_after, v_rain::text,
          jsonb_build_object('rain', true, 'room', v_room, 'seats', v_seats,
                             'share_px', v_share, 'change_px', v_change));

  -- A line in the room, so the rain is visible to everybody and not just to the
  -- people who happened to be looking.
  /*
   * The announcement, and why it is formatted here rather than in the browser.
   *
   * The first draft printed `50000 each to 1 players`. Both halves are wrong: a
   * bare shilling figure is unreadable at a glance, and "1 players" makes a
   * one-person room look like a bug. This is the line every player in the room
   * sees, so it gets the same treatment as the rest of the money copy.
   */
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
    'balance', v_after
  );
end $$;

revoke all on function public.float_room(bigint, text, text) from public, anon;
grant execute on function public.float_room(bigint, text, text) to authenticated, service_role;

/** Collect your share of a rain. Idempotent by the primary key and the claim. */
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

  update rain_shares set claimed_at = now()
   where rain_id = p_rain and user_id = v_uid;

  select balance_px into v_after from wallets where user_id = v_uid for update;
  v_after := v_after + v_share.amount_px;

  update wallets
     set balance_px = v_after,
         gifted_in_px = gifted_in_px + v_share.amount_px
   where user_id = v_uid;

  update room_rains
     set claimed_px = claimed_px + v_share.amount_px,
         claimed_count = claimed_count + 1
   where id = p_rain;

  insert into ledger (user_id, kind, delta_px, balance_after, ref, meta)
  values (v_uid, 'gift_in', v_share.amount_px, v_after, p_rain::text,
          jsonb_build_object('rain', true, 'from', v_rain.sender_id));

  return v_after;
end $$;

revoke all on function public.claim_rain(uuid) from public, anon;
grant execute on function public.claim_rain(uuid) to authenticated, service_role;

/**
 * What rains are waiting for me. Used for the badge and the collect-all button.
 *
 * Aggregates with no GROUP BY return one row of NULLs, so the coalesce needs a
 * HAVING to actually fire — the same trap 0034 hit. Keeping the note because the
 * next person to add a total here will walk into it otherwise.
 */
create or replace function public.my_pending_rains()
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

  return coalesce((
    select jsonb_build_object(
      'count', count(*),
      'total_px', coalesce(sum(s.amount_px), 0)
    )
    from rain_shares s
    join room_rains r on r.id = s.rain_id
    where s.user_id = v_uid
      and s.claimed_at is null
      and r.expires_at > now()
    having count(*) > 0
  ), jsonb_build_object('count', 0, 'total_px', 0));
end $$;

revoke all on function public.my_pending_rains() from public, anon;
grant execute on function public.my_pending_rains() to authenticated, service_role;

/** Open (or find) the one-to-one line with somebody. */
create or replace function public.open_dm(p_other uuid)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_lo  uuid;
  v_hi  uuid;
  v_id  uuid;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  if p_other is null or p_other = v_uid then
    raise exception 'pick somebody else' using errcode = '22023';
  end if;
  if not exists (select 1 from profiles where id = p_other and not suspended) then
    raise exception 'player not found' using errcode = 'P0002';
  end if;

  if v_uid < p_other then v_lo := v_uid; v_hi := p_other;
  else v_lo := p_other; v_hi := v_uid;
  end if;

  select id into v_id from dm_threads where lo = v_lo and hi = v_hi;
  if found then return v_id; end if;

  insert into dm_threads (lo, hi) values (v_lo, v_hi) returning id into v_id;
  return v_id;
end $$;

revoke all on function public.open_dm(uuid) from public, anon;
grant execute on function public.open_dm(uuid) to authenticated, service_role;

/** The inbox: every line, most recent first, with the unread count. */
create or replace function public.my_dms()
returns table (
  thread_id uuid, other_id uuid, username text, avatar_url text,
  last_body text, last_at timestamptz, unread bigint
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

  return query
    select t.id,
           case when t.lo = v_uid then t.hi else t.lo end,
           p.username,
           p.avatar_url,
           (select m.body from dm_messages m
             where m.thread_id = t.id order by m.id desc limit 1),
           t.last_message_at,
           (select count(*) from dm_messages m
             where m.thread_id = t.id
               and m.sender_id <> v_uid
               and m.created_at > coalesce(
                 case when t.lo = v_uid then t.lo_read_at else t.hi_read_at end,
                 'epoch'::timestamptz))
      from dm_threads t
      join profiles p on p.id = case when t.lo = v_uid then t.hi else t.lo end
     where v_uid in (t.lo, t.hi)
     order by t.last_message_at desc;
end $$;

revoke all on function public.my_dms() from public, anon;
grant execute on function public.my_dms() to authenticated, service_role;

/** Mark a line read. */
create or replace function public.mark_dm_read(p_thread uuid)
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

  update dm_threads
     set lo_read_at = case when lo = v_uid then now() else lo_read_at end,
         hi_read_at = case when hi = v_uid then now() else hi_read_at end
   where id = p_thread and v_uid in (lo, hi);
end $$;

revoke all on function public.mark_dm_read(uuid) from public, anon;
grant execute on function public.mark_dm_read(uuid) to authenticated, service_role;

/**
 * Bump the thread when a message lands, so the inbox ordering is one column and
 * not a sort over every message.
 */
create or replace function public.dm_touch()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update dm_threads set last_message_at = new.created_at where id = new.thread_id;
  return new;
end $$;

drop trigger if exists dm_touch_trg on dm_messages;
create trigger dm_touch_trg after insert on dm_messages
  for each row execute function public.dm_touch();

-- Realtime for the private line. The public room was already published in 0001.
do $$
begin
  begin
    alter publication supabase_realtime add table dm_messages;
  exception when duplicate_object then null;
            when undefined_object then null;
  end;
  begin
    alter publication supabase_realtime add table rain_shares;
  exception when duplicate_object then null;
            when undefined_object then null;
  end;
end $$;
