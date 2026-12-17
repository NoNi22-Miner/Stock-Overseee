-- Web browser sessions without consuming the single-phone device slot,
-- plus automatic server-side audit tagging ("Updated with WEB") on Web stock writes.
--
-- Keeps mobile security strict:
--   - Android / iOS apps remain 1 bound phone per Stock Overseee + 1 bound phone per OverCam.
--   - Desktop / PC Web logins (os_name = 'web') do not touch bound_device_key or bound_camera_device_key,
--     and never sign out the bound mobile device.
--   - Every insert/update from a Web session automatically stamps "Updated with WEB" into note / receive_note / resolution_note
--     without polluting catalog products.grade_note.

-- 1. Web note helpers + protect products.grade_note from Web tag pollution
create or replace function private.append_web_note(p_note text)
returns text
language sql
immutable
as $$
  select case
    when nullif(trim(coalesce(p_note, '')), '') is null then 'Updated with WEB'
    when position('updated with web' in lower(p_note)) > 0 then trim(p_note)
    else trim(p_note) || ' · Updated with WEB'
  end;
$$;
revoke all on function private.append_web_note(text) from public, anon, authenticated;

create or replace function private.strip_web_note(p_note text)
returns text
language sql
immutable
as $$
  select nullif(
    trim(
      regexp_replace(
        coalesce(p_note, ''),
        '(?:\s*·\s*Updated with WEB|\yUpdated with WEB\y(?:\s*·\s*)?)',
        '',
        'gi'
      )
    ),
    ''
  );
$$;
revoke all on function private.strip_web_note(text) from public, anon, authenticated;

create or replace function private.remember_grade_note(p_product_id uuid, p_note text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_note text := left(private.strip_web_note(p_note), 400);
begin
  if v_note is null then
    return;
  end if;
  update public.products
     set grade_note = v_note
   where id = p_product_id and grade_note is null;
end $$;
revoke all on function private.remember_grade_note(uuid, text) from public, anon, authenticated;

create or replace function private.is_web_session()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.device_sessions s
      join public.member_devices d on d.id = s.device_id
     where s.session_id = nullif(auth.jwt()->>'session_id', '')
       and s.user_id = auth.uid()
       and s.revoked_at is null
       and d.revoked_at is null
       and lower(coalesce(d.os_name, '')) = 'web'
  );
$$;
revoke all on function private.is_web_session() from public, anon, authenticated;

-- 2. Update register_device: exempt Web from single-phone bound_device_key locking
create or replace function public.register_device(
  p_device_key  text,
  p_model       text default null,
  p_os_name     text default null,
  p_os_version  text default null,
  p_app_version text default null,
  p_place       text default null,
  p_replace     boolean default false
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid     uuid := auth.uid();
  v_team    uuid;
  v_role    text;
  v_bound   text;
  v_session text := nullif(auth.jwt()->>'session_id', '');
  v_raw_key text := nullif(trim(coalesce(p_device_key, '')), '');
  v_is_web  boolean := lower(trim(coalesce(p_os_name, ''))) = 'web';
  v_key     text;
  v_id      uuid;
  v_other   uuid;
begin
  if v_uid is null then
    raise exception 'Not signed in';
  end if;
  if v_session is null then
    raise exception 'This sign-in has no session';
  end if;
  if v_raw_key is null or length(v_raw_key) < 8 or length(v_raw_key) > 80 then
    raise exception 'This device could not be recognised';
  end if;

  if v_is_web then
    v_key := case when v_raw_key like 'web-%' then v_raw_key else left('web-' || v_raw_key, 80) end;
  else
    v_key := v_raw_key;
  end if;

  select team_id, role::text, bound_device_key into v_team, v_role, v_bound
    from public.profiles where id = v_uid and is_active;
  if v_team is null or v_role is null then
    raise exception 'Your account cannot sign in on a device';
  end if;

  if not v_is_web then
    if v_bound is not null and v_bound <> v_key then
      if v_role = 'owner' and coalesce(p_replace, false) then
        update public.member_devices
           set revoked_at = now()
         where user_id = v_uid and app_kind = 'stock_oversee'
           and lower(coalesce(os_name, '')) <> 'web'
           and device_key is distinct from v_key and revoked_at is null;
        for v_other in
          select id from public.member_devices
           where user_id = v_uid and app_kind = 'stock_oversee'
             and lower(coalesce(os_name, '')) <> 'web'
             and device_key is distinct from v_key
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
  end if;

  if exists (
    select 1 from public.device_sessions where session_id = v_session and revoked_at is not null
  ) then
    return jsonb_build_object('ok', false, 'code', 'revoked');
  end if;

  insert into public.member_devices (
    team_id, user_id, app_kind, device_key, model, os_name, os_version, app_version, ip, place,
    signed_in_at, last_seen_at, revoked_at
  ) values (
    v_team, v_uid, 'stock_oversee', v_key,
    nullif(left(trim(coalesce(p_model, '')), 80), ''),
    case when v_is_web then 'web' else nullif(left(trim(coalesce(p_os_name, '')), 40), '') end,
    nullif(left(trim(coalesce(p_os_version, '')), 40), ''),
    nullif(left(trim(coalesce(p_app_version, '')), 40), ''),
    private.request_ip(),
    nullif(left(trim(coalesce(p_place, '')), 120), ''),
    now(), now(), null
  )
  on conflict (user_id, app_kind, device_key) do update set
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
revoke all on function public.register_device(text, text, text, text, text, text, boolean) from public, anon;
grant execute on function public.register_device(text, text, text, text, text, text, boolean) to authenticated;

-- 3. Update register_camera_device: exempt Web from single-phone bound_camera_device_key locking
create or replace function public.register_camera_device(
  p_device_key  text,
  p_model       text default null,
  p_os_name     text default null,
  p_os_version  text default null,
  p_app_version text default null,
  p_place       text default null,
  p_replace     boolean default false
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid     uuid := auth.uid();
  v_team    uuid;
  v_role    text;
  v_bound   text;
  v_session text := nullif(auth.jwt()->>'session_id', '');
  v_raw_key text := nullif(trim(coalesce(p_device_key, '')), '');
  v_is_web  boolean := lower(trim(coalesce(p_os_name, ''))) = 'web';
  v_key     text;
  v_id      uuid;
  v_other   uuid;
begin
  if v_uid is null then
    raise exception 'Not signed in';
  end if;
  if v_session is null then
    raise exception 'This sign-in has no session';
  end if;
  if v_raw_key is null or length(v_raw_key) < 8 or length(v_raw_key) > 80 then
    raise exception 'This device could not be recognised';
  end if;

  if v_is_web then
    v_key := case
      when v_raw_key like 'oc-web-%' then v_raw_key
      else left('oc-web-' || regexp_replace(v_raw_key, '^(oc-|web-)+', ''), 80)
    end;
  else
    v_key := v_raw_key;
  end if;

  select team_id, role::text, bound_camera_device_key into v_team, v_role, v_bound
    from public.profiles where id = v_uid and is_active;
  if v_team is null or v_role is null then
    raise exception 'Your account cannot sign in on OverCam';
  end if;
  if v_role not in ('owner', 'oversee', 'staff') then
    return jsonb_build_object('ok', false, 'code', 'role_not_allowed');
  end if;

  if not v_is_web then
    if v_bound is not null and v_bound <> v_key then
      if v_role = 'owner' and coalesce(p_replace, false) then
        update public.member_devices
           set revoked_at = now()
         where user_id = v_uid and app_kind = 'overcam'
           and lower(coalesce(os_name, '')) <> 'web'
           and device_key is distinct from v_key and revoked_at is null;
        for v_other in
          select id from public.member_devices
           where user_id = v_uid and app_kind = 'overcam'
             and lower(coalesce(os_name, '')) <> 'web'
             and device_key is distinct from v_key
        loop
          perform private.revoke_device_sessions(v_other);
        end loop;
        update public.profiles set bound_camera_device_key = v_key where id = v_uid;
      elsif v_role = 'owner' then
        return jsonb_build_object('ok', false, 'code', 'replace_required');
      else
        return jsonb_build_object('ok', false, 'code', 'bound_elsewhere');
      end if;
    elsif v_bound is null then
      update public.profiles set bound_camera_device_key = v_key where id = v_uid;
    end if;
  end if;

  if exists (
    select 1 from public.device_sessions where session_id = v_session and revoked_at is not null
  ) then
    return jsonb_build_object('ok', false, 'code', 'revoked');
  end if;

  insert into public.member_devices (
    team_id, user_id, app_kind, device_key, model, os_name, os_version, app_version, ip, place,
    signed_in_at, last_seen_at, revoked_at
  ) values (
    v_team, v_uid, 'overcam', v_key,
    nullif(left(trim(coalesce(p_model, '')), 80), ''),
    case when v_is_web then 'web' else nullif(left(trim(coalesce(p_os_name, '')), 40), '') end,
    nullif(left(trim(coalesce(p_os_version, '')), 40), ''),
    nullif(left(trim(coalesce(p_app_version, '')), 40), ''),
    private.request_ip(),
    nullif(left(trim(coalesce(p_place, '')), 120), ''),
    now(), now(), null
  )
  on conflict (user_id, app_kind, device_key) do update set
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
revoke all on function public.register_camera_device(text, text, text, text, text, text, boolean) from public, anon;
grant execute on function public.register_camera_device(text, text, text, text, text, text, boolean) to authenticated;

-- 4. Update reject_blocked_device trigger: permit active Web sessions & tag note with "Updated with WEB"
create or replace function private.reject_blocked_device()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid        uuid := auth.uid();
  v_session    text := nullif(auth.jwt()->>'session_id', '');
  v_role       text;
  v_bound_main text;
  v_bound_cam  text;
  v_app_kind   text;
  v_key        text;
  v_os_name    text;
  v_revoked    timestamptz;
  v_expected   text;
begin
  if v_uid is null or v_session is null then
    return new;
  end if;

  select role::text, bound_device_key, bound_camera_device_key
    into v_role, v_bound_main, v_bound_cam
    from public.profiles where id = v_uid;

  select d.app_kind, d.device_key, d.os_name, coalesce(s.revoked_at, d.revoked_at)
    into v_app_kind, v_key, v_os_name, v_revoked
    from public.device_sessions s
    join public.member_devices d on d.id = s.device_id
   where s.session_id = v_session and s.user_id = v_uid;

  if v_revoked is not null then
    raise exception 'This device was signed out by the Team Leader. Sign in again if you are allowed to.';
  end if;

  if v_key is null then
    if v_bound_main is not null or v_bound_cam is not null then
      raise exception 'This sign-in is not registered on a device yet.';
    end if;
    return new;
  end if;

  if lower(coalesce(v_os_name, '')) = 'web' then
    new.note := private.append_web_note(new.note);
    return new;
  end if;

  v_expected := case when v_app_kind = 'overcam' then v_bound_cam else v_bound_main end;
  if v_expected is not null and v_key <> v_expected then
    if v_role = 'owner' then
      raise exception 'The Team Leader account is bound to another device.';
    else
      raise exception 'This account is registered to another device. Ask the owner to release it.';
    end if;
  end if;

  return new;
end $$;
revoke all on function private.reject_blocked_device() from public, anon, authenticated;

-- Ensure transfers & overcam_jobs also trigger device check & Web audit tagging on INSERT
drop trigger if exists transfers_device on public.transfers;
create trigger transfers_device before insert on public.transfers
  for each row execute function private.reject_blocked_device();

drop trigger if exists overcam_jobs_device on public.overcam_jobs;
create trigger overcam_jobs_device before insert on public.overcam_jobs
  for each row execute function private.reject_blocked_device();

-- 5. Stamp Web updates when receiving/resolving transfers or resolving shortages
create or replace function private.tag_web_updates()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not private.is_web_session() then
    return new;
  end if;

  if tg_table_name = 'transfers' then
    if new.qty_received is distinct from old.qty_received or new.received_at is distinct from old.received_at then
      new.receive_note := private.append_web_note(new.receive_note);
    end if;
    if new.qty_lost is distinct from old.qty_lost or new.resolved_at is distinct from old.resolved_at then
      new.note := private.append_web_note(new.note);
    end if;
  elsif tg_table_name = 'stock_shortages' then
    if new.status is distinct from old.status then
      new.resolution_note := private.append_web_note(new.resolution_note);
    end if;
  end if;

  return new;
end $$;
revoke all on function private.tag_web_updates() from public, anon, authenticated;

drop trigger if exists transfers_web_updates on public.transfers;
create trigger transfers_web_updates before update on public.transfers
  for each row execute function private.tag_web_updates();

drop trigger if exists stock_shortages_web_updates on public.stock_shortages;
create trigger stock_shortages_web_updates before update on public.stock_shortages
  for each row execute function private.tag_web_updates();

-- 6. Clean up any accidental bound_device_key/bound_camera_device_key pointing to an existing Web session
update public.profiles p
   set bound_device_key = null
  from public.member_devices d
 where d.user_id = p.id
   and d.app_kind = 'stock_oversee'
   and d.device_key = p.bound_device_key
   and lower(coalesce(d.os_name, '')) = 'web';

update public.profiles p
   set bound_camera_device_key = null
  from public.member_devices d
 where d.user_id = p.id
   and d.app_kind = 'overcam'
   and d.device_key = p.bound_camera_device_key
   and lower(coalesce(d.os_name, '')) = 'web';
