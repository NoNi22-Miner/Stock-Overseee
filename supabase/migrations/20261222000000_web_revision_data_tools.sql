-- Live Web Revision:
--   1. Visual proof-of-work (`overcam_jobs`, `drive_media`, `record_camera_movement`) is mobile-only;
--      Live Web sessions are strictly for paper/data input, adjustments, master data, & read-only viewing.
--   2. Directional Web audit notes (`Updated with WEB (INPUT)`, `(OUTPUT)`, `(TRANSFER)`, `(ADJUST)`)
--      so every Web entry clearly dictates whether it was Input, Output, Transfer, or Adjust.
--   3. Safe Master Data Product deletion (`delete_product`, `delete_products`): hard-deletes items with
--      zero history, or automatically deactivates/archives items with existing movements/transfers/shortages.
--   4. Unified Customer List extraction (`list_extracted_customers`) across OverCam & Stock Overseee.

-- =============================================================================
-- 1. Directional Web Note Helpers & Anti-Pollution Strip
-- =============================================================================

create or replace function private.strip_web_note(p_note text)
returns text
language sql
immutable
as $$
  select nullif(
    trim(
      regexp_replace(
        regexp_replace(
          coalesce(p_note, ''),
          '(?:\s*·\s*\yUpdated with WEB\y(?:\s*\((?:INPUT|OUTPUT|TRANSFER|ADJUST)\))?|\yUpdated with WEB\y(?:\s*\((?:INPUT|OUTPUT|TRANSFER|ADJUST)\))?\s*·\s*|\yUpdated with WEB\y(?:\s*\((?:INPUT|OUTPUT|TRANSFER|ADJUST)\))?)',
          '',
          'gi'
        ),
        '^[\s·]+|[\s·]+$',
        '',
        'g'
      )
    ),
    ''
  );
$$;
revoke all on function private.strip_web_note(text) from public, anon, authenticated;

drop function if exists private.append_web_note(text);
create or replace function private.append_web_note(p_note text, p_kind text default null)
returns text
language plpgsql
immutable
as $$
declare
  v_tag text := case upper(trim(coalesce(p_kind, '')))
    when 'IN' then 'Updated with WEB (INPUT)'
    when 'INPUT' then 'Updated with WEB (INPUT)'
    when 'OUT' then 'Updated with WEB (OUTPUT)'
    when 'OUTPUT' then 'Updated with WEB (OUTPUT)'
    when 'TRANSFER' then 'Updated with WEB (TRANSFER)'
    when 'ADJUST' then 'Updated with WEB (ADJUST)'
    when 'OPNAME' then 'Updated with WEB (ADJUST)'
    else 'Updated with WEB'
  end;
  v_clean text := private.strip_web_note(p_note);
begin
  if v_clean is null then
    return v_tag;
  end if;
  return v_clean || ' · ' || v_tag;
end $$;
revoke all on function private.append_web_note(text, text) from public, anon, authenticated;

-- Helper for non-row RPCs (e.g. product deletion) to verify active device/session cleanly.
create or replace function private.assert_active_device()
returns boolean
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
    return false;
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
    return false;
  end if;

  if lower(coalesce(v_os_name, '')) = 'web' then
    return true;
  end if;

  v_expected := case when v_app_kind = 'overcam' then v_bound_cam else v_bound_main end;
  if v_expected is not null and v_key <> v_expected then
    if v_role = 'owner' then
      raise exception 'The Team Leader account is bound to another device.';
    else
      raise exception 'This account is registered to another device. Ask the owner to release it.';
    end if;
  end if;

  return false;
end $$;
revoke all on function private.assert_active_device() from public, anon, authenticated;

-- =============================================================================
-- 2. Enforce Paper-Only Live Web Rules + Directional Web Notes on Triggers/RPCs
-- =============================================================================

create or replace function private.reject_blocked_device()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_is_web boolean := false;
begin
  v_is_web := private.assert_active_device();

  if v_is_web then
    if tg_table_name in ('overcam_jobs', 'drive_media') then
      raise exception 'Visual proof-of-work capture and OverCam job writes are mobile-only; Live Web App is for paper data entry and read-only viewing.';
    end if;

    if tg_table_name = 'movements' then
      new.note := private.append_web_note(new.note, new.kind);
    elsif tg_table_name = 'transfers' then
      new.note := private.append_web_note(new.note, 'TRANSFER');
    else
      new.note := private.append_web_note(new.note, null);
    end if;
  end if;

  return new;
end $$;
revoke all on function private.reject_blocked_device() from public, anon, authenticated;

create or replace function private.tag_web_updates()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_table_name = 'drive_media' then
    new.updated_at := now();
  end if;

  if not private.is_web_session() then
    return new;
  end if;

  if tg_table_name = 'drive_media' then
    raise exception 'Visual proof-of-work media writes are mobile-only; Live Web App is read-only for proof photos.';
  elsif tg_table_name = 'transfers' then
    if new.qty_received is distinct from old.qty_received or new.received_at is distinct from old.received_at then
      new.receive_note := private.append_web_note(new.receive_note, 'INPUT');
    end if;
    if new.qty_lost is distinct from old.qty_lost or new.resolved_at is distinct from old.resolved_at then
      new.note := private.append_web_note(new.note, 'ADJUST');
    end if;
  elsif tg_table_name = 'stock_shortages' then
    if new.status is distinct from old.status then
      if lower(coalesce(new.resolution_note, '')) like '%deduct%' then
        new.resolution_note := private.append_web_note(new.resolution_note, 'OUTPUT');
      else
        new.resolution_note := private.append_web_note(new.resolution_note, 'ADJUST');
      end if;
    end if;
  end if;

  return new;
end $$;
revoke all on function private.tag_web_updates() from public, anon, authenticated;

-- Guard OverCam / Drive RPCs at entry so Web gets a clear immediate error before any mutation.
create or replace function public.upsert_overcam_job(
  p_id               uuid,
  p_job_ref          text,
  p_job_type         text,
  p_location_id      uuid,
  p_customer_name    text,
  p_container_number text default null,
  p_truck_plate      text default null,
  p_note             text default null,
  p_started_at       timestamptz default now(),
  p_finished_at      timestamptz default null,
  p_status           text default 'finished',
  p_journal_code     text default null,
  p_item_count       int default 0,
  p_drive_folder_url text default null,
  p_items_json       jsonb default '[]'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team    uuid := public.my_team();
  v_actor   text := public.actor_name();
  v_base    text := nullif(upper(regexp_replace(coalesce(p_journal_code, ''), '[^A-Z0-9]+', '', 'g')), '');
  v_code    text := v_base;
  v_status  text := case when lower(coalesce(p_status, 'finished')) = 'pending' then 'pending' else 'finished' end;
  v_try     int := 1;
  v_existing_status text;
  v_existing_code   text;
begin
  if auth.uid() is null or v_team is null or not public.has_role('owner', 'oversee', 'staff') then
    raise exception 'Your account is not allowed to record OverCam jobs';
  end if;
  if private.is_web_session() then
    raise exception 'OverCam visual proof jobs are mobile-only; Web is read-only for OverCam.';
  end if;
  if p_id is null or p_location_id is null or not public.can_access_location(p_location_id) then
    raise exception 'Invalid or inaccessible location for OverCam job';
  end if;
  if p_job_type not in ('MUAT', 'BONGKAR') then
    raise exception 'Invalid OverCam job type %', p_job_type;
  end if;

  select status, journal_code into v_existing_status, v_existing_code
    from public.overcam_jobs
   where id = p_id and team_id = v_team;

  if v_existing_status = 'finished' then
    if nullif(trim(coalesce(p_drive_folder_url, '')), '') is not null then
      update public.overcam_jobs
         set drive_folder_url = coalesce(drive_folder_url, nullif(trim(p_drive_folder_url), ''))
       where id = p_id and team_id = v_team;
    end if;
    return jsonb_build_object('id', p_id, 'journal_code', coalesce(v_existing_code, v_code), 'locked', true);
  end if;

  loop
    begin
      insert into public.overcam_jobs (
        id, team_id, job_ref, job_type, location_id, customer_name, container_number,
        truck_plate, note, started_at, finished_at, status, journal_code,
        actor_id, actor_name, item_count, drive_folder_url, items_json
      ) values (
        p_id, v_team, coalesce(nullif(trim(p_job_ref), ''), v_code, 'OVERCAM'), p_job_type,
        p_location_id, coalesce(nullif(trim(p_customer_name), ''), 'Customer'),
        nullif(trim(coalesce(p_container_number, '')), ''),
        nullif(trim(coalesce(p_truck_plate, '')), ''),
        nullif(trim(coalesce(p_note, '')), ''),
        coalesce(p_started_at, now()),
        case when v_status = 'finished' then coalesce(p_finished_at, now()) else p_finished_at end,
        v_status, v_code, auth.uid(), v_actor, coalesce(p_item_count, 0),
        nullif(trim(coalesce(p_drive_folder_url, '')), ''), coalesce(p_items_json, '[]'::jsonb)
      )
      on conflict (id) do update set
        job_ref          = excluded.job_ref,
        job_type         = excluded.job_type,
        location_id      = excluded.location_id,
        customer_name    = excluded.customer_name,
        container_number = excluded.container_number,
        truck_plate      = excluded.truck_plate,
        note             = excluded.note,
        started_at       = excluded.started_at,
        finished_at      = excluded.finished_at,
        status           = excluded.status,
        journal_code     = excluded.journal_code,
        actor_id         = excluded.actor_id,
        actor_name       = excluded.actor_name,
        item_count       = excluded.item_count,
        drive_folder_url = coalesce(excluded.drive_folder_url, public.overcam_jobs.drive_folder_url),
        items_json       = excluded.items_json;

      exit;
    exception when unique_violation then
      if v_base is null or v_try >= 25 then
        raise;
      end if;
      v_try := v_try + 1;
      v_code := regexp_replace(v_base, 'R[0-9]+$', '') || 'R' || v_try;
    end;
  end loop;

  return jsonb_build_object('id', p_id, 'journal_code', v_code, 'locked', v_status = 'finished');
end $$;
revoke all on function public.upsert_overcam_job(uuid, text, text, uuid, text, text, text, text, timestamptz, timestamptz, text, text, int, text, jsonb) from public, anon;
grant execute on function public.upsert_overcam_job(uuid, text, text, uuid, text, text, text, text, timestamptz, timestamptz, text, text, int, text, jsonb) to authenticated;

create or replace function public.upsert_drive_media(
  p_client_id           uuid,
  p_location_id         uuid default null,
  p_journal_code        text default null,
  p_photo_code          text default null,
  p_category            text default 'journal',
  p_direction           text default 'JOURNAL',
  p_phase               text default 'doc',
  p_customer_name       text default null,
  p_container_number    text default null,
  p_truck_plate         text default null,
  p_item_name           text default null,
  p_qty                 numeric default null,
  p_unit                text default null,
  p_overcam_job_id      uuid default null,
  p_movement_id         bigint default null,
  p_transfer_id         uuid default null,
  p_doc_type            text default null,
  p_doc_number          text default null,
  p_job_ref             text default null,
  p_filename            text default 'photo.jpg',
  p_captured_at         timestamptz default now(),
  p_drive_file_id       text default null,
  p_drive_folder_url    text default null,
  p_drive_web_view_link text default null,
  p_upload_status       text default 'pending',
  p_last_error          text default null,
  p_note                text default null
) returns public.drive_media
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team  uuid := public.my_team();
  v_actor text := public.actor_name();
  v_base_j text := nullif(upper(regexp_replace(coalesce(p_journal_code, ''), '[^A-Z0-9]+', '', 'g')), '');
  v_base_p text := nullif(upper(regexp_replace(coalesce(p_photo_code, ''), '[^A-Z0-9]+', '', 'g')), '');
  v_code_p text := v_base_p;
  v_try    int := 1;
  v_row    public.drive_media;
begin
  if auth.uid() is null or v_team is null or not public.has_role('owner', 'oversee', 'staff') then
    raise exception 'Your account is not allowed to save Drive media logs';
  end if;
  if private.is_web_session() then
    raise exception 'Proof-of-work photo logs are mobile-only; Live Web App is for paper data entry.';
  end if;
  if p_client_id is null then
    raise exception 'Missing client id';
  end if;
  if p_location_id is not null and not public.can_access_location(p_location_id) then
    raise exception 'You do not have access to this location';
  end if;

  loop
    begin
      insert into public.drive_media (
        team_id, location_id, client_id, journal_code, photo_code, category, direction, phase,
        customer_name, container_number, truck_plate, item_name, qty, unit,
        overcam_job_id, movement_id, transfer_id, doc_type, doc_number, job_ref,
        filename, captured_at, drive_file_id, drive_folder_url, drive_web_view_link,
        upload_status, last_error, created_by, actor_name, note
      ) values (
        v_team, p_location_id, p_client_id, v_base_j, v_code_p,
        coalesce(nullif(trim(p_category), ''), 'journal'),
        coalesce(nullif(upper(trim(p_direction)), ''), 'JOURNAL'),
        coalesce(nullif(trim(p_phase), ''), 'doc'),
        nullif(trim(coalesce(p_customer_name, '')), ''),
        nullif(trim(coalesce(p_container_number, '')), ''),
        nullif(trim(coalesce(p_truck_plate, '')), ''),
        nullif(trim(coalesce(p_item_name, '')), ''),
        p_qty,
        nullif(trim(coalesce(p_unit, '')), ''),
        p_overcam_job_id, p_movement_id, p_transfer_id,
        nullif(upper(trim(coalesce(p_doc_type, ''))), ''),
        nullif(trim(coalesce(p_doc_number, '')), ''),
        nullif(trim(coalesce(p_job_ref, '')), ''),
        coalesce(nullif(trim(p_filename), ''), 'photo.jpg'),
        coalesce(p_captured_at, now()),
        nullif(trim(coalesce(p_drive_file_id, '')), ''),
        nullif(trim(coalesce(p_drive_folder_url, '')), ''),
        nullif(trim(coalesce(p_drive_web_view_link, '')), ''),
        case when p_upload_status in ('pending', 'uploaded', 'failed') then p_upload_status else 'pending' end,
        nullif(left(trim(coalesce(p_last_error, '')), 500), ''),
        auth.uid(), v_actor,
        nullif(trim(coalesce(p_note, '')), '')
      )
      on conflict (client_id) do update set
        journal_code        = coalesce(excluded.journal_code, public.drive_media.journal_code),
        overcam_job_id      = coalesce(excluded.overcam_job_id, public.drive_media.overcam_job_id),
        movement_id         = coalesce(excluded.movement_id, public.drive_media.movement_id),
        transfer_id         = coalesce(excluded.transfer_id, public.drive_media.transfer_id),
        drive_file_id       = coalesce(excluded.drive_file_id, public.drive_media.drive_file_id),
        drive_folder_url    = coalesce(excluded.drive_folder_url, public.drive_media.drive_folder_url),
        drive_web_view_link = coalesce(excluded.drive_media.drive_web_view_link, public.drive_media.drive_web_view_link),
        upload_status       = case
                                when public.drive_media.upload_status = 'uploaded' then 'uploaded'
                                else excluded.upload_status
                              end,
        last_error          = case
                                when excluded.upload_status = 'uploaded' or public.drive_media.upload_status = 'uploaded' then null
                                else excluded.last_error
                              end,
        updated_at          = now()
      returning * into v_row;

      exit;
    exception when unique_violation then
      if v_base_p is null or v_try >= 25 then
        raise;
      end if;
      v_try := v_try + 1;
      v_code_p := regexp_replace(v_base_p, '(R[0-9]+)?(P[0-9]+)$', 'R' || v_try || '\2');
      if v_code_p = v_base_p then
        v_code_p := v_base_p || 'R' || v_try;
      end if;
    end;
  end loop;

  return v_row;
end $$;
revoke all on function public.upsert_drive_media(uuid, uuid, text, text, text, text, text, text, text, text, text, numeric, text, uuid, bigint, uuid, text, text, text, text, timestamptz, text, text, text, text, text, text) from public, anon;
grant execute on function public.upsert_drive_media(uuid, uuid, text, text, text, text, text, text, text, text, text, numeric, text, uuid, bigint, uuid, text, text, text, text, timestamptz, text, text, text, text, text, text) to authenticated;

create or replace function public.record_camera_movement(
  p_client_id        uuid,
  p_scanned_at       timestamptz,
  p_kind             text,
  p_product_id       uuid,
  p_grade_id         uuid default null,
  p_pick_grade       boolean default false,
  p_qty              numeric default 0,
  p_from             uuid default null,
  p_to               uuid default null,
  p_job_ref          text default '',
  p_customer_name    text default '',
  p_truck_plate      text default null,
  p_note             text default null,
  p_doc_type         text default null,
  p_doc_number       text default null,
  p_doc_at           timestamptz default null,
  p_journal_code     text default null,
  p_container_number text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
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
  v_doc_type    text := coalesce(nullif(upper(trim(coalesce(p_doc_type, ''))), ''), 'OVC');
  v_journal     text := nullif(upper(regexp_replace(coalesce(p_journal_code, ''), '[^A-Z0-9]+', '', 'g')), '');
  v_container   text := nullif(trim(coalesce(p_container_number, '')), '');
  v_customer    text := nullif(trim(coalesce(p_customer_name, '')), '');
  v_doc_number  text := coalesce(nullif(left(trim(coalesce(p_doc_number, '')), 80), ''), v_journal, nullif(trim(coalesce(p_job_ref, '')), ''));
  v_doc_at      timestamptz := coalesce(p_doc_at, v_scanned);
begin
  if auth.uid() is null or v_team is null then
    raise exception 'Not signed in';
  end if;
  if not public.has_role('owner', 'oversee', 'staff') then
    raise exception 'Your account is not allowed to change stock';
  end if;
  if private.is_web_session() then
    raise exception 'OverCam camera movements are mobile-only; use Stock Overseee Web for paper stock entry.';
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
    coalesce(v_journal, nullif(trim(coalesce(p_job_ref, '')), '')),
    v_customer,
    v_container,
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
      (team_id, kind, product_id, to_location_id, qty, note, created_by, actor_name, scanned_at, doc_type, doc_number, doc_at, journal_code, container_number, customer_name)
    values
      (v_team, 'IN', v_prod_id, p_to, p_qty, v_full_note, auth.uid(), v_actor, v_scanned, v_doc_type, v_doc_number, v_doc_at, v_journal, v_container, v_customer)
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

  if p_kind = 'TRANSFER' then
    insert into public.transfers
      (team_id, product_id, from_location_id, to_location_id, qty_sent, note, sent_by, sent_by_name)
    values (v_team, v_prod_id, p_from, p_to, p_qty, v_full_note, auth.uid(), v_actor)
    returning id into v_transfer_id;
  end if;

  if v_deduct > 0 or p_kind = 'TRANSFER' then
    insert into public.movements
      (team_id, kind, product_id, from_location_id, to_location_id, qty, note, created_by, actor_name, transfer_id, scanned_at, doc_type, doc_number, doc_at, journal_code, container_number, customer_name)
    values
      (v_team, p_kind, v_prod_id, p_from, p_to,
       case when p_kind = 'TRANSFER' then p_qty else v_deduct end,
       v_full_note, auth.uid(), v_actor, v_transfer_id, v_scanned, v_doc_type, v_doc_number, v_doc_at, v_journal, v_container, v_customer)
    returning * into v_mv;
  end if;

  insert into public.sync_receipts (client_id, team_id, movement_id)
  values (p_client_id, v_team, v_mv.id);

  if v_missing > 0 then
    insert into public.stock_shortages (
      team_id, location_id, to_location_id, product_id, grade_id, client_id,
      job_ref, journal_code, kind, customer_name, container_number, truck_plate, requested_qty, deducted_qty, missing_qty,
      movement_id, transfer_id, reported_by, actor_name, scanned_at, note
    ) values (
      v_team, p_from, p_to, v_prod_id, p_grade_id, p_client_id,
      coalesce(v_journal, nullif(trim(p_job_ref), ''), 'OVERCAM'),
      v_journal, p_kind, coalesce(v_customer, ''), v_container, nullif(trim(coalesce(p_truck_plate, '')), ''),
      p_qty, v_deduct, v_missing,
      v_mv.id, v_transfer_id, auth.uid(), v_actor, v_doc_at, nullif(trim(coalesce(p_note, '')), '')
    )
    returning id into v_shortage_id;

    perform private.notify(
      v_team, array(select private.location_people(v_team, p_from)), 'low_stock',
      'Missing stock at ' || v_from_code || ' (OverCam)',
      v_name || ': missing ' || private.qty_text(v_missing, v_unit)
        || ' (' || coalesce(v_journal, nullif(trim(p_job_ref), ''), 'OverCam') || ' · ' || coalesce(v_customer, '')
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
revoke all on function public.record_camera_movement(uuid, timestamptz, text, uuid, uuid, boolean, numeric, uuid, uuid, text, text, text, text, text, text, timestamptz, text, text) from public;
grant execute on function public.record_camera_movement(uuid, timestamptz, text, uuid, uuid, boolean, numeric, uuid, uuid, text, text, text, text, text, text, timestamptz, text, text) to authenticated;

-- =============================================================================
-- 3. Master Data Safe Delete / Archive RPCs (`delete_product`, `delete_products`)
-- =============================================================================

create or replace function public.delete_product(p_product_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team        uuid := public.my_team();
  v_name        text;
  v_has_history boolean := false;
begin
  if auth.uid() is null or v_team is null or not public.has_role('owner', 'oversee') then
    raise exception 'Only Team Leader or Oversee can delete catalog items';
  end if;
  perform private.assert_active_device();

  if p_product_id is null then
    raise exception 'Missing product id';
  end if;

  select name into v_name
    from public.products
   where id = p_product_id and team_id = v_team
   for update;
  if v_name is null then
    raise exception 'Product not found';
  end if;

  v_has_history :=
       exists (select 1 from public.movements where product_id = p_product_id limit 1)
    or exists (select 1 from public.transfers where product_id = p_product_id limit 1)
    or exists (select 1 from public.stock_shortages where product_id = p_product_id limit 1);

  if v_has_history then
    update public.products
       set is_active = false
     where id = p_product_id and team_id = v_team;
    return jsonb_build_object(
      'ok', true,
      'id', p_product_id,
      'name', v_name,
      'deleted', false,
      'deactivated', true,
      'reason', 'has_history'
    );
  end if;

  delete from public.products
   where id = p_product_id and team_id = v_team;

  return jsonb_build_object(
    'ok', true,
    'id', p_product_id,
    'name', v_name,
    'deleted', true,
    'deactivated', false
  );
end $$;
revoke all on function public.delete_product(uuid) from public, anon;
grant execute on function public.delete_product(uuid) to authenticated;

create or replace function public.delete_products(p_product_ids uuid[])
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team             uuid := public.my_team();
  v_id               uuid;
  v_res              jsonb;
  v_deleted_ids      uuid[] := '{}'::uuid[];
  v_deactivated_ids  uuid[] := '{}'::uuid[];
  v_ids              uuid[];
begin
  if auth.uid() is null or v_team is null or not public.has_role('owner', 'oversee') then
    raise exception 'Only Team Leader or Oversee can delete catalog items';
  end if;
  perform private.assert_active_device();

  select array(select distinct x from unnest(coalesce(p_product_ids, '{}'::uuid[])) x where x is not null limit 500)
    into v_ids;

  if v_ids is null or array_length(v_ids, 1) is null then
    return jsonb_build_object(
      'deleted_count', 0,
      'deactivated_count', 0,
      'deleted_ids', '[]'::jsonb,
      'deactivated_ids', '[]'::jsonb
    );
  end if;

  foreach v_id in array v_ids loop
    if exists (select 1 from public.products where id = v_id and team_id = v_team) then
      v_res := public.delete_product(v_id);
      if coalesce((v_res->>'deleted')::boolean, false) then
        v_deleted_ids := array_append(v_deleted_ids, v_id);
      elsif coalesce((v_res->>'deactivated')::boolean, false) then
        v_deactivated_ids := array_append(v_deactivated_ids, v_id);
      end if;
    end if;
  end loop;

  return jsonb_build_object(
    'deleted_count', coalesce(array_length(v_deleted_ids, 1), 0),
    'deactivated_count', coalesce(array_length(v_deactivated_ids, 1), 0),
    'deleted_ids', to_jsonb(v_deleted_ids),
    'deactivated_ids', to_jsonb(v_deactivated_ids)
  );
end $$;
revoke all on function public.delete_products(uuid[]) from public, anon;
grant execute on function public.delete_products(uuid[]) to authenticated;

-- =============================================================================
-- 4. Customer Directory Extraction RPC (`list_extracted_customers`)
-- =============================================================================

create or replace function public.list_extracted_customers(
  p_from        timestamptz default null,
  p_to          timestamptz default null,
  p_location_id uuid default null
)
returns table (
  customer_key        text,
  customer_name       text,
  in_overcam          boolean,
  in_stock_oversee    boolean,
  overcam_jobs_count  bigint,
  muat_count          bigint,
  bongkar_count       bigint,
  oversee_moves_count bigint,
  in_moves_count      bigint,
  out_moves_count     bigint,
  adjust_moves_count  bigint,
  total_in_qty        numeric,
  total_out_qty       numeric,
  shortage_count      bigint,
  containers          text[],
  truck_plates        text[],
  locations           text[],
  doc_refs            text[],
  first_seen_at       timestamptz,
  last_seen_at        timestamptz
)
language sql
stable
security invoker
set search_path = ''
as $$
  with raw_events as (
    -- 1. OverCam jobs (MUAT / BONGKAR)
    select
      upper(trim(regexp_replace(oj.customer_name, '\s+', ' ', 'g'))) as cust_key,
      trim(regexp_replace(oj.customer_name, '\s+', ' ', 'g')) as cust_name,
      true as is_overcam,
      false as is_oversee,
      1::bigint as ovc_job,
      case when oj.job_type = 'MUAT' then 1::bigint else 0::bigint end as muat_cnt,
      case when oj.job_type = 'BONGKAR' then 1::bigint else 0::bigint end as bongkar_cnt,
      0::bigint as mv_cnt,
      0::bigint as in_cnt,
      0::bigint as out_cnt,
      0::bigint as adj_cnt,
      0::numeric as in_qty,
      0::numeric as out_qty,
      0::bigint as sh_cnt,
      nullif(upper(trim(oj.container_number)), '') as container_no,
      nullif(upper(trim(oj.truck_plate)), '') as plate_no,
      loc.code as loc_code,
      coalesce(nullif(trim(oj.journal_code), ''), nullif(trim(oj.job_ref), '')) as doc_ref,
      coalesce(oj.finished_at, oj.started_at) as event_at
    from public.overcam_jobs oj
    left join public.locations loc on loc.id = oj.location_id
    where oj.team_id = public.my_team()
      and nullif(trim(coalesce(oj.customer_name, '')), '') is not null
      and public.can_access_location(oj.location_id)
      and (p_location_id is null or oj.location_id = p_location_id)
      and (p_from is null or coalesce(oj.finished_at, oj.started_at) >= p_from)
      and (p_to is null or coalesce(oj.finished_at, oj.started_at) <= p_to)

    union all

    -- 2. Movements (Manual Stock Overseee + OverCam synced movements)
    select
      upper(trim(regexp_replace(m.customer_name, '\s+', ' ', 'g'))) as cust_key,
      trim(regexp_replace(m.customer_name, '\s+', ' ', 'g')) as cust_name,
      (coalesce(m.doc_type, '') = 'OVC') as is_overcam,
      (coalesce(m.doc_type, '') <> 'OVC') as is_oversee,
      0::bigint as ovc_job,
      0::bigint as muat_cnt,
      0::bigint as bongkar_cnt,
      case when coalesce(m.doc_type, '') <> 'OVC' and m.detail is null then 1::bigint else 0::bigint end as mv_cnt,
      case when m.kind = 'IN' and m.detail is null then 1::bigint else 0::bigint end as in_cnt,
      case when m.kind = 'OUT' then 1::bigint else 0::bigint end as out_cnt,
      case when m.kind = 'ADJUST' then 1::bigint else 0::bigint end as adj_cnt,
      case when m.kind = 'IN' and m.detail is null then coalesce(m.qty, 0) else 0::numeric end as in_qty,
      case when m.kind in ('OUT', 'TRANSFER') then coalesce(m.qty, 0) else 0::numeric end as out_qty,
      0::bigint as sh_cnt,
      nullif(upper(trim(m.container_number)), '') as container_no,
      null::text as plate_no,
      coalesce(case when m.kind = 'IN' then lt.code else lf.code end, lt.code, lf.code) as loc_code,
      coalesce(nullif(trim(m.journal_code), ''), nullif(trim(concat_ws(' ', m.doc_type, m.doc_number)), '')) as doc_ref,
      coalesce(m.doc_at, m.scanned_at, m.created_at) as event_at
    from public.movements m
    left join public.locations lf on lf.id = m.from_location_id
    left join public.locations lt on lt.id = m.to_location_id
    where m.team_id = public.my_team()
      and nullif(trim(coalesce(m.customer_name, '')), '') is not null
      and (
        (m.from_location_id is not null and public.can_access_location(m.from_location_id))
        or (m.to_location_id is not null and public.can_access_location(m.to_location_id))
      )
      and (p_location_id is null or m.from_location_id = p_location_id or m.to_location_id = p_location_id)
      and (p_from is null or coalesce(m.doc_at, m.scanned_at, m.created_at) >= p_from)
      and (p_to is null or coalesce(m.doc_at, m.scanned_at, m.created_at) <= p_to)

    union all

    -- 3. Stock Consolidation / Shortages
    select
      upper(trim(regexp_replace(s.customer_name, '\s+', ' ', 'g'))) as cust_key,
      trim(regexp_replace(s.customer_name, '\s+', ' ', 'g')) as cust_name,
      (
        coalesce(sh_mv.doc_type, '') = 'OVC'
        or exists (
          select 1 from public.overcam_jobs oj2
           where oj2.team_id = s.team_id
             and (
               (s.journal_code is not null and oj2.journal_code = s.journal_code)
               or (s.job_ref is not null and oj2.job_ref = s.job_ref)
             )
        )
      ) as is_overcam,
      not (
        coalesce(sh_mv.doc_type, '') = 'OVC'
        or exists (
          select 1 from public.overcam_jobs oj2
           where oj2.team_id = s.team_id
             and (
               (s.journal_code is not null and oj2.journal_code = s.journal_code)
               or (s.job_ref is not null and oj2.job_ref = s.job_ref)
             )
        )
      ) as is_oversee,
      0::bigint as ovc_job,
      0::bigint as muat_cnt,
      0::bigint as bongkar_cnt,
      0::bigint as mv_cnt,
      0::bigint as in_cnt,
      0::bigint as out_cnt,
      0::bigint as adj_cnt,
      0::numeric as in_qty,
      0::numeric as out_qty,
      1::bigint as sh_cnt,
      nullif(upper(trim(s.container_number)), '') as container_no,
      nullif(upper(trim(s.truck_plate)), '') as plate_no,
      lf.code as loc_code,
      coalesce(nullif(trim(s.journal_code), ''), nullif(trim(s.job_ref), '')) as doc_ref,
      s.scanned_at as event_at
    from public.stock_shortages s
    left join public.movements sh_mv on sh_mv.id = s.movement_id
    left join public.locations lf on lf.id = s.location_id
    where s.team_id = public.my_team()
      and nullif(trim(coalesce(s.customer_name, '')), '') is not null
      and (
        public.can_access_location(s.location_id)
        or (s.to_location_id is not null and public.can_access_location(s.to_location_id))
      )
      and (p_location_id is null or s.location_id = p_location_id or s.to_location_id = p_location_id)
      and (p_from is null or s.scanned_at >= p_from)
      and (p_to is null or s.scanned_at <= p_to)

    union all

    -- 4. Drive Media attachments with customer metadata
    select
      upper(trim(regexp_replace(dm.customer_name, '\s+', ' ', 'g'))) as cust_key,
      trim(regexp_replace(dm.customer_name, '\s+', ' ', 'g')) as cust_name,
      (dm.category like 'overcam_%') as is_overcam,
      (dm.category not like 'overcam_%') as is_oversee,
      0::bigint as ovc_job,
      0::bigint as muat_cnt,
      0::bigint as bongkar_cnt,
      0::bigint as mv_cnt,
      0::bigint as in_cnt,
      0::bigint as out_cnt,
      0::bigint as adj_cnt,
      0::numeric as in_qty,
      0::numeric as out_qty,
      0::bigint as sh_cnt,
      nullif(upper(trim(dm.container_number)), '') as container_no,
      nullif(upper(trim(dm.truck_plate)), '') as plate_no,
      loc.code as loc_code,
      coalesce(nullif(trim(dm.journal_code), ''), nullif(trim(concat_ws(' ', dm.doc_type, dm.doc_number)), ''), nullif(trim(dm.job_ref), '')) as doc_ref,
      dm.captured_at as event_at
    from public.drive_media dm
    left join public.locations loc on loc.id = dm.location_id
    where dm.team_id = public.my_team()
      and nullif(trim(coalesce(dm.customer_name, '')), '') is not null
      and (dm.location_id is null or public.can_access_location(dm.location_id))
      and (p_location_id is null or dm.location_id = p_location_id)
      and (p_from is null or dm.captured_at >= p_from)
      and (p_to is null or dm.captured_at <= p_to)
  )
  select
    e.cust_key as customer_key,
    (array_agg(e.cust_name order by e.event_at desc))[1] as customer_name,
    bool_or(e.is_overcam) as in_overcam,
    bool_or(e.is_oversee) as in_stock_oversee,
    sum(e.ovc_job)::bigint as overcam_jobs_count,
    sum(e.muat_cnt)::bigint as muat_count,
    sum(e.bongkar_cnt)::bigint as bongkar_count,
    sum(e.mv_cnt)::bigint as oversee_moves_count,
    sum(e.in_cnt)::bigint as in_moves_count,
    sum(e.out_cnt)::bigint as out_moves_count,
    sum(e.adj_cnt)::bigint as adjust_moves_count,
    coalesce(sum(e.in_qty), 0)::numeric as total_in_qty,
    coalesce(sum(e.out_qty), 0)::numeric as total_out_qty,
    sum(e.sh_cnt)::bigint as shortage_count,
    coalesce(array_agg(distinct e.container_no order by e.container_no) filter (where e.container_no is not null), '{}'::text[]) as containers,
    coalesce(array_agg(distinct e.plate_no order by e.plate_no) filter (where e.plate_no is not null), '{}'::text[]) as truck_plates,
    coalesce(array_agg(distinct e.loc_code order by e.loc_code) filter (where e.loc_code is not null), '{}'::text[]) as locations,
    (coalesce(array_agg(distinct e.doc_ref order by e.doc_ref) filter (where e.doc_ref is not null), '{}'::text[]))[1:25] as doc_refs,
    min(e.event_at) as first_seen_at,
    max(e.event_at) as last_seen_at
  from raw_events e
  where e.cust_key <> ''
  group by e.cust_key
  order by max(e.event_at) desc, e.cust_key asc;
$$;
revoke all on function public.list_extracted_customers(timestamptz, timestamptz, uuid) from public, anon;
grant execute on function public.list_extracted_customers(timestamptz, timestamptz, uuid) to authenticated;
