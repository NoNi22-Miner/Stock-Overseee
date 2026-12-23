-- Immutable Notarized Revisions Ledger, Post-Finish OverCam Rev Workflow,
-- Automatic Master Data Audit Triggers, and Year-Branched eXData <YYYY> Drive Archives.
--
-- Contracts preserved:
--   - stock_levels.qty >= 0 (deficits log to stock_shortages).
--   - Original OverCam finished jobs stay permanently locked against un-notarized edits;
--     only Owner & Oversee may revise via `public.revise_overcam_job_item(...)` with a
--     mandatory reason, creating an append-only `notarized_revisions` entry + `REV<n>`
--     code/name markers + shortage-aware compensating stock deltas.
--   - Deleting Master Data (`products`) requires Owner Google Drive `eXData <YYYY>` upload
--     first (`exdata_archives` uploaded record), then soft-archives `products.is_active = false`
--     so historical ledger foreign keys stay intact, while loosening active-only unique indexes
--     so active catalog items can be re-added cleanly if needed later.

-- =============================================================================
-- 1. Extend Existing Tables & Active-Only Product Uniqueness
-- =============================================================================

alter table public.products
  add column if not exists archived_at      timestamptz,
  add column if not exists archived_by      uuid references auth.users(id) on delete set null,
  add column if not exists archived_by_name text,
  add column if not exists archived_reason  text;

-- Allow re-creating a product with an archived barcode/structured name later without breaking
-- FK integrity on historical `movements`, `transfers`, or `stock_shortages`.
alter table public.products drop constraint if exists products_team_barcode_key;
create unique index if not exists products_team_barcode_key
  on public.products (team_id, barcode)
  where is_active;

drop index if exists public.products_structured_name_key;
create unique index if not exists products_structured_name_key
  on public.products (team_id, upper(name))
  where structured and is_active;

create or replace function private.products_prepare() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_bad int;
begin
  if new.barcode is null or trim(new.barcode) = '' then
    new.barcode := 'IT' || nextval('public.product_code_seq');
  else
    new.barcode := trim(new.barcode);
  end if;
  new.name := trim(regexp_replace(coalesce(new.name, ''), '\s+', ' ', 'g'));
  new.size := array(
    select trim(regexp_replace(s, '\s+', ' ', 'g')) from unnest(new.size) with ordinality u(s, ord)
    where trim(s) <> '' order by ord
  );

  if new.structured then
    if new.category_id is null then
      raise exception 'Pick a category';
    end if;
    if new.grade_id is not null and not exists (
      select 1 from public.recognition_terms
      where id = new.grade_id and team_id = new.team_id and kind = 'grade') then
      raise exception 'Unknown grade';
    end if;
    if new.brand_id is not null and not exists (
      select 1 from public.recognition_terms
      where id = new.brand_id and team_id = new.team_id and kind = 'brand') then
      raise exception 'Unknown brand';
    end if;
    select count(*) into v_bad from unnest(new.label_ids) x
    where not exists (
      select 1 from public.recognition_terms t where t.id = x and t.team_id = new.team_id and t.kind = 'label');
    if v_bad > 0 or cardinality(new.label_ids) <> (select count(distinct x) from unnest(new.label_ids) x) then
      raise exception 'Unknown or repeated label';
    end if;
    select count(*) into v_bad from unnest(new.mark_ids) x
    where not exists (
      select 1 from public.recognition_terms t where t.id = x and t.team_id = new.team_id and t.kind = 'mark');
    if v_bad > 0 or cardinality(new.mark_ids) <> (select count(distinct x) from unnest(new.mark_ids) x) then
      raise exception 'Unknown or repeated mark';
    end if;

    new.name := private.product_name(new);
    if new.is_active and exists (
      select 1 from public.products
      where team_id = new.team_id
        and structured
        and is_active
        and upper(name) = upper(new.name)
        and id <> new.id
    ) then
      raise exception using errcode = 'unique_violation', message = 'This item already exists: ' || new.name;
    end if;
  end if;
  return new;
end $$;

alter table public.overcam_jobs
  add column if not exists rev_count       int not null default 0,
  add column if not exists last_rev_code   text,
  add column if not exists last_rev_reason text,
  add column if not exists last_rev_at     timestamptz,
  add column if not exists last_rev_by     text;

alter table public.movements
  add column if not exists rev_number int not null default 0,
  add column if not exists rev_code   text;

create index if not exists movements_team_rev_code_idx
  on public.movements (team_id, rev_code)
  where rev_code is not null;

alter table public.drive_media
  add column if not exists rev_number        int not null default 0,
  add column if not exists parent_photo_code text,
  add column if not exists rev_reason        text;

-- =============================================================================
-- 2. Immutable Append-Only Notarized Revisions Ledger (`public.notarized_revisions`)
-- =============================================================================

create table if not exists public.notarized_revisions (
  id                  uuid primary key default gen_random_uuid(),
  team_id             uuid not null references public.teams(id) on delete cascade,
  location_id         uuid references public.locations(id) on delete set null,
  entity_type         text not null check (entity_type in (
                        'overcam_job', 'overcam_item', 'product', 'category',
                        'recognition_term', 'product_alias', 'location', 'movement', 'team_config'
                      )),
  entity_id           text not null,
  rev_number          int not null default 1 check (rev_number >= 1),
  rev_code            text,
  rev_name            text,
  action              text not null,
  reason              text,
  before_data         jsonb,
  after_data          jsonb,
  delta_qty           numeric(14,3),
  actor_id            uuid references auth.users(id) on delete set null,
  actor_name          text not null,
  device_key          text,
  is_web              boolean not null default false,
  drive_file_id       text,
  drive_folder_url    text,
  drive_web_view_link text,
  sha256_hash         text not null,
  created_at          timestamptz not null default now()
);

create index if not exists notarized_revisions_team_created_idx
  on public.notarized_revisions (team_id, created_at desc);

create index if not exists notarized_revisions_entity_idx
  on public.notarized_revisions (team_id, entity_type, entity_id, rev_number desc);

create index if not exists notarized_revisions_code_idx
  on public.notarized_revisions (team_id, rev_code)
  where rev_code is not null;

alter table public.notarized_revisions enable row level security;

drop policy if exists "team reads notarized revisions" on public.notarized_revisions;
create policy "team reads notarized revisions" on public.notarized_revisions
  for select to authenticated
  using (
    team_id = (select public.my_team())
    and (location_id is null or public.can_access_location(location_id))
  );

-- Enforce strict append-only immutability (never allow UPDATE or DELETE on notarized records).
create or replace function private.reject_notarized_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  raise exception 'Notarized audit records are permanently immutable and cannot be edited or deleted.';
end $$;
revoke all on function private.reject_notarized_mutation() from public, anon, authenticated;

drop trigger if exists notarized_revisions_immutable on public.notarized_revisions;
create trigger notarized_revisions_immutable
  before update or delete on public.notarized_revisions
  for each row execute function private.reject_notarized_mutation();

-- Internal helper to compute SHA-256 hash and insert an immutable notarized audit entry.
create or replace function private.record_notarized_revision(
  p_team_id             uuid,
  p_location_id         uuid,
  p_entity_type         text,
  p_entity_id           text,
  p_action              text,
  p_reason              text default null,
  p_before              jsonb default null,
  p_after               jsonb default null,
  p_rev_code            text default null,
  p_rev_name            text default null,
  p_rev_number          int default null,
  p_delta_qty           numeric default null,
  p_drive_file_id       text default null,
  p_drive_folder_url    text default null,
  p_drive_web_view_link text default null
)
returns public.notarized_revisions
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rev_num    int;
  v_actor      text := coalesce(nullif(trim(public.actor_name()), ''), 'System');
  v_is_web     boolean := private.is_web_session();
  v_device_key text;
  v_now        timestamptz := now();
  v_hash_src   text;
  v_hash       text;
  v_code       text;
  v_row        public.notarized_revisions;
begin
  if p_team_id is null then
    return null;
  end if;

  if p_rev_number is not null and p_rev_number >= 1 then
    v_rev_num := p_rev_number;
  else
    select coalesce(max(rev_number), 0) + 1
      into v_rev_num
      from public.notarized_revisions
     where team_id = p_team_id
       and entity_type = p_entity_type
       and entity_id = p_entity_id;
  end if;

  select s.device_key
    into v_device_key
    from public.device_sessions s
   where s.session_id = private.jwt_session_id()
   limit 1;

  v_code := coalesce(
    nullif(upper(regexp_replace(coalesce(p_rev_code, ''), '[^A-Z0-9]+', '', 'g')), ''),
    'NR' || to_char(v_now at time zone 'UTC', 'YYMMDD') || upper(left(md5(p_entity_type || ':' || p_entity_id), 6)) || 'REV' || v_rev_num
  );

  v_hash_src := concat_ws('|',
    p_team_id::text,
    p_entity_type,
    p_entity_id,
    v_rev_num::text,
    v_code,
    coalesce(p_rev_name, ''),
    p_action,
    coalesce(p_reason, ''),
    coalesce(p_before::text, ''),
    coalesce(p_after::text, ''),
    coalesce(p_delta_qty::text, ''),
    coalesce(auth.uid()::text, ''),
    v_actor,
    coalesce(v_device_key, ''),
    v_is_web::text,
    v_now::text
  );
  v_hash := encode(extensions.digest(convert_to(v_hash_src, 'utf8'), 'sha256'), 'hex');

  insert into public.notarized_revisions (
    team_id, location_id, entity_type, entity_id, rev_number, rev_code, rev_name,
    action, reason, before_data, after_data, delta_qty,
    actor_id, actor_name, device_key, is_web,
    drive_file_id, drive_folder_url, drive_web_view_link, sha256_hash, created_at
  ) values (
    p_team_id, p_location_id, p_entity_type, p_entity_id, v_rev_num, v_code, nullif(trim(coalesce(p_rev_name, '')), ''),
    p_action, nullif(trim(coalesce(p_reason, '')), ''), p_before, p_after, p_delta_qty,
    auth.uid(), v_actor, v_device_key, v_is_web,
    nullif(trim(coalesce(p_drive_file_id, '')), ''),
    nullif(trim(coalesce(p_drive_folder_url, '')), ''),
    nullif(trim(coalesce(p_drive_web_view_link, '')), ''),
    v_hash, v_now
  )
  returning * into v_row;

  return v_row;
end $$;
revoke all on function private.record_notarized_revision(uuid, uuid, text, text, text, text, jsonb, jsonb, text, text, int, numeric, text, text, text) from public, anon, authenticated;

-- =============================================================================
-- 3. Automatic Master Data Change Triggers (Every Change Notarized)
-- =============================================================================

create or replace function private.audit_master_data_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team        uuid;
  v_loc         uuid := null;
  v_entity_type text;
  v_entity_id   text;
  v_action      text;
  v_label       text;
  v_reason      text := null;
  v_old_j       jsonb := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) else null end;
  v_new_j       jsonb := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) else null end;
  v_cur_j       jsonb := coalesce(v_new_j, v_old_j, '{}'::jsonb);
  v_before      jsonb := null;
  v_after       jsonb := null;
  v_old_cmp     jsonb;
  v_new_cmp     jsonb;
begin
  if current_setting('app.skip_master_audit', true) = '1' then
    return coalesce(new, old);
  end if;

  if tg_op = 'INSERT' then
    v_action := 'CREATE';
    v_after := v_new_j;
  elsif tg_op = 'UPDATE' then
    v_old_cmp := v_old_j - 'updated_at';
    v_new_cmp := v_new_j - 'updated_at';
    if tg_table_name = 'teams' then
      v_old_cmp := jsonb_build_object(
        'name', v_old_j->'name',
        'recognition_config', v_old_j->'recognition_config',
        'doc_types', v_old_j->'doc_types',
        'default_grade_id', v_old_j->'default_grade_id',
        'stamp_lang', v_old_j->'stamp_lang',
        'stamp_config', v_old_j->'stamp_config'
      );
      v_new_cmp := jsonb_build_object(
        'name', v_new_j->'name',
        'recognition_config', v_new_j->'recognition_config',
        'doc_types', v_new_j->'doc_types',
        'default_grade_id', v_new_j->'default_grade_id',
        'stamp_lang', v_new_j->'stamp_lang',
        'stamp_config', v_new_j->'stamp_config'
      );
      if v_old_cmp is not distinct from v_new_cmp then
        return new;
      end if;
      v_before := v_old_cmp;
      v_after := v_new_cmp;
    else
      if v_old_cmp = v_new_cmp then
        return new;
      end if;
      v_before := v_old_j;
      v_after := v_new_j;
    end if;
    v_action := 'UPDATE';
  else
    v_action := 'DELETE';
    v_before := v_old_j;
  end if;

  if tg_table_name = 'products' then
    v_entity_type := 'product';
    v_team := (v_cur_j->>'team_id')::uuid;
    v_entity_id := v_cur_j->>'id';
    v_label := v_cur_j->>'name';
    if tg_op = 'UPDATE'
       and coalesce((v_old_j->>'is_active')::boolean, true) = true
       and coalesce((v_new_j->>'is_active')::boolean, true) = false then
      v_action := 'ARCHIVE';
      v_reason := nullif(trim(coalesce(v_new_j->>'archived_reason', '')), '');
    elsif tg_op = 'UPDATE'
       and coalesce((v_old_j->>'is_active')::boolean, true) = false
       and coalesce((v_new_j->>'is_active')::boolean, true) = true then
      v_action := 'RESTORE';
    end if;
  elsif tg_table_name = 'categories' then
    v_entity_type := 'category';
    v_team := (v_cur_j->>'team_id')::uuid;
    v_entity_id := v_cur_j->>'id';
    v_label := v_cur_j->>'name';
  elsif tg_table_name = 'recognition_terms' then
    v_entity_type := 'recognition_term';
    v_team := (v_cur_j->>'team_id')::uuid;
    v_entity_id := v_cur_j->>'id';
    v_label := coalesce(v_cur_j->>'kind', '') || ': ' || coalesce(v_cur_j->>'name', '');
  elsif tg_table_name = 'product_aliases' then
    v_entity_type := 'product_alias';
    v_team := (v_cur_j->>'team_id')::uuid;
    v_entity_id := v_cur_j->>'spelling';
    v_label := v_cur_j->>'spelling';
  elsif tg_table_name = 'locations' then
    v_entity_type := 'location';
    v_team := (v_cur_j->>'team_id')::uuid;
    v_loc := (v_cur_j->>'id')::uuid;
    v_entity_id := v_loc::text;
    v_label := coalesce(v_cur_j->>'code', '') || ' · ' || coalesce(v_cur_j->>'name', '');
  elsif tg_table_name = 'teams' then
    v_entity_type := 'team_config';
    v_team := (v_cur_j->>'id')::uuid;
    v_entity_id := v_team::text;
    v_label := v_cur_j->>'name';
  else
    return coalesce(new, old);
  end if;

  if v_team is not null then
    perform private.record_notarized_revision(
      v_team,
      v_loc,
      v_entity_type,
      v_entity_id,
      v_action,
      v_reason,
      v_before,
      v_after,
      null,
      v_label,
      null,
      null,
      null,
      null,
      null
    );
  end if;

  return coalesce(new, old);
end $$;
revoke all on function private.audit_master_data_change() from public, anon, authenticated;

drop trigger if exists products_notarize_audit on public.products;
create trigger products_notarize_audit
  after insert or update or delete on public.products
  for each row execute function private.audit_master_data_change();

drop trigger if exists categories_notarize_audit on public.categories;
create trigger categories_notarize_audit
  after insert or update or delete on public.categories
  for each row execute function private.audit_master_data_change();

drop trigger if exists recognition_terms_notarize_audit on public.recognition_terms;
create trigger recognition_terms_notarize_audit
  after insert or update or delete on public.recognition_terms
  for each row execute function private.audit_master_data_change();

drop trigger if exists product_aliases_notarize_audit on public.product_aliases;
create trigger product_aliases_notarize_audit
  after insert or update or delete on public.product_aliases
  for each row execute function private.audit_master_data_change();

drop trigger if exists locations_notarize_audit on public.locations;
create trigger locations_notarize_audit
  after insert or update or delete on public.locations
  for each row execute function private.audit_master_data_change();

drop trigger if exists teams_config_notarize_audit on public.teams;
create trigger teams_config_notarize_audit
  after update on public.teams
  for each row execute function private.audit_master_data_change();

-- =============================================================================
-- 4. Master Data Deletion Archives (`public.exdata_archives`)
-- =============================================================================

create table if not exists public.exdata_archives (
  id                uuid primary key default gen_random_uuid(),
  team_id           uuid not null default public.my_team() references public.teams(id) on delete cascade,
  product_id        uuid not null references public.products(id) on delete restrict,
  product_code      text not null,
  product_name      text not null,
  archive_year      text not null check (archive_year ~ '^[0-9]{4}$'),
  branch_code       text not null,
  folder_name       text not null,
  folder_path       text not null,
  xlsx_filename     text not null,
  manifest_filename text,
  row_count         int not null default 0,
  summary_json      jsonb not null default '{}'::jsonb,
  sha256_hash       text not null,
  drive_folder_id   text,
  drive_folder_url  text,
  drive_file_id     text,
  drive_file_url    text,
  manifest_file_id  text,
  manifest_file_url text,
  status            text not null default 'uploaded' check (status in ('uploaded', 'failed')),
  reason            text,
  archived_by       uuid default auth.uid() references auth.users(id) on delete set null,
  archived_by_name  text not null default public.actor_name(),
  created_at        timestamptz not null default now()
);

create index if not exists exdata_archives_team_year_idx
  on public.exdata_archives (team_id, archive_year desc, branch_code, created_at desc);

create index if not exists exdata_archives_product_idx
  on public.exdata_archives (product_id, created_at desc);

alter table public.exdata_archives enable row level security;

drop policy if exists "team reads exdata archives" on public.exdata_archives;
create policy "team reads exdata archives" on public.exdata_archives
  for select to authenticated
  using (team_id = (select public.my_team()));

drop trigger if exists exdata_archives_immutable on public.exdata_archives;
create trigger exdata_archives_immutable
  before update or delete on public.exdata_archives
  for each row execute function private.reject_notarized_mutation();

-- =============================================================================
-- 5. Post-Finish OverCam Job Protection & Notarized Revision RPC
-- =============================================================================

create or replace function private.protect_finished_overcam_job()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.status = 'finished' and current_setting('app.allow_notarized_rev', true) is distinct from '1' then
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
       or new.journal_code is distinct from old.journal_code
       or new.rev_count is distinct from old.rev_count
       or new.last_rev_code is distinct from old.last_rev_code then
      raise exception 'Finished OverCam jobs are permanently locked; Owner or Oversee must use a notarized Revision (Rev).';
    end if;
  end if;
  return new;
end $$;
revoke all on function private.protect_finished_overcam_job() from public, anon, authenticated;

-- Reverses or deducts a stock quantity on a product at a location while preserving:
--   stock_levels.qty >= 0 + open shortage absorption/logging into stock_shortages.
create or replace function private.apply_revision_stock_delta(
  p_team_id          uuid,
  p_action           text,      -- original item action ('IN' | 'OUT' | 'TRANSFER')
  p_reverse          boolean,   -- true when reversing old product line; false when applying positive/new
  p_product_id       uuid,
  p_qty              numeric,
  p_from_loc         uuid,
  p_to_loc           uuid,
  p_orig_client_id   uuid,
  p_journal_code     text,
  p_rev_number       int,
  p_rev_code         text,
  p_customer_name    text,
  p_container_number text,
  p_truck_plate      text,
  p_reason           text,
  p_is_web           boolean
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor        text := public.actor_name();
  v_prod_name    text;
  v_unit         text;
  v_avail        numeric := 0;
  v_deduct       numeric := 0;
  v_missing      numeric := 0;
  v_absorb       numeric := 0;
  v_net_qty      numeric := coalesce(p_qty, 0);
  v_loc          uuid;
  v_mv_id        bigint;
  v_mv_ids       bigint[] := '{}';
  v_sh           public.stock_shortages;
  v_note         text;
  v_effect_kind  text; -- 'IN' | 'OUT' to apply cleanly after net direction resolution
begin
  if v_net_qty <= 0 then
    return jsonb_build_object('movement_ids', '[]'::jsonb, 'absorbed_shortage', 0, 'logged_shortage', 0);
  end if;

  select name, unit into v_prod_name, v_unit
    from public.products
   where id = p_product_id and team_id = p_team_id;
  if v_prod_name is null then
    raise exception 'Revision product not found';
  end if;

  v_note := trim(concat_ws(' · ',
    p_rev_code,
    'REV' || p_rev_number,
    p_reason,
    nullif(trim(coalesce(p_customer_name, '')), ''),
    nullif(trim(coalesce(p_container_number, '')), ''),
    nullif(trim(coalesce(p_truck_plate, '')), '')
  ));

  if p_action = 'TRANSFER' then
    -- Reverse means restore from_loc & take out of to_loc; forward means take from_loc & add to_loc
    if p_reverse then
      perform private.apply_revision_stock_delta(
        p_team_id, 'OUT', true, p_product_id, v_net_qty, p_from_loc, null,
        p_orig_client_id, p_journal_code, p_rev_number, p_rev_code,
        p_customer_name, p_container_number, p_truck_plate, p_reason, p_is_web
      );
      return private.apply_revision_stock_delta(
        p_team_id, 'IN', true, p_product_id, v_net_qty, null, p_to_loc,
        null, p_journal_code, p_rev_number, p_rev_code,
        p_customer_name, p_container_number, p_truck_plate, p_reason, p_is_web
      );
    else
      perform private.apply_revision_stock_delta(
        p_team_id, 'OUT', false, p_product_id, v_net_qty, p_from_loc, null,
        p_orig_client_id, p_journal_code, p_rev_number, p_rev_code,
        p_customer_name, p_container_number, p_truck_plate, p_reason, p_is_web
      );
      return private.apply_revision_stock_delta(
        p_team_id, 'IN', false, p_product_id, v_net_qty, null, p_to_loc,
        null, p_journal_code, p_rev_number, p_rev_code,
        p_customer_name, p_container_number, p_truck_plate, p_reason, p_is_web
      );
    end if;
  end if;

  if (p_action = 'IN' and not p_reverse) or (p_action = 'OUT' and p_reverse) then
    v_effect_kind := 'IN';
    v_loc := case when p_action = 'IN' then p_to_loc else p_from_loc end;
  else
    v_effect_kind := 'OUT';
    v_loc := case when p_action = 'IN' then p_to_loc else p_from_loc end;
  end if;

  if v_loc is null then
    return jsonb_build_object('movement_ids', '[]'::jsonb, 'absorbed_shortage', 0, 'logged_shortage', 0);
  end if;

  -- If returning stock from a previous OUT that had an open shortage on the same item client_id,
  -- reduce the open shortage first so we do not invent phantom stock on hand.
  if v_effect_kind = 'IN' and p_action = 'OUT' and p_reverse and p_orig_client_id is not null then
    select * into v_sh
      from public.stock_shortages
     where team_id = p_team_id
       and client_id = p_orig_client_id
       and product_id = p_product_id
       and status = 'open'
     for update;

    if found and coalesce(v_sh.missing_qty, 0) > 0 then
      v_absorb := least(v_sh.missing_qty, v_net_qty);
      v_net_qty := v_net_qty - v_absorb;
      if v_sh.missing_qty - v_absorb <= 0 then
        update public.stock_shortages
           set missing_qty = 0,
               requested_qty = greatest(0, requested_qty - v_absorb),
               status = 'resolved',
               resolved_by = auth.uid(),
               resolved_by_name = v_actor,
               resolved_at = now(),
               resolution_note = left('Adjusted via ' || p_rev_code || ': ' || p_reason, 300)
         where id = v_sh.id;
      else
        update public.stock_shortages
           set missing_qty = missing_qty - v_absorb,
               requested_qty = greatest(0, requested_qty - v_absorb),
               resolution_note = left('Partial rev via ' || p_rev_code || ': ' || p_reason, 300)
         where id = v_sh.id;
      end if;
    end if;
  end if;

  if v_net_qty <= 0 then
    return jsonb_build_object('movement_ids', '[]'::jsonb, 'absorbed_shortage', v_absorb, 'logged_shortage', 0);
  end if;

  if v_effect_kind = 'IN' then
    insert into public.stock_levels (team_id, product_id, location_id, qty)
    values (p_team_id, p_product_id, v_loc, v_net_qty)
    on conflict (product_id, location_id)
    do update set qty = public.stock_levels.qty + excluded.qty, updated_at = now();

    insert into public.movements (
      team_id, kind, product_id, to_location_id, qty, note, created_by, actor_name,
      scanned_at, doc_type, doc_number, doc_at, journal_code, container_number, customer_name,
      rev_number, rev_code
    ) values (
      p_team_id, 'IN', p_product_id, v_loc, v_net_qty, v_note, auth.uid(), v_actor,
      now(), 'REV', p_rev_code, now(), p_journal_code,
      nullif(trim(coalesce(p_container_number, '')), ''),
      nullif(trim(coalesce(p_customer_name, '')), ''),
      p_rev_number, p_rev_code
    )
    returning id into v_mv_id;
    v_mv_ids := array_append(v_mv_ids, v_mv_id);

    return jsonb_build_object('movement_ids', to_jsonb(v_mv_ids), 'absorbed_shortage', v_absorb, 'logged_shortage', 0);
  end if;

  -- v_effect_kind = 'OUT': enforce stock_levels.qty >= 0 + stock_shortages
  insert into public.stock_levels (team_id, product_id, location_id, qty)
  values (p_team_id, p_product_id, v_loc, 0)
  on conflict (product_id, location_id) do nothing;

  select qty into v_avail
    from public.stock_levels
   where product_id = p_product_id and location_id = v_loc
   for update;

  v_deduct := least(coalesce(v_avail, 0), v_net_qty);
  v_missing := greatest(v_net_qty - v_deduct, 0);

  if v_deduct > 0 then
    update public.stock_levels
       set qty = qty - v_deduct, updated_at = now()
     where product_id = p_product_id and location_id = v_loc;

    insert into public.movements (
      team_id, kind, product_id, from_location_id, qty, note, created_by, actor_name,
      scanned_at, doc_type, doc_number, doc_at, journal_code, container_number, customer_name,
      rev_number, rev_code
    ) values (
      p_team_id, 'OUT', p_product_id, v_loc, v_deduct, v_note, auth.uid(), v_actor,
      now(), 'REV', p_rev_code, now(), p_journal_code,
      nullif(trim(coalesce(p_container_number, '')), ''),
      nullif(trim(coalesce(p_customer_name, '')), ''),
      p_rev_number, p_rev_code
    )
    returning id into v_mv_id;
    v_mv_ids := array_append(v_mv_ids, v_mv_id);
  end if;

  if v_missing > 0 then
    insert into public.stock_shortages (
      team_id, location_id, product_id, client_id, job_ref, journal_code, kind,
      customer_name, container_number, truck_plate, requested_qty, deducted_qty, missing_qty,
      movement_id, reported_by, actor_name, scanned_at, note
    ) values (
      p_team_id, v_loc, p_product_id, gen_random_uuid(), p_rev_code, coalesce(p_journal_code, p_rev_code), 'OUT',
      coalesce(nullif(trim(coalesce(p_customer_name, '')), ''), 'Revision'),
      nullif(trim(coalesce(p_container_number, '')), ''),
      nullif(trim(coalesce(p_truck_plate, '')), ''),
      v_net_qty, v_deduct, v_missing,
      v_mv_id, auth.uid(), v_actor, now(), v_note
    );
  end if;

  return jsonb_build_object('movement_ids', to_jsonb(v_mv_ids), 'absorbed_shortage', v_absorb, 'logged_shortage', v_missing);
end $$;
revoke all on function private.apply_revision_stock_delta(uuid, text, boolean, uuid, numeric, uuid, uuid, uuid, text, int, text, text, text, text, text, boolean) from public, anon, authenticated;

create or replace function public.revise_overcam_job_item(
  p_overcam_job_id       uuid,
  p_item_id              text default null,
  p_reason               text default null,
  p_new_customer_name    text default null,
  p_new_container_number text default null,
  p_new_truck_plate      text default null,
  p_new_note             text default null,
  p_new_product_id       uuid default null,
  p_new_grade_id         uuid default null,
  p_new_pick_grade       boolean default false,
  p_new_qty              numeric default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team              uuid := public.my_team();
  v_actor             text := public.actor_name();
  v_is_web            boolean := false;
  v_reason            text := nullif(trim(coalesce(p_reason, '')), '');
  v_job               public.overcam_jobs;
  v_now               timestamptz := now();
  v_job_rev           int;
  v_job_rev_code      text;
  v_new_customer      text;
  v_new_container     text;
  v_new_plate         text;
  v_new_note          text;
  v_items             jsonb := '[]'::jsonb;
  v_new_items         jsonb := '[]'::jsonb;
  v_elem              jsonb;
  v_found_item        jsonb := null;
  v_item_rev          int := 0;
  v_rev_photo_code    text := null;
  v_revised_item_name text := null;
  v_orig_photo_code   text := null;
  v_old_prod_id       uuid;
  v_new_prod_id       uuid;
  v_new_prod_name     text;
  v_new_prod_barcode  text;
  v_new_prod_unit     text;
  v_new_grade_id      uuid;
  v_new_grade_name    text;
  v_old_qty           numeric := 0;
  v_new_qty           numeric := 0;
  v_action            text;
  v_from_loc          uuid;
  v_to_loc            uuid;
  v_item_client_id    uuid;
  v_delta_res         jsonb := '{}'::jsonb;
  v_comp_mv_ids       bigint[] := '{}';
  v_delta_qty         numeric := null;
  v_orig_drive_id     text := null;
  v_orig_drive_folder text := null;
  v_before_snap       jsonb;
  v_after_snap        jsonb;
  v_notarized_row     public.notarized_revisions;
  v_i                 int;
begin
  if auth.uid() is null or v_team is null or not public.has_role('owner', 'oversee') then
    raise exception 'Only Owner or Oversee can notarize a revision on a finished OverCam job.';
  end if;

  v_is_web := private.assert_active_device();

  if v_reason is null or char_length(v_reason) < 3 then
    raise exception 'Revision reason (at least 3 characters) is required for notarized audit.';
  end if;

  select * into v_job
    from public.overcam_jobs
   where id = p_overcam_job_id and team_id = v_team
   for update;

  if not found then
    raise exception 'OverCam job not found.';
  end if;
  if v_job.status <> 'finished' then
    raise exception 'Pending jobs can be edited directly without a notarized Rev.';
  end if;
  if not public.can_access_location(v_job.location_id) then
    raise exception 'You do not have access to this location.';
  end if;

  v_job_rev := coalesce(v_job.rev_count, 0) + 1;
  v_job_rev_code := regexp_replace(
    coalesce(nullif(upper(regexp_replace(coalesce(v_job.journal_code, ''), '[^A-Z0-9]+', '', 'g')), ''),
             upper(regexp_replace(v_job.job_ref, '[^A-Z0-9]+', '', 'g'))),
    'REV[0-9]+$', ''
  ) || 'REV' || v_job_rev;

  v_new_customer := coalesce(nullif(trim(coalesce(p_new_customer_name, '')), ''), v_job.customer_name);
  v_new_container := case
    when p_new_container_number is not null then nullif(trim(p_new_container_number), '')
    else v_job.container_number
  end;
  v_new_plate := case
    when p_new_truck_plate is not null then nullif(trim(p_new_truck_plate), '')
    else v_job.truck_plate
  end;
  v_new_note := case
    when p_new_note is not null then nullif(trim(p_new_note), '')
    else v_job.note
  end;
  if v_is_web then
    v_new_note := private.append_web_note(v_new_note, 'ADJUST');
  end if;

  v_items := case when jsonb_typeof(v_job.items_json) = 'array' then v_job.items_json else '[]'::jsonb end;

  if nullif(trim(coalesce(p_item_id, '')), '') is not null then
    for v_i in 0 .. coalesce(jsonb_array_length(v_items) - 1, -1) loop
      v_elem := v_items->v_i;
      if (v_elem->>'id') = p_item_id or (v_elem->>'client_id') = p_item_id then
        v_found_item := v_elem;
        v_item_rev := coalesce(nullif(v_elem->>'rev_count', '')::int, 0) + 1;
        v_old_prod_id := nullif(v_elem->>'product_id', '')::uuid;
        v_old_qty := coalesce(nullif(v_elem->>'qty', '')::numeric, 0);
        v_item_client_id := nullif(v_elem->>'client_id', '')::uuid;
        v_action := coalesce(nullif(upper(v_elem->>'action'), ''), case when v_job.job_type = 'BONGKAR' then 'IN' else 'OUT' end);
        v_from_loc := coalesce(nullif(v_elem->>'from_location_id', '')::uuid, v_job.location_id);
        v_to_loc := coalesce(nullif(v_elem->>'to_location_id', '')::uuid, case when v_action = 'IN' then v_job.location_id else null end);

        v_orig_photo_code := coalesce(
          nullif(v_elem->>'orig_photo_code', ''),
          nullif(v_elem->>'photo_code', ''),
          v_job.journal_code || 'P' || lpad((v_i + 2)::text, 2, '0')
        );
        v_rev_photo_code := regexp_replace(upper(regexp_replace(v_orig_photo_code, '[^A-Z0-9]+', '', 'g')), 'REV[0-9]+$', '')
          || 'REV' || v_item_rev;

        v_new_prod_id := coalesce(p_new_product_id, v_old_prod_id);
        if p_new_pick_grade and p_new_grade_id is not null and v_new_prod_id is not null then
          v_new_prod_id := private.grade_version(v_new_prod_id, p_new_grade_id);
        end if;
        if v_new_prod_id is null then
          raise exception 'Item product cannot be blank.';
        end if;

        select p.name, p.barcode, p.unit, p.grade_id, g.name
          into v_new_prod_name, v_new_prod_barcode, v_new_prod_unit, v_new_grade_id, v_new_grade_name
          from public.products p
          left join public.recognition_terms g on g.id = p.grade_id
         where p.id = v_new_prod_id and p.team_id = v_team;
        if v_new_prod_name is null then
          raise exception 'Target product not found.';
        end if;

        v_new_qty := coalesce(p_new_qty, v_old_qty);
        if v_new_qty <= 0 then
          raise exception 'Revised quantity must be greater than 0.';
        end if;

        v_revised_item_name := trim(regexp_replace(v_new_prod_name, '\s*\[REV[0-9]+\]$', '')) || ' [REV' || v_item_rev || ']';

        v_before_snap := jsonb_build_object(
          'customer_name', v_job.customer_name,
          'container_number', v_job.container_number,
          'truck_plate', v_job.truck_plate,
          'note', v_job.note,
          'item_id', v_elem->>'id',
          'product_id', v_old_prod_id,
          'product_name', coalesce(v_elem->>'product_name', v_elem->>'raw_product_name'),
          'qty', v_old_qty,
          'photo_code', v_elem->>'photo_code'
        );

        -- Apply compensating stock movements when product or quantity changed.
        if v_old_prod_id is distinct from v_new_prod_id then
          if v_old_prod_id is not null and v_old_qty > 0 then
            v_delta_res := private.apply_revision_stock_delta(
              v_team, v_action, true, v_old_prod_id, v_old_qty, v_from_loc, v_to_loc,
              case when coalesce((v_elem->>'rev_count')::int, 0) = 0 then v_item_client_id else null end,
              v_job.journal_code, v_item_rev, v_rev_photo_code,
              v_new_customer, v_new_container, v_new_plate, v_reason, v_is_web
            );
            select coalesce(array_agg(x::bigint), '{}') into v_comp_mv_ids
              from jsonb_array_elements_text(coalesce(v_delta_res->'movement_ids', '[]'::jsonb)) x;
          end if;
          v_delta_res := private.apply_revision_stock_delta(
            v_team, v_action, false, v_new_prod_id, v_new_qty, v_from_loc, v_to_loc,
            null, v_job.journal_code, v_item_rev, v_rev_photo_code,
            v_new_customer, v_new_container, v_new_plate, v_reason, v_is_web
          );
          v_comp_mv_ids := v_comp_mv_ids || coalesce(
            array(select x::bigint from jsonb_array_elements_text(coalesce(v_delta_res->'movement_ids', '[]'::jsonb)) x),
            '{}'::bigint[]
          );
          v_delta_qty := v_new_qty;
        elsif v_new_qty <> v_old_qty then
          v_delta_qty := v_new_qty - v_old_qty;
          v_delta_res := private.apply_revision_stock_delta(
            v_team, v_action, (v_delta_qty < 0), v_new_prod_id, abs(v_delta_qty), v_from_loc, v_to_loc,
            case when coalesce((v_elem->>'rev_count')::int, 0) = 0 then v_item_client_id else null end,
            v_job.journal_code, v_item_rev, v_rev_photo_code,
            v_new_customer, v_new_container, v_new_plate, v_reason, v_is_web
          );
          select coalesce(array_agg(x::bigint), '{}') into v_comp_mv_ids
            from jsonb_array_elements_text(coalesce(v_delta_res->'movement_ids', '[]'::jsonb)) x;
        else
          v_delta_qty := 0;
        end if;

        v_after_snap := jsonb_build_object(
          'customer_name', v_new_customer,
          'container_number', v_new_container,
          'truck_plate', v_new_plate,
          'note', v_new_note,
          'item_id', v_elem->>'id',
          'product_id', v_new_prod_id,
          'product_name', v_revised_item_name,
          'raw_product_name', v_new_prod_name,
          'qty', v_new_qty,
          'rev_code', v_rev_photo_code
        );

        v_elem := v_elem || jsonb_build_object(
          'orig_product_id', coalesce(nullif(v_elem->>'orig_product_id', ''), v_old_prod_id::text),
          'orig_product_name', coalesce(nullif(v_elem->>'orig_product_name', ''), coalesce(v_elem->>'raw_product_name', v_elem->>'product_name')),
          'orig_qty', coalesce(v_elem->'orig_qty', to_jsonb(v_old_qty)),
          'orig_photo_code', v_orig_photo_code,
          'product_id', v_new_prod_id,
          'product_name', v_revised_item_name,
          'raw_product_name', v_new_prod_name,
          'product_code', v_new_prod_barcode,
          'unit', v_new_prod_unit,
          'grade_id', v_new_grade_id,
          'grade_name', coalesce(v_new_grade_name, v_elem->>'grade_name'),
          'qty', v_new_qty,
          'rev_count', v_item_rev,
          'rev_code', v_rev_photo_code,
          'last_rev_reason', v_reason,
          'last_rev_at', v_now,
          'last_rev_by', v_actor,
          'revisions', coalesce(v_elem->'revisions', '[]'::jsonb) || jsonb_build_array(
            jsonb_build_object(
              'rev_no', v_item_rev,
              'rev_code', v_rev_photo_code,
              'rev_name', v_revised_item_name,
              'reason', v_reason,
              'actor_name', v_actor,
              'is_web', v_is_web,
              'created_at', v_now,
              'before', v_before_snap,
              'after', v_after_snap
            )
          )
        );
      end if;
      v_new_items := v_new_items || jsonb_build_array(v_elem);
    end loop;

    if v_found_item is null then
      raise exception 'Target item line not found in finished OverCam job.';
    end if;

    -- Locate original Drive file_id for this item photo if already uploaded.
    select dm.drive_file_id, dm.drive_folder_url
      into v_orig_drive_id, v_orig_drive_folder
      from public.drive_media dm
     where dm.team_id = v_team
       and (dm.overcam_job_id = v_job.id or (v_job.journal_code is not null and dm.journal_code = v_job.journal_code))
       and (
         dm.photo_code = v_orig_photo_code
         or (dm.phase = 'item' and dm.item_name = coalesce(v_found_item->>'orig_product_name', v_found_item->>'raw_product_name', v_found_item->>'product_name'))
       )
     order by (dm.photo_code = v_orig_photo_code) desc, dm.rev_number asc, dm.captured_at asc
     limit 1;
  else
    -- Header-only notarized revision
    v_new_items := v_items;
    v_rev_photo_code := v_job_rev_code;
    v_revised_item_name := v_new_customer || ' [REV' || v_job_rev || ']';
    v_before_snap := jsonb_build_object(
      'customer_name', v_job.customer_name,
      'container_number', v_job.container_number,
      'truck_plate', v_job.truck_plate,
      'note', v_job.note
    );
    v_after_snap := jsonb_build_object(
      'customer_name', v_new_customer,
      'container_number', v_new_container,
      'truck_plate', v_new_plate,
      'note', v_new_note,
      'rev_code', v_job_rev_code
    );

    select dm.drive_file_id, dm.drive_folder_url
      into v_orig_drive_id, v_orig_drive_folder
      from public.drive_media dm
     where dm.team_id = v_team
       and (dm.overcam_job_id = v_job.id or (v_job.journal_code is not null and dm.journal_code = v_job.journal_code))
       and dm.rev_number = 0
     order by (dm.phase = 'finish') desc, dm.captured_at asc
     limit 1;
  end if;

  perform set_config('app.allow_notarized_rev', '1', true);
  update public.overcam_jobs
     set customer_name    = v_new_customer,
         container_number = v_new_container,
         truck_plate      = v_new_plate,
         note             = v_new_note,
         items_json       = v_new_items,
         rev_count        = v_job_rev,
         last_rev_code    = v_rev_photo_code,
         last_rev_reason  = v_reason,
         last_rev_at      = v_now,
         last_rev_by      = v_actor
   where id = v_job.id and team_id = v_team;
  perform set_config('app.allow_notarized_rev', '0', true);

  v_notarized_row := private.record_notarized_revision(
    v_team,
    v_job.location_id,
    case when v_found_item is not null then 'overcam_item' else 'overcam_job' end,
    case when v_found_item is not null then v_job.id::text || ':' || p_item_id else v_job.id::text end,
    'OVERCAM_POST_FINISH_REV',
    v_reason,
    v_before_snap,
    v_after_snap,
    v_rev_photo_code,
    v_revised_item_name,
    greatest(v_item_rev, v_job_rev),
    v_delta_qty,
    v_orig_drive_id,
    coalesce(v_orig_drive_folder, v_job.drive_folder_url),
    null
  );

  return jsonb_build_object(
    'ok', true,
    'notarized_revision_id', v_notarized_row.id,
    'sha256_hash', v_notarized_row.sha256_hash,
    'overcam_job_id', v_job.id,
    'journal_code', v_job.journal_code,
    'job_rev_count', v_job_rev,
    'item_rev_count', v_item_rev,
    'rev_code', v_rev_photo_code,
    'orig_photo_code', coalesce(v_orig_photo_code, v_job.journal_code),
    'revised_item_name', v_revised_item_name,
    'raw_item_name', coalesce(v_new_prod_name, v_new_customer),
    'qty', v_new_qty,
    'unit', v_new_prod_unit,
    'customer_name', v_new_customer,
    'container_number', v_new_container,
    'truck_plate', v_new_plate,
    'location_id', v_job.location_id,
    'action', coalesce(v_action, case when v_job.job_type = 'BONGKAR' then 'IN' else 'OUT' end),
    'original_drive_file_id', v_orig_drive_id,
    'drive_folder_url', coalesce(v_orig_drive_folder, v_job.drive_folder_url),
    'comp_movement_ids', to_jsonb(v_comp_mv_ids),
    'is_web', v_is_web,
    'actor_name', v_actor,
    'created_at', v_now
  );
end $$;
revoke all on function public.revise_overcam_job_item(uuid, text, text, text, text, text, text, uuid, uuid, boolean, numeric) from public, anon;
grant execute on function public.revise_overcam_job_item(uuid, text, text, text, text, text, text, uuid, uuid, boolean, numeric) to authenticated;

-- Allow both Mobile and Web (`owner` / `oversee`) to record REV copy drive_media entries
-- when creating a notarized Drive revision, while blocking normal Web photo uploads.
create or replace function public.record_notarized_drive_media(
  p_client_id           uuid,
  p_location_id         uuid,
  p_journal_code        text,
  p_photo_code          text,
  p_parent_photo_code   text,
  p_rev_number          int,
  p_rev_reason          text,
  p_category            text,
  p_direction           text,
  p_phase               text,
  p_customer_name       text,
  p_container_number    text,
  p_truck_plate         text,
  p_item_name           text,
  p_qty                 numeric,
  p_unit                text,
  p_overcam_job_id      uuid,
  p_filename            text,
  p_drive_file_id       text,
  p_drive_folder_url    text,
  p_drive_web_view_link text
)
returns public.drive_media
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team uuid := public.my_team();
  v_actor text := public.actor_name();
  v_is_web boolean := false;
  v_row public.drive_media;
begin
  if auth.uid() is null or v_team is null or not public.has_role('owner', 'oversee') then
    raise exception 'Only Owner or Oversee can notarize Drive media revisions.';
  end if;
  v_is_web := private.assert_active_device();

  if p_client_id is null or nullif(trim(coalesce(p_photo_code, '')), '') is null then
    raise exception 'Missing client id or revision photo code.';
  end if;

  -- Bypass web photo-upload trigger block ONLY for server-validated REV copies/certificates.
  perform set_config('app.allow_rev_drive_media', '1', true);
  insert into public.drive_media (
    team_id, location_id, client_id, journal_code, photo_code, parent_photo_code,
    rev_number, rev_reason, category, direction, phase,
    customer_name, container_number, truck_plate, item_name, qty, unit,
    overcam_job_id, doc_type, doc_number, filename, captured_at,
    drive_file_id, drive_folder_url, drive_web_view_link, upload_status,
    created_by, actor_name, note
  ) values (
    v_team, p_location_id, p_client_id,
    nullif(upper(regexp_replace(coalesce(p_journal_code, ''), '[^A-Z0-9]+', '', 'g')), ''),
    upper(regexp_replace(p_photo_code, '[^A-Z0-9]+', '', 'g')),
    nullif(upper(regexp_replace(coalesce(p_parent_photo_code, ''), '[^A-Z0-9]+', '', 'g')), ''),
    greatest(1, coalesce(p_rev_number, 1)),
    nullif(trim(coalesce(p_rev_reason, '')), ''),
    coalesce(nullif(trim(p_category), ''), 'journal'),
    coalesce(nullif(upper(trim(p_direction)), ''), 'ADJUST'),
    coalesce(nullif(trim(p_phase), ''), 'item'),
    nullif(trim(coalesce(p_customer_name, '')), ''),
    nullif(trim(coalesce(p_container_number, '')), ''),
    nullif(trim(coalesce(p_truck_plate, '')), ''),
    nullif(trim(coalesce(p_item_name, '')), ''),
    p_qty,
    nullif(trim(coalesce(p_unit, '')), ''),
    p_overcam_job_id,
    'REV',
    upper(regexp_replace(p_photo_code, '[^A-Z0-9]+', '', 'g')),
    coalesce(nullif(trim(p_filename), ''), 'revision.json'),
    now(),
    nullif(trim(coalesce(p_drive_file_id, '')), ''),
    nullif(trim(coalesce(p_drive_folder_url, '')), ''),
    nullif(trim(coalesce(p_drive_web_view_link, '')), ''),
    'uploaded',
    auth.uid(),
    v_actor,
    case when v_is_web
      then private.append_web_note(p_rev_reason, 'ADJUST')
      else nullif(trim(coalesce(p_rev_reason, '')), '')
    end
  )
  on conflict (client_id) do update set
    drive_file_id       = coalesce(excluded.drive_file_id, public.drive_media.drive_file_id),
    drive_folder_url    = coalesce(excluded.drive_folder_url, public.drive_media.drive_folder_url),
    drive_web_view_link = coalesce(excluded.drive_web_view_link, public.drive_media.drive_web_view_link),
    upload_status       = 'uploaded',
    updated_at          = now()
  returning * into v_row;
  perform set_config('app.allow_rev_drive_media', '0', true);

  return v_row;
end $$;
revoke all on function public.record_notarized_drive_media(uuid, uuid, text, text, text, int, text, text, text, text, text, text, text, text, numeric, text, uuid, text, text, text, text) from public, anon;
grant execute on function public.record_notarized_drive_media(uuid, uuid, text, text, text, int, text, text, text, text, text, text, text, text, numeric, text, uuid, text, text, text, text) to authenticated;

-- Update reject_blocked_device & tag_web_updates so authorized REV certificates created via
-- record_notarized_drive_media are allowed while blocking manual Web proof uploads.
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
    if tg_table_name = 'overcam_jobs' then
      raise exception 'Visual proof-of-work capture and OverCam job writes are mobile-only; Live Web App is for paper data entry and read-only viewing.';
    elsif tg_table_name = 'drive_media' and current_setting('app.allow_rev_drive_media', true) is distinct from '1' then
      raise exception 'Visual proof-of-work capture is mobile-only; Live Web App cannot upload manual proof photos.';
    end if;

    if tg_table_name = 'movements' then
      new.note := private.append_web_note(new.note, new.kind);
    elsif tg_table_name = 'transfers' then
      new.note := private.append_web_note(new.note, 'TRANSFER');
    elsif tg_table_name <> 'drive_media' then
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

  if tg_table_name = 'drive_media' and current_setting('app.allow_rev_drive_media', true) is distinct from '1' then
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

-- =============================================================================
-- 6. Master Data History Compiler & Safe eXData <YYYY> Archive Finalization
-- =============================================================================

create or replace function public.compile_product_exdata_payload(
  p_product_id uuid,
  p_reason     text default null,
  p_tz         text default 'UTC'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team       uuid := public.my_team();
  v_actor      text := public.actor_name();
  v_tz         text := coalesce(nullif(trim(p_tz), ''), 'UTC');
  v_prod       jsonb;
  v_aliases    jsonb;
  v_stock      jsonb;
  v_movements  jsonb;
  v_transfers  jsonb;
  v_shortages  jsonb;
  v_overcam    jsonb;
  v_media      jsonb;
  v_revs       jsonb;
  v_years      text[];
  v_cur_year   text;
  v_mv_ids     bigint[];
  v_tr_ids     uuid[];
  v_oj_ids     uuid[];
begin
  if auth.uid() is null or v_team is null or not public.has_role('owner', 'oversee') then
    raise exception 'Only Owner or Oversee can compile eXData archives.';
  end if;

  -- Validate timezone cleanly, fallback to UTC on bad string.
  begin
    perform now() at time zone v_tz;
  exception when others then
    v_tz := 'UTC';
  end;
  v_cur_year := to_char(now() at time zone v_tz, 'YYYY');

  select jsonb_build_object(
    'id', p.id,
    'barcode', p.barcode,
    'name', p.name,
    'unit', p.unit,
    'min_stock', p.min_stock,
    'is_active', p.is_active,
    'structured', p.structured,
    'category', c.name,
    'grade', g.name,
    'brand', b.name,
    'labels', coalesce(
      (select jsonb_agg(t.name order by t.name)
         from public.recognition_terms t
        where t.id = any(p.label_ids)),
      '[]'::jsonb
    ),
    'marks', coalesce(
      (select jsonb_agg(t.name order by t.name)
         from public.recognition_terms t
        where t.id = any(p.mark_ids)),
      '[]'::jsonb
    ),
    'grade_note', p.grade_note,
    'size', p.size,
    'created_at', p.created_at,
    'archived_at', p.archived_at,
    'archived_reason', coalesce(nullif(trim(coalesce(p_reason, '')), ''), p.archived_reason)
  )
    into v_prod
    from public.products p
    left join public.categories c on c.id = p.category_id
    left join public.recognition_terms g on g.id = p.grade_id
    left join public.recognition_terms b on b.id = p.brand_id
   where p.id = p_product_id and p.team_id = v_team;

  if v_prod is null then
    raise exception 'Product not found.';
  end if;

  select coalesce(jsonb_agg(pa.spelling order by pa.spelling), '[]'::jsonb)
    into v_aliases
    from public.product_aliases pa
   where pa.product_id = p_product_id and pa.team_id = v_team;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'location_id', l.id,
      'location_code', l.code,
      'location_name', l.name,
      'qty', coalesce(sl.qty, 0),
      'updated_at', sl.updated_at
    ) order by l.code
  ), '[]'::jsonb)
    into v_stock
    from public.locations l
    left join public.stock_levels sl on sl.location_id = l.id and sl.product_id = p_product_id
   where l.team_id = v_team
     and (coalesce(sl.qty, 0) <> 0 or l.is_active);

  select coalesce(array_agg(m.id), '{}'::bigint[])
    into v_mv_ids
    from public.movements m
   where m.product_id = p_product_id and m.team_id = v_team;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', m.id,
      'archive_year', to_char(coalesce(m.doc_at, m.scanned_at, m.created_at) at time zone v_tz, 'YYYY'),
      'at', coalesce(m.doc_at, m.scanned_at, m.created_at),
      'created_at', m.created_at,
      'kind', m.kind,
      'detail', m.detail,
      'qty', m.qty,
      'qty_before', m.qty_before,
      'qty_after', m.qty_after,
      'from_code', lf.code,
      'to_code', lt.code,
      'branch_code', coalesce(lt.code, lf.code, 'ALL'),
      'doc_type', m.doc_type,
      'doc_number', m.doc_number,
      'journal_code', m.journal_code,
      'rev_number', m.rev_number,
      'rev_code', m.rev_code,
      'customer_name', m.customer_name,
      'container_number', m.container_number,
      'actor_name', m.actor_name,
      'note', m.note
    ) order by coalesce(m.doc_at, m.scanned_at, m.created_at) asc, m.id asc
  ), '[]'::jsonb)
    into v_movements
    from public.movements m
    left join public.locations lf on lf.id = m.from_location_id
    left join public.locations lt on lt.id = m.to_location_id
   where m.product_id = p_product_id and m.team_id = v_team;

  select coalesce(array_agg(t.id), '{}'::uuid[])
    into v_tr_ids
    from public.transfers t
   where t.product_id = p_product_id and t.team_id = v_team;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', t.id,
      'archive_year', to_char(t.sent_at at time zone v_tz, 'YYYY'),
      'sent_at', t.sent_at,
      'from_code', lf.code,
      'to_code', lt.code,
      'branch_code', coalesce(lf.code, lt.code, 'ALL'),
      'qty_sent', t.qty_sent,
      'qty_received', t.qty_received,
      'qty_returned', t.qty_returned,
      'qty_late', t.qty_late,
      'qty_lost', t.qty_lost,
      'status', t.status,
      'sent_by_name', t.sent_by_name,
      'received_by_name', t.received_by_name,
      'note', t.note
    ) order by t.sent_at asc
  ), '[]'::jsonb)
    into v_transfers
    from public.transfers t
    left join public.locations lf on lf.id = t.from_location_id
    left join public.locations lt on lt.id = t.to_location_id
   where t.product_id = p_product_id and t.team_id = v_team;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', s.id,
      'archive_year', to_char(coalesce(s.scanned_at, s.created_at) at time zone v_tz, 'YYYY'),
      'scanned_at', s.scanned_at,
      'branch_code', coalesce(l.code, 'ALL'),
      'kind', s.kind,
      'status', s.status,
      'requested_qty', s.requested_qty,
      'deducted_qty', s.deducted_qty,
      'missing_qty', s.missing_qty,
      'customer_name', s.customer_name,
      'container_number', s.container_number,
      'journal_code', s.journal_code,
      'actor_name', s.actor_name,
      'resolution_note', s.resolution_note
    ) order by coalesce(s.scanned_at, s.created_at) asc
  ), '[]'::jsonb)
    into v_shortages
    from public.stock_shortages s
    left join public.locations l on l.id = s.location_id
   where s.product_id = p_product_id and s.team_id = v_team;

  select coalesce(array_agg(distinct oj.id), '{}'::uuid[]),
         coalesce(jsonb_agg(
           jsonb_build_object(
             'job_id', oj.id,
             'archive_year', to_char(coalesce(oj.finished_at, oj.started_at) at time zone v_tz, 'YYYY'),
             'started_at', oj.started_at,
             'finished_at', oj.finished_at,
             'job_type', oj.job_type,
             'status', oj.status,
             'branch_code', coalesce(loc.code, 'ALL'),
             'journal_code', oj.journal_code,
             'job_ref', oj.job_ref,
             'customer_name', oj.customer_name,
             'container_number', oj.container_number,
             'truck_plate', oj.truck_plate,
             'rev_count', oj.rev_count,
             'last_rev_code', oj.last_rev_code,
             'item_name', item->>'product_name',
             'qty', item->>'qty',
             'unit', item->>'unit',
             'photo_code', coalesce(item->>'rev_code', item->>'photo_code'),
             'actor_name', oj.actor_name
           ) order by oj.started_at asc
         ), '[]'::jsonb)
    into v_oj_ids, v_overcam
    from public.overcam_jobs oj
    left join public.locations loc on loc.id = oj.location_id
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(oj.items_json) = 'array' then oj.items_json else '[]'::jsonb end
    ) as item
   where oj.team_id = v_team
     and (
       nullif(item->>'product_id', '') = p_product_id::text
       or nullif(item->>'orig_product_id', '') = p_product_id::text
     );

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', dm.id,
      'archive_year', to_char(dm.captured_at at time zone v_tz, 'YYYY'),
      'branch_code', coalesce(l.code, 'ALL'),
      'captured_at', dm.captured_at,
      'journal_code', dm.journal_code,
      'photo_code', dm.photo_code,
      'rev_number', dm.rev_number,
      'category', dm.category,
      'direction', dm.direction,
      'item_name', dm.item_name,
      'qty', dm.qty,
      'unit', dm.unit,
      'filename', dm.filename,
      'drive_web_view_link', dm.drive_web_view_link,
      'drive_folder_url', dm.drive_folder_url
    ) order by dm.captured_at asc
  ), '[]'::jsonb)
    into v_media
    from public.drive_media dm
    left join public.locations l on l.id = dm.location_id
   where dm.team_id = v_team
     and (
       (cardinality(v_mv_ids) > 0 and dm.movement_id = any(v_mv_ids))
       or (cardinality(v_tr_ids) > 0 and dm.transfer_id = any(v_tr_ids))
       or (cardinality(v_oj_ids) > 0 and dm.overcam_job_id = any(v_oj_ids))
     );

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', nr.id,
      'archive_year', to_char(nr.created_at at time zone v_tz, 'YYYY'),
      'created_at', nr.created_at,
      'entity_type', nr.entity_type,
      'action', nr.action,
      'rev_number', nr.rev_number,
      'rev_code', nr.rev_code,
      'reason', nr.reason,
      'actor_name', nr.actor_name,
      'is_web', nr.is_web,
      'sha256_hash', nr.sha256_hash
    ) order by nr.created_at asc
  ), '[]'::jsonb)
    into v_revs
    from public.notarized_revisions nr
   where nr.team_id = v_team
     and nr.entity_type = 'product'
     and nr.entity_id = p_product_id::text;

  -- Distinct chronological years across all activity tables; defaults to current year when brand new.
  select coalesce(array_agg(y order by y asc), array[v_cur_year])
    into v_years
    from (
      select distinct y
        from (
          select (x->>'archive_year') as y from jsonb_array_elements(v_movements) x
          union all
          select (x->>'archive_year') as y from jsonb_array_elements(v_transfers) x
          union all
          select (x->>'archive_year') as y from jsonb_array_elements(v_shortages) x
          union all
          select (x->>'archive_year') as y from jsonb_array_elements(v_overcam) x
          union all
          select (x->>'archive_year') as y from jsonb_array_elements(v_media) x
          union all
          select (x->>'archive_year') as y from jsonb_array_elements(v_revs) x
        ) all_years
       where y ~ '^[0-9]{4}$'
    ) uniq;

  if cardinality(v_years) = 0 then
    v_years := array[v_cur_year];
  end if;

  return jsonb_build_object(
    'team_id', v_team,
    'compiled_at', now(),
    'compiled_by', v_actor,
    'tz', v_tz,
    'reason', nullif(trim(coalesce(p_reason, '')), ''),
    'years', to_jsonb(v_years),
    'product', v_prod,
    'aliases', v_aliases,
    'stock_levels', v_stock,
    'movements', v_movements,
    'transfers', v_transfers,
    'shortages', v_shortages,
    'overcam_lines', v_overcam,
    'drive_media', v_media,
    'notarized_revisions', v_revs
  );
end $$;
revoke all on function public.compile_product_exdata_payload(uuid, text, text) from public, anon;
grant execute on function public.compile_product_exdata_payload(uuid, text, text) to authenticated;

create or replace function public.finalize_product_exdata_archive(
  p_product_id uuid,
  p_reason     text default null,
  p_archives   jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team        uuid := public.my_team();
  v_actor       text := public.actor_name();
  v_prod        public.products;
  v_elem        jsonb;
  v_inserted    int := 0;
  v_primary_url text := null;
  v_folder_url  text := null;
  v_primary_id  text := null;
  v_folders     text[] := '{}';
  v_before      jsonb;
  v_after       jsonb;
begin
  if auth.uid() is null or v_team is null or not public.has_role('owner', 'oversee') then
    raise exception 'Only Owner or Oversee can archive and remove Master Data.';
  end if;

  select * into v_prod
    from public.products
   where id = p_product_id and team_id = v_team
   for update;

  if not found then
    raise exception 'Product not found.';
  end if;

  if p_archives is null or jsonb_typeof(p_archives) <> 'array' or jsonb_array_length(p_archives) = 0 then
    raise exception 'Owner Google Drive upload to eXData <YYYY> is required before archiving Master Data.';
  end if;

  for v_elem in select * from jsonb_array_elements(p_archives) loop
    if coalesce(v_elem->>'status', 'uploaded') <> 'uploaded'
       or nullif(trim(coalesce(v_elem->>'drive_file_id', '')), '') is null then
      raise exception 'Incomplete eXData archive receipt; Master Data cannot be deleted until Drive upload completes.';
    end if;

    insert into public.exdata_archives (
      team_id, product_id, product_code, product_name,
      archive_year, branch_code, folder_name, folder_path,
      xlsx_filename, manifest_filename, row_count, summary_json, sha256_hash,
      drive_folder_id, drive_folder_url, drive_file_id, drive_file_url,
      manifest_file_id, manifest_file_url, status, reason,
      archived_by, archived_by_name
    ) values (
      v_team, v_prod.id, v_prod.barcode, v_prod.name,
      coalesce(nullif(trim(v_elem->>'archive_year'), ''), to_char(now() at time zone 'UTC', 'YYYY')),
      coalesce(nullif(trim(v_elem->>'branch_code'), ''), 'ALL'),
      coalesce(nullif(trim(v_elem->>'folder_name'), ''), 'eXData ' || to_char(now() at time zone 'UTC', 'YYYY')),
      coalesce(nullif(trim(v_elem->>'folder_path'), ''), 'eXData ' || to_char(now() at time zone 'UTC', 'YYYY') || '/ALL'),
      coalesce(nullif(trim(v_elem->>'xlsx_filename'), ''), 'archive.xlsx'),
      nullif(trim(coalesce(v_elem->>'manifest_filename', '')), ''),
      coalesce((v_elem->>'row_count')::int, 0),
      coalesce(v_elem->'summary_json', '{}'::jsonb),
      coalesce(nullif(trim(v_elem->>'sha256_hash'), ''), md5(v_prod.id::text || now()::text)),
      nullif(trim(coalesce(v_elem->>'drive_folder_id', '')), ''),
      nullif(trim(coalesce(v_elem->>'drive_folder_url', '')), ''),
      nullif(trim(coalesce(v_elem->>'drive_file_id', '')), ''),
      nullif(trim(coalesce(v_elem->>'drive_file_url', '')), ''),
      nullif(trim(coalesce(v_elem->>'manifest_file_id', '')), ''),
      nullif(trim(coalesce(v_elem->>'manifest_file_url', '')), ''),
      'uploaded',
      nullif(trim(coalesce(p_reason, '')), ''),
      auth.uid(),
      v_actor
    );

    v_inserted := v_inserted + 1;
    v_folders := array_append(v_folders, coalesce(v_elem->>'folder_path', v_elem->>'folder_name'));
    if v_primary_url is null then
      v_primary_url := nullif(trim(coalesce(v_elem->>'drive_file_url', '')), '');
      v_folder_url := nullif(trim(coalesce(v_elem->>'drive_folder_url', '')), '');
      v_primary_id := nullif(trim(coalesce(v_elem->>'drive_file_id', '')), '');
    end if;
  end loop;

  v_before := to_jsonb(v_prod);

  perform set_config('app.skip_master_audit', '1', true);
  update public.products
     set is_active        = false,
         archived_at      = coalesce(archived_at, now()),
         archived_by      = coalesce(archived_by, auth.uid()),
         archived_by_name = coalesce(archived_by_name, v_actor),
         archived_reason  = coalesce(nullif(trim(coalesce(p_reason, '')), ''), archived_reason)
   where id = v_prod.id and team_id = v_team
   returning * into v_prod;
  perform set_config('app.skip_master_audit', '0', true);

  v_after := to_jsonb(v_prod) || jsonb_build_object(
    'exdata_folders', to_jsonb(v_folders),
    'archive_count', v_inserted
  );

  perform private.record_notarized_revision(
    v_team,
    null,
    'product',
    v_prod.id::text,
    'EXDATA_ARCHIVE_DELETE',
    coalesce(nullif(trim(coalesce(p_reason, '')), ''), 'Archived to eXData on Owner Google Drive'),
    v_before,
    v_after,
    null,
    v_prod.name || ' [ARCHIVED]',
    null,
    null,
    v_primary_id,
    v_folder_url,
    v_primary_url
  );

  return jsonb_build_object(
    'ok', true,
    'id', v_prod.id,
    'name', v_prod.name,
    'deleted', false,
    'deactivated', true,
    'archived_to_drive', true,
    'archive_count', v_inserted,
    'exdata_folders', to_jsonb(v_folders),
    'drive_folder_url', v_folder_url,
    'drive_file_url', v_primary_url,
    'reason', 'Archived to Owner Google Drive (' || array_to_string(v_folders, ', ') || '); catalog item preserved as inactive so historical ledger links remain intact.'
  );
end $$;
revoke all on function public.finalize_product_exdata_archive(uuid, text, jsonb) from public, anon;
grant execute on function public.finalize_product_exdata_archive(uuid, text, jsonb) to authenticated;

-- Update direct delete_product / delete_products RPCs to enforce Drive eXData upload first (A2)
-- instead of bypassing archive requirements.
create or replace function public.delete_product(p_product_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team       uuid := public.my_team();
  v_actor      text := public.actor_name();
  v_prod       public.products;
  v_arch       public.exdata_archives;
  v_before     jsonb;
  v_after      jsonb;
begin
  if auth.uid() is null or v_team is null or not public.has_role('owner', 'oversee') then
    raise exception 'Only the Team Leader or an Oversee can delete Master Data.';
  end if;

  select * into v_prod
    from public.products
   where id = p_product_id and team_id = v_team
   for update;

  if not found then
    raise exception 'Product not found.';
  end if;

  select * into v_arch
    from public.exdata_archives
   where product_id = p_product_id
     and team_id = v_team
     and status = 'uploaded'
   order by created_at desc
   limit 1;

  if not found then
    raise exception 'Owner Google Drive upload to eXData <YYYY> is required before deleting Master Data.';
  end if;

  v_before := to_jsonb(v_prod);

  perform set_config('app.skip_master_audit', '1', true);
  update public.products
     set is_active        = false,
         archived_at      = coalesce(archived_at, now()),
         archived_by      = coalesce(archived_by, auth.uid()),
         archived_by_name = coalesce(archived_by_name, v_actor),
         archived_reason  = coalesce(archived_reason, v_arch.reason)
   where id = p_product_id and team_id = v_team
   returning * into v_prod;
  perform set_config('app.skip_master_audit', '0', true);

  v_after := to_jsonb(v_prod) || jsonb_build_object('exdata_folder', v_arch.folder_path);

  perform private.record_notarized_revision(
    v_team, null, 'product', v_prod.id::text, 'EXDATA_ARCHIVE_DELETE',
    v_arch.reason, v_before, v_after, null, v_prod.name || ' [ARCHIVED]', null, null,
    v_arch.drive_file_id, v_arch.drive_folder_url, v_arch.drive_file_url
  );

  return jsonb_build_object(
    'ok', true,
    'id', v_prod.id,
    'name', v_prod.name,
    'deleted', false,
    'deactivated', true,
    'archived_to_drive', true,
    'drive_folder_url', v_arch.drive_folder_url,
    'drive_file_url', v_arch.drive_file_url,
    'reason', 'Archived to Owner Google Drive (' || v_arch.folder_path || '); kept inactive so history FKs remain intact.'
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
  v_id              uuid;
  v_res             jsonb;
  v_deactivated_ids uuid[] := '{}';
begin
  if auth.uid() is null or public.my_team() is null or not public.has_role('owner', 'oversee') then
    raise exception 'Only the Team Leader or an Oversee can delete Master Data.';
  end if;

  foreach v_id in array coalesce(p_product_ids, '{}'::uuid[]) loop
    v_res := public.delete_product(v_id);
    if coalesce((v_res->>'deactivated')::boolean, false) then
      v_deactivated_ids := array_append(v_deactivated_ids, v_id);
    end if;
  end loop;

  return jsonb_build_object(
    'deleted_count', 0,
    'deactivated_count', coalesce(array_length(v_deactivated_ids, 1), 0),
    'deleted_ids', '[]'::jsonb,
    'deactivated_ids', to_jsonb(v_deactivated_ids)
  );
end $$;
revoke all on function public.delete_products(uuid[]) from public, anon;
grant execute on function public.delete_products(uuid[]) to authenticated;

-- =============================================================================
-- 7. Rebuild Movement History & Daily Journal Views With Revision Columns
-- =============================================================================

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
  m.customer_name,
  m.rev_number,
  m.rev_code
from public.movements m
join public.products p on p.id = m.product_id
left join public.locations lf on lf.id = m.from_location_id
left join public.locations lt on lt.id = m.to_location_id;

grant select on public.movement_history to authenticated;

drop view if exists public.daily_journal_rows;
create view public.daily_journal_rows
with (security_invoker = true) as
-- Part A: Every recorded inventory movement (manual DO/TGO/OTC, OverCam OVC, and compensating REV movements)
select
  'mv:' || m.id::text as row_uid,
  'movement'::text as row_source,
  m.team_id,
  coalesce(case when m.kind = 'IN' then m.to_location_id else m.from_location_id end, m.to_location_id, m.from_location_id) as location_id,
  coalesce(case when m.kind = 'IN' then lt.code else lf.code end, lt.code, lf.code, '') as location_code,
  m.to_location_id,
  lt.code as to_location_code,
  coalesce(m.journal_code, oj.journal_code) as journal_code,
  coalesce(nullif(m.rev_code, ''), dm_best.photo_code) as photo_code,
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
  case
    when coalesce(m.rev_number, 0) > 0 and p.name !~ '\[REV[0-9]+\]$'
      then p.name || ' [REV' || m.rev_number || ']'
    else p.name
  end as item_name,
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
  oj.id as overcam_job_id,
  greatest(coalesce(m.rev_number, 0), coalesce(oj.rev_count, 0)) as rev_count,
  coalesce(nullif(m.rev_code, ''), nullif(oj.last_rev_code, '')) as rev_code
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
       or (m.rev_code is not null and dm.photo_code = m.rev_code)
       or (
         dm.movement_id is null
         and (
           (oj.id is not null and dm.overcam_job_id = oj.id)
           or (coalesce(m.journal_code, oj.journal_code) is not null and dm.journal_code = coalesce(m.journal_code, oj.journal_code))
         )
       )
     )
   order by
     (case when m.rev_code is not null and dm.photo_code = m.rev_code then 0 when dm.movement_id = m.id then 1 else 2 end),
     (case when dm.phase = 'item' and dm.item_name = p.name then 0 when dm.phase = 'doc' then 1 else 2 end),
     dm.rev_number desc,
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
      'upload_status', dm.upload_status,
      'rev_number', dm.rev_number,
      'parent_photo_code', dm.parent_photo_code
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

-- Part B: Pending OverCam jobs & finished OverCam jobs/items without direct movement match
select
  'oj:' || oj.id::text || ':' || coalesce(item_row.ord::text, '0') as row_uid,
  'overcam_job'::text as row_source,
  oj.team_id,
  oj.location_id,
  coalesce(loc.code, '') as location_code,
  null::uuid as to_location_id,
  null::text as to_location_code,
  oj.journal_code,
  coalesce(nullif(item_row.val->>'rev_code', ''), dm_best.photo_code) as photo_code,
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
  oj.id as overcam_job_id,
  greatest(coalesce((item_row.val->>'rev_count')::int, 0), coalesce(oj.rev_count, 0)) as rev_count,
  coalesce(nullif(item_row.val->>'rev_code', ''), nullif(oj.last_rev_code, '')) as rev_code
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
     (case when (item_row.val->>'rev_code') is not null and dm.photo_code = (item_row.val->>'rev_code') then 0
           when (item_row.val->>'product_name') is not null and dm.item_name = (item_row.val->>'product_name') then 1
           else 2 end),
     dm.rev_number desc,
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
      'upload_status', dm.upload_status,
      'rev_number', dm.rev_number,
      'parent_photo_code', dm.parent_photo_code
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
      'upload_status', dm.upload_status,
      'rev_number', dm.rev_number,
      'parent_photo_code', dm.parent_photo_code
    )
  ) as drive_photos,
  dm.note,
  null::bigint as movement_id,
  null::uuid as overcam_job_id,
  coalesce(dm.rev_number, 0) as rev_count,
  case when coalesce(dm.rev_number, 0) > 0 then dm.photo_code else null end as rev_code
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
