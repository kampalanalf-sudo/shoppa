-- Rollback for 0029_float_safety.sql
--
-- Captured from the LIVE database (project dtroufrfavmjldtlprpn) immediately
-- before 0029 was applied, so these are the exact definitions that were running,
-- not a guess from the repo.
--
-- Apply only if 0029 has to be undone: it restores the previous float_offer()
-- (the 18+ age_confirmed gate, no brakes) and the previous handle_new_user()
-- (which discards the date of birth). It leaves the new tables in place; they
-- are inert once nothing calls them, and dropping them would destroy any limits
-- or exclusions already set.

begin;

create or replace function public.float_offer()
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
begin
  if v_uid is null then raise exception 'not authenticated' using errcode = '28000'; end if;

  select * into v_profile from profiles where id = v_uid;
  if not found then raise exception 'profile missing' using errcode = 'P0002'; end if;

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

  if not v_profile.age_confirmed then
    return jsonb_build_object('eligible', false, 'limit', 0,
      'reason', 'Confirm you are 18 or older before borrowing.');
  end if;

  if v_deposited >= 50000 then
    v_limit := 15000;
  elsif v_deposited > 0 then
    v_limit := 5000;
  else
    v_limit := 2000;
  end if;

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

create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_username text;
  v_grant    constant bigint := 10000;
begin
  v_username := coalesce(
    nullif(regexp_replace(coalesce(new.raw_user_meta_data ->> 'username', ''), '[^a-zA-Z0-9_]', '', 'g'), ''),
    nullif(regexp_replace(split_part(coalesce(new.email, ''), '@', 1), '[^a-zA-Z0-9_]', '', 'g'), ''),
    'player'
  );
  v_username := substr(v_username, 1, 12);
  if char_length(v_username) < 3 then
    v_username := 'player' || substr(replace(new.id::text, '-', ''), 1, 6);
  end if;
  while exists (select 1 from profiles where lower(username) = lower(v_username)) loop
    v_username := substr(v_username, 1, 10) || floor(random() * 9000 + 1000)::int::text;
  end loop;

  insert into profiles (id, username, display_name, avatar_url, country)
  values (
    new.id,
    v_username,
    coalesce(new.raw_user_meta_data ->> 'full_name', new.raw_user_meta_data ->> 'name'),
    new.raw_user_meta_data ->> 'avatar_url',
    coalesce(new.raw_user_meta_data ->> 'country', 'UG')
  );

  insert into wallets (user_id, balance_px) values (new.id, 0);

  if v_grant > 0 then
    update wallets set balance_px = balance_px + v_grant where user_id = new.id;
    insert into ledger (user_id, kind, delta_px, balance_after, ref, meta)
    values (new.id, 'grant', v_grant, v_grant, 'welcome', jsonb_build_object('reason', 'new player grant'));
  end if;

  return new;
end $$;

commit;
