-- Every account is bound to one device, not only the Team Leader.
-- The earlier device migration is already applied; this file only replaces functions and
-- fills bound_device_key. It is not applied to production from here.

-- 1. Sign-in: first device wins for every role. A second device is refused.
--    The Team Leader can still replace their own binding (p_replace). Members cannot.
create or replace function public.register_device(
  p_device_key  text,
  p_model       text default null,
  p_os_name     text default null,
  p_os_version  text default null,
  p_app_version text default null,
  p_place       text default null,
  p_replace     boolean default false
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid     uuid := auth.uid();
  v_team    uuid;
  v_role    text;
  v_bound   text;
  v_session text := nullif(auth.jwt()->>'session_id', '');
  v_key     text := nullif(trim(coalesce(p_device_key, '')), '');
  v_id      uuid;
  v_other   uuid;
begin
  if v_uid is null then
    raise exception 'Not signed in';
  end if;
  if v_session is null then
    raise exception 'This sign-in has no session';
  end if;
  if v_key is null or length(v_key) < 8 or length(v_key) > 80 then
    raise exception 'This device could not be recognised';
  end if;
  select team_id, role::text, bound_device_key into v_team, v_role, v_bound
    from public.profiles where id = v_uid and is_active;
  if v_team is null or v_role is null then
    raise exception 'Your account cannot sign in on a device';
  end if;

  if v_bound is not null and v_bound <> v_key then
    if v_role = 'owner' and coalesce(p_replace, false) then
      update public.member_devices
         set revoked_at = now()
       where user_id = v_uid and device_key is distinct from v_key and revoked_at is null;
      for v_other in
        select id from public.member_devices where user_id = v_uid and device_key is distinct from v_key
      loop
        perform private.revoke_device_sessions(v_other);
      end loop;
      update public.profiles set bound_device_key = v_key where id = v_uid;
    elsif v_role = 'owner' then
      return jsonb_build_object('ok', false, 'code', 'replace_required');
    else
      return jsonb_build_object('ok', false, 'code', 'bound_elsewhere');
    end if;
  elsif v_bound is null then
    update public.profiles set bound_device_key = v_key where id = v_uid;
  end if;

  if exists (
    select 1 from public.device_sessions where session_id = v_session and revoked_at is not null
  ) then
    return jsonb_build_object('ok', false, 'code', 'revoked');
  end if;

  insert into public.member_devices (
    team_id, user_id, device_key, model, os_name, os_version, app_version, ip, place,
    signed_in_at, last_seen_at, revoked_at
  ) values (
    v_team, v_uid, v_key,
    nullif(left(trim(coalesce(p_model, '')), 80), ''),
    nullif(left(trim(coalesce(p_os_name, '')), 40), ''),
    nullif(left(trim(coalesce(p_os_version, '')), 40), ''),
    nullif(left(trim(coalesce(p_app_version, '')), 40), ''),
    private.request_ip(),
    nullif(left(trim(coalesce(p_place, '')), 120), ''),
    now(), now(), null
  )
  on conflict (user_id, device_key) do update set
    team_id = excluded.team_id,
    model = coalesce(excluded.model, public.member_devices.model),
    os_name = coalesce(excluded.os_name, public.member_devices.os_name),
    os_version = coalesce(excluded.os_version, public.member_devices.os_version),
    app_version = coalesce(excluded.app_version, public.member_devices.app_version),
    ip = coalesce(excluded.ip, public.member_devices.ip),
    place = coalesce(excluded.place, public.member_devices.place),
    last_seen_at = now(),
    revoked_at = null
  returning id into v_id;

  update public.device_sessions
     set revoked_at = coalesce(revoked_at, now())
   where device_id = v_id and session_id <> v_session and revoked_at is null;

  insert into public.device_sessions (session_id, device_id, user_id)
  values (v_session, v_id, v_uid)
  on conflict (session_id) do update set
    device_id = excluded.device_id,
    revoked_at = null;

  return jsonb_build_object('ok', true);
end $$;

-- 2. Stock changes: any role, not only the Team Leader, must be on the bound device.
create or replace function private.reject_blocked_device() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_uid     uuid := auth.uid();
  v_session text := nullif(auth.jwt()->>'session_id', '');
  v_role    text;
  v_bound   text;
  v_key     text;
  v_revoked timestamptz;
begin
  if v_uid is null or v_session is null then
    return new;
  end if;
  select role::text, bound_device_key into v_role, v_bound from public.profiles where id = v_uid;
  select d.device_key, s.revoked_at into v_key, v_revoked
    from public.device_sessions s
    join public.member_devices d on d.id = s.device_id
   where s.session_id = v_session and s.user_id = v_uid;
  if v_revoked is not null then
    raise exception 'This device was signed out by the Team Leader. Sign in again if you are allowed to.';
  end if;
  if v_bound is not null and v_key is null then
    raise exception 'This sign-in is not registered on a device yet.';
  end if;
  if v_bound is not null and v_key <> v_bound then
    if v_role = 'owner' then
      raise exception 'The Team Leader account is bound to another device.';
    else
      raise exception 'This account is registered to another device. Ask the owner to release it.';
    end if;
  end if;
  return new;
end $$;
-- The trigger runs as the function owner. App roles do not call it.
revoke all on function private.reject_blocked_device() from public, anon, authenticated;

-- 3. Team Leader releases a member (or another device) so that account can bind a new phone.
--    The Team Leader's own phone still uses release_owner_device.
create function public.release_member_device(p_user_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_team uuid := public.my_team();
  v_id   uuid;
begin
  if v_team is null or not public.has_role('owner') then
    raise exception 'Only the Team Leader can release a device';
  end if;
  if p_user_id = auth.uid() then
    raise exception 'Use the release on this phone to unbind your own account';
  end if;
  select id into v_id from public.profiles where id = p_user_id and team_id = v_team;
  if v_id is null then
    raise exception 'That account is not in your team';
  end if;
  update public.profiles set bound_device_key = null where id = v_id;
  update public.member_devices set revoked_at = coalesce(revoked_at, now()) where user_id = v_id;
  update public.device_sessions set revoked_at = coalesce(revoked_at, now()) where user_id = v_id;
end $$;
revoke all on function public.release_member_device(uuid) from public, anon;
grant execute on function public.release_member_device(uuid) to authenticated;

-- 4. Accounts that already signed in on more than one phone: keep the device that was
--    active most recently (and not signed out). Other phones are signed out.
--    A Team Leader who already has a bound device is left as they are.
update public.profiles p
   set bound_device_key = d.device_key
  from (
    select distinct on (user_id) user_id, device_key
      from public.member_devices
     where revoked_at is null
     order by user_id, last_seen_at desc
  ) d
 where p.id = d.user_id
   and p.bound_device_key is null;

update public.member_devices m
   set revoked_at = now()
  from public.profiles p
 where p.id = m.user_id
   and p.bound_device_key is not null
   and m.device_key is distinct from p.bound_device_key
   and m.revoked_at is null;

update public.device_sessions s
   set revoked_at = coalesce(s.revoked_at, now())
  from public.member_devices m
  join public.profiles p on p.id = m.user_id
 where s.device_id = m.id
   and m.device_key is distinct from p.bound_device_key
   and s.revoked_at is null;
