-- ============================================================================
-- 0030 — the float ledger
-- ============================================================================
--
-- THE ASK
--
--   "There should be a ledger on the admin page for all the floats lent to
--    players with dates and times."
--
-- WHAT THIS IS
--
-- One call that returns every float the house has ever lent, newest first, with
-- the dates that matter and the money that can go wrong. It exists because the
-- `floats` table is readable only by the service role — the admin console cannot
-- see it from the browser at all, and "how much have we lent and how much is
-- still out" was a question nobody could answer without a SQL console.
--
-- WHY A FUNCTION AND NOT FOUR QUERIES IN THE UI
--
--   * The ageing bucket, the outstanding balance and the levy are three different
--     calculations, and they must agree with `float_offer()` and
--     `request_cashout()`. One definition, in the database, is the only way that
--     stays true after the next change.
--   * `outstanding` is NOT `owed - repaid`. `owed` only grows when a levy is
--     *charged*; `float_accrued_levy()` is what has accrued since the last charge.
--     A ledger that forgot the live accrual would understate what players owe at
--     exactly the moment it matters.
--
-- ACCESS
--
-- Callable by `authenticated`, but the FIRST thing it does is check that the
-- caller is an admin, and it raises otherwise. The guard lives in the database
-- rather than only in the edge function for a practical reason: the admin console
-- can then read this with a plain `supabase.rpc()` and no deploy is needed for a
-- read-only screen. A guard in the function cannot be bypassed by calling the
-- function a different way, which is not something that can be said of a route
-- check.
--
-- The function takes no user id and returns every player's borrowing: a
-- fleet-wide view of who is in debt to the house. That is why the guard is not
-- optional and why `anon` remains revoked.
-- ============================================================================

-- --------------------------------------------------------------- 6% of what --
/**
 * The live outstanding balance on a float: what is still owed, plus the levy
 * that has accrued since it was last charged.
 *
 * The same expression `request_cashout()` and `float_offer()` use. Kept here so
 * the admin ledger cannot drift from the cashout gate.
 */
create or replace function public.float_outstanding(p_float uuid)
returns bigint
language sql
stable
security definer
set search_path = public
as $$
  select greatest(
    (select f.owed - f.repaid from floats f where f.id = p_float), 0
  ) + coalesce(public.float_accrued_levy(p_float), 0)
$$;

revoke all on function public.float_outstanding(uuid) from public, anon, authenticated;
grant execute on function public.float_outstanding(uuid) to service_role;

-- ------------------------------------------------------------- the ledger --
/**
 * Every float, with the timeline and the money.
 *
 * `p_status` filters to 'active' / 'settled' / 'written_off'; null returns all.
 * `p_search` matches a username, case-insensitively, because the question an
 * operator actually arrives with is usually "what is <player> doing".
 *
 * The `age_hours` field is what the ageing column sorts and colours on: a float
 * that is 30 hours old with 4,000 still owed has been in default for six hours,
 * and that number should be visible without arithmetic.
 */
create or replace function public.admin_float_ledger(
  p_status text default null,
  p_search text default null,
  p_limit  int  default 200
) returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_limit int := greatest(1, least(coalesce(p_limit, 200), 500));
  v_uid   uuid := auth.uid();
begin
  -- The guard, first. A non-admin caller gets nothing at all — not an empty
  -- list, which would leak that the function exists and is answering.
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  if not exists (select 1 from profiles where id = v_uid and is_admin) then
    raise exception 'admin access required' using errcode = '42501';
  end if;

  if p_status is not null and p_status not in ('active', 'settled', 'written_off') then
    raise exception 'unknown float status: %', p_status using errcode = '22023';
  end if;

  return jsonb_build_object(
    'rows', coalesce((
      select jsonb_agg(row_to_json(t)::jsonb order by t.issued_at desc)
      from (
        select
          f.id,
          p.username,
          f.user_id,
          f.status,
          f.principal,
          f.owed,
          f.repaid,
          f.fee_paid,
          -- what is still owed right now, levy included
          public.float_outstanding(f.id) as outstanding,
          -- how much of the principal came back: 0..1, for a progress bar
          case when f.principal > 0
               then round(least(f.repaid::numeric / f.principal, 1.0), 4)
               else 0 end as repaid_ratio,
          f.issued_at,
          f.due_at,
          f.settled_at,
          -- hours since issue, and how far past the 24-hour window
          round(extract(epoch from (now() - f.issued_at)) / 3600.0, 1) as age_hours,
          case when f.status = 'active' and now() > f.due_at
               then round(extract(epoch from (now() - f.due_at)) / 3600.0, 1)
               else 0 end as hours_overdue,
          -- the instalment plan, so the ledger shows whether the repayments were
          -- actually made on time rather than only the total
          (select coalesce(jsonb_agg(jsonb_build_object(
                    'n', i.n, 'due_at', i.due_at, 'amount', i.amount, 'paid', i.paid
                  ) order by i.n), '[]'::jsonb)
             from float_installments i where i.float_id = f.id) as installments
        from floats f
        join profiles p on p.id = f.user_id
        where (p_status is null or f.status = p_status)
          and (p_search is null or p_search = ''
               or p.username ilike '%' || btrim(p_search) || '%')
        order by f.issued_at desc
        limit v_limit
      ) t
    ), '[]'::jsonb),

    -- the totals, over ALL floats that match the filter rather than the page, so
    -- a 500-row cap never makes the book look smaller than it is
    'totals', (
      select jsonb_build_object(
        'count', count(*),
        'active', count(*) filter (where f.status = 'active'),
        'settled', count(*) filter (where f.status = 'settled'),
        'written_off', count(*) filter (where f.status = 'written_off'),
        'lent_total', coalesce(sum(f.principal), 0),
        'repaid_total', coalesce(sum(f.repaid), 0),
        'levies_total', coalesce(sum(f.fee_paid), 0),
        -- still at risk, including live accrual
        'outstanding_total', coalesce(sum(public.float_outstanding(f.id)), 0),
        'overdue_now', count(*) filter (
          where f.status = 'active' and now() > f.due_at
        ),
        'oldest_active_hours',
          coalesce(round(max(extract(epoch from (now() - f.issued_at)) / 3600.0)
                    filter (where f.status = 'active'), 1), 0)
      )
      from floats f
      join profiles p on p.id = f.user_id
      where (p_status is null or f.status = p_status)
        and (p_search is null or p_search = ''
             or p.username ilike '%' || btrim(p_search) || '%')
    )
  );
end $$;

revoke all on function public.admin_float_ledger(text, text, int) from public, anon;
grant execute on function public.admin_float_ledger(text, text, int) to authenticated, service_role;

comment on function public.admin_float_ledger(text, text, int) is
  'Admin float ledger: every loan with issue/due/settled times, live outstanding balance and instalment history. Raises for non-admin callers.';
