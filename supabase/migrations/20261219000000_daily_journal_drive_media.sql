-- Unified Daily Journal Report, Staff-ID Searchable Photo Codes, Universal GDrive Media Routing,
-- Container Number tracking, and Multi-Series Graph Movement Trends.
--
-- Fully backward-compatible with older OverCam & Stock Overseee builds:
--   - All new table columns are nullable or defaulted.
--   - Existing RPCs extend only via trailing `DEFAULT NULL` parameters.
--   - `movement_daily` remains intact alongside new `movement_daily_trends`.

-- =============================================================================
-- 1. Extend overcam_jobs, stock_shortages & movements (backward-compatible)
-- =============================================================================

alter table public.overcam_jobs
  add column if not exists journal_code text,
  add column if not exists container_number text,
  add column if not exists status text not null default 'finished'
    check (status in ('pending', 'finished'));

alter table public.overcam_jobs
  alter column finished_at drop not null;

create unique index if not exists overcam_jobs_team_journal_code_uidx
  on public.overcam_jobs (team_id, journal_code)
  where journal_code is not null;

create index if not exists overcam_jobs_team_status_started_idx
  on public.overcam_jobs (team_id, status, started_at desc);

alter table public.stock_shortages
  add column if not exists journal_code text,
  add column if not exists container_number text;

create index if not exists stock_shortages_team_journal_idx
  on public.stock_shortages (team_id, journal_code)
  where journal_code is not null;

alter table public.movements
  add column if not exists journal_code text,
  add column if not exists container_number text,
  add column if not exists customer_name text;

create index if not exists movements_team_journal_idx
  on public.movements (team_id, journal_code)
  where journal_code is not null;

-- Rebuild views so newly added columns appear cleanly.
drop view if exists public.stock_shortages_list;
create view public.stock_shortages_list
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

grant select on public.stock_shortages_list to authenticated;

drop view if exists public.movement_history;
create view public.movement_history
with (security_invoker = true) as
select
  m.id,
  m.kind,
  m.qty,
  m.note,
  m.created_at,
  m.created_by,
  m.product_id,
  p.name as product_name,
  p.barcode,
  p.unit,
  m.from_location_id,
  lf.code as from_code,
  m.to_location_id,
  lt.code as to_code,
  m.qty_before,
  m.qty_after,
  m.actor_name,
  m.transfer_id,
  m.detail,
  m.scanned_at,
  m.doc_type,
  m.doc_number,
  coalesce(m.doc_at, m.scanned_at, m.created_at) as doc_at,
  m.journal_code,
  m.container_number,
  m.customer_name
from public.movements m
join public.products p on p.id = m.product_id
left join public.locations lf on lf.id = m.from_location_id
left join public.locations lt on lt.id = m.to_location_id;

grant select on public.movement_history to authenticated;

-- =============================================================================
-- 2. Immutable Lock Protection on Finished OverCam Jobs (Pending can update)
-- =============================================================================

create or replace function private.protect_finished_overcam_job()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.status = 'finished' then
    -- Allow background async Drive folder attachment or Web note update only when core job data stays intact.
    if new.status is distinct from old.status
       or new.job_type is distinct from old.job_type
       or new.location_id is distinct from old.location_id
       or new.customer_name is distinct from old.customer_name
       or new.container_number is distinct from old.container_number
       or new.truck_plate is distinct from old.truck_plate
       or new.started_at is distinct from old.started_at
       or new.finished_at is distinct from old.finished_at
       or new.item_count is distinct from old.item_count
       or new.items_json is distinct from old.items_json
       or new.journal_code is distinct from old.journal_code then
      raise exception 'Finished OverCam jobs are permanently locked and cannot be modified.';
    end if;
  end if;
  return new;
end $$;
revoke all on function private.protect_finished_overcam_job() from public, anon, authenticated;

drop trigger if exists overcam_jobs_device on public.overcam_jobs;
create trigger overcam_jobs_device before insert or update on public.overcam_jobs
  for each row execute function private.reject_blocked_device();

drop trigger if exists overcam_jobs_protect_finished on public.overcam_jobs;
create trigger overcam_jobs_protect_finished before update on public.overcam_jobs
  for each row execute function private.protect_finished_overcam_job();

drop policy if exists "operators update pending overcam jobs" on public.overcam_jobs;
create policy "operators update pending overcam jobs" on public.overcam_jobs
  for update to authenticated
  using (
    team_id = (select public.my_team())
    and public.has_role('owner', 'oversee', 'staff')
    and public.can_access_location(location_id)
  )
  with check (
    team_id = (select public.my_team())
    and public.has_role('owner', 'oversee', 'staff')
    and public.can_access_location(location_id)
    and status in ('pending', 'finished')
  );

-- =============================================================================
-- 3. Universal Drive Media Table (Metadata & Links Only — No Image Binaries)
-- =============================================================================

create table if not exists public.drive_media (
  id                  uuid primary key default gen_random_uuid(),
  team_id             uuid not null default public.my_team() references public.teams(id) on delete cascade,
  location_id         uuid references public.locations(id) on delete set null,
  client_id           uuid not null unique,
  journal_code        text,
  photo_code          text,
  category            text not null check (category in ('overcam_muat', 'overcam_bongkar', 'input', 'output', 'transfer', 'adjust', 'journal')),
  direction           text not null check (direction in ('IN', 'OUT', 'TRANSFER', 'ADJUST', 'JOURNAL')),
  phase               text not null default 'doc' check (phase in ('begin', 'item', 'finish', 'doc', 'note')),
  customer_name       text,
  container_number    text,
  truck_plate         text,
  item_name           text,
  qty                 numeric(14,3),
  unit                text,
  overcam_job_id      uuid references public.overcam_jobs(id) on delete set null,
  movement_id         bigint references public.movements(id) on delete set null,
  transfer_id         uuid references public.transfers(id) on delete set null,
  doc_type            text,
  doc_number          text,
  job_ref             text,
  filename            text not null,
  captured_at         timestamptz not null default now(),
  drive_file_id       text,
  drive_folder_url    text,
  drive_web_view_link text,
  upload_status       text not null default 'pending' check (upload_status in ('pending', 'uploaded', 'failed')),
  last_error          text,
  created_by          uuid default auth.uid() references auth.users(id) on delete set null,
  actor_name          text default public.actor_name(),
  note                text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create unique index if not exists drive_media_team_photo_code_uidx
  on public.drive_media (team_id, photo_code)
  where photo_code is not null;

create index if not exists drive_media_team_journal_idx
  on public.drive_media (team_id, journal_code, captured_at);

create index if not exists drive_media_team_loc_idx
  on public.drive_media (team_id, location_id, captured_at desc);

create index if not exists drive_media_movement_idx
  on public.drive_media (movement_id)
  where movement_id is not null;

create index if not exists drive_media_job_idx
  on public.drive_media (overcam_job_id)
  where overcam_job_id is not null;

alter table public.drive_media enable row level security;

drop policy if exists "team reads accessible drive media" on public.drive_media;
create policy "team reads accessible drive media" on public.drive_media
  for select to authenticated
  using (
    team_id = (select public.my_team())
    and (location_id is null or public.can_access_location(location_id))
  );

drop policy if exists "operators insert drive media" on public.drive_media;
create policy "operators insert drive media" on public.drive_media
  for insert to authenticated
  with check (
    team_id = (select public.my_team())
    and public.has_role('owner', 'oversee', 'staff')
    and (location_id is null or public.can_access_location(location_id))
  );

drop policy if exists "operators update drive media" on public.drive_media;
create policy "operators update drive media" on public.drive_media
  for update to authenticated
  using (
    team_id = (select public.my_team())
    and public.has_role('owner', 'oversee', 'staff')
    and (location_id is null or public.can_access_location(location_id))
  )
  with check (
    team_id = (select public.my_team())
    and public.has_role('owner', 'oversee', 'staff')
    and (location_id is null or public.can_access_location(location_id))
  );

-- Extend tag_web_updates so drive_media updates also get Updated with WEB & updated_at.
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
  elsif tg_table_name = 'drive_media' then
    new.note := private.append_web_note(new.note);
  end if;

  return new;
end $$;
revoke all on function private.tag_web_updates() from public, anon, authenticated;

drop trigger if exists drive_media_device on public.drive_media;
create trigger drive_media_device before insert on public.drive_media
  for each row execute function private.reject_blocked_device();

drop trigger if exists drive_media_web_updates on public.drive_media;
create trigger drive_media_web_updates before update on public.drive_media
  for each row execute function private.tag_web_updates();

-- =============================================================================
-- 4. Journal Sequence Seeding & Collision-Safe Upsert Helpers
-- =============================================================================

-- Computes next daily counter for an exact prefix (`DJ<YYMMDD><StaffID>[W<2>]`),
-- checking overcam_jobs, movements, and drive_media so reinstalled/second phones never collide.
create or replace function public.get_next_journal_seq(p_prefix text)
returns int
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_team   uuid := public.my_team();
  v_prefix text := upper(regexp_replace(coalesce(p_prefix, ''), '[^A-Z0-9]+', '', 'g'));
  v_pat    text;
  v_max    int := 0;
begin
  if auth.uid() is null or v_team is null or v_prefix = '' then
    return 1;
  end if;

  v_pat := '^' || v_prefix || '([0-9]+)(?:R[0-9]+)?$';

  select coalesce(max(seq_num), 0) into v_max
    from (
      select ((regexp_match(upper(oj.journal_code), v_pat))[1])::int as seq_num
        from public.overcam_jobs oj
       where oj.team_id = v_team and oj.journal_code like v_prefix || '%'
      union all
      select ((regexp_match(upper(m.journal_code), v_pat))[1])::int as seq_num
        from public.movements m
       where m.team_id = v_team and m.journal_code like v_prefix || '%'
      union all
      select ((regexp_match(upper(dm.journal_code), v_pat))[1])::int as seq_num
        from public.drive_media dm
       where dm.team_id = v_team and dm.journal_code like v_prefix || '%'
    ) s
   where seq_num is not null;

  return coalesce(v_max, 0) + 1;
end $$;
revoke all on function public.get_next_journal_seq(text) from public, anon;
grant execute on function public.get_next_journal_seq(text) to authenticated;

-- Collision-safe upsert for OverCam pending & finished jobs:
-- If an offline code collides on `(team_id, journal_code)` for another UUID, retries with `R2`, `R3`, ...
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
    -- Preserve permanent lock: optionally backfill drive_folder_url if initially null.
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

-- Collision-safe upsert for drive_media metadata rows (`client_id` idempotent; `photo_code` auto-suffixed on collision).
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
  v_row   public.drive_media;
  v_base_p text := nullif(upper(regexp_replace(coalesce(p_photo_code, ''), '[^A-Z0-9]+', '', 'g')), '');
  v_code_p text := v_base_p;
  v_code_j text := nullif(upper(regexp_replace(coalesce(p_journal_code, ''), '[^A-Z0-9]+', '', 'g')), '');
  v_try    int := 1;
begin
  if auth.uid() is null or v_team is null or not public.has_role('owner', 'oversee', 'staff') then
    raise exception 'Your account is not allowed to record journal media';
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
        v_team, p_location_id, p_client_id, v_code_j, v_code_p,
        coalesce(nullif(trim(p_category), ''), 'journal'),
        coalesce(nullif(upper(trim(p_direction)), ''), 'JOURNAL'),
        coalesce(nullif(lower(trim(p_phase)), ''), 'doc'),
        nullif(trim(coalesce(p_customer_name, '')), ''),
        nullif(trim(coalesce(p_container_number, '')), ''),
        nullif(trim(coalesce(p_truck_plate, '')), ''),
        nullif(trim(coalesce(p_item_name, '')), ''),
        p_qty,
        nullif(trim(coalesce(p_unit, '')), ''),
        p_overcam_job_id,
        p_movement_id,
        p_transfer_id,
        nullif(upper(trim(coalesce(p_doc_type, ''))), ''),
        nullif(trim(coalesce(p_doc_number, '')), ''),
        nullif(trim(coalesce(p_job_ref, '')), ''),
        coalesce(nullif(trim(p_filename), ''), 'photo.jpg'),
        coalesce(p_captured_at, now()),
        nullif(trim(coalesce(p_drive_file_id, '')), ''),
        nullif(trim(coalesce(p_drive_folder_url, '')), ''),
        nullif(trim(coalesce(p_drive_web_view_link, '')), ''),
        case when p_upload_status in ('pending', 'uploaded', 'failed') then p_upload_status else 'pending' end,
        nullif(trim(coalesce(p_last_error, '')), ''),
        auth.uid(),
        v_actor,
        nullif(trim(coalesce(p_note, '')), '')
      )
      on conflict (client_id) do update set
        location_id         = coalesce(excluded.location_id, public.drive_media.location_id),
        journal_code        = coalesce(excluded.journal_code, public.drive_media.journal_code),
        photo_code          = coalesce(public.drive_media.photo_code, excluded.photo_code),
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

-- =============================================================================
-- 5. Update Movement / Adjustment / OverCam RPCs with Journal Code & Container
-- =============================================================================

drop function if exists private.record_movement_core(uuid, timestamptz, text, uuid, numeric, uuid, uuid, text, text, text, text, timestamptz);
create or replace function private.record_movement_core(
  p_client_id        uuid,
  p_scanned_at       timestamptz,
  p_kind             text,
  p_product_id       uuid,
  p_qty              numeric,
  p_from             uuid default null,
  p_to               uuid default null,
  p_note             text default null,
  p_job_ref          text default 'STOCK-OVERSEE',
  p_doc_type         text default null,
  p_doc_number       text default null,
  p_doc_at           timestamptz default null,
  p_journal_code     text default null,
  p_container_number text default null,
  p_customer_name    text default null
)
returns public.movements
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team        uuid := public.my_team();
  v_actor       text := public.actor_name();
  v_transfer    uuid;
  v_row         public.movements;
  v_name        text;
  v_unit        text;
  v_grade_id    uuid;
  v_from        text;
  v_to          text;
  v_loc         uuid;
  v_avail       numeric := 0;
  v_deduct      numeric := 0;
  v_missing     numeric := 0;
  v_shortage_id uuid;
  v_scanned     timestamptz := least(coalesce(p_scanned_at, now()), now());
  v_doc_type    text := nullif(upper(trim(coalesce(p_doc_type, ''))), '');
  v_doc_number  text := nullif(left(trim(coalesce(p_doc_number, '')), 80), '');
  v_doc_at      timestamptz := coalesce(p_doc_at, v_scanned);
  v_doc_label   text := nullif(trim(concat_ws(' ', v_doc_type, v_doc_number)), '');
  v_journal     text := nullif(upper(regexp_replace(coalesce(p_journal_code, ''), '[^A-Z0-9]+', '', 'g')), '');
  v_container   text := nullif(trim(coalesce(p_container_number, '')), '');
  v_customer    text := nullif(trim(coalesce(p_customer_name, '')), '');
  v_short_ref   text;
begin
  if auth.uid() is null or v_team is null or not public.has_role('owner', 'oversee', 'staff') then
    raise exception 'Your account is not allowed to change stock';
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

  select name, unit, grade_id
    into v_name, v_unit, v_grade_id
    from public.products
   where id = p_product_id and team_id = v_team;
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

  select code into v_from from public.locations where id = p_from;
  select code into v_to   from public.locations where id = p_to;

  if p_kind = 'IN' then
    insert into public.stock_levels (team_id, product_id, location_id, qty)
    values (v_team, p_product_id, p_to, p_qty)
    on conflict (product_id, location_id)
    do update set qty = public.stock_levels.qty + excluded.qty, updated_at = now();

    insert into public.movements
      (team_id, kind, product_id, from_location_id, to_location_id, qty, note, created_by, actor_name, scanned_at, doc_type, doc_number, doc_at, journal_code, container_number, customer_name)
    values
      (v_team, p_kind, p_product_id, null, p_to, p_qty, nullif(trim(p_note), ''), auth.uid(), v_actor, v_scanned, v_doc_type, v_doc_number, v_doc_at, v_journal, v_container, v_customer)
    returning * into v_row;

    perform private.notify(
      v_team, array(select private.location_people(v_team, p_to, true)), 'stock_change',
      'Stock in at ' || v_to || coalesce(' [' || v_doc_label || ']', ''),
      v_actor || ': +' || private.qty_text(p_qty, v_unit) || ' ' || v_name,
      jsonb_build_object('movement_id', v_row.id, 'product_id', p_product_id, 'location_id', p_to)
    );
    return v_row;
  end if;

  insert into public.stock_levels (team_id, product_id, location_id, qty)
  values (v_team, p_product_id, p_from, 0)
  on conflict (product_id, location_id) do nothing;

  select qty into v_avail
    from public.stock_levels
   where product_id = p_product_id and location_id = p_from
   for update;

  v_deduct  := least(coalesce(v_avail, 0), p_qty);
  v_missing := greatest(p_qty - v_deduct, 0);

  if v_deduct > 0 then
    update public.stock_levels
       set qty = qty - v_deduct, updated_at = now()
     where product_id = p_product_id and location_id = p_from;
  end if;

  if p_kind = 'TRANSFER' then
    insert into public.transfers
      (team_id, product_id, from_location_id, to_location_id, qty_sent, note, sent_by, sent_by_name)
    values (v_team, p_product_id, p_from, p_to, p_qty,
            nullif(trim(concat_ws(' · ', v_doc_label, nullif(trim(p_note), ''))), ''),
            auth.uid(), v_actor)
    returning id into v_transfer;
  end if;

  if v_deduct > 0 or p_kind = 'TRANSFER' then
    insert into public.movements
      (team_id, kind, product_id, from_location_id, to_location_id, qty, note, created_by, actor_name, transfer_id, scanned_at, doc_type, doc_number, doc_at, journal_code, container_number, customer_name)
    values (
      v_team, p_kind, p_product_id, p_from, p_to,
      case when p_kind = 'TRANSFER' then p_qty else v_deduct end,
      nullif(trim(p_note), ''), auth.uid(), v_actor, v_transfer, v_scanned, v_doc_type, v_doc_number, v_doc_at,
      v_journal, v_container, v_customer
    )
    returning * into v_row;
  end if;

  if v_missing > 0 then
    v_short_ref := coalesce(v_journal, v_doc_label, nullif(trim(p_job_ref), ''), 'STOCK-OVERSEE');
    insert into public.stock_shortages (
      team_id, location_id, to_location_id, product_id, grade_id, client_id,
      job_ref, journal_code, kind, customer_name, container_number, requested_qty, deducted_qty, missing_qty,
      movement_id, transfer_id, reported_by, actor_name, scanned_at, note
    ) values (
      v_team, p_from, p_to, p_product_id, v_grade_id, coalesce(p_client_id, gen_random_uuid()),
      v_short_ref, v_journal, p_kind, coalesce(v_customer, ''), v_container,
      p_qty, v_deduct, v_missing,
      v_row.id, v_transfer, auth.uid(), v_actor, v_doc_at, nullif(trim(p_note), '')
    )
    returning id into v_shortage_id;

    perform private.notify(
      v_team, array(select private.location_people(v_team, p_from)), 'low_stock',
      'Missing stock at ' || v_from,
      v_name || ': missing ' || private.qty_text(v_missing, v_unit)
        || ' (' || v_short_ref || ' · ' || v_actor || '). Check IN/OUT in Consolidation.',
      jsonb_build_object('shortage_id', v_shortage_id, 'product_id', p_product_id, 'location_id', p_from)
    );
  end if;

  if p_kind = 'TRANSFER' then
    perform private.notify(
      v_team, array(select private.location_people(v_team, p_to)), 'transfer_incoming',
      'Incoming to ' || v_to || coalesce(' [' || v_doc_label || ']', ''),
      private.qty_text(p_qty, v_unit) || ' ' || v_name || ' sent from ' || v_from || ' by ' || v_actor || '. Please receive it.',
      jsonb_build_object('transfer_id', v_transfer, 'product_id', p_product_id, 'location_id', p_to)
    );
  end if;

  if v_row.id is not null then
    v_loc := coalesce(p_from, p_to);
    perform private.notify(
      v_team, array(select private.location_people(v_team, v_loc, true)), 'stock_change',
      case p_kind when 'OUT' then 'Stock out at ' || v_from
                  else 'Sent from ' || v_from || ' to ' || v_to end || coalesce(' [' || v_doc_label || ']', ''),
      v_actor || ': −' || private.qty_text(v_row.qty, v_unit) || ' ' || v_name,
      jsonb_build_object('movement_id', v_row.id, 'product_id', p_product_id, 'location_id', v_loc)
    );
  end if;

  return v_row;
end $$;
revoke all on function private.record_movement_core(uuid, timestamptz, text, uuid, numeric, uuid, uuid, text, text, text, text, timestamptz, text, text, text) from public, anon, authenticated;

drop function if exists public.record_movement(text, uuid, numeric, uuid, uuid, text, text, text, timestamptz);
create or replace function public.record_movement(
  p_kind             text,
  p_product_id       uuid,
  p_qty              numeric,
  p_from             uuid default null,
  p_to               uuid default null,
  p_note             text default null,
  p_doc_type         text default null,
  p_doc_number       text default null,
  p_doc_at           timestamptz default null,
  p_journal_code     text default null,
  p_container_number text default null,
  p_customer_name    text default null
)
returns public.movements
language plpgsql
security definer
set search_path = ''
as $$
begin
  return private.record_movement_core(
    null, now(), p_kind, p_product_id, p_qty, p_from, p_to, p_note,
    'STOCK-OVERSEE', p_doc_type, p_doc_number, p_doc_at,
    p_journal_code, p_container_number, p_customer_name
  );
end $$;
revoke all on function public.record_movement(text, uuid, numeric, uuid, uuid, text, text, text, timestamptz, text, text, text) from public;
grant execute on function public.record_movement(text, uuid, numeric, uuid, uuid, text, text, text, timestamptz, text, text, text) to authenticated;

drop function if exists public.record_movement_sync(uuid, timestamptz, text, uuid, numeric, uuid, uuid, text, text, text, timestamptz);
create or replace function public.record_movement_sync(
  p_client_id        uuid,
  p_scanned_at       timestamptz,
  p_kind             text,
  p_product_id       uuid,
  p_qty              numeric,
  p_from             uuid default null,
  p_to               uuid default null,
  p_note             text default null,
  p_doc_type         text default null,
  p_doc_number       text default null,
  p_doc_at           timestamptz default null,
  p_journal_code     text default null,
  p_container_number text default null,
  p_customer_name    text default null
)
returns public.movements
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team     uuid := public.my_team();
  v_row      public.movements;
  v_existing bigint;
begin
  if p_client_id is null then
    raise exception 'Missing client id';
  end if;
  if auth.uid() is null or v_team is null then
    raise exception 'Not signed in';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_client_id::text, 0));
  if exists (select 1 from public.sync_receipts where client_id = p_client_id) then
    select movement_id into v_existing from public.sync_receipts where client_id = p_client_id;
    if v_existing is not null then
      select * into v_row from public.movements where id = v_existing;
    end if;
    return v_row;
  end if;

  v_row := private.record_movement_core(
    p_client_id, p_scanned_at, p_kind, p_product_id, p_qty, p_from, p_to, p_note,
    'STOCK-OVERSEE', p_doc_type, p_doc_number, p_doc_at,
    p_journal_code, p_container_number, p_customer_name
  );
  insert into public.sync_receipts (client_id, team_id, movement_id)
  values (p_client_id, v_team, v_row.id);
  return v_row;
end $$;
revoke all on function public.record_movement_sync(uuid, timestamptz, text, uuid, numeric, uuid, uuid, text, text, text, timestamptz, text, text, text) from public;
grant execute on function public.record_movement_sync(uuid, timestamptz, text, uuid, numeric, uuid, uuid, text, text, text, timestamptz, text, text, text) to authenticated;

drop function if exists public.record_graded_movement(uuid, timestamptz, text, uuid, uuid, numeric, uuid, uuid, text, text, text, timestamptz);
create or replace function public.record_graded_movement(
  p_client_id        uuid,
  p_scanned_at       timestamptz,
  p_kind             text,
  p_product_id       uuid,
  p_grade_id         uuid,
  p_qty              numeric,
  p_from             uuid default null,
  p_to               uuid default null,
  p_note             text default null,
  p_doc_type         text default null,
  p_doc_number       text default null,
  p_doc_at           timestamptz default null,
  p_journal_code     text default null,
  p_container_number text default null,
  p_customer_name    text default null
)
returns public.movements
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing bigint;
  v_prod_id  uuid;
  v_row      public.movements;
begin
  if p_client_id is null then
    raise exception 'Missing client id';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_client_id::text, 0));
  if exists (select 1 from public.sync_receipts where client_id = p_client_id) then
    select movement_id into v_existing from public.sync_receipts where client_id = p_client_id;
    if v_existing is not null then
      select * into v_row from public.movements where id = v_existing;
    end if;
    return v_row;
  end if;

  v_prod_id := private.grade_version(p_product_id, p_grade_id);
  v_row := public.record_movement_sync(
    p_client_id, p_scanned_at, p_kind, v_prod_id, p_qty, p_from, p_to, p_note,
    p_doc_type, p_doc_number, p_doc_at,
    p_journal_code, p_container_number, p_customer_name
  );
  perform private.remember_grade_note(v_prod_id, p_note);
  return v_row;
end $$;
revoke all on function public.record_graded_movement(uuid, timestamptz, text, uuid, uuid, numeric, uuid, uuid, text, text, text, timestamptz, text, text, text) from public;
grant execute on function public.record_graded_movement(uuid, timestamptz, text, uuid, uuid, numeric, uuid, uuid, text, text, text, timestamptz, text, text, text) to authenticated;

drop function if exists public.record_adjustment(uuid, uuid, numeric, text, text, text, timestamptz);
create or replace function public.record_adjustment(
  p_product_id       uuid,
  p_location_id      uuid,
  p_new_qty          numeric,
  p_note             text default null,
  p_doc_type         text default null,
  p_doc_number       text default null,
  p_doc_at           timestamptz default null,
  p_journal_code     text default null,
  p_container_number text default null,
  p_customer_name    text default null
)
returns public.movements
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team       uuid := public.my_team();
  v_actor      text := public.actor_name();
  v_old        numeric;
  v_delta      numeric;
  v_row        public.movements;
  v_name       text;
  v_unit       text;
  v_loc        text;
  v_doc_type   text := nullif(upper(trim(coalesce(p_doc_type, ''))), '');
  v_doc_number text := nullif(left(trim(coalesce(p_doc_number, '')), 80), '');
  v_doc_at     timestamptz := coalesce(p_doc_at, now());
  v_journal    text := nullif(upper(regexp_replace(coalesce(p_journal_code, ''), '[^A-Z0-9]+', '', 'g')), '');
  v_container  text := nullif(trim(coalesce(p_container_number, '')), '');
  v_customer   text := nullif(trim(coalesce(p_customer_name, '')), '');
begin
  if not public.has_role('owner', 'oversee') or v_team is null then
    raise exception 'Only Team Leader and Oversee can adjust stock';
  end if;
  if p_new_qty is null or p_new_qty < 0 then
    raise exception 'Counted quantity cannot be negative';
  end if;
  select name, unit into v_name, v_unit from public.products where id = p_product_id and team_id = v_team;
  select code into v_loc from public.locations where id = p_location_id and team_id = v_team;
  if v_name is null or v_loc is null then
    raise exception 'Product or location not found';
  end if;
  if not public.can_access_location(p_location_id) then
    raise exception 'You do not have access to this location';
  end if;

  select qty into v_old from public.stock_levels
   where product_id = p_product_id and location_id = p_location_id
   for update;
  v_old := coalesce(v_old, 0);
  v_delta := p_new_qty - v_old;
  if v_delta = 0 then
    raise exception 'Stock is already %', v_old;
  end if;

  insert into public.stock_levels (team_id, product_id, location_id, qty)
  values (v_team, p_product_id, p_location_id, p_new_qty)
  on conflict (product_id, location_id)
  do update set qty = excluded.qty, updated_at = now();

  insert into public.movements
    (team_id, kind, product_id, from_location_id, to_location_id, qty, qty_before, qty_after, note, created_by, actor_name, scanned_at, doc_type, doc_number, doc_at, journal_code, container_number, customer_name)
  values (
    v_team, 'ADJUST', p_product_id,
    case when v_delta < 0 then p_location_id end,
    case when v_delta > 0 then p_location_id end,
    abs(v_delta), v_old, p_new_qty, nullif(trim(p_note), ''), auth.uid(), v_actor, v_doc_at,
    v_doc_type, v_doc_number, v_doc_at, v_journal, v_container, v_customer
  )
  returning * into v_row;

  perform private.notify(
    v_team, array(select private.location_people(v_team, p_location_id, true)), 'stock_change',
    'Stock count at ' || v_loc,
    v_actor || ': ' || v_name || ' ' || private.qty_text(v_old, v_unit) || ' → ' || private.qty_text(p_new_qty, v_unit),
    jsonb_build_object('movement_id', v_row.id, 'product_id', p_product_id, 'location_id', p_location_id)
  );

  return v_row;
end $$;
revoke all on function public.record_adjustment(uuid, uuid, numeric, text, text, text, timestamptz, text, text, text) from public;
grant execute on function public.record_adjustment(uuid, uuid, numeric, text, text, text, timestamptz, text, text, text) to authenticated;

drop function if exists public.record_graded_adjustment(uuid, uuid, uuid, numeric, text, text, text, timestamptz);
create or replace function public.record_graded_adjustment(
  p_product_id       uuid,
  p_grade_id         uuid,
  p_location_id      uuid,
  p_new_qty          numeric,
  p_note             text default null,
  p_doc_type         text default null,
  p_doc_number       text default null,
  p_doc_at           timestamptz default null,
  p_journal_code     text default null,
  p_container_number text default null,
  p_customer_name    text default null
)
returns public.movements
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id  uuid;
  v_row public.movements;
begin
  if not public.has_role('owner', 'oversee') or public.my_team() is null then
    raise exception 'Only Team Leader and Oversee can adjust stock';
  end if;
  v_id := private.grade_version(p_product_id, p_grade_id);
  v_row := public.record_adjustment(
    v_id, p_location_id, p_new_qty, p_note, p_doc_type, p_doc_number, p_doc_at,
    p_journal_code, p_container_number, p_customer_name
  );
  perform private.remember_grade_note(v_id, p_note);
  return v_row;
end $$;
revoke all on function public.record_graded_adjustment(uuid, uuid, uuid, numeric, text, text, text, timestamptz, text, text, text) from public;
grant execute on function public.record_graded_adjustment(uuid, uuid, uuid, numeric, text, text, text, timestamptz, text, text, text) to authenticated;

drop function if exists public.record_camera_movement(uuid, timestamptz, text, uuid, uuid, boolean, numeric, uuid, uuid, text, text, text, text, text, text, timestamptz);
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
-- 6. Daily Journal Unified View (`daily_journal_rows`) — Non-Duplicated
-- =============================================================================

drop view if exists public.daily_journal_rows;
create view public.daily_journal_rows
with (security_invoker = true) as
-- Part A: Every recorded inventory movement (both manual DO/TGO/OTC & OverCam OVC)
select
  'mv:' || m.id::text as row_uid,
  'movement'::text as row_source,
  m.team_id,
  coalesce(case when m.kind = 'IN' then m.to_location_id else m.from_location_id end, m.to_location_id, m.from_location_id) as location_id,
  coalesce(case when m.kind = 'IN' then lt.code else lf.code end, lt.code, lf.code, '') as location_code,
  m.to_location_id,
  lt.code as to_location_code,
  coalesce(m.journal_code, oj.journal_code) as journal_code,
  dm_best.photo_code as photo_code,
  case
    when oj.job_type = 'MUAT' then 'overcam_muat'
    when oj.job_type = 'BONGKAR' then 'overcam_bongkar'
    when m.kind = 'IN' then 'input'
    when m.kind = 'OUT' then 'output'
    when m.kind = 'TRANSFER' then 'transfer'
    else 'adjust'
  end as category,
  m.kind as direction,
  coalesce(oj.status, 'finished') as status,
  coalesce(oj.started_at, m.doc_at, m.scanned_at, m.created_at) as started_at,
  coalesce(oj.finished_at, m.doc_at, m.scanned_at, m.created_at) as finished_at,
  coalesce(m.doc_at, m.scanned_at, m.created_at) as journal_at,
  coalesce(nullif(m.customer_name, ''), oj.customer_name) as customer_name,
  coalesce(nullif(m.container_number, ''), oj.container_number) as container_number,
  oj.truck_plate,
  m.product_id,
  p.name as item_name,
  p.barcode,
  gr.name as grade_name,
  m.qty,
  p.unit,
  m.doc_type,
  m.doc_number,
  coalesce(oj.job_ref, nullif(trim(concat_ws(' ', m.doc_type, m.doc_number)), '')) as job_ref,
  m.actor_name,
  dm_best.drive_web_view_link,
  coalesce(dm_best.drive_folder_url, oj.drive_folder_url) as drive_folder_url,
  coalesce(dm_all.photos_json, '[]'::jsonb) as drive_photos,
  m.note,
  m.id as movement_id,
  oj.id as overcam_job_id
from public.movements m
join public.products p on p.id = m.product_id
left join public.recognition_terms gr on gr.id = p.grade_id
left join public.locations lf on lf.id = m.from_location_id
left join public.locations lt on lt.id = m.to_location_id
left join lateral (
  select o.*
    from public.overcam_jobs o
   where o.team_id = m.team_id
     and (
       (m.journal_code is not null and o.journal_code = m.journal_code)
       or (m.doc_type = 'OVC' and m.doc_number is not null and o.job_ref = m.doc_number)
     )
   order by (case when m.journal_code is not null and o.journal_code = m.journal_code then 0 else 1 end),
            o.started_at desc
   limit 1
) oj on true
left join lateral (
  select dm.photo_code, dm.drive_web_view_link, dm.drive_folder_url
    from public.drive_media dm
   where dm.team_id = m.team_id
     and (
       dm.movement_id = m.id
       or (
         dm.movement_id is null
         and (
           (oj.id is not null and dm.overcam_job_id = oj.id)
           or (coalesce(m.journal_code, oj.journal_code) is not null and dm.journal_code = coalesce(m.journal_code, oj.journal_code))
         )
       )
     )
   order by
     (case when dm.movement_id = m.id then 0 else 1 end),
     (case when dm.phase = 'item' and dm.item_name = p.name then 0 when dm.phase = 'doc' then 1 else 2 end),
     dm.captured_at asc
   limit 1
) dm_best on true
left join lateral (
  select jsonb_agg(
    jsonb_build_object(
      'photo_code', dm.photo_code,
      'phase', dm.phase,
      'filename', dm.filename,
      'drive_web_view_link', dm.drive_web_view_link,
      'drive_folder_url', dm.drive_folder_url,
      'upload_status', dm.upload_status
    )
    order by dm.captured_at asc, dm.photo_code asc
  ) as photos_json
    from public.drive_media dm
   where dm.team_id = m.team_id
     and (
       dm.movement_id = m.id
       or (oj.id is not null and dm.overcam_job_id = oj.id)
       or (coalesce(m.journal_code, oj.journal_code) is not null and dm.journal_code = coalesce(m.journal_code, oj.journal_code))
     )
) dm_all on true

union all

-- Part B: Pending OverCam jobs & finished OverCam jobs/items that did not emit a movements row (e.g. 0-stock shortage or header-only)
select
  'oj:' || oj.id::text || ':' || coalesce(item_row.ord::text, '0') as row_uid,
  'overcam_job'::text as row_source,
  oj.team_id,
  oj.location_id,
  coalesce(loc.code, '') as location_code,
  null::uuid as to_location_id,
  null::text as to_location_code,
  oj.journal_code,
  dm_best.photo_code,
  case when oj.job_type = 'BONGKAR' then 'overcam_bongkar' else 'overcam_muat' end as category,
  coalesce(
    nullif(upper(item_row.val->>'action'), ''),
    case when oj.job_type = 'BONGKAR' then 'IN' else 'OUT' end
  ) as direction,
  oj.status,
  oj.started_at,
  oj.finished_at,
  coalesce(
    nullif(item_row.val->>'captured_at', '')::timestamptz,
    oj.finished_at,
    oj.started_at
  ) as journal_at,
  oj.customer_name,
  oj.container_number,
  oj.truck_plate,
  nullif(item_row.val->>'product_id', '')::uuid as product_id,
  coalesce(nullif(item_row.val->>'product_name', ''), oj.job_type || ' Truck Header') as item_name,
  null::text as barcode,
  nullif(item_row.val->>'grade', '') as grade_name,
  coalesce(nullif(item_row.val->>'qty', '')::numeric, 0) as qty,
  coalesce(nullif(item_row.val->>'unit', ''), '') as unit,
  'OVC'::text as doc_type,
  coalesce(oj.journal_code, oj.job_ref) as doc_number,
  oj.job_ref,
  oj.actor_name,
  dm_best.drive_web_view_link,
  coalesce(dm_best.drive_folder_url, oj.drive_folder_url) as drive_folder_url,
  coalesce(dm_all.photos_json, '[]'::jsonb) as drive_photos,
  oj.note,
  null::bigint as movement_id,
  oj.id as overcam_job_id
from public.overcam_jobs oj
left join public.locations loc on loc.id = oj.location_id
left join lateral (
  select val, ord
    from jsonb_array_elements(
      case
        when jsonb_typeof(oj.items_json) = 'array' and jsonb_array_length(oj.items_json) > 0 then oj.items_json
        else '[{}]'::jsonb
      end
    ) with ordinality as t(val, ord)
) item_row on true
left join lateral (
  select dm.photo_code, dm.drive_web_view_link, dm.drive_folder_url
    from public.drive_media dm
   where dm.team_id = oj.team_id
     and (dm.overcam_job_id = oj.id or (oj.journal_code is not null and dm.journal_code = oj.journal_code))
   order by
     (case when (item_row.val->>'product_name') is not null and dm.item_name = (item_row.val->>'product_name') then 0 else 1 end),
     dm.captured_at asc
   limit 1
) dm_best on true
left join lateral (
  select jsonb_agg(
    jsonb_build_object(
      'photo_code', dm.photo_code,
      'phase', dm.phase,
      'filename', dm.filename,
      'drive_web_view_link', dm.drive_web_view_link,
      'drive_folder_url', dm.drive_folder_url,
      'upload_status', dm.upload_status
    )
    order by dm.captured_at asc, dm.photo_code asc
  ) as photos_json
    from public.drive_media dm
   where dm.team_id = oj.team_id
     and (dm.overcam_job_id = oj.id or (oj.journal_code is not null and dm.journal_code = oj.journal_code))
) dm_all on true
where oj.status = 'pending'
   or not exists (
     select 1
       from public.movements m
      where m.team_id = oj.team_id
        and (
          (oj.journal_code is not null and m.journal_code = oj.journal_code)
          or (m.doc_type = 'OVC' and m.doc_number = oj.job_ref)
        )
        and (
          nullif(item_row.val->>'product_id', '') is null
          or m.product_id = nullif(item_row.val->>'product_id', '')::uuid
        )
   )

union all

-- Part C: Standalone Journal / Proof media entries not linked to any movement or overcam_job
select
  'dm:' || dm.id::text as row_uid,
  'drive_media'::text as row_source,
  dm.team_id,
  dm.location_id,
  coalesce(loc.code, '') as location_code,
  null::uuid as to_location_id,
  null::text as to_location_code,
  dm.journal_code,
  dm.photo_code,
  dm.category,
  dm.direction,
  'finished'::text as status,
  dm.captured_at as started_at,
  dm.captured_at as finished_at,
  dm.captured_at as journal_at,
  dm.customer_name,
  dm.container_number,
  dm.truck_plate,
  null::uuid as product_id,
  coalesce(nullif(dm.item_name, ''), 'Journal Attachment') as item_name,
  null::text as barcode,
  null::text as grade_name,
  coalesce(dm.qty, 0) as qty,
  coalesce(dm.unit, '') as unit,
  dm.doc_type,
  coalesce(dm.doc_number, dm.journal_code) as doc_number,
  coalesce(dm.job_ref, dm.journal_code) as job_ref,
  dm.actor_name,
  dm.drive_web_view_link,
  dm.drive_folder_url,
  jsonb_build_array(
    jsonb_build_object(
      'photo_code', dm.photo_code,
      'phase', dm.phase,
      'filename', dm.filename,
      'drive_web_view_link', dm.drive_web_view_link,
      'drive_folder_url', dm.drive_folder_url,
      'upload_status', dm.upload_status
    )
  ) as drive_photos,
  dm.note,
  null::bigint as movement_id,
  null::uuid as overcam_job_id
from public.drive_media dm
left join public.locations loc on loc.id = dm.location_id
where dm.movement_id is null
  and dm.overcam_job_id is null
  and (
    dm.journal_code is null
    or (
      not exists (
        select 1 from public.movements m
         where m.team_id = dm.team_id and m.journal_code = dm.journal_code
      )
      and not exists (
        select 1 from public.overcam_jobs oj
         where oj.team_id = dm.team_id and oj.journal_code = dm.journal_code
      )
    )
  );

grant select on public.daily_journal_rows to authenticated;

-- =============================================================================
-- 7. Multi-Series Daily Graph Movement Trends RPC (Keeps movement_daily intact)
-- =============================================================================

create or replace function public.movement_daily_trends(
  p_from        timestamptz,
  p_to          timestamptz,
  p_tz          text default 'UTC',
  p_location_id uuid default null
)
returns table (
  day            date,
  in_qty         numeric,
  out_qty        numeric,
  transfer_qty   numeric,
  adjust_qty     numeric,
  in_moves       bigint,
  out_moves      bigint,
  transfer_moves bigint,
  adjust_moves   bigint,
  total_moves    bigint
)
language sql
stable
security invoker
set search_path = ''
as $$
  select
    (coalesce(m.doc_at, m.scanned_at, m.created_at) at time zone p_tz)::date as day,
    coalesce(sum(m.qty) filter (where m.kind = 'IN'), 0) as in_qty,
    coalesce(sum(m.qty) filter (where m.kind = 'OUT'), 0) as out_qty,
    coalesce(sum(m.qty) filter (where m.kind = 'TRANSFER'), 0) as transfer_qty,
    coalesce(sum(m.qty) filter (where m.kind = 'ADJUST'), 0) as adjust_qty,
    count(*) filter (where m.kind = 'IN') as in_moves,
    count(*) filter (where m.kind = 'OUT') as out_moves,
    count(*) filter (where m.kind = 'TRANSFER') as transfer_moves,
    count(*) filter (where m.kind = 'ADJUST') as adjust_moves,
    count(*) as total_moves
  from public.movements m
  where coalesce(m.doc_at, m.scanned_at, m.created_at) >= p_from
    and coalesce(m.doc_at, m.scanned_at, m.created_at) < p_to
    and m.detail is null
    and (
      p_location_id is null
      or m.from_location_id = p_location_id
      or m.to_location_id = p_location_id
    )
  group by 1
  order by 1;
$$;
revoke all on function public.movement_daily_trends(timestamptz, timestamptz, text, uuid) from public, anon;
grant execute on function public.movement_daily_trends(timestamptz, timestamptz, text, uuid) to authenticated;
