-- 0049_send_message_service_role_identity.sql
--
-- "Messaged to players failed with admin required."
--
-- THE BUG. `send_message` decided where the admin identity came from by testing
-- `session_user = 'service_role'`:
--
--     if session_user = 'service_role' then v_admin := coalesce(p_admin, auth.uid());
--     else                                v_admin := auth.uid();
--     end if;
--
-- `session_user` is the role the connection LOGGED IN as, not the role in effect.
-- PostgREST logs in as `authenticator` and then does `SET ROLE service_role`, so
-- session_user is `authenticator` (or `postgres` from the SQL API) and is NEVER
-- `service_role`. The test was therefore always false:
--
--     v_admin := auth.uid()  -- null: a service-role call carries no end-user JWT
--     -> raise 'admin required' (28000)
--
-- Reproduced against the live database by connecting as `authenticator`, setting
-- role to service_role, and calling the function: current_user = service_role,
-- session_user = postgres, error = admin required, SQLSTATE 28000. Every message an
-- admin tried to send failed this way; player_messages was empty because none ever
-- got through.
--
-- WHY THE ORIGINAL COMMENT WAS WRONG, AND WHAT ACTUALLY KEEPS THIS SAFE.
--
-- The comment said only session_user is trustworthy, because "a p_admin argument is
-- an identity a browser supplies about itself". That reasoning is right in general
-- and wrong here, and it is worth stating why rather than just deleting it:
--
--   * the defence that matters is the GRANT. EXECUTE is service_role only — revoked
--     from public, anon and authenticated — so a browser cannot call this function
--     at all, and therefore cannot pass a p_admin of its own. Verified on the live
--     database: authenticated cannot execute, service_role can.
--   * `is_admin` is still checked below, every call. p_admin being present is not
--     the same as p_admin being an admin, and that check is not optional.
--   * an end-user token, when there is one, WINS over p_admin. So if the grant were
--     ever widened by mistake, a player would still be able to write only as
--     themselves.
--
-- Defence in depth: the grant, the is_admin check, and auth.uid() precedence. The
-- session_user test contributed none of those and broke the only caller that exists.
--
-- This is the same class of mistake as the claim route's old "a service-key call
-- carries no sub" bug: an identity assumption that is silently false on the server
-- path. It failed loudly here, which is the only reason it was noticed.

create or replace function public.send_message(
  p_admin uuid,
  p_title text,
  p_body text,
  p_audience text default 'all',
  p_user uuid default null,
  p_tone text default 'info',
  p_link text default null,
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
  -- An end-user token wins; otherwise the server-supplied id stands in for it.
  -- NOT a session_user test: that is the login role and is never service_role.
  v_admin := coalesce(auth.uid(), p_admin);

  if v_admin is null then
    raise exception 'admin required (no identity on this call: no end-user token and no p_admin)'
      using errcode = '28000';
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

-- Unchanged, and load-bearing for the fix above: the browser cannot call this, so it
-- cannot name its own author.
revoke all on function public.send_message(uuid, text, text, text, uuid, text, text, integer)
  from public, anon, authenticated;
grant execute on function public.send_message(uuid, text, text, text, uuid, text, text, integer)
  to service_role;
