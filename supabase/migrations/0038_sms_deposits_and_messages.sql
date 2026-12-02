-- 0038_sms_deposits_and_messages.sql
--
-- Two features, one reason to be careful: both of them let something OUTSIDE the
-- app decide what a player sees or gets.
--
--   1. SMS DEPOSITS. Money is confirmed by a text message that arrives on a phone
--      in the shop — not on the player's, not on a server. That text is the only
--      evidence a payment happened, and whoever can make the server believe one
--      can make it credit an account.
--
--   2. MESSAGES. Announcements and individual messages from management, with an
--      unread badge. Low stakes, except that a broadcast goes to every player at
--      once and cannot be recalled.
--
-- ---------------------------------------------------------------------------
-- THE SMS PROBLEM, STATED PLAINLY
-- ---------------------------------------------------------------------------
--
-- A phone forwards "you have received X from Y". The server must decide: credit,
-- or do not. The naive version — "trust the phone, credit whatever the text
-- says" — is a money printer with a delivery mechanism: anyone who learns the
-- endpoint can credit themselves any amount.
--
-- So there are four gates, and every one of them is a place a forged or mistaken
-- message dies:
--
--   1. AUTHENTICITY. The relay signs each forward with a shared secret over the
--      exact bytes. An unsigned request never reaches the parser.
--
--   2. DEDUPLICATION. MTN transaction ids are unique. A replay of a real message
--      finds its id already recorded and does nothing. This is what stops the
--      one genuinely dangerous attack: capturing a real SMS and sending it a
--      thousand times.
--
--   3. ATTRIBUTION. The payer's number must belong to exactly ONE account. Two
--      players with the same number is a state that must never credit, because
--      crediting the wrong person is indistinguishable from stealing from them.
--      No match, or an ambiguous match, goes to a human queue instead.
--
--   4. CEILINGS. A single SMS can credit at most a stated maximum, a player can
--      receive at most a stated amount per day, and a burst that exceeds either
--      stops auto-crediting and starts queueing. A real merchant SMS is rare; a
--      hundred in a minute is an emergency, not business.
--
-- WHAT IS DELIBERATELY NOT AUTOMATIC
--
--   * An ambiguous sender is never resolved automatically — a human decides.
--   * A message that does not parse is never force-parsed — it is stored whole
--     so a person can read it.
--   * Turning auto-credit off (one settings row) makes every message queue,
--     without losing any. The switch is the incident response.
--
-- ---------------------------------------------------------------------------
-- WHY THE RAW SMS IS KEPT
-- ---------------------------------------------------------------------------
--
-- Every received message is stored, credited or not, with the bytes that arrived.
-- When a player says "I sent 50,000 and got nothing", the only useful answer
-- comes from looking at what the phone actually received. A system that keeps
-- only its own conclusions cannot be audited against the thing it concluded from.

-- ===========================================================================
-- Part 1 — SMS deposits
-- ===========================================================================

alter table gaming_settings
  add column if not exists sms_deposit_enabled boolean not null default true;

alter table gaming_settings
  add column if not exists sms_auto_credit boolean not null default true;

-- The most one text message may credit. A merchant payment above this is a
-- business conversation, not an SMS. 2,000,000 UGX = 20,000,000 PX.
alter table gaming_settings
  add column if not exists sms_max_credit_px bigint not null default 20000000
    check (sms_max_credit_px > 0);

-- What one account may receive by SMS in a rolling day before it starts queueing.
alter table gaming_settings
  add column if not exists sms_daily_credit_px bigint not null default 50000000
    check (sms_daily_credit_px >= 0);

comment on column gaming_settings.sms_auto_credit is
  'When false every SMS payment queues for an admin. The incident-response switch.';

/**
 * One row per received SMS, credited or not.
 *
 * `raw` is the text exactly as it arrived. Everything else is what we concluded
 * from it, and the two are stored side by side so a conclusion can be checked
 * against its evidence.
 */
create table if not exists sms_payments (
  id             uuid primary key default uuid_generate_v4(),
  -- The network's transaction id: the dedupe key. Nullable because a message that
  -- failed to parse may have no id we could find — and we still keep it.
  mtn_reference  text,
  -- The number the money came from, normalised to 2567XXXXXXXX. NULL when the
  -- message carried no number, which is the normal case for a merchant till.
  payer_phone    text,
  -- The name MTN printed, e.g. "ALFRED IDUSSO". For a till payment this is the
  -- ONLY identity the message carries, so it is kept and shown rather than
  -- discarded — and it is deliberately not enough to credit on.
  payer_name     text,
  -- Who we believe this is, when the match came from a name rather than a number.
  -- A proposal: an admin confirms it, and nothing auto-credits from it.
  proposed_user_id uuid references profiles(id) on delete set null,
  amount_ugx     bigint,
  -- 'pending'     matched, waiting for a decision (auto-credit off, or over a ceiling)
  -- 'credited'    money is in the player's wallet
  -- 'duplicate'   this transaction id was already handled
  -- 'unmatched'   no account holds that number
  -- 'ambiguous'   more than one account holds that number
  -- 'unparsed'    we could not read an amount or a number out of it
  -- 'rejected'    an admin declined it
  status         text not null default 'pending'
                   check (status in ('pending','credited','duplicate','unmatched',
                                     'ambiguous','unparsed','rejected')),
  user_id        uuid references profiles(id) on delete set null,
  -- why it landed where it did, in words an operator can act on
  reason         text,
  raw            text not null,
  -- where it came from, so two relay phones can be told apart
  relay_id       text,
  received_at    timestamptz not null default now(),
  decided_at     timestamptz,
  decided_by     uuid references profiles(id),
  credited_px    bigint not null default 0
);

-- One transaction id, one credit. The partial index is the replay defence: a
-- replayed message cannot insert a second row, whatever the code above it does.
create unique index if not exists sms_payment_reference_unique
  on sms_payments (mtn_reference)
  where mtn_reference is not null and status <> 'rejected';

create index if not exists sms_payments_recent on sms_payments (received_at desc);
create index if not exists sms_payments_phone on sms_payments (payer_phone);
create index if not exists sms_payments_queue
  on sms_payments (received_at) where status in ('pending','unmatched','ambiguous','unparsed');

alter table sms_payments enable row level security;

-- A player may read the payments that credited THEM: "did my 50,000 arrive" is
-- their question, and the answer is their own row. Nobody sees anyone else's.
drop policy if exists sms_payments_own on sms_payments;
create policy sms_payments_own on sms_payments for select
  to authenticated using (auth.uid() = user_id);

drop policy if exists sms_payments_admin on sms_payments;
create policy sms_payments_admin on sms_payments for select
  to authenticated using (
    exists (select 1 from profiles p where p.id = auth.uid() and p.is_admin)
  );

revoke all on sms_payments from anon, authenticated;
grant select on sms_payments to authenticated;

/**
 * How much this account has been credited by SMS in the last 24 hours.
 *
 * Counts credited rows only. A pending row is not money yet, and counting it
 * would let a flood of uncredited messages exhaust a player's own ceiling.
 */
create or replace function public.sms_received_24h(p_user uuid)
returns bigint
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(credited_px), 0)::bigint
    from sms_payments
   where user_id = p_user
     and status = 'credited'
     and decided_at > now() - interval '24 hours'
$$;

revoke all on function public.sms_received_24h(uuid) from public, anon;
grant execute on function public.sms_received_24h(uuid) to authenticated, service_role;

/**
 * Normalise a Ugandan number to 256XXXXXXXXX.
 *
 * The same number arrives as 0772..., +256772..., 256772... and (in an SMS body)
 * sometimes with spaces or a stray "Tel:" in front. Matching on the raw string
 * would fail for most real players, and failing to match is the difference
 * between a credit and a support ticket.
 */
create or replace function public.normalise_phone(p_raw text)
returns text
language plpgsql
immutable
as $$
declare
  v text := regexp_replace(coalesce(p_raw, ''), '[^0-9]', '', 'g');
begin
  if v = '' then return null; end if;
  if length(v) > 12 and left(v, 3) = '256' then v := left(v, 12); end if;
  if length(v) = 13 and left(v, 4) = '0256' then v := substr(v, 2); end if;
  if left(v, 3) = '256' then return v; end if;
  if left(v, 1) = '0' and length(v) = 10 then return '256' || substr(v, 2); end if;
  if length(v) = 9 then return '256' || v; end if;
  -- Not a shape we recognise: return it unchanged rather than inventing a prefix.
  return v;
end $$;

revoke all on function public.normalise_phone(text) from public;
grant execute on function public.normalise_phone(text) to authenticated, service_role;

/**
 * Record an SMS and decide what to do with it. SERVICE ROLE ONLY.
 *
 * Called by the `sms-relay` function after the signature has been checked. This
 * is the only path by which a text message can become money, and it is not
 * reachable from a browser.
 *
 * Returns a verdict, never just `ok`, because the relay operator needs to know
 * whether a message was credited, queued, or ignored and why.
 */
create or replace function public.record_sms_payment(
  p_mtn_reference text,
  p_payer_phone   text,
  p_amount_ugx    bigint,
  p_raw           text,
  p_relay_id      text default null,
  p_payer_name    text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ref        text := nullif(upper(btrim(coalesce(p_mtn_reference, ''))), '');
  v_phone      text := public.normalise_phone(coalesce(p_payer_phone, ''));
  v_amount     bigint := nullif(p_amount_ugx, 0);
  v_px         bigint;
  v_row        sms_payments;
  v_uid        uuid;
  v_matches    integer;
  v_auto       boolean;
  v_enabled    boolean;
  v_max        bigint;
  v_daily      bigint;
  v_used       bigint;
  v_status     text;
  v_reason     text;
  v_name       text := nullif(upper(btrim(coalesce(p_payer_name, ''))), '');
  v_name_matches integer;
  v_balance    bigint;
  v_after      bigint;
begin
  if coalesce(btrim(p_raw), '') = '' then
    raise exception 'the raw SMS text is required' using errcode = '22023';
  end if;

  select coalesce(sms_deposit_enabled, true), coalesce(sms_auto_credit, true),
         coalesce(sms_max_credit_px, 20000000), coalesce(sms_daily_credit_px, 50000000)
    into v_enabled, v_auto, v_max, v_daily
    from gaming_settings limit 1;

  if not coalesce(v_enabled, true) then
    raise exception 'SMS deposits are switched off' using errcode = '42501';
  end if;

  -- ---- gate 2: replay.
  --
  -- A duplicate is a NO-OP that reports itself. It deliberately does not insert:
  -- the unique index would reject the row anyway (a second row with the same
  -- transaction id is exactly what that index forbids), and a caller that can
  -- make us write a row per replay can fill the table from a loop. The first
  -- delivery is the record; the replay is answered and dropped.
  if v_ref is not null then
    select * into v_row from sms_payments where mtn_reference = v_ref;
    if found then
      return jsonb_build_object(
        'status', 'duplicate',
        'reason', 'that transaction id was already received',
        'original_status', v_row.status
      );
    end if;
  end if;

  -- ---- a message we cannot read is kept, not guessed at.
  --
  -- An amount is still mandatory. An IDENTITY is now either a phone number or a
  -- name: a merchant-till confirmation carries the payer's NAME and no number at
  -- all, which is the format MTN actually sends. Requiring a number here is what
  -- made every real message unparsed.
  if v_amount is null or v_amount <= 0 or (v_phone is null and v_name is null) then
    insert into sms_payments (mtn_reference, payer_phone, payer_name, amount_ugx, status, reason, raw, relay_id)
    values (v_ref, v_phone, v_name, v_amount, 'unparsed',
            'could not read ' ||
              case when v_amount is null or v_amount <= 0 then 'an amount'
                   else 'a payer name or number' end ||
              ' out of the message', p_raw, p_relay_id);
    return jsonb_build_object(
      'status', 'unparsed',
      'reason', 'the message did not contain an amount and a payer name or number'
    );
  end if;

  if v_amount * 10 > v_max then
    insert into sms_payments (mtn_reference, payer_phone, amount_ugx, status, reason, raw, relay_id)
    values (v_ref, v_phone, v_amount, 'pending',
            'above the single-message ceiling — an admin must release it', p_raw, p_relay_id);
    return jsonb_build_object(
      'status', 'pending',
      'reason', 'above the single-message ceiling'
    );
  end if;

  -- ---- gate 3: attribution.
  --
  -- A PHONE NUMBER IS PROOF. A NAME IS A LEAD.
  --
  -- When the message carries the payer's number, exactly one account must hold it
  -- and the payment is then certain. When it carries only a name — which is the
  -- format MTN actually sends for a merchant till — the name is a SUGGESTION and
  -- is never enough to credit on its own.
  --
  -- That is not caution for its own sake. MTN prints the name the PAYER registered
  -- on their own SIM, and nothing verifies it: anyone can register a wallet as
  -- "ALFRED IDUSSO". Names also repeat, and two players genuinely called JOHN
  -- OKETCH are not a hypothesis. Crediting on a name alone would be a way to take
  -- money from a real payment and put it in the wrong balance, with the payer's
  -- own confirmation text as the alibi.
  --
  -- So: a phone match credits; a name match only PROPOSES a player, and the
  -- payment is queued with that proposal attached. An admin confirms in one click.
  if v_phone is not null then
    select count(*) into v_matches
      from profiles p
     where public.normalise_phone(p.phone) = v_phone;

    if v_matches = 0 then
      insert into sms_payments (mtn_reference, payer_phone, payer_name, amount_ugx, status, reason, raw, relay_id)
      values (v_ref, v_phone, v_name, v_amount, 'unmatched',
              'no account holds that number', p_raw, p_relay_id);
      return jsonb_build_object(
        'status', 'unmatched',
        'reason', 'no account holds that number',
        'phone', v_phone
      );
    end if;

    if v_matches > 1 then
      insert into sms_payments (mtn_reference, payer_phone, payer_name, amount_ugx, status, reason, raw, relay_id)
      values (v_ref, v_phone, v_name, v_amount, 'ambiguous',
              format('%s accounts hold that number — an admin must choose', v_matches),
              p_raw, p_relay_id);
      return jsonb_build_object(
        'status', 'ambiguous',
        'reason', format('%s accounts hold that number', v_matches),
        'phone', v_phone
      );
    end if;

    select id into v_uid from profiles p where public.normalise_phone(p.phone) = v_phone limit 1;
  else
    -- Name-only. Count the accounts whose name could be this payer, so the queue
    -- can say "one candidate" rather than making someone type a username.
    select count(*) into v_name_matches
      from profiles p
     where upper(btrim(coalesce(p.display_name, ''))) = v_name
        or upper(btrim(coalesce(p.username, ''))) = v_name;

    select id into v_uid
      from profiles p
     where upper(btrim(coalesce(p.display_name, ''))) = v_name
        or upper(btrim(coalesce(p.username, ''))) = v_name
     order by created_at
     limit 1;

    insert into sms_payments (mtn_reference, payer_phone, payer_name, amount_ugx, status, reason, raw, relay_id, proposed_user_id)
    values (v_ref, null, v_name, v_amount, 'pending',
            case
              when v_name_matches = 0 then 'the message names a payer with no account — an admin must identify them'
              when v_name_matches = 1 then 'matched by name only — a name is not proof, an admin must confirm'
              else format('%s accounts have that name — an admin must choose', v_name_matches)
            end,
            p_raw, p_relay_id,
            case when v_name_matches >= 1 then v_uid end);

    return jsonb_build_object(
      'status', 'pending',
      'reason', case when v_name_matches = 0
                     then 'no account has that name'
                     else 'matched by name only — awaiting confirmation' end,
      'name_matches', v_name_matches
    );
  end if;

  -- A suspended account does not get credited automatically: money arriving for a
  -- suspended player is a conversation, and an admin can still release it.
  if exists (select 1 from profiles where id = v_uid and suspended) then
    insert into sms_payments (mtn_reference, payer_phone, amount_ugx, status, reason, raw, relay_id, user_id)
    values (v_ref, v_phone, v_amount, 'pending', 'that account is suspended', p_raw, p_relay_id, v_uid);
    return jsonb_build_object('status', 'pending', 'reason', 'that account is suspended');
  end if;

  -- ---- gate 4: daily ceiling.
  v_used := public.sms_received_24h(v_uid);
  v_px := v_amount * 10;

  if v_daily > 0 and v_used + v_px > v_daily then
    insert into sms_payments (mtn_reference, payer_phone, amount_ugx, status, reason, raw, relay_id, user_id)
    values (v_ref, v_phone, v_amount, 'pending',
            format('would exceed the daily SMS ceiling (%s of %s used)', v_used, v_daily),
            p_raw, p_relay_id, v_uid);
    return jsonb_build_object('status', 'pending', 'reason', 'daily ceiling reached');
  end if;

  -- ---- auto-credit off means everything queues. Still recorded, still matched.
  if not coalesce(v_auto, true) then
    insert into sms_payments (mtn_reference, payer_phone, amount_ugx, status, reason, raw, relay_id, user_id)
    values (v_ref, v_phone, v_amount, 'pending', 'auto-credit is switched off', p_raw, p_relay_id, v_uid);
    return jsonb_build_object('status', 'pending', 'reason', 'auto-credit is off', 'user', v_uid);
  end if;

  -- ---- credit.
  insert into sms_payments (mtn_reference, payer_phone, amount_ugx, status, user_id, raw, relay_id,
                            decided_at, credited_px)
  values (v_ref, v_phone, v_amount, 'credited', v_uid, p_raw, p_relay_id, now(), v_px)
  returning * into v_row;

  select balance_px into v_balance from wallets where user_id = v_uid for update;
  if v_balance is null then
    update sms_payments set status = 'unparsed', reason = 'that account has no wallet',
           credited_px = 0, decided_at = null where id = v_row.id;
    return jsonb_build_object('status', 'unparsed', 'reason', 'that account has no wallet');
  end if;

  v_after := v_balance + v_px;
  update wallets set balance_px = v_after, updated_at = now() where user_id = v_uid;

  insert into ledger (user_id, kind, delta_px, balance_after, ref, meta)
  values (v_uid, 'adjustment', v_px, v_after, 'sms:' || coalesce(v_ref, v_row.id::text),
          jsonb_build_object(
            'kind', 'deposit',
            'channel', 'sms_relay',
            'currency', 'UGX',
            'amount_ugx', v_amount,
            'payer_phone', v_phone,
            'mtn_reference', v_ref,
            'relay', p_relay_id));

  return jsonb_build_object(
    'status', 'credited',
    'user', v_uid,
    'credited_px', v_px,
    'amount_ugx', v_amount,
    'balance', v_after,
    'reference', v_ref
  );
end $$;

-- The money printer's second handle. service_role only, like the merchant one.
revoke all on function public.record_sms_payment(text, text, bigint, text, text, text)
  from public, anon, authenticated;
grant execute on function public.record_sms_payment(text, text, bigint, text, text, text)
  to service_role;

/**
 * An admin releasing a queued SMS payment. SERVICE ROLE ONLY.
 *
 * The same function a human uses for every case the automatic path refused:
 * over the ceiling, ambiguous number, suspended account, auto-credit off. It
 * takes a player id explicitly, because that is the decision being made.
 */
create or replace function public.release_sms_payment(
  p_id    uuid,
  p_admin uuid,
  p_user  uuid default null,
  p_note  text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row     sms_payments;
  v_uid     uuid := p_user;
  v_px      bigint;
  v_balance bigint;
  v_after   bigint;
begin
  if p_admin is null then
    raise exception 'admin required' using errcode = '28000';
  end if;
  if not exists (select 1 from profiles where id = p_admin and is_admin) then
    raise exception 'admin access required' using errcode = '42501';
  end if;

  select * into v_row from sms_payments where id = p_id for update;
  if not found then raise exception 'no such payment' using errcode = 'P0002'; end if;
  if v_row.status = 'credited' then
    raise exception 'that payment was already credited' using errcode = 'P0001';
  end if;
  if v_row.status = 'rejected' then
    raise exception 'that payment was rejected' using errcode = 'P0001';
  end if;
  if v_row.amount_ugx is null or v_row.amount_ugx <= 0 then
    raise exception 'that message has no usable amount' using errcode = '22023';
  end if;

  -- Whose payment it is, in order of certainty: what the admin said, then the
  -- phone match, then the NAME PROPOSAL. The proposal is last on purpose — it is
  -- the weakest evidence and it is only ever used when a person has pressed
  -- release having seen it on screen. Clearing this by accident credits a name.
  if v_uid is null then v_uid := coalesce(v_row.user_id, v_row.proposed_user_id); end if;
  if v_uid is null then
    raise exception 'choose the player this payment belongs to' using errcode = '22023';
  end if;
  if not exists (select 1 from profiles where id = v_uid) then
    raise exception 'no such player' using errcode = 'P0002';
  end if;

  v_px := v_row.amount_ugx * 10;

  select balance_px into v_balance from wallets where user_id = v_uid for update;
  if v_balance is null then raise exception 'that player has no wallet' using errcode = 'P0002'; end if;
  v_after := v_balance + v_px;
  update wallets set balance_px = v_after, updated_at = now() where user_id = v_uid;

  update sms_payments
     set status = 'credited', user_id = v_uid, credited_px = v_px,
         decided_at = now(), decided_by = p_admin,
         reason = coalesce(nullif(btrim(coalesce(p_note, '')), ''), reason)
   where id = p_id;

  insert into ledger (user_id, kind, delta_px, balance_after, ref, meta)
  values (v_uid, 'adjustment', v_px, v_after, 'sms:' || coalesce(v_row.mtn_reference, v_row.id::text),
          jsonb_build_object(
            'kind', 'deposit',
            'channel', 'sms_relay',
            'released_by', p_admin,
            'currency', 'UGX',
            'amount_ugx', v_row.amount_ugx,
            'payer_phone', v_row.payer_phone,
            'payer_name', v_row.payer_name,
            'matched_by_name', v_row.user_id is null and v_row.proposed_user_id is not null,
            'mtn_reference', v_row.mtn_reference));

  insert into admin_actions (admin_id, action, target_id, detail)
  values (p_admin, 'release_sms_deposit', v_uid,
          jsonb_build_object('sms_payment', p_id, 'amount_ugx', v_row.amount_ugx,
                             'payer_phone', v_row.payer_phone, 'payer_name', v_row.payer_name,
                             'balance_after', v_after));

  return jsonb_build_object(
    'status', 'credited', 'user', v_uid, 'credited_px', v_px, 'balance', v_after
  );
end $$;

revoke all on function public.release_sms_payment(uuid, uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.release_sms_payment(uuid, uuid, uuid, text) to service_role;

/**
 * Reject a queued payment. An audit-shaped "no", not a deletion.
 */
create or replace function public.reject_sms_payment(
  p_id uuid, p_admin uuid, p_reason text
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row    sms_payments;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
begin
  if p_admin is null then
    raise exception 'admin required' using errcode = '28000';
  end if;
  if not exists (select 1 from profiles where id = p_admin and is_admin) then
    raise exception 'admin access required' using errcode = '42501';
  end if;
  if v_reason is null or length(v_reason) < 8 then
    raise exception 'a reason of at least 8 characters is required' using errcode = '22023';
  end if;

  select * into v_row from sms_payments where id = p_id for update;
  if not found then raise exception 'no such payment' using errcode = 'P0002'; end if;
  if v_row.status = 'credited' then
    raise exception 'that payment is already credited; use a reversal' using errcode = 'P0001';
  end if;

  update sms_payments
     set status = 'rejected', decided_at = now(), decided_by = p_admin, reason = v_reason
   where id = p_id;

  insert into admin_actions (admin_id, action, target_id, detail)
  values (p_admin, 'reject_sms_deposit', v_row.user_id,
          jsonb_build_object('sms_payment', p_id, 'reason', v_reason,
                             'payer_phone', v_row.payer_phone,
                             'amount_ugx', v_row.amount_ugx));
end $$;

revoke all on function public.reject_sms_payment(uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.reject_sms_payment(uuid, uuid, text) to service_role;

/** What a player is told to quote. Their own number, normalised for reading. */
create or replace function public.my_pay_reference()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_uid   uuid := auth.uid();
  v_phone text;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  select phone into v_phone from profiles where id = v_uid;
  return jsonb_build_object(
    'phone', v_phone,
    'local', case when v_phone like '256%' then '0' || substr(public.normalise_phone(v_phone), 4)
                  else v_phone end,
    'has_phone', v_phone is not null
  );
end $$;

revoke all on function public.my_pay_reference() from public, anon;
grant execute on function public.my_pay_reference() to authenticated, service_role;

/**
 * The admin queue: everything the automatic path would not decide.
 */
create or replace function public.sms_payment_queue(p_limit integer default 100)
returns table (
  id uuid, mtn_reference text, payer_phone text, payer_name text, amount_ugx bigint,
  status text, reason text, received_at timestamptz, user_id uuid, username text,
  proposed_user_id uuid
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
  -- Qualified through an alias: the OUT columns of a RETURNS TABLE function are
  -- in scope as variables, so a bare `id` here is ambiguous with profiles.id.
  if not exists (select 1 from profiles pr where pr.id = v_uid and pr.is_admin) then
    raise exception 'admin access required' using errcode = '42501';
  end if;

  return query
    select s.id, s.mtn_reference, s.payer_phone, s.payer_name, s.amount_ugx, s.status,
           s.reason, s.received_at, s.user_id,
           coalesce(p.username, pp.username) as username, s.proposed_user_id
      from sms_payments s
      left join profiles p on p.id = s.user_id
      -- When the payment is only PROPOSED, show the person it is proposed for, so
      -- the queue reads "ALFRED IDUSSO → alfred" instead of two unrelated facts.
      left join profiles pp on pp.id = s.proposed_user_id
     where s.status in ('pending','unmatched','ambiguous','unparsed')
     order by s.received_at
     limit greatest(1, least(p_limit, 500));
end $$;

revoke all on function public.sms_payment_queue(integer) from public, anon;
grant execute on function public.sms_payment_queue(integer) to authenticated, service_role;

/**
 * The most recent messages, including the ones that were ignored.
 *
 * For the dry-run screen: an operator pastes a real SMS and can see whether the
 * parser reads it before any money is involved. Reading the parser's opinion of
 * a message that already arrived is how you tune it without gambling.
 */
create or replace function public.sms_payment_log(p_limit integer default 50)
returns table (
  id uuid, mtn_reference text, payer_phone text, amount_ugx bigint, status text,
  reason text, received_at timestamptz, username text, credited_px bigint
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
  if not exists (select 1 from profiles pr where pr.id = v_uid and pr.is_admin) then
    raise exception 'admin access required' using errcode = '42501';
  end if;

  return query
    select s.id, s.mtn_reference, s.payer_phone, s.amount_ugx, s.status, s.reason,
           s.received_at, p.username, s.credited_px
      from sms_payments s
      left join profiles p on p.id = s.user_id
     order by s.received_at desc
     limit greatest(1, least(p_limit, 500));
end $$;

revoke all on function public.sms_payment_log(integer) from public, anon;
grant execute on function public.sms_payment_log(integer) to authenticated, service_role;

-- ===========================================================================
-- Part 2 — messages and broadcasts
-- ===========================================================================

/**
 * An announcement, or a message to one player.
 *
 * `audience` is 'all' or 'user'. A broadcast is one row plus one read-marker per
 * player who has opened it, rather than N rows — sending to 20,000 players should
 * not be 20,000 inserts, and "who has read this" is a question about the marker
 * table either way.
 */
create table if not exists player_messages (
  id         uuid primary key default uuid_generate_v4(),
  -- 'all' = every player, 'user' = one player
  audience   text not null default 'all' check (audience in ('all','user')),
  user_id    uuid references profiles(id) on delete cascade,
  title      text not null check (char_length(btrim(title)) between 1 and 120),
  body       text not null check (char_length(btrim(body)) between 1 and 2000),
  -- 'info' | 'success' | 'warning' | 'urgent' — the last renders red
  tone       text not null default 'info' check (tone in ('info','success','warning','urgent')),
  -- optional in-app destination, e.g. 'deposit' or 'float'
  link       text,
  created_by uuid references profiles(id),
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  -- soft delete: a sent broadcast is a thing people read, not a draft
  withdrawn_at timestamptz,
  constraint message_target check (
    (audience = 'all' and user_id is null) or (audience = 'user' and user_id is not null)
  )
);

create index if not exists player_messages_recent on player_messages (created_at desc);
create index if not exists player_messages_user on player_messages (user_id, created_at desc);

alter table player_messages enable row level security;

/**
 * Who has read what.
 *
 * One row per player per message, written when the player opens the list or the
 * message. The unique index means a double-open cannot inflate a read count.
 */
create table if not exists player_message_reads (
  message_id uuid not null references player_messages(id) on delete cascade,
  user_id    uuid not null references profiles(id) on delete cascade,
  read_at    timestamptz not null default now(),
  primary key (message_id, user_id)
);

alter table player_message_reads enable row level security;

revoke all on player_messages, player_message_reads from anon, authenticated;
grant select on player_messages to authenticated;
grant select on player_message_reads to authenticated;

/**
 * What this player should see, unread first.
 *
 * Returns `unread` because the badge is the point: a message nobody notices is
 * a message that was not sent.
 */
create or replace function public.my_messages(p_limit integer default 50)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_rows jsonb;
  v_unread integer;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  with visible as (
    select m.*
      from player_messages m
     where m.withdrawn_at is null
       and (m.expires_at is null or m.expires_at > now())
       and (m.audience = 'all' or m.user_id = v_uid)
  )
  select coalesce(jsonb_agg(x order by x.created_at desc), '[]'::jsonb),
         count(*) filter (where not x.read)
    into v_rows, v_unread
    from (
      select v.id, v.title, v.body, v.tone, v.link, v.created_at,
             (r.user_id is not null) as read
        from visible v
        left join player_message_reads r
               on r.message_id = v.id and r.user_id = v_uid
       order by v.created_at desc
       limit greatest(1, least(p_limit, 200))
    ) x;

  return jsonb_build_object('unread', coalesce(v_unread, 0), 'messages', coalesce(v_rows, '[]'::jsonb));
end $$;

revoke all on function public.my_messages(integer) from public, anon;
grant execute on function public.my_messages(integer) to authenticated, service_role;

/** Just the badge count — cheap enough to poll. */
create or replace function public.my_unread_messages()
returns integer
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_n   integer;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  select count(*) into v_n
    from player_messages m
   where m.withdrawn_at is null
     and (m.expires_at is null or m.expires_at > now())
     and (m.audience = 'all' or m.user_id = v_uid)
     and not exists (
       select 1 from player_message_reads r
        where r.message_id = m.id and r.user_id = v_uid
     );

  return coalesce(v_n, 0);
end $$;

revoke all on function public.my_unread_messages() from public, anon;
grant execute on function public.my_unread_messages() to authenticated, service_role;

/** Mark one message read. Idempotent; opening twice changes nothing. */
create or replace function public.mark_message_read(p_id uuid)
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

  if not exists (
    select 1 from player_messages
     where id = p_id and withdrawn_at is null
       and (audience = 'all' or user_id = v_uid)
  ) then
    raise exception 'no such message' using errcode = 'P0002';
  end if;

  insert into player_message_reads (message_id, user_id)
  values (p_id, v_uid)
  on conflict (message_id, user_id) do nothing;
end $$;

revoke all on function public.mark_message_read(uuid) from public, anon;
grant execute on function public.mark_message_read(uuid) to authenticated, service_role;

/** Mark every visible message read, for "mark all read". */
create or replace function public.mark_all_messages_read()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_n   integer;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  insert into player_message_reads (message_id, user_id)
  select m.id, v_uid
    from player_messages m
   where m.withdrawn_at is null
     and (m.expires_at is null or m.expires_at > now())
     and (m.audience = 'all' or m.user_id = v_uid)
  on conflict (message_id, user_id) do nothing;

  get diagnostics v_n = row_count;
  return coalesce(v_n, 0);
end $$;

revoke all on function public.mark_all_messages_read() from public, anon;
grant execute on function public.mark_all_messages_read() to authenticated, service_role;

/**
 * Send a message. SERVICE ROLE ONLY, via admin-ops.
 *
 * A broadcast is irreversible the moment it lands: every player's phone buzzes.
 * So the guards are about the mistakes that cannot be taken back — an empty
 * body, a broadcast where a single player was meant, an audience of one with no
 * recipient chosen.
 */
create or replace function public.send_message(
  p_admin    uuid,
  p_title    text,
  p_body     text,
  p_audience text default 'all',
  p_user     uuid default null,
  p_tone     text default 'info',
  p_link     text default null,
  p_expires_hours integer default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_title text := btrim(coalesce(p_title, ''));
  v_body  text := btrim(coalesce(p_body, ''));
  v_tone  text := coalesce(nullif(btrim(p_tone), ''), 'info');
  v_admin uuid;
  v_row   player_messages;
  v_recipients integer;
begin
  -- The sender is the CALLER, never a parameter.
  --
  -- This function is service definer and reachable by `authenticated`, so a
  -- p_admin argument is an identity a browser supplies about itself — and any
  -- player could pass an admin's id and broadcast to every account. Taking the
  -- id from the session is the difference between "an operator can send" and
  -- "anyone can send as an operator". The parameter is kept for the edge
  -- function's service_role call and is ignored otherwise.
  --
  -- Only session_user is trustworthy here: current_setting('role') and the
  -- request JWT claims are both things a caller can influence, whereas
  -- session_user is set by the connection. A browser cannot make itself
  -- service_role.
  if session_user = 'service_role' then
    v_admin := coalesce(p_admin, auth.uid());
  else
    v_admin := auth.uid();
  end if;

  if v_admin is null then
    raise exception 'admin required' using errcode = '28000';
  end if;
  if not exists (select 1 from profiles pr where pr.id = v_admin and pr.is_admin) then
    raise exception 'admin access required' using errcode = '42501';
  end if;

  if v_title = '' then
    raise exception 'a title is required' using errcode = '22023';
  end if;
  if v_body = '' then
    raise exception 'a message body is required' using errcode = '22023';
  end if;
  if v_tone not in ('info','success','warning','urgent') then
    raise exception 'unknown tone %', v_tone using errcode = '22023';
  end if;
  if p_audience not in ('all','user') then
    raise exception 'audience must be all or user' using errcode = '22023';
  end if;
  if p_audience = 'user' and p_user is null then
    raise exception 'choose the player this message goes to' using errcode = '22023';
  end if;
  if p_audience = 'user' and not exists (select 1 from profiles where id = p_user) then
    raise exception 'no such player' using errcode = 'P0002';
  end if;

  insert into player_messages (audience, user_id, title, body, tone, link, created_by, expires_at)
  values (p_audience, case when p_audience = 'user' then p_user end,
          v_title, v_body, v_tone, nullif(btrim(coalesce(p_link, '')), ''), v_admin,
          case when p_expires_hours is null then null
               else now() + make_interval(hours => greatest(p_expires_hours, 1)) end)
  returning * into v_row;

  select count(*) into v_recipients
    from profiles
   where p_audience = 'all' or id = p_user;

  insert into admin_actions (admin_id, action, target_id, detail)
  values (v_admin, 'send_message', case when p_audience = 'user' then p_user end,
          jsonb_build_object('message', v_row.id, 'audience', p_audience,
                             'tone', v_tone, 'recipients', v_recipients,
                             'title', v_title));

  return jsonb_build_object(
    'id', v_row.id, 'audience', p_audience, 'tone', v_tone,
    'recipients', v_recipients, 'created_at', v_row.created_at
  );
end $$;

revoke all on function public.send_message(uuid, text, text, text, uuid, text, text, integer)
  from public, anon, authenticated;
grant execute on function public.send_message(uuid, text, text, text, uuid, text, text, integer)
  to service_role;

/** Take a message back. It stops being visible; the row stays as history. */
create or replace function public.withdraw_message(p_id uuid, p_admin uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row player_messages;
begin
  if p_admin is null then
    raise exception 'admin required' using errcode = '28000';
  end if;
  if not exists (select 1 from profiles where id = p_admin and is_admin) then
    raise exception 'admin access required' using errcode = '42501';
  end if;

  select * into v_row from player_messages where id = p_id for update;
  if not found then raise exception 'no such message' using errcode = 'P0002'; end if;
  if v_row.withdrawn_at is not null then
    raise exception 'that message was already withdrawn' using errcode = 'P0001';
  end if;

  update player_messages set withdrawn_at = now() where id = p_id;

  insert into admin_actions (admin_id, action, target_id, detail)
  values (p_admin, 'withdraw_message', v_row.user_id,
          jsonb_build_object('message', p_id, 'title', v_row.title, 'audience', v_row.audience));
end $$;

revoke all on function public.withdraw_message(uuid, uuid) from public, anon, authenticated;
grant execute on function public.withdraw_message(uuid, uuid) to service_role;

/** The admin's own list: what was sent, and how many have read it. */
create or replace function public.message_log(p_limit integer default 50)
returns table (
  id uuid, title text, body text, tone text, audience text, username text,
  created_at timestamptz, withdrawn_at timestamptz, read_count bigint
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
  if not exists (select 1 from profiles pr where pr.id = v_uid and pr.is_admin) then
    raise exception 'admin access required' using errcode = '42501';
  end if;

  return query
    select m.id, m.title, m.body, m.tone, m.audience, p.username, m.created_at,
           m.withdrawn_at,
           (select count(*) from player_message_reads r where r.message_id = m.id)
      from player_messages m
      left join profiles p on p.id = m.user_id
     order by m.created_at desc
     limit greatest(1, least(p_limit, 200));
end $$;

revoke all on function public.message_log(integer) from public, anon;
grant execute on function public.message_log(integer) to authenticated, service_role;

-- ===========================================================================
-- Deposits come before withdrawals
-- ===========================================================================
--
-- A player cannot cash out until they have funded the account at least once.
--
-- WHY A TRIGGER, AND NOT A CHECK IN THE UI
--
-- The screen already disables the button, but a disabled button is presentation.
-- `request_cashout` is a security-definer function reachable by any signed-in
-- player, and the cashouts table is written from more than one path. A rule that
-- lives only in React is a rule that the second path does not know about.
--
-- WHAT COUNTS AS A DEPOSIT
--
-- ANY of the three routes real money can arrive by:
--
--   1. a merchant deposit credited by an admin (0037),
--   2. an SMS-relayed payment credited automatically,
--   3. a GATEWAY deposit — the rail that was live before the merchant code.
--
-- The third one is not theoretical. Four real deposits went through the gateway
-- before it was retired, all by one player. A rule that knew only about the two
-- new routes would lock out the only person who had actually funded an account,
-- which is precisely backwards: the honest player punished, the free-credit farm
-- unaffected.
--
-- Play credit, bonuses, rain, free spins and admin adjustments are NOT deposits —
-- otherwise an account that has only ever been given credit could drain the float
-- in cash, which is the whole thing this rule exists to prevent.
--
-- Existing players are not stranded by this: a cashout already in flight is not
-- affected (the trigger fires on INSERT only), and the admin can still credit a
-- merchant deposit for anyone who has paid.
create or replace function public.require_deposit_before_cashout()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Only a player inserting their own request is gated. An admin acting through
  -- the settle path updates rows rather than inserting them, and service_role is
  -- the platform, not a player.
  if session_user = 'service_role' then
    return new;
  end if;

  if not exists (
    select 1 from merchant_deposits d
     where d.user_id = new.user_id and d.status = 'credited'
  ) and not exists (
    select 1 from sms_payments s
     where s.user_id = new.user_id and s.status = 'credited'
  ) and not exists (
    -- A gateway deposit. Matched on the ledger's own marker: the ledger is what
    -- records money that actually arrived, and unlike a deposits table it cannot
    -- be edited after the fact.
    select 1 from ledger l
     where l.user_id = new.user_id
       and l.kind = 'adjustment'
       and l.meta->>'kind' = 'deposit'
  ) then
    -- The message is shown verbatim to the player, so it names the next step
    -- rather than the rule they broke.
    raise exception 'Deposit before you can withdraw. Pay the merchant number from the Deposit screen first.'
      using errcode = '42501';
  end if;

  return new;
end;
$$;

drop trigger if exists cashout_requires_deposit on cashouts;
create trigger cashout_requires_deposit
  before insert on cashouts
  for each row execute function public.require_deposit_before_cashout();
