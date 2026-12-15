-- Consolidation (minus-stock protection via stock_shortages for Stock Oversee),
-- Stock Opname Excel adjustment RPC, safer import_items without silent duplicate/term pollution,
-- DB cleanup of (NONE)/Grade-B duplicates + poisoned multi-line aliases,
-- and independent OverCam vs Stock Oversee device release helpers.

-- 1. Clean poisoned OCR paragraph aliases and enforce clean single-line aliases.
delete from public.product_aliases
 where char_length(trim(spelling)) < 2
    or char_length(trim(spelling)) > 95
    or spelling ~ E'[\r\n]';

alter table public.product_aliases
  drop constraint if exists product_aliases_spelling_sane;

alter table public.product_aliases
  add constraint product_aliases_spelling_sane
  check (char_length(trim(spelling)) between 2 and 95 and spelling !~ E'[\r\n]');

-- 2. Deduplicate (NONE) twins and upgrade remaining ungraded structured items to standard team grade.
do $$
declare
  v_rec    record;
  v_p      public.products;
  v_g      uuid;
  v_proj   text;
  v_exists boolean;
begin
  -- Make implicit default grade ('B') explicit on teams that had NULL default_grade_id.
  update public.teams
     set default_grade_id = private.team_default_grade(id)
   where default_grade_id is null
     and private.team_default_grade(id) is not null;

  -- Migrate any surviving aliases pointing to a dead (NONE) twin over to its graded twin.
  for v_rec in
    select n.id as none_id, b.id as graded_id, pa.team_id, pa.spelling
      from public.products n
      join public.products b
        on b.team_id = n.team_id
       and b.structured
       and b.grade_id is not distinct from private.team_default_grade(n.team_id)
       and b.category_id = n.category_id
       and b.brand_id is not distinct from n.brand_id
       and b.label_ids = n.label_ids
       and b.mark_ids = n.mark_ids
       and upper(b.size::text) = upper(n.size::text)
       and b.id <> n.id
      join public.product_aliases pa
        on pa.product_id = n.id
     where n.structured
       and n.grade_id is null
       and not exists (select 1 from public.stock_levels sl where sl.product_id = n.id and sl.qty <> 0)
       and not exists (select 1 from public.movements m where m.product_id = n.id)
       and not exists (select 1 from public.transfers t where t.product_id = n.id)
       and not exists (select 1 from public.stock_shortages ss where ss.product_id = n.id)
  loop
    update public.product_aliases
       set product_id = v_rec.graded_id
     where team_id = v_rec.team_id
       and spelling = v_rec.spelling
       and product_id = v_rec.none_id;
  end loop;

  -- Remove dead (NONE) twin items that have an active graded twin and zero stock/history.
  delete from public.products n
   where n.structured
     and n.grade_id is null
     and private.team_default_grade(n.team_id) is not null
     and exists (
       select 1
         from public.products b
        where b.team_id = n.team_id
          and b.structured
          and b.grade_id is not distinct from private.team_default_grade(n.team_id)
          and b.category_id = n.category_id
          and b.brand_id is not distinct from n.brand_id
          and b.label_ids = n.label_ids
          and b.mark_ids = n.mark_ids
          and upper(b.size::text) = upper(n.size::text)
          and b.id <> n.id
     )
     and not exists (select 1 from public.stock_levels sl where sl.product_id = n.id)
     and not exists (select 1 from public.movements m where m.product_id = n.id)
     and not exists (select 1 from public.transfers t where t.product_id = n.id)
     and not exists (select 1 from public.stock_shortages ss where ss.product_id = n.id);

  -- Upgrade remaining ungraded structured items to the team's default grade if name stays unique.
  for v_p in
    select p.*
      from public.products p
     where p.structured
       and p.grade_id is null
       and private.team_default_grade(p.team_id) is not null
  loop
    v_g := private.team_default_grade(v_p.team_id);
    v_p.grade_id := v_g;
    v_proj := private.product_name(v_p);
    select exists (
      select 1
        from public.products p2
       where p2.team_id = v_p.team_id
         and p2.structured
         and upper(p2.name) = upper(v_proj)
         and p2.id <> v_p.id
    ) into v_exists;
    if not v_exists then
      update public.products
         set grade_id = v_g
       where id = v_p.id;
    end if;
  end loop;
end $$;

-- 3. Recognition term lookup helper (controls auto-creation).
create or replace function private.find_term_id(
  p_team uuid,
  p_kind text,
  p_name text,
  p_create boolean default false
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name text := trim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g'));
  v_id   uuid;
begin
  if v_name = '' then
    return null;
  end if;
  select id into v_id
    from public.recognition_terms
   where team_id = p_team
     and kind = p_kind
     and (upper(name) = upper(v_name) or upper(v_name) in (select upper(a) from unnest(aliases) a))
   order by (upper(name) = upper(v_name)) desc
   limit 1;
  if v_id is null then
    if not coalesce(p_create, false) then
      raise exception 'Unknown % "%" — add it in Recognition Table or enable creating missing terms', p_kind, v_name;
    end if;
    insert into public.recognition_terms (team_id, kind, name)
    values (p_team, p_kind, v_name)
    returning id into v_id;
  end if;
  return v_id;
end $$;

-- Replace import_items with p_allow_new_terms guard + upgrade check so blank/default grade does not duplicate items.
drop function if exists public.import_items(jsonb);

create or replace function public.import_items(
  p_items jsonb,
  p_allow_new_terms boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team    uuid := public.my_team();
  v_item    jsonb;
  v_cat     uuid;
  v_name    text;
  v_unit    text;
  v_labels  uuid[];
  v_marks   uuid[];
  v_brand   uuid;
  v_grade   uuid;
  v_size    text[];
  v_def_g   uuid := private.team_default_grade(v_team);
  v_new     uuid;
  v_qty     numeric;
  v_remark  text;
  v_added   int := 0;
  v_skipped int := 0;
  v_stocked int := 0;
  v_lists   int := (select count(*) from public.recognition_terms where team_id = v_team)
                   + (select count(*) from public.categories where team_id = v_team);
begin
  if v_team is null or not public.has_role('owner', 'oversee') then
    raise exception 'Only the Team Leader or an Oversee can import items';
  end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) > 3000 then
    raise exception 'Send a list of at most 3000 items';
  end if;

  for v_item in select value from jsonb_array_elements(p_items) loop
    v_name := trim(regexp_replace(coalesce(v_item->>'category', ''), '\s+', ' ', 'g'));
    if v_name = '' then
      raise exception 'Every item needs a category';
    end if;
    v_unit := coalesce(nullif(v_item->>'unit', ''), 'Pcs');
    begin
      v_qty := nullif(trim(coalesce(v_item->>'qty', '')), '')::numeric;
    exception when invalid_text_representation then
      raise exception 'Opening stock must be a number';
    end;
    if v_qty is not null and v_qty < 0 then
      raise exception 'Opening stock cannot be negative';
    end if;
    v_remark := nullif(left(trim(coalesce(v_item->>'remark', '')), 400), '');

    select id into v_cat
      from public.categories
     where team_id = v_team
       and (upper(name) = upper(v_name) or upper(v_name) in (select upper(a) from unnest(aliases) a))
     order by (upper(name) = upper(v_name)) desc
     limit 1;
    if v_cat is null then
      if not coalesce(p_allow_new_terms, false) then
        raise exception 'Unknown category "%" — add it in Recognition Table or enable creating missing terms', v_name;
      end if;
      insert into public.categories (team_id, name, default_unit)
      values (v_team, v_name, v_unit)
      returning id into v_cat;
    end if;

    select coalesce(array_agg(private.find_term_id(v_team, 'label', l, p_allow_new_terms) order by ord), '{}') into v_labels
      from jsonb_array_elements_text(coalesce(v_item->'labels', '[]')) with ordinality u(l, ord)
     where trim(l) <> '';
    select coalesce(array_agg(private.find_term_id(v_team, 'mark', m, p_allow_new_terms) order by ord), '{}') into v_marks
      from jsonb_array_elements_text(coalesce(v_item->'marks', '[]')) with ordinality u(m, ord)
     where trim(m) <> '';
    v_labels := coalesce(v_labels, '{}');
    v_marks  := coalesce(v_marks, '{}');
    v_brand  := private.find_term_id(v_team, 'brand', v_item->>'brand', p_allow_new_terms);
    v_grade  := private.find_term_id(v_team, 'grade', v_item->>'grade', p_allow_new_terms);
    if v_grade is null then
      v_grade := coalesce(
        private.mapped_grade(v_team, v_cat, v_brand, v_labels, v_marks),
        v_def_g
      );
    end if;
    if v_grade is not distinct from v_def_g then
      v_remark := null;
    end if;

    v_size := array(select jsonb_array_elements_text(coalesce(v_item->'size', '[]')));

    -- If an ungraded (NONE) version of this same item exists when importing at team default grade,
    -- reuse/upgrade it instead of creating a duplicate twin.
    v_new := null;
    if v_grade is not null and v_grade is not distinct from v_def_g then
      select id into v_new
        from public.products p
       where p.team_id = v_team
         and p.structured
         and p.grade_id is null
         and p.category_id = v_cat
         and p.brand_id is not distinct from v_brand
         and p.label_ids = v_labels
         and p.mark_ids = v_marks
         and upper(p.size::text) = upper(v_size::text)
       limit 1;
      if v_new is not null then
        update public.products
           set grade_id = v_grade,
               is_active = true
         where id = v_new;
        v_skipped := v_skipped + 1;
        continue;
      end if;
    end if;

    begin
      insert into public.products
        (team_id, structured, category_id, grade_id, brand_id, label_ids, mark_ids, size, unit, min_stock,
         barcode, grade_note, name)
      values (
        v_team, true, v_cat, v_grade, v_brand, v_labels, v_marks, v_size, v_unit,
        greatest(coalesce((v_item->>'min_stock')::numeric, 0), 0),
        v_item->>'barcode', v_remark, 'item'
      )
      returning id into v_new;
      if v_qty is not null and v_qty > 0 then
        perform public.record_adjustment(
          v_new,
          private.resolve_location(v_team, v_item->>'location'),
          v_qty,
          case when v_remark is null then 'Opening stock' else 'Opening stock · ' || v_remark end
        );
        v_stocked := v_stocked + 1;
      end if;
      v_added := v_added + 1;
    exception when unique_violation then
      v_skipped := v_skipped + 1;
    end;
  end loop;

  return jsonb_build_object(
    'added', v_added,
    'skipped', v_skipped,
    'stocked', v_stocked,
    'new_list_entries',
      (select count(*) from public.recognition_terms where team_id = v_team)
      + (select count(*) from public.categories where team_id = v_team) - v_lists
  );
end $$;

revoke all on function public.import_items(jsonb, boolean) from public;
grant execute on function public.import_items(jsonb, boolean) to authenticated;

-- 4. Stock Opname / Real-Time Adjustment Excel RPC (updates existing products ONLY, never creates duplicates).
create or replace function public.import_adjustments(
  p_rows jsonb,
  p_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team       uuid := public.my_team();
  v_row        jsonb;
  v_prod_id    uuid;
  v_loc_id     uuid;
  v_qty        numeric;
  v_old        numeric;
  v_active     boolean;
  v_barcode    text;
  v_name       text;
  v_note       text;
  v_adjusted   int := 0;
  v_unchanged  int := 0;
  v_not_found  int := 0;
  v_errors     jsonb := '[]'::jsonb;
  v_idx        int := 0;
begin
  if v_team is null or not public.has_role('owner', 'oversee') then
    raise exception 'Only the Team Leader or an Oversee can run stock opname adjustments';
  end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 3000 then
    raise exception 'Send a list of at most 3000 rows';
  end if;

  for v_row in select value from jsonb_array_elements(p_rows) loop
    v_idx := v_idx + 1;
    begin
      v_qty := nullif(trim(coalesce(v_row->>'qty', '')), '')::numeric;
    exception when invalid_text_representation then
      raise exception 'Row %: counted stock must be a number', v_idx;
    end;
    if v_qty is null or v_qty < 0 then
      raise exception 'Row %: counted stock cannot be blank or negative', v_idx;
    end if;

    v_prod_id := null;
    if nullif(trim(coalesce(v_row->>'product_id', '')), '') is not null then
      select id, is_active into v_prod_id, v_active
        from public.products
       where id = (v_row->>'product_id')::uuid
         and team_id = v_team;
    end if;

    if v_prod_id is null then
      v_barcode := nullif(trim(coalesce(v_row->>'barcode', '')), '');
      if v_barcode is not null then
        select id, is_active into v_prod_id, v_active
          from public.products
         where team_id = v_team
           and upper(trim(barcode)) = upper(v_barcode)
         limit 1;
      end if;
    end if;

    if v_prod_id is null then
      v_name := nullif(trim(regexp_replace(coalesce(v_row->>'name', ''), '\s+', ' ', 'g')), '');
      if v_name is not null then
        select id, is_active into v_prod_id, v_active
          from public.products
         where team_id = v_team
           and upper(trim(name)) = upper(v_name)
         order by is_active desc, created_at
         limit 1;
      end if;
    end if;

    if v_prod_id is null then
      v_not_found := v_not_found + 1;
      if jsonb_array_length(v_errors) < 50 then
        v_errors := v_errors || jsonb_build_array(jsonb_build_object(
          'row', coalesce((v_row->>'row')::int, v_idx),
          'name', coalesce(nullif(v_row->>'name', ''), nullif(v_row->>'barcode', ''), 'Unknown row'),
          'reason', 'Item not found'
        ));
      end if;
      continue;
    end if;

    if not coalesce(v_active, true) and v_qty > 0 then
      update public.products set is_active = true where id = v_prod_id;
    end if;

    if nullif(trim(coalesce(v_row->>'location_id', '')), '') is not null then
      select id into v_loc_id
        from public.locations
       where id = (v_row->>'location_id')::uuid
         and team_id = v_team
         and is_active;
      if v_loc_id is null then
        raise exception 'Location not found';
      end if;
    else
      v_loc_id := private.resolve_location(v_team, v_row->>'location');
    end if;

    if not public.can_access_location(v_loc_id) then
      raise exception 'You do not have access to this location';
    end if;

    select qty into v_old
      from public.stock_levels
     where product_id = v_prod_id
       and location_id = v_loc_id
     for update;
    v_old := coalesce(v_old, 0);

    if v_qty = v_old then
      v_unchanged := v_unchanged + 1;
      continue;
    end if;

    v_note := coalesce(
      nullif(trim(coalesce(v_row->>'note', '')), ''),
      nullif(trim(coalesce(p_note, '')), ''),
      'Stock Opname'
    );
    perform public.record_adjustment(v_prod_id, v_loc_id, v_qty, v_note);
    v_adjusted := v_adjusted + 1;
  end loop;

  return jsonb_build_object(
    'adjusted', v_adjusted,
    'unchanged', v_unchanged,
    'not_found', v_not_found,
    'errors', v_errors
  );
end $$;

revoke all on function public.import_adjustments(jsonb, text) from public;
grant execute on function public.import_adjustments(jsonb, text) to authenticated;

-- 5. Stock Oversee Minus-Stock Consolidation (never negative stock_levels; logs deficit to stock_shortages).
create or replace function private.record_movement_core(
  p_client_id  uuid,
  p_scanned_at timestamptz,
  p_kind       text,
  p_product_id uuid,
  p_qty        numeric,
  p_from       uuid default null,
  p_to         uuid default null,
  p_note       text default null,
  p_job_ref    text default 'STOCK-OVERSEE'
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
      (team_id, kind, product_id, from_location_id, to_location_id, qty, note, created_by, actor_name, scanned_at)
    values
      (v_team, p_kind, p_product_id, null, p_to, p_qty, nullif(trim(p_note), ''), auth.uid(), v_actor, v_scanned)
    returning * into v_row;

    perform private.notify(
      v_team, array(select private.location_people(v_team, p_to, true)), 'stock_change',
      'Stock in at ' || v_to,
      v_actor || ': +' || private.qty_text(p_qty, v_unit) || ' ' || v_name,
      jsonb_build_object('movement_id', v_row.id, 'product_id', p_product_id, 'location_id', p_to)
    );
    return v_row;
  end if;

  -- OUT or TRANSFER: lock source row and never let stock_levels.qty drop below 0.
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
    values (v_team, p_product_id, p_from, p_to, p_qty, nullif(trim(p_note), ''), auth.uid(), v_actor)
    returning id into v_transfer;
  end if;

  -- Record movement row whenever qty moved > 0 (required by movements_qty_check) or for TRANSFER.
  if v_deduct > 0 or p_kind = 'TRANSFER' then
    insert into public.movements
      (team_id, kind, product_id, from_location_id, to_location_id, qty, note, created_by, actor_name, transfer_id, scanned_at)
    values (
      v_team, p_kind, p_product_id, p_from, p_to,
      case when p_kind = 'TRANSFER' then p_qty else v_deduct end,
      nullif(trim(p_note), ''), auth.uid(), v_actor, v_transfer, v_scanned
    )
    returning * into v_row;
  end if;

  -- Record deficit in independent consolidation table when requested qty exceeded available stock.
  if v_missing > 0 then
    insert into public.stock_shortages (
      team_id, location_id, to_location_id, product_id, grade_id, client_id,
      job_ref, kind, customer_name, requested_qty, deducted_qty, missing_qty,
      movement_id, transfer_id, reported_by, actor_name, scanned_at, note
    ) values (
      v_team, p_from, p_to, p_product_id, v_grade_id, coalesce(p_client_id, gen_random_uuid()),
      coalesce(nullif(trim(p_job_ref), ''), 'STOCK-OVERSEE'), p_kind, '',
      p_qty, v_deduct, v_missing,
      v_row.id, v_transfer, auth.uid(), v_actor, v_scanned, nullif(trim(p_note), '')
    )
    returning id into v_shortage_id;

    perform private.notify(
      v_team, array(select private.location_people(v_team, p_from)), 'low_stock',
      'Missing stock at ' || v_from,
      v_name || ': missing ' || private.qty_text(v_missing, v_unit)
        || ' (' || v_actor || '). Check IN/OUT in Consolidation.',
      jsonb_build_object('shortage_id', v_shortage_id, 'product_id', p_product_id, 'location_id', p_from)
    );
  end if;

  if p_kind = 'TRANSFER' then
    perform private.notify(
      v_team, array(select private.location_people(v_team, p_to)), 'transfer_incoming',
      'Incoming to ' || v_to,
      private.qty_text(p_qty, v_unit) || ' ' || v_name || ' sent from ' || v_from || ' by ' || v_actor || '. Please receive it.',
      jsonb_build_object('transfer_id', v_transfer, 'product_id', p_product_id, 'location_id', p_to)
    );
  end if;

  if v_row.id is not null then
    v_loc := coalesce(p_from, p_to);
    perform private.notify(
      v_team, array(select private.location_people(v_team, v_loc, true)), 'stock_change',
      case p_kind when 'OUT' then 'Stock out at ' || v_from
                  else 'Sent from ' || v_from || ' to ' || v_to end,
      v_actor || ': −' || private.qty_text(v_row.qty, v_unit) || ' ' || v_name,
      jsonb_build_object('movement_id', v_row.id, 'product_id', p_product_id, 'location_id', v_loc)
    );
  end if;

  return v_row;
end $$;

create or replace function public.record_movement(
  p_kind       text,
  p_product_id uuid,
  p_qty        numeric,
  p_from       uuid default null,
  p_to         uuid default null,
  p_note       text default null
)
returns public.movements
language plpgsql
security definer
set search_path = ''
as $$
begin
  return private.record_movement_core(null, now(), p_kind, p_product_id, p_qty, p_from, p_to, p_note, 'STOCK-OVERSEE');
end $$;

create or replace function public.record_movement_sync(
  p_client_id  uuid,
  p_scanned_at timestamptz,
  p_kind       text,
  p_product_id uuid,
  p_qty        numeric,
  p_from       uuid default null,
  p_to         uuid default null,
  p_note       text default null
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
    p_client_id, p_scanned_at, p_kind, p_product_id, p_qty, p_from, p_to, p_note, 'STOCK-OVERSEE'
  );
  insert into public.sync_receipts (client_id, team_id, movement_id)
  values (p_client_id, v_team, v_row.id);
  return v_row;
end $$;

create or replace function public.record_graded_movement(
  p_client_id  uuid,
  p_scanned_at timestamptz,
  p_kind       text,
  p_product_id uuid,
  p_grade_id   uuid,
  p_qty        numeric,
  p_from       uuid default null,
  p_to         uuid default null,
  p_note       text default null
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
    p_client_id, p_scanned_at, p_kind, v_prod_id, p_qty, p_from, p_to, p_note
  );
  perform private.remember_grade_note(v_prod_id, p_note);
  return v_row;
end $$;

-- 6. Separate Stock Oversee release vs OverCam release in Device Controller.
create or replace function public.release_member_device(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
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
  update public.member_devices
     set revoked_at = coalesce(revoked_at, now())
   where user_id = v_id and app_kind = 'stock_oversee';
  update public.device_sessions s
     set revoked_at = coalesce(s.revoked_at, now())
    from public.member_devices d
   where s.device_id = d.id and d.user_id = v_id and d.app_kind = 'stock_oversee';
end $$;

create or replace function public.release_camera_device(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team uuid := public.my_team();
  v_id   uuid;
begin
  if v_team is null or not public.has_role('owner') then
    raise exception 'Only the Team Leader can release a camera device';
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
