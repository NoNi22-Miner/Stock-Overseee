-- Document Types (DO, TGO, OTC, OVC, etc.), Document Number, and Document Date/Time
-- across Stock Oversee movements & OverCam sync, customizable team doc_types,
-- and default bottom navigation bar on teams.theme.

-- 1. Team Document Types + bottom navigation default
alter table public.teams
  add column if not exists doc_types text[] not null default array['DO', 'TGO', 'OTC'];

update public.teams
   set theme = jsonb_set(coalesce(theme, '{}'::jsonb), '{nav}', '"bottom"', true)
 where coalesce(theme->>'nav', 'left') = 'left';

create or replace function public.set_team_doc_types(p_types text[])
returns text[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team  uuid := public.my_team();
  v_clean text[];
begin
  if v_team is null or not public.has_role('owner', 'oversee') then
    raise exception 'Only the Team Leader or an Oversee can set document types';
  end if;
  select array(
    select t from (
      select upper(trim(regexp_replace(val, '\s+', ' ', 'g'))) as t,
             min(ord) as ord
        from unnest(coalesce(p_types, '{}'::text[])) with ordinality u(val, ord)
       where trim(val) <> '' and char_length(trim(val)) <= 16
       group by upper(trim(regexp_replace(val, '\s+', ' ', 'g')))
       order by min(ord)
       limit 12
    ) cleaned
  ) into v_clean;

  if v_clean is null or array_length(v_clean, 1) is null or array_length(v_clean, 1) = 0 then
    raise exception 'Keep at least one document type (e.g. DO, TGO, OTC)';
  end if;

  update public.teams
     set doc_types = v_clean
   where id = v_team;

  return v_clean;
end $$;

revoke all on function public.set_team_doc_types(text[]) from public;
grant execute on function public.set_team_doc_types(text[]) to authenticated;

create or replace function public.get_team_stamp_settings()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'team_name', t.name,
    'stamp_language', t.stamp_language,
    'stamp_config', coalesce(t.stamp_config, '{}'::jsonb),
    'doc_types', to_jsonb(coalesce(t.doc_types, array['DO', 'TGO', 'OTC']))
  )
  from public.teams t
  where t.id = public.my_team();
$$;

-- 2. Movement Document columns & movement_history view
alter table public.movements
  add column if not exists doc_type text,
  add column if not exists doc_number text,
  add column if not exists doc_at timestamptz;

create or replace view public.movement_history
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
  coalesce(m.doc_at, m.scanned_at, m.created_at) as doc_at
from public.movements m
join public.products p on p.id = m.product_id
left join public.locations lf on lf.id = m.from_location_id
left join public.locations lt on lt.id = m.to_location_id;

-- 3. Update movement, adjustment & OverCam RPCs (cleanly replacing old overloads)
drop function if exists private.record_movement_core(uuid, timestamptz, text, uuid, numeric, uuid, uuid, text, text);
create or replace function private.record_movement_core(
  p_client_id  uuid,
  p_scanned_at timestamptz,
  p_kind       text,
  p_product_id uuid,
  p_qty        numeric,
  p_from       uuid default null,
  p_to         uuid default null,
  p_note       text default null,
  p_job_ref    text default 'STOCK-OVERSEE',
  p_doc_type   text default null,
  p_doc_number text default null,
  p_doc_at     timestamptz default null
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
      (team_id, kind, product_id, from_location_id, to_location_id, qty, note, created_by, actor_name, scanned_at, doc_type, doc_number, doc_at)
    values
      (v_team, p_kind, p_product_id, null, p_to, p_qty, nullif(trim(p_note), ''), auth.uid(), v_actor, v_scanned, v_doc_type, v_doc_number, v_doc_at)
    returning * into v_row;

    perform private.notify(
      v_team, array(select private.location_people(v_team, p_to, true)), 'stock_change',
      'Stock in at ' || v_to || coalesce(' [' || v_doc_label || ']', ''),
      v_actor || ': +' || private.qty_text(p_qty, v_unit) || ' ' || v_name,
      jsonb_build_object('movement_id', v_row.id, 'product_id', p_product_id, 'location_id', p_to)
    );
    return v_row;
  end if;

  -- OUT or TRANSFER: lock source row and keep stock_levels.qty >= 0.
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
      (team_id, kind, product_id, from_location_id, to_location_id, qty, note, created_by, actor_name, transfer_id, scanned_at, doc_type, doc_number, doc_at)
    values (
      v_team, p_kind, p_product_id, p_from, p_to,
      case when p_kind = 'TRANSFER' then p_qty else v_deduct end,
      nullif(trim(p_note), ''), auth.uid(), v_actor, v_transfer, v_scanned, v_doc_type, v_doc_number, v_doc_at
    )
    returning * into v_row;
  end if;

  if v_missing > 0 then
    v_short_ref := coalesce(v_doc_label, nullif(trim(p_job_ref), ''), 'STOCK-OVERSEE');
    insert into public.stock_shortages (
      team_id, location_id, to_location_id, product_id, grade_id, client_id,
      job_ref, kind, customer_name, requested_qty, deducted_qty, missing_qty,
      movement_id, transfer_id, reported_by, actor_name, scanned_at, note
    ) values (
      v_team, p_from, p_to, p_product_id, v_grade_id, coalesce(p_client_id, gen_random_uuid()),
      v_short_ref, p_kind, '',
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

drop function if exists public.record_movement(text, uuid, numeric, uuid, uuid, text);
create or replace function public.record_movement(
  p_kind       text,
  p_product_id uuid,
  p_qty        numeric,
  p_from       uuid default null,
  p_to         uuid default null,
  p_note       text default null,
  p_doc_type   text default null,
  p_doc_number text default null,
  p_doc_at     timestamptz default null
)
returns public.movements
language plpgsql
security definer
set search_path = ''
as $$
begin
  return private.record_movement_core(
    null, now(), p_kind, p_product_id, p_qty, p_from, p_to, p_note,
    'STOCK-OVERSEE', p_doc_type, p_doc_number, p_doc_at
  );
end $$;

revoke all on function public.record_movement(text, uuid, numeric, uuid, uuid, text, text, text, timestamptz) from public;
grant execute on function public.record_movement(text, uuid, numeric, uuid, uuid, text, text, text, timestamptz) to authenticated;

drop function if exists public.record_movement_sync(uuid, timestamptz, text, uuid, numeric, uuid, uuid, text);
create or replace function public.record_movement_sync(
  p_client_id  uuid,
  p_scanned_at timestamptz,
  p_kind       text,
  p_product_id uuid,
  p_qty        numeric,
  p_from       uuid default null,
  p_to         uuid default null,
  p_note       text default null,
  p_doc_type   text default null,
  p_doc_number text default null,
  p_doc_at     timestamptz default null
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
    'STOCK-OVERSEE', p_doc_type, p_doc_number, p_doc_at
  );
  insert into public.sync_receipts (client_id, team_id, movement_id)
  values (p_client_id, v_team, v_row.id);
  return v_row;
end $$;

revoke all on function public.record_movement_sync(uuid, timestamptz, text, uuid, numeric, uuid, uuid, text, text, text, timestamptz) from public;
grant execute on function public.record_movement_sync(uuid, timestamptz, text, uuid, numeric, uuid, uuid, text, text, text, timestamptz) to authenticated;

drop function if exists public.record_graded_movement(uuid, timestamptz, text, uuid, uuid, numeric, uuid, uuid, text);
create or replace function public.record_graded_movement(
  p_client_id  uuid,
  p_scanned_at timestamptz,
  p_kind       text,
  p_product_id uuid,
  p_grade_id   uuid,
  p_qty        numeric,
  p_from       uuid default null,
  p_to         uuid default null,
  p_note       text default null,
  p_doc_type   text default null,
  p_doc_number text default null,
  p_doc_at     timestamptz default null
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
    p_doc_type, p_doc_number, p_doc_at
  );
  perform private.remember_grade_note(v_prod_id, p_note);
  return v_row;
end $$;

revoke all on function public.record_graded_movement(uuid, timestamptz, text, uuid, uuid, numeric, uuid, uuid, text, text, text, timestamptz) from public;
grant execute on function public.record_graded_movement(uuid, timestamptz, text, uuid, uuid, numeric, uuid, uuid, text, text, text, timestamptz) to authenticated;

drop function if exists public.record_adjustment(uuid, uuid, numeric, text);
create or replace function public.record_adjustment(
  p_product_id  uuid,
  p_location_id uuid,
  p_new_qty     numeric,
  p_note        text default null,
  p_doc_type    text default null,
  p_doc_number  text default null,
  p_doc_at      timestamptz default null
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
    (team_id, kind, product_id, from_location_id, to_location_id, qty, qty_before, qty_after, note, created_by, actor_name, scanned_at, doc_type, doc_number, doc_at)
  values (
    v_team, 'ADJUST', p_product_id,
    case when v_delta < 0 then p_location_id end,
    case when v_delta > 0 then p_location_id end,
    abs(v_delta), v_old, p_new_qty, nullif(trim(p_note), ''), auth.uid(), v_actor, v_doc_at,
    v_doc_type, v_doc_number, v_doc_at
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

revoke all on function public.record_adjustment(uuid, uuid, numeric, text, text, text, timestamptz) from public;
grant execute on function public.record_adjustment(uuid, uuid, numeric, text, text, text, timestamptz) to authenticated;

drop function if exists public.record_graded_adjustment(uuid, uuid, uuid, numeric, text);
create or replace function public.record_graded_adjustment(
  p_product_id  uuid,
  p_grade_id    uuid,
  p_location_id uuid,
  p_new_qty     numeric,
  p_note        text default null,
  p_doc_type    text default null,
  p_doc_number  text default null,
  p_doc_at      timestamptz default null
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
  v_row := public.record_adjustment(v_id, p_location_id, p_new_qty, p_note, p_doc_type, p_doc_number, p_doc_at);
  perform private.remember_grade_note(v_id, p_note);
  return v_row;
end $$;

revoke all on function public.record_graded_adjustment(uuid, uuid, uuid, numeric, text, text, text, timestamptz) from public;
grant execute on function public.record_graded_adjustment(uuid, uuid, uuid, numeric, text, text, text, timestamptz) to authenticated;

drop function if exists public.record_camera_movement(uuid, timestamptz, text, uuid, uuid, boolean, numeric, uuid, uuid, text, text, text, text);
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
  p_note          text default null,
  p_doc_type      text default null,
  p_doc_number    text default null,
  p_doc_at        timestamptz default null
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
  v_doc_number  text := coalesce(nullif(left(trim(coalesce(p_doc_number, '')), 80), ''), nullif(trim(coalesce(p_job_ref, '')), ''));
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
      (team_id, kind, product_id, to_location_id, qty, note, created_by, actor_name, scanned_at, doc_type, doc_number, doc_at)
    values
      (v_team, 'IN', v_prod_id, p_to, p_qty, v_full_note, auth.uid(), v_actor, v_scanned, v_doc_type, v_doc_number, v_doc_at)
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
      (team_id, kind, product_id, from_location_id, to_location_id, qty, note, created_by, actor_name, transfer_id, scanned_at, doc_type, doc_number, doc_at)
    values
      (v_team, p_kind, v_prod_id, p_from, p_to,
       case when p_kind = 'TRANSFER' then p_qty else v_deduct end,
       v_full_note, auth.uid(), v_actor, v_transfer_id, v_scanned, v_doc_type, v_doc_number, v_doc_at)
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
      v_mv.id, v_transfer_id, auth.uid(), v_actor, v_doc_at, nullif(trim(coalesce(p_note, '')), '')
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

revoke all on function public.record_camera_movement(uuid, timestamptz, text, uuid, uuid, boolean, numeric, uuid, uuid, text, text, text, text, text, text, timestamptz) from public;
grant execute on function public.record_camera_movement(uuid, timestamptz, text, uuid, uuid, boolean, numeric, uuid, uuid, text, text, text, text, text, text, timestamptz) to authenticated;
