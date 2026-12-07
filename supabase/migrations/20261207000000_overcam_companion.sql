-- OverCam Companion App support for Stock Oversee:
--   1. Companion OverCam device slot for Owner, Staff & Oversee (1 Stock Oversee slot + 1 OverCam slot)
--   2. Team Stamp Language ('en' | 'id' | 'ms') & Adjustable Timemark config (PT name, subtitle, toggles)
--   3. Independent stock_shortages table + idempotent record_camera_movement() RPC (keeps stock_levels.qty >= 0)
--   4. Locked OverCam job audit log (overcam_jobs) & server-only Owner Google Drive token storage

-- =============================================================================
-- 1. Companion OverCam Device Slot
-- =============================================================================

alter table public.profiles
  add column if not exists bound_camera_device_key text;

alter table public.member_devices
  add column if not exists app_kind text not null default 'stock_oversee'
  check (app_kind in ('stock_oversee', 'overcam'));

-- Replace old (user_id, device_key) unique constraint with (user_id, app_kind, device_key)
-- so the same user can bind 1 Stock Oversee installation + 1 OverCam installation cleanly.
alter table public.member_devices
  drop constraint if exists member_devices_user_id_device_key_key;

alter table public.member_devices
  add constraint member_devices_user_app_device_key unique (user_id, app_kind, device_key);

-- Update stock_oversee's register_device conflict target so existing Stock Oversee APKs keep working unchanged.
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
       where user_id = v_uid and app_kind = 'stock_oversee'
         and device_key is distinct from v_key and revoked_at is null;
      for v_other in
        select id from public.member_devices
         where user_id = v_uid and app_kind = 'stock_oversee' and device_key is distinct from v_key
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
    team_id, user_id, app_kind, device_key, model, os_name, os_version, app_version, ip, place,
    signed_in_at, last_seen_at, revoked_at
  ) values (
    v_team, v_uid, 'stock_oversee', v_key,
    nullif(left(trim(coalesce(p_model, '')), 80), ''),
    nullif(left(trim(coalesce(p_os_name, '')), 40), ''),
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

-- Dedicated OverCam companion registration: Owner, Staff, and Oversee each get 1 OverCam slot.
create or replace function public.register_camera_device(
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
  select team_id, role::text, bound_camera_device_key into v_team, v_role, v_bound
    from public.profiles where id = v_uid and is_active;
  if v_team is null or v_role is null then
    raise exception 'Your account cannot sign in on OverCam';
  end if;
  if v_role not in ('owner', 'oversee', 'staff') then
    return jsonb_build_object('ok', false, 'code', 'role_not_allowed');
  end if;

  if v_bound is not null and v_bound <> v_key then
    if v_role = 'owner' and coalesce(p_replace, false) then
      update public.member_devices
         set revoked_at = now()
       where user_id = v_uid and app_kind = 'overcam'
         and device_key is distinct from v_key and revoked_at is null;
      for v_other in
        select id from public.member_devices
         where user_id = v_uid and app_kind = 'overcam' and device_key is distinct from v_key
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
    nullif(left(trim(coalesce(p_os_name, '')), 40), ''),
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

-- Release a member's OverCam companion slot independently of their Stock Oversee phone.
create or replace function public.release_camera_device(p_user_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_team uuid := public.my_team();
  v_id   uuid;
begin
  if v_team is null or not public.has_role('owner') then
    raise exception 'Only the Team Leader can release a camera device';
  end if;
  if p_user_id = auth.uid() then
    raise exception 'Use release_owner_camera_device on this phone to unbind your own OverCam slot';
  end if;
  select id into v_id from public.profiles where id = p_user_id and team_id = v_team;
  if v_id is null then
    raise exception 'That account is not in your team';
  end if;
  update public.profiles set bound_camera_device_key = null where id = v_id;
  update public.member_devices
     set revoked_at = coalesce(revoked_at, now())
   where user_id = v_id and app_kind = 'overcam';
  update public.device_sessions s
     set revoked_at = coalesce(s.revoked_at, now())
    from public.member_devices d
   where s.device_id = d.id and d.user_id = v_id and d.app_kind = 'overcam';
end $$;
revoke all on function public.release_camera_device(uuid) from public, anon;
grant execute on function public.release_camera_device(uuid) to authenticated;

create or replace function public.release_owner_camera_device(p_device_key text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_bound text;
begin
  if not public.has_role('owner') then
    raise exception 'Only the Team Leader can release the bound OverCam device';
  end if;
  select bound_camera_device_key into v_bound from public.profiles where id = auth.uid();
  if v_bound is null or v_bound <> nullif(trim(coalesce(p_device_key, '')), '') then
    raise exception 'Release the binding from the OverCam device that is signed in now';
  end if;
  update public.profiles set bound_camera_device_key = null where id = auth.uid();
end $$;
revoke all on function public.release_owner_camera_device(text) from public, anon;
grant execute on function public.release_owner_camera_device(text) to authenticated;

-- Update device trigger so Stock Oversee sessions validate against bound_device_key
-- and OverCam sessions validate against bound_camera_device_key.
create or replace function private.reject_blocked_device() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_uid        uuid := auth.uid();
  v_session    text := nullif(auth.jwt()->>'session_id', '');
  v_role       text;
  v_bound_main text;
  v_bound_cam  text;
  v_app_kind   text;
  v_key        text;
  v_revoked    timestamptz;
  v_expected   text;
begin
  if v_uid is null or v_session is null then
    return new;
  end if;
  select role::text, bound_device_key, bound_camera_device_key
    into v_role, v_bound_main, v_bound_cam
    from public.profiles where id = v_uid;

  select d.app_kind, d.device_key, s.revoked_at
    into v_app_kind, v_key, v_revoked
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

-- =============================================================================
-- 2. Team Stamp Language & Adjustable Timemark Config (PT Name, Subtitle, Toggles)
-- =============================================================================

alter table public.teams
  add column if not exists stamp_language text not null default 'en'
  check (stamp_language in ('en', 'id', 'ms'));

alter table public.teams
  add column if not exists stamp_config jsonb not null default '{}'::jsonb;

create or replace function public.get_team_stamp_settings()
returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'team_name', t.name,
    'stamp_language', t.stamp_language,
    'stamp_config', coalesce(t.stamp_config, '{}'::jsonb)
  )
  from public.teams t
  where t.id = public.my_team();
$$;
revoke all on function public.get_team_stamp_settings() from public, anon;
grant execute on function public.get_team_stamp_settings() to authenticated;

create or replace function public.set_team_stamp_settings(
  p_lang   text default null,
  p_config jsonb default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_team uuid := public.my_team();
  v_lang text;
  v_cfg  jsonb;
begin
  if v_team is null or not public.has_role('owner') then
    raise exception 'Only the Team Leader can change team Timemark settings';
  end if;
  if p_lang is not null and p_lang not in ('en', 'id', 'ms') then
    raise exception 'Unsupported language %', p_lang;
  end if;
  update public.teams
     set stamp_language = coalesce(p_lang, stamp_language),
         stamp_config   = case when p_config is not null then p_config else stamp_config end
   where id = v_team
  returning stamp_language, stamp_config into v_lang, v_cfg;

  return jsonb_build_object('stamp_language', v_lang, 'stamp_config', coalesce(v_cfg, '{}'::jsonb));
end $$;
revoke all on function public.set_team_stamp_settings(text, jsonb) from public, anon;
grant execute on function public.set_team_stamp_settings(text, jsonb) to authenticated;

-- =============================================================================
-- 3. Independent Missing-Qty Shortage Table & Idempotent Camera Movement RPC
-- =============================================================================

create table if not exists public.stock_shortages (
  id              uuid primary key default gen_random_uuid(),
  team_id         uuid not null references public.teams(id) on delete cascade,
  location_id     uuid not null references public.locations(id) on delete restrict,
  to_location_id  uuid references public.locations(id) on delete restrict,
  product_id      uuid not null references public.products(id) on delete restrict,
  grade_id        uuid references public.recognition_terms(id) on delete set null,
  client_id       uuid not null unique,
  job_ref         text not null,
  kind            text not null check (kind in ('OUT', 'TRANSFER')),
  customer_name   text not null default '',
  truck_plate     text,
  requested_qty   numeric(14,3) not null check (requested_qty > 0),
  deducted_qty    numeric(14,3) not null default 0 check (deducted_qty >= 0),
  missing_qty     numeric(14,3) not null check (missing_qty > 0),
  status          text not null default 'open' check (status in ('open', 'resolved', 'dismissed')),
  movement_id     bigint references public.movements(id) on delete set null,
  transfer_id     uuid references public.transfers(id) on delete set null,
  reported_by     uuid references auth.users(id) on delete set null,
  actor_name      text,
  scanned_at      timestamptz not null default now(),
  note            text,
  resolved_by     uuid references auth.users(id) on delete set null,
  resolved_by_name text,
  resolved_at     timestamptz,
  resolution_note text,
  created_at      timestamptz not null default now()
);
create index if not exists stock_shortages_team_status_idx
  on public.stock_shortages (team_id, status, created_at desc);

alter table public.stock_shortages enable row level security;

create policy "team reads accessible shortages" on public.stock_shortages
  for select to authenticated
  using (
    team_id = (select public.my_team())
    and (
      public.can_access_location(location_id)
      or (to_location_id is not null and public.can_access_location(to_location_id))
    )
  );

drop trigger if exists stock_shortages_device on public.stock_shortages;
create trigger stock_shortages_device before insert on public.stock_shortages
  for each row execute function private.reject_blocked_device();

create or replace view public.stock_shortages_list
with (security_invoker = true) as
select
  s.*,
  p.name as product_name,
  p.barcode,
  p.unit,
  g.name as grade_name,
  lf.code as location_code,
  lf.name as location_name,
  lt.code as to_location_code
from public.stock_shortages s
join public.products p on p.id = s.product_id
join public.locations lf on lf.id = s.location_id
left join public.locations lt on lt.id = s.to_location_id
left join public.recognition_terms g on g.id = s.grade_id;

-- Idempotent stock movement for OverCam:
--   - Never allows stock_levels.qty < 0.
--   - If OUT exceeds available stock, clamps source stock to 0 and records deficit in stock_shortages.
--   - If TRANSFER exceeds source stock, creates the in-transit transfer to destination for FULL physical p_qty,
--     clamps source stock to 0, and records the deficit at source in stock_shortages.
create or replace function public.record_camera_movement(
  p_client_id     uuid,
  p_scanned_at    timestamptz,
  p_kind          text,
  p_product_id    uuid,
  p_grade_id      uuid default null,
  p_pick_grade    boolean default false,
  p_qty           numeric default 0,
  p_from          uuid default null,
  p_to            uuid default null,
  p_job_ref       text default '',
  p_customer_name text default '',
  p_truck_plate   text default null,
  p_note          text default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_team        uuid := public.my_team();
  v_actor       text := public.actor_name();
  v_existing_mv bigint;
  v_existing_sh uuid;
  v_seen        boolean := false;
  v_prod_id     uuid;
  v_name        text;
  v_unit        text;
  v_from_code   text;
  v_to_code     text;
  v_avail       numeric := 0;
  v_deduct      numeric := 0;
  v_missing     numeric := 0;
  v_transfer_id uuid;
  v_mv          public.movements;
  v_shortage_id uuid;
  v_full_note   text;
  v_scanned     timestamptz := least(coalesce(p_scanned_at, now()), now());
begin
  if auth.uid() is null or v_team is null then
    raise exception 'Not signed in';
  end if;
  if not public.has_role('owner', 'oversee', 'staff') then
    raise exception 'Your account is not allowed to change stock';
  end if;
  if p_client_id is null then
    raise exception 'Missing client id';
  end if;
  if p_qty is null or p_qty <= 0 then
    raise exception 'Quantity must be more than 0';
  end if;
  if p_kind not in ('IN', 'OUT', 'TRANSFER') then
    raise exception 'Unknown movement type %', p_kind;
  end if;
  if p_kind = 'TRANSFER' and public.my_role() = 'staff'
     and not coalesce((select can_transfer from public.profiles where id = auth.uid()), false) then
    raise exception 'Your account is not allowed to transfer stock';
  end if;

  if p_kind = 'IN' then p_from := null; end if;
  if p_kind = 'OUT' then p_to := null; end if;
  if p_kind = 'TRANSFER' and (p_from is null or p_to is null or p_from = p_to) then
    raise exception 'Pick two different locations';
  end if;

  -- Serialize retries for the same client_id.
  perform pg_advisory_xact_lock(hashtextextended(p_client_id::text, 0));

  select exists(select 1 from public.sync_receipts where client_id = p_client_id) into v_seen;
  select movement_id into v_existing_mv from public.sync_receipts where client_id = p_client_id;
  select id into v_existing_sh from public.stock_shortages where client_id = p_client_id;
  if v_seen or v_existing_sh is not null then
    return jsonb_build_object(
      'duplicate', true,
      'movement_id', v_existing_mv,
      'shortage_id', v_existing_sh
    );
  end if;

  -- Resolve graded variant if requested.
  v_prod_id := case when coalesce(p_pick_grade, false)
    then private.grade_version(p_product_id, p_grade_id)
    else p_product_id end;

  select name, unit into v_name, v_unit
    from public.products where id = v_prod_id and team_id = v_team;
  if v_name is null then
    raise exception 'Product not found';
  end if;

  if (p_from is not null and not exists (select 1 from public.locations where id = p_from and team_id = v_team))
     or (p_to is not null and not exists (select 1 from public.locations where id = p_to and team_id = v_team)) then
    raise exception 'Location not found';
  end if;

  if (p_kind = 'IN' and not public.can_access_location(p_to))
     or (p_kind in ('OUT', 'TRANSFER') and not public.can_access_location(p_from)) then
    raise exception 'You do not have access to this location';
  end if;

  v_full_note := nullif(trim(concat_ws(' · ',
    nullif(trim(coalesce(p_job_ref, '')), ''),
    nullif(trim(coalesce(p_customer_name, '')), ''),
    nullif(trim(coalesce(p_truck_plate, '')), ''),
    nullif(trim(coalesce(p_note, '')), '')
  )), '');

  select code into v_from_code from public.locations where id = p_from;
  select code into v_to_code from public.locations where id = p_to;

  if p_kind = 'IN' then
    insert into public.stock_levels (team_id, product_id, location_id, qty)
    values (v_team, v_prod_id, p_to, p_qty)
    on conflict (product_id, location_id)
    do update set qty = public.stock_levels.qty + excluded.qty, updated_at = now();

    insert into public.movements
      (team_id, kind, product_id, to_location_id, qty, note, created_by, actor_name, scanned_at)
    values
      (v_team, 'IN', v_prod_id, p_to, p_qty, v_full_note, auth.uid(), v_actor, v_scanned)
    returning * into v_mv;

    insert into public.sync_receipts (client_id, team_id, movement_id)
    values (p_client_id, v_team, v_mv.id);

    perform private.notify(
      v_team, array(select private.location_people(v_team, p_to, true)), 'stock_change',
      'Stock in at ' || v_to_code || ' (OverCam)',
      v_actor || ': +' || private.qty_text(p_qty, v_unit) || ' ' || v_name,
      jsonb_build_object('movement_id', v_mv.id, 'product_id', v_prod_id, 'location_id', p_to)
    );

    return jsonb_build_object(
      'duplicate', false,
      'movement_id', v_mv.id,
      'shortage_id', null,
      'deducted_qty', p_qty,
      'missing_qty', 0
    );
  end if;

  -- OUT or TRANSFER: lock source stock row and never drop below 0.
  insert into public.stock_levels (team_id, product_id, location_id, qty)
  values (v_team, v_prod_id, p_from, 0)
  on conflict (product_id, location_id) do nothing;

  select qty into v_avail
    from public.stock_levels
   where product_id = v_prod_id and location_id = p_from
   for update;

  v_deduct  := least(coalesce(v_avail, 0), p_qty);
  v_missing := greatest(p_qty - v_deduct, 0);

  if v_deduct > 0 then
    update public.stock_levels
       set qty = qty - v_deduct, updated_at = now()
     where product_id = v_prod_id and location_id = p_from;
  end if;

  -- For TRANSFER, destination always receives full physical p_qty in transit.
  if p_kind = 'TRANSFER' then
    insert into public.transfers
      (team_id, product_id, from_location_id, to_location_id, qty_sent, note, sent_by, sent_by_name)
    values (v_team, v_prod_id, p_from, p_to, p_qty, v_full_note, auth.uid(), v_actor)
    returning id into v_transfer_id;
  end if;

  -- Record movement when stock moved or a transfer was dispatched.
  if v_deduct > 0 or p_kind = 'TRANSFER' then
    insert into public.movements
      (team_id, kind, product_id, from_location_id, to_location_id, qty, note, created_by, actor_name, transfer_id, scanned_at)
    values
      (v_team, p_kind, v_prod_id, p_from, p_to,
       case when p_kind = 'TRANSFER' then p_qty else v_deduct end,
       v_full_note, auth.uid(), v_actor, v_transfer_id, v_scanned)
    returning * into v_mv;
  end if;

  insert into public.sync_receipts (client_id, team_id, movement_id)
  values (p_client_id, v_team, v_mv.id);

  if v_missing > 0 then
    insert into public.stock_shortages (
      team_id, location_id, to_location_id, product_id, grade_id, client_id,
      job_ref, kind, customer_name, truck_plate, requested_qty, deducted_qty, missing_qty,
      movement_id, transfer_id, reported_by, actor_name, scanned_at, note
    ) values (
      v_team, p_from, p_to, v_prod_id, p_grade_id, p_client_id,
      coalesce(nullif(trim(p_job_ref), ''), 'OVERCAM'),
      p_kind, coalesce(trim(p_customer_name), ''), nullif(trim(coalesce(p_truck_plate, '')), ''),
      p_qty, v_deduct, v_missing,
      v_mv.id, v_transfer_id, auth.uid(), v_actor, v_scanned, nullif(trim(coalesce(p_note, '')), '')
    )
    returning id into v_shortage_id;

    perform private.notify(
      v_team, array(select private.location_people(v_team, p_from)), 'low_stock',
      'Missing stock at ' || v_from_code || ' (OverCam)',
      v_name || ': missing ' || private.qty_text(v_missing, v_unit)
        || ' (' || coalesce(nullif(trim(p_job_ref), ''), 'OverCam') || ' · ' || coalesce(trim(p_customer_name), '')
        || '). Please check IN/OUT.',
      jsonb_build_object('shortage_id', v_shortage_id, 'product_id', v_prod_id, 'location_id', p_from)
    );
  end if;

  if p_kind = 'TRANSFER' then
    perform private.notify(
      v_team, array(select private.location_people(v_team, p_to)), 'transfer_incoming',
      'Incoming to ' || v_to_code,
      private.qty_text(p_qty, v_unit) || ' ' || v_name || ' sent from ' || v_from_code || ' by ' || v_actor || '. Please receive it.',
      jsonb_build_object('transfer_id', v_transfer_id, 'product_id', v_prod_id, 'location_id', p_to)
    );
  end if;

  if v_mv.id is not null then
    perform private.notify(
      v_team, array(select private.location_people(v_team, p_from, true)), 'stock_change',
      case p_kind when 'OUT' then 'Stock out at ' || v_from_code || ' (OverCam)'
                  else 'Sent from ' || v_from_code || ' to ' || v_to_code || ' (OverCam)' end,
      v_actor || ': −' || private.qty_text(v_mv.qty, v_unit) || ' ' || v_name,
      jsonb_build_object('movement_id', v_mv.id, 'product_id', v_prod_id, 'location_id', p_from)
    );
  end if;

  return jsonb_build_object(
    'duplicate', false,
    'movement_id', v_mv.id,
    'transfer_id', v_transfer_id,
    'shortage_id', v_shortage_id,
    'deducted_qty', v_deduct,
    'missing_qty', v_missing
  );
end $$;
revoke all on function public.record_camera_movement(uuid, timestamptz, text, uuid, uuid, boolean, numeric, uuid, uuid, text, text, text, text) from public, anon;
grant execute on function public.record_camera_movement(uuid, timestamptz, text, uuid, uuid, boolean, numeric, uuid, uuid, text, text, text, text) to authenticated;

-- Reconcile an open missing-qty reminder once staff checks IN/OUT.
create or replace function public.resolve_stock_shortage(
  p_shortage_id uuid,
  p_mode        text, -- 'deduct_remaining' | 'mark_counted' | 'dismiss'
  p_note        text default null
) returns public.stock_shortages
language plpgsql security definer set search_path = '' as $$
declare
  v_team  uuid := public.my_team();
  v_actor text := public.actor_name();
  s       public.stock_shortages;
begin
  if auth.uid() is null or v_team is null or not public.has_role('owner', 'oversee', 'staff') then
    raise exception 'You are not allowed to resolve shortages';
  end if;
  select * into s
    from public.stock_shortages
   where id = p_shortage_id and team_id = v_team
   for update;
  if s.id is null then
    raise exception 'Shortage record not found';
  end if;
  if s.status <> 'open' then
    return s;
  end if;
  if not public.can_access_location(s.location_id) then
    raise exception 'You do not have access to this location';
  end if;
  if p_mode not in ('deduct_remaining', 'mark_counted', 'dismiss') then
    raise exception 'Unknown resolve mode %', p_mode;
  end if;

  if p_mode = 'deduct_remaining' then
    update public.stock_levels
       set qty = qty - s.missing_qty, updated_at = now()
     where product_id = s.product_id and location_id = s.location_id and qty >= s.missing_qty;
    if not found then
      raise exception 'Not enough stock yet at this location to deduct the remaining % — record the missing IN first', s.missing_qty;
    end if;

    insert into public.movements
      (team_id, kind, product_id, from_location_id, qty, note, created_by, actor_name)
    values (
      v_team, 'OUT', s.product_id, s.location_id, s.missing_qty,
      'Shortage reconciled (' || s.job_ref || ')' || coalesce(' · ' || nullif(trim(p_note), ''), ''),
      auth.uid(), v_actor
    );
  end if;

  update public.stock_shortages
     set status           = case when p_mode = 'dismiss' then 'dismissed' else 'resolved' end,
         resolved_by      = auth.uid(),
         resolved_by_name = v_actor,
         resolved_at      = now(),
         resolution_note  = nullif(trim(coalesce(p_note, '')), '')
   where id = s.id
  returning * into s;

  return s;
end $$;
revoke all on function public.resolve_stock_shortage(uuid, text, text) from public, anon;
grant execute on function public.resolve_stock_shortage(uuid, text, text) to authenticated;

-- =============================================================================
-- 4. Locked OverCam Jobs Audit Table & Owner Google Drive Token Storage
-- =============================================================================

create table if not exists public.overcam_jobs (
  id               uuid primary key,
  team_id          uuid not null default public.my_team() references public.teams(id) on delete cascade,
  job_ref          text not null,
  job_type         text not null check (job_type in ('MUAT', 'BONGKAR')),
  location_id      uuid not null references public.locations(id) on delete restrict,
  customer_name    text not null,
  truck_plate      text,
  note             text,
  started_at       timestamptz not null,
  finished_at      timestamptz not null,
  actor_id         uuid references auth.users(id) on delete set null,
  actor_name       text,
  item_count       int not null default 0,
  drive_folder_url text,
  items_json       jsonb not null default '[]'::jsonb,
  created_at       timestamptz not null default now()
);
create index if not exists overcam_jobs_team_finished_idx
  on public.overcam_jobs (team_id, finished_at desc);

alter table public.overcam_jobs enable row level security;

-- Read and insert only — NO update/delete policies so finished jobs stay permanently locked!
create policy "team reads finished overcam jobs" on public.overcam_jobs
  for select to authenticated
  using (team_id = (select public.my_team()) and public.can_access_location(location_id));

create policy "operators insert finished overcam jobs" on public.overcam_jobs
  for insert to authenticated
  with check (
    team_id = (select public.my_team())
    and public.has_role('owner', 'oversee', 'staff')
    and public.can_access_location(location_id)
  );

-- Server-only table for Owner Google Drive OAuth refresh tokens.
-- RLS enabled with ZERO client policies: only Edge Functions using the service role can access it.
create table if not exists public.team_drive_connections (
  team_id                 uuid primary key references public.teams(id) on delete cascade,
  owner_email             text not null,
  encrypted_refresh_token text not null,
  root_folder_id          text not null,
  connected_by            uuid references auth.users(id) on delete set null,
  connected_at            timestamptz not null default now(),
  updated_at              timestamptz not null default now()
);
alter table public.team_drive_connections enable row level security;
