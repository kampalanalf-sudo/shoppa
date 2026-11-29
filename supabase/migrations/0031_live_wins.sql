-- ============================================================================
-- 0031 — the live win ticker, made real
-- ============================================================================
--
-- WHAT WAS WRONG
--
-- The home page and the header both showed a "Live wins · streaming" ticker. It
-- was a hardcoded array in `src/lib/games.ts` — eight invented players with
-- invented amounts, looped twice, with a pulsing green dot next to the word
-- "streaming". Nobody was winning anything; there was no stream.
--
-- That is a fabricated testimonial, and it would be the sort of thing a regulator
-- reads as misleading advertising. It also advertised the impossible: several of
-- the invented rows were above the 50× cap 0028 enforces (`zeroCool` at 1000×,
-- `moon_vault` at 155×), so the fake ticker was showing wins this house cannot
-- pay.
--
-- WHAT THIS IS
--
-- The genuine article: the biggest settled wins of the last hour, from `rounds`.
-- If nobody has won, it is empty and the UI says so. An empty ticker is a much
-- better advertisement than a lie, because it is the only kind that survives a
-- player checking.
--
-- WHY A VIEW AND NOT A CLIENT QUERY
--
-- `rounds` has RLS `rounds_read_own`: a player may read their own rows and
-- nothing else. That is correct for the table and wrong for a leaderboard, which
-- is public by definition. A `security_definer` view is the narrow exception:
-- it exposes exactly five columns, only settled wins, only the last hour, and a
-- masked username — never `user_id`, never a seed, never a losing round, and
-- never a stake.
--
-- The masking is deliberate. `profiles.username` is how a player is known in the
-- app, but pairing a full username with a payout is a pattern that a stranger can
-- use to find that person. `Nakato_UG` becomes `Nak***G`: recognisable to the
-- player who won, useless to anyone else.
--
-- Sign-up here accepts a phone number as the username, and that is a different
-- problem: masking `0731103480` to `073***0` still publishes the first three and
-- last digit of a real person's phone. So a mostly-numeric handle gets no
-- characters at all — a stable `Player 3f` derived from its hash instead.

create or replace view public.live_wins
with (security_barrier = true)
as
  select
    -- the win, in the money the player actually received
    r.payout_px,
    r.multiplier,
    r.game,
    -- when it landed, so a stalled feed looks stalled
    r.settled_at,
    -- a masked handle: enough for the winner to recognise themselves
    case
      -- A handle that is mostly digits is a phone number, and a fragment of a
      -- phone number in a public feed is a fragment of somebody's phone number.
      -- Those get no characters at all: a stable "Player 3f" (from the hash) is
      -- enough for the winner to recognise their own row and reveals nothing.
      when (select count(*) from regexp_matches(p.username, '[0-9]', 'g')) >= 6
        then 'Player ' || substr(md5(p.username), 1, 2)
      when length(p.username) <= 3 then left(p.username, 1) || '**'
      when length(p.username) <= 6 then left(p.username, 3) || '***'
      else left(p.username, 3) || '***' || right(p.username, 1)
    end as player
  from rounds r
  join profiles p on p.id = r.user_id
  where r.status = 'settled'
    and r.payout_px > 0
    and r.settled_at > now() - interval '1 hour'
  order by r.payout_px desc
  limit 20;

-- The view runs with the owner's rights, which is the point: it reads round rows
-- that the caller's own RLS would otherwise hide. `security_barrier` keeps the
-- planner from pushing a caller's predicate into the view, which is what lets a
-- leaky WHERE clause see rows it should not.
alter view public.live_wins set (security_invoker = false);

comment on view public.live_wins is
  'Real settled wins of the last hour, biggest first, for the public ticker. Masked usernames; no user ids, stakes or losing rounds.';

revoke all on public.live_wins from public, anon;
grant select on public.live_wins to anon, authenticated;
