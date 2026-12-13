-- 0048_withdrawals_need_a_real_deposit.sql
--
-- The withdrawal gate counted ANY credited deposit, of ANY size, on ANY rail. Two
-- flaws, both real money:
--
--   1. A UGX 1 deposit unlocked cashouts. The rules say a player cannot withdraw
--      until they have funded the account with at least UGX 2,000, and the screen
--      now says so in a red band. A banner that states a rule the database does not
--      enforce is worse than no banner: it is a promise in one place and a
--      contradiction in another.
--
--   2. The gate knew nothing about the claim rail. A store payment is credited as
--      ledger kind 'adjustment' with meta.kind = 'store_deposit', but the ledger
--      branch of the check matched only meta.kind = 'deposit'. So the newest, and
--      currently the default, way to fund an account did NOT satisfy the gate: a
--      player who deposited through the store link would have been refused a
--      withdrawal and told to deposit first.
--
-- The three sources are now summed, not merely existence-checked:
--
--   merchant_deposits  amount_ugx   where status = 'credited'
--   sms_payments       amount_ugx   where status = 'credited'
--   ledger             meta.amount  where kind = 'adjustment'
--                                   and meta.kind in ('deposit', 'store_deposit')
--
-- The ledger is read rather than trusted blindly: meta.amount is what was actually
-- credited on that rail, and it is compared as a number so a null or a malformed
-- meta cannot count toward the floor.
--
-- Play credit, bonuses, rain, free spins and admin adjustments are deliberately NOT
-- deposits. An account that has only ever been given credit must not be able to
-- drain the float in cash — that is the whole point of the rule.
--
-- The threshold lives in one place, below, and `MIN_DEPOSIT_TO_WITHDRAW` in
-- src/lib/cashout.ts quotes the same number. smoke/edge.ts fails if they drift.

create or replace function public.require_deposit_before_cashout()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  -- The floor. A player must have funded the account with at least this much,
  -- in total, across the rails that move real money. Not a bonus, not a gift.
  min_deposit constant bigint := 2000;
  v_total bigint;
begin
  -- Only a player inserting their own request is gated. An admin acting through
  -- the settle path updates rows rather than inserting them, and service_role is
  -- the platform, not a player.
  --
  -- current_user as well as session_user, because they are different things and
  -- only current_user reflects the role in effect: PostgREST logs in as
  -- `authenticator` and then does SET ROLE, so session_user is never
  -- 'service_role' (see 0049). This branch has therefore never been taken, which
  -- fails SAFE -- the gate simply applies to service_role too -- so no player was
  -- ever wrongly admitted by it. Corrected here so the code says what it means.
  if current_user = 'service_role' or session_user = 'service_role' then
    return new;
  end if;

  select coalesce(
           (select sum(d.amount_ugx) from merchant_deposits d
             where d.user_id = new.user_id and d.status = 'credited'),
           0)
       + coalesce(
           (select sum(s.amount_ugx) from sms_payments s
             where s.user_id = new.user_id and s.status = 'credited'),
           0)
       + coalesce(
           -- Both gateway-era deposits and store-claim deposits land here. The
           -- second one is matched on the ledger because it is what records money
           -- that actually arrived, and unlike a deposits table it cannot be edited
           -- after the fact.
           (select sum((l.meta->>'amount')::bigint) from ledger l
             where l.user_id = new.user_id
               and l.kind = 'adjustment'
               and l.meta->>'kind' in ('deposit', 'store_deposit')
               and l.meta->>'amount' ~ '^[0-9]+$'),
           0)
    into v_total;

  if v_total < min_deposit then
    -- Shown verbatim to the player, so it names the next step rather than the rule
    -- they broke, and it states the floor so the number on screen and the number
    -- here cannot disagree.
    raise exception 'Deposit at least UGX % before you can withdraw. You have deposited UGX %. Pay from the Deposit screen first.',
      min_deposit, v_total
      using errcode = '42501';
  end if;

  return new;
end;
$$;

drop trigger if exists cashout_requires_deposit on cashouts;
create trigger cashout_requires_deposit
  before insert on cashouts
  for each row execute function public.require_deposit_before_cashout();
