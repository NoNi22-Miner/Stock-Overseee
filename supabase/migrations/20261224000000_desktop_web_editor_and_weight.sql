-- Desktop PC Web Bulk Editor & Item Weight (`weight_kg`), Designated Role Gate (`profiles.can_web_editor`),
-- Transactional Catalog Bulk Update (`bulk_update_products`), Recognition Bulk Upsert (`bulk_upsert_recognition`),
-- and Item Weight Support across Catalog Views & Imports.
--
-- Built on top of migrations after commit `16a8206` (`20261223000000_notarized_revisions_and_exdata.sql`).
-- Safety contracts preserved:
--   - `profiles.can_web_editor` has NO client write RLS; only `manage-users` (Owner-only) modifies it.
--   - All bulk RPCs enforce `team_id`, designated role (`owner` or `oversee` with `can_web_editor = true`),
--     plan lock (`my_plan_info()`), and `private.assert_active_device()`.
--   - Zero Web-tag pollution (`Updated with WEB`) on catalog or recognition tables;
--     Stock Opname counts continue to route through audited `import_adjustments` / `record_adjustment`.

-- =============================================================================
-- 1. Designated Desktop Web Editor Permission (`profiles.can_web_editor`)
-- =============================================================================

alter table public.profiles
  add column if not exists can_web_editor boolean not null default false;

-- Backfill existing `oversee` supervisors to `can_web_editor = true` so current supervisors keep access
-- until the Owner toggles per-user permission cleanly in Team -> User Permissions.
update public.profiles
   set can_web_editor = true
 where role = 'oversee'
   and can_web_editor = false;

drop view if exists public.team_presence;
create view public.team_presence
with (security_invoker = true) as
select
  p.id,
  p.user_code,
  p.display_name,
  p.role,
  p.is_active,
  p.can_transfer,
  p.can_web_editor,
  p.last_seen_at,
  (p.is_active and p.is_online and p.last_seen_at > now() - interval '2 minutes') as online,
  p.created_at,
  p.username,
  p.all_locations,
  array(select ml.location_id from public.member_locations ml where ml.profile_id = p.id) as location_ids
from public.profiles p
where p.role is not null;

grant select on public.team_presence to authenticated;

-- Database-first permission helper (cannot be bypassed from DevTools):
-- Owner always allowed; Oversee allowed ONLY when `can_web_editor = true`; Staff/Onlooker & plan-locked denied.
create or replace function public.can_use_web_editor()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.profiles p
     where p.id = auth.uid()
       and p.is_active
       and p.team_id is not null
       and (
         public.my_role() = 'owner'
         or (public.my_role() = 'oversee' and coalesce(p.can_web_editor, false) = true)
       )
  )
$$;
revoke all on function public.can_use_web_editor() from public, anon;
grant execute on function public.can_use_web_editor() to authenticated;

-- =============================================================================
-- 2. Item Theoretical Weight (`products.weight_kg`) & Stock Overview Parity
-- =============================================================================

alter table public.products
  add column if not exists weight_kg numeric(12,4) null;

alter table public.products
  drop constraint if exists products_weight_kg_nonneg;

alter table public.products
  add constraint products_weight_kg_nonneg
  check (weight_kg is null or weight_kg >= 0);

drop view if exists public.stock_overview;
create view public.stock_overview
with (security_invoker = true) as
select
  p.id          as product_id,
  p.barcode,
  p.name        as product_name,
  p.unit,
  p.min_stock,
  p.weight_kg,
  coalesce(p.weight_kg, case when upper(trim(p.unit)) = 'KG' then 1::numeric else 0::numeric end) as effective_weight_kg,
  l.id          as location_id,
  l.code        as location_code,
  l.name        as location_name,
  coalesce(s.qty, 0)                                      as qty,
  (p.min_stock > 0 and coalesce(s.qty, 0) <= p.min_stock) as is_low
from public.products p
cross join public.locations l
left join public.stock_levels s
  on s.product_id = p.id and s.location_id = l.id
where p.is_active and l.is_active and public.can_access_location(l.id);

grant select on public.stock_overview to authenticated;

-- =============================================================================
-- 3. Extend `import_items` to Store Optional `weight_kg`
-- =============================================================================

create or replace function public.import_items(p_items jsonb, p_allow_new_terms boolean default false)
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
  v_weight  numeric;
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
    begin
      v_weight := nullif(trim(coalesce(v_item->>'weight_kg', '')), '')::numeric;
    exception when invalid_text_representation then
      raise exception 'Weight (KG) must be a number';
    end;
    if v_weight is not null and v_weight < 0 then
      raise exception 'Weight (KG) cannot be negative';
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
               is_active = true,
               weight_kg = coalesce(weight_kg, v_weight)
         where id = v_new;
        v_skipped := v_skipped + 1;
        continue;
      end if;
    end if;

    begin
      insert into public.products
        (team_id, structured, category_id, grade_id, brand_id, label_ids, mark_ids, size, unit, min_stock,
         barcode, grade_note, name, weight_kg)
      values (
        v_team, true, v_cat, v_grade, v_brand, v_labels, v_marks, v_size, v_unit,
        greatest(coalesce((v_item->>'min_stock')::numeric, 0), 0),
        v_item->>'barcode', v_remark, 'item', v_weight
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

-- =============================================================================
-- 4. Transactional Bulk Product Editor RPC (`bulk_update_products`)
-- =============================================================================

create or replace function public.bulk_update_products(p_updates jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team            uuid := public.my_team();
  v_plan            jsonb;
  v_row             jsonb;
  v_prod            public.products;
  v_after           public.products;
  v_id              uuid;
  v_label_op        text;
  v_req_labels      uuid[];
  v_next_labels     uuid[];
  v_lid             uuid;
  v_next_marks      uuid[];
  v_next_size       text[];
  v_next_weight     numeric(12,4);
  v_weight_changed  boolean;
  v_apply_family    boolean;
  v_next_min        numeric;
  v_next_unit       text;
  v_next_cat        uuid;
  v_next_grade      uuid;
  v_next_brand      uuid;
  v_next_barcode    text;
  v_next_active     boolean;
  v_next_grade_note text;
  v_updated_ids     uuid[] := '{}';
  v_fam_rows        int := 0;
  v_total_fam       int := 0;
  v_idx             int := 0;
begin
  if auth.uid() is null or v_team is null or not public.can_use_web_editor() then
    raise exception 'Desktop Web Editor permission required (Owner or designated Oversee only).';
  end if;

  perform private.assert_active_device();

  v_plan := public.my_plan_info();
  if coalesce((v_plan->>'locked')::boolean, false) then
    raise exception 'Your account is locked by the team plan. Renew Pro to use Desktop Bulk Editor.';
  end if;

  if p_updates is null or jsonb_typeof(p_updates) <> 'array' then
    raise exception 'Updates payload must be a JSON array.';
  end if;
  if jsonb_array_length(p_updates) > 1000 then
    raise exception 'Batch limit exceeded (max 1000 products per save).';
  end if;

  for v_row in select value from jsonb_array_elements(p_updates) loop
    v_idx := v_idx + 1;
    begin
      v_id := (v_row->>'id')::uuid;
    exception when others then
      raise exception 'Row %: invalid product id.', v_idx;
    end;

    select * into v_prod
      from public.products
     where id = v_id and team_id = v_team
     for update;

    if not found then
      raise exception 'Row %: product not found in your team.', v_idx;
    end if;

    -- Labels (<= 3 per SKU, supporting replace / add / remove)
    v_next_labels := coalesce(v_prod.label_ids, '{}'::uuid[]);
    if v_row ? 'label_ids' then
      select coalesce(array_agg(distinct_id order by first_ord), '{}'::uuid[])
        into v_req_labels
        from (
          select val::uuid as distinct_id, min(ord) as first_ord
            from jsonb_array_elements_text(coalesce(v_row->'label_ids', '[]'::jsonb)) with ordinality u(val, ord)
           where nullif(trim(val), '') is not null
           group by val::uuid
        ) s;

      v_label_op := lower(coalesce(nullif(trim(v_row->>'label_op'), ''), 'replace'));
      if v_label_op not in ('replace', 'add', 'remove') then
        raise exception 'Item "%": unknown label operation "%".', v_prod.name, v_label_op;
      end if;

      if v_label_op = 'replace' then
        v_next_labels := v_req_labels;
      elsif v_label_op = 'add' then
        foreach v_lid in array v_req_labels loop
          if not (v_lid = any(v_next_labels)) then
            v_next_labels := array_append(v_next_labels, v_lid);
          end if;
        end loop;
      else -- remove
        v_next_labels := coalesce(
          array(
            select x
              from unnest(v_next_labels) with ordinality u(x, ord)
             where not (x = any(v_req_labels))
             order by ord
          ),
          '{}'::uuid[]
        );
      end if;

      if cardinality(v_next_labels) > 3 then
        raise exception 'Item "%" would exceed the maximum of 3 labels (got %). Remove a label first.',
          v_prod.name, cardinality(v_next_labels);
      end if;
    end if;

    -- Marks (<= 3)
    v_next_marks := coalesce(v_prod.mark_ids, '{}'::uuid[]);
    if v_row ? 'mark_ids' then
      select coalesce(array_agg(distinct_id order by first_ord), '{}'::uuid[])
        into v_next_marks
        from (
          select val::uuid as distinct_id, min(ord) as first_ord
            from jsonb_array_elements_text(coalesce(v_row->'mark_ids', '[]'::jsonb)) with ordinality u(val, ord)
           where nullif(trim(val), '') is not null
           group by val::uuid
        ) s;
      if cardinality(v_next_marks) > 3 then
        raise exception 'Item "%" cannot have more than 3 marks.', v_prod.name;
      end if;
    end if;

    -- Size boxes (<= 5)
    v_next_size := coalesce(v_prod.size, '{}'::text[]);
    if v_row ? 'size' then
      v_next_size := array(
        select trim(regexp_replace(val, '\s+', ' ', 'g'))
          from jsonb_array_elements_text(coalesce(v_row->'size', '[]'::jsonb)) with ordinality u(val, ord)
         where trim(val) <> ''
         order by ord
      );
      if cardinality(v_next_size) > 5 then
        raise exception 'Item "%" cannot have more than 5 size boxes.', v_prod.name;
      end if;
    end if;

    -- Weight KG per 1 item unit (>= 0 or null)
    v_next_weight := v_prod.weight_kg;
    v_weight_changed := false;
    if coalesce((v_row->>'clear_weight')::boolean, false) then
      v_next_weight := null;
      v_weight_changed := true;
    elsif v_row ? 'weight_kg' then
      if v_row->'weight_kg' is null or nullif(trim(coalesce(v_row->>'weight_kg', '')), '') is null then
        v_next_weight := null;
      else
        begin
          v_next_weight := (v_row->>'weight_kg')::numeric;
        exception when invalid_text_representation then
          raise exception 'Item "%": weight_kg must be a number.', v_prod.name;
        end;
        if v_next_weight < 0 then
          raise exception 'Item "%": weight_kg cannot be negative.', v_prod.name;
        end if;
      end if;
      v_weight_changed := true;
    end if;

    v_next_min := v_prod.min_stock;
    if v_row ? 'min_stock' and v_row->'min_stock' is not null then
      v_next_min := (v_row->>'min_stock')::numeric;
      if v_next_min < 0 then
        raise exception 'Item "%": min_stock cannot be negative.', v_prod.name;
      end if;
    end if;

    v_next_unit := case when v_row ? 'unit' and nullif(trim(v_row->>'unit'), '') is not null
      then trim(v_row->>'unit') else v_prod.unit end;
    v_next_cat := case when v_row ? 'category_id'
      then nullif(trim(coalesce(v_row->>'category_id', '')), '')::uuid else v_prod.category_id end;
    v_next_grade := case
      when coalesce((v_row->>'clear_grade')::boolean, false) then null
      when v_row ? 'grade_id' then nullif(trim(coalesce(v_row->>'grade_id', '')), '')::uuid
      else v_prod.grade_id
    end;
    v_next_brand := case
      when coalesce((v_row->>'clear_brand')::boolean, false) then null
      when v_row ? 'brand_id' then nullif(trim(coalesce(v_row->>'brand_id', '')), '')::uuid
      else v_prod.brand_id
    end;
    v_next_barcode := case when v_row ? 'barcode' then nullif(trim(coalesce(v_row->>'barcode', '')), '') else v_prod.barcode end;
    v_next_active := case when v_row ? 'is_active' and v_row->'is_active' is not null
      then (v_row->>'is_active')::boolean else v_prod.is_active end;
    v_next_grade_note := case when v_row ? 'grade_note'
      then nullif(trim(coalesce(v_row->>'grade_note', '')), '') else v_prod.grade_note end;

    begin
      update public.products
         set barcode     = coalesce(v_next_barcode, barcode),
             unit        = v_next_unit,
             min_stock   = v_next_min,
             is_active   = v_next_active,
             weight_kg   = v_next_weight,
             category_id = case when v_prod.structured then v_next_cat else category_id end,
             grade_id    = case when v_prod.structured then v_next_grade else null end,
             brand_id    = case when v_prod.structured then v_next_brand else null end,
             label_ids   = case when v_prod.structured then v_next_labels else '{}'::uuid[] end,
             mark_ids    = case when v_prod.structured then v_next_marks else '{}'::uuid[] end,
             size        = case when v_prod.structured then v_next_size else '{}'::text[] end,
             grade_note  = v_next_grade_note
       where id = v_prod.id and team_id = v_team
       returning * into v_after;
    exception when unique_violation then
      raise exception using
        errcode = 'unique_violation',
        message = 'Duplicate item / barcode collision while updating "' || v_prod.name || '": ' || sqlerrm;
    end;

    v_updated_ids := array_append(v_updated_ids, v_after.id);

    -- Optional family weight propagation across all grade variants (None / A / B / C ...) sharing same familyKey
    v_apply_family := coalesce((v_row->>'apply_weight_to_family')::boolean, false);
    if v_apply_family and v_weight_changed and v_after.structured then
      update public.products sib
         set weight_kg = v_after.weight_kg
       where sib.team_id = v_team
         and sib.id <> v_after.id
         and sib.structured = true
         and sib.category_id is not distinct from v_after.category_id
         and sib.brand_id is not distinct from v_after.brand_id
         and sib.label_ids = v_after.label_ids
         and sib.mark_ids = v_after.mark_ids
         and upper(array_to_string(sib.size, '×')) = upper(array_to_string(v_after.size, '×'));
      get diagnostics v_fam_rows = row_count;
      v_total_fam := v_total_fam + v_fam_rows;
    end if;
  end loop;

  return jsonb_build_object(
    'updated_count', coalesce(array_length(v_updated_ids, 1), 0),
    'family_propagated_count', v_total_fam,
    'updated_ids', to_jsonb(v_updated_ids)
  );
end $$;
revoke all on function public.bulk_update_products(jsonb) from public, anon;
grant execute on function public.bulk_update_products(jsonb) to authenticated;

-- =============================================================================
-- 5. Transactional Bulk Table Recognition Editor RPC (`bulk_upsert_recognition`)
-- =============================================================================

create or replace function public.bulk_upsert_recognition(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team          uuid := public.my_team();
  v_plan          jsonb;
  v_cat           jsonb;
  v_term          jsonb;
  v_alias         jsonb;
  v_del_id        uuid;
  v_del_spell     text;
  v_cat_id        uuid;
  v_term_id       uuid;
  v_orig_spell    text;
  v_new_spell     text;
  v_prod_id       uuid;
  v_cat_saved     int := 0;
  v_cat_deleted   int := 0;
  v_term_saved    int := 0;
  v_term_deleted  int := 0;
  v_alias_saved   int := 0;
  v_alias_deleted int := 0;
begin
  if auth.uid() is null or v_team is null or not public.can_use_web_editor() then
    raise exception 'Desktop Web Editor permission required (Owner or designated Oversee only).';
  end if;

  perform private.assert_active_device();

  v_plan := public.my_plan_info();
  if coalesce((v_plan->>'locked')::boolean, false) then
    raise exception 'Your account is locked by the team plan. Renew Pro to edit Recognition Table.';
  end if;

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'Recognition payload must be a JSON object.';
  end if;

  -- 1. Save Categories (renaming automatically refreshes affected structured product names via trigger)
  if p_payload ? 'categories' and jsonb_typeof(p_payload->'categories') = 'array' then
    for v_cat in select value from jsonb_array_elements(p_payload->'categories') loop
      v_cat_id := nullif(trim(coalesce(v_cat->>'id', '')), '')::uuid;
      if v_cat_id is not null then
        update public.categories
           set name            = trim(v_cat->>'name'),
               aliases         = coalesce(array(select jsonb_array_elements_text(coalesce(v_cat->'aliases', '[]'::jsonb))), '{}'::text[]),
               size_pattern    = coalesce(v_cat->'size_pattern', '[]'::jsonb),
               default_unit    = coalesce(nullif(trim(v_cat->>'default_unit'), ''), 'Pcs'),
               target_grade_id = nullif(trim(coalesce(v_cat->>'target_grade_id', '')), '')::uuid
         where id = v_cat_id and team_id = v_team;
        if not found then
          raise exception 'Category not found in your team.';
        end if;
      else
        insert into public.categories (team_id, name, aliases, size_pattern, default_unit, target_grade_id)
        values (
          v_team,
          trim(v_cat->>'name'),
          coalesce(array(select jsonb_array_elements_text(coalesce(v_cat->'aliases', '[]'::jsonb))), '{}'::text[]),
          coalesce(v_cat->'size_pattern', '[]'::jsonb),
          coalesce(nullif(trim(v_cat->>'default_unit'), ''), 'Pcs'),
          nullif(trim(coalesce(v_cat->>'target_grade_id', '')), '')::uuid
        );
      end if;
      v_cat_saved := v_cat_saved + 1;
    end loop;
  end if;

  -- 2. Delete unused Categories
  if p_payload ? 'delete_category_ids' and jsonb_typeof(p_payload->'delete_category_ids') = 'array' then
    for v_del_id in
      select value::uuid from jsonb_array_elements_text(p_payload->'delete_category_ids')
    loop
      delete from public.categories where id = v_del_id and team_id = v_team;
      v_cat_deleted := v_cat_deleted + 1;
    end loop;
  end if;

  -- 3. Save Recognition Terms (grade | label | brand | mark)
  if p_payload ? 'terms' and jsonb_typeof(p_payload->'terms') = 'array' then
    for v_term in select value from jsonb_array_elements(p_payload->'terms') loop
      v_term_id := nullif(trim(coalesce(v_term->>'id', '')), '')::uuid;
      if v_term_id is not null then
        update public.recognition_terms
           set kind            = trim(v_term->>'kind'),
               name            = trim(v_term->>'name'),
               aliases         = coalesce(array(select jsonb_array_elements_text(coalesce(v_term->'aliases', '[]'::jsonb))), '{}'::text[]),
               meaning         = nullif(trim(coalesce(v_term->>'meaning', '')), ''),
               target_grade_id = case
                                   when trim(v_term->>'kind') = 'grade' then null
                                   else nullif(trim(coalesce(v_term->>'target_grade_id', '')), '')::uuid
                                 end
         where id = v_term_id and team_id = v_team;
        if not found then
          raise exception 'Recognition entry not found in your team.';
        end if;
      else
        insert into public.recognition_terms (team_id, kind, name, aliases, meaning, target_grade_id)
        values (
          v_team,
          trim(v_term->>'kind'),
          trim(v_term->>'name'),
          coalesce(array(select jsonb_array_elements_text(coalesce(v_term->'aliases', '[]'::jsonb))), '{}'::text[]),
          nullif(trim(coalesce(v_term->>'meaning', '')), ''),
          case
            when trim(v_term->>'kind') = 'grade' then null
            else nullif(trim(coalesce(v_term->>'target_grade_id', '')), '')::uuid
          end
        );
      end if;
      v_term_saved := v_term_saved + 1;
    end loop;
  end if;

  -- 4. Delete unused Terms
  if p_payload ? 'delete_term_ids' and jsonb_typeof(p_payload->'delete_term_ids') = 'array' then
    for v_del_id in
      select value::uuid from jsonb_array_elements_text(p_payload->'delete_term_ids')
    loop
      delete from public.recognition_terms where id = v_del_id and team_id = v_team;
      v_term_deleted := v_term_deleted + 1;
    end loop;
  end if;

  -- 5. Upsert / Reassign Product Aliases (strict single-line 2..95 char limit)
  if p_payload ? 'aliases' and jsonb_typeof(p_payload->'aliases') = 'array' then
    for v_alias in select value from jsonb_array_elements(p_payload->'aliases') loop
      v_orig_spell := nullif(trim(coalesce(v_alias->>'original_spelling', '')), '');
      v_new_spell := upper(trim(regexp_replace(coalesce(v_alias->>'spelling', ''), '\s+', ' ', 'g')));
      if char_length(v_new_spell) < 2 or char_length(v_new_spell) > 95 or v_new_spell ~ E'[\r\n]' then
        raise exception 'Spelling alias "%" must be 2-95 characters on a single line.', coalesce(v_alias->>'spelling', '');
      end if;
      v_prod_id := (v_alias->>'product_id')::uuid;
      if not exists (select 1 from public.products p where p.id = v_prod_id and p.team_id = v_team) then
        raise exception 'Target item for spelling alias "%" not found.', v_new_spell;
      end if;
      if v_orig_spell is not null and v_orig_spell <> v_new_spell then
        delete from public.product_aliases where team_id = v_team and spelling = v_orig_spell;
      end if;
      insert into public.product_aliases (team_id, spelling, product_id)
      values (v_team, v_new_spell, v_prod_id)
      on conflict (team_id, spelling) do update set product_id = excluded.product_id;
      v_alias_saved := v_alias_saved + 1;
    end loop;
  end if;

  -- 6. Bulk delete noisy OCR aliases
  if p_payload ? 'delete_spellings' and jsonb_typeof(p_payload->'delete_spellings') = 'array' then
    for v_del_spell in
      select value from jsonb_array_elements_text(p_payload->'delete_spellings')
    loop
      delete from public.product_aliases where team_id = v_team and spelling = v_del_spell;
      v_alias_deleted := v_alias_deleted + 1;
    end loop;
  end if;

  -- 7. Optional scanner config & document types inside same transaction
  if p_payload ? 'config' and jsonb_typeof(p_payload->'config') = 'object' then
    perform public.set_recognition_config(p_payload->'config');
  end if;

  if p_payload ? 'doc_types' and jsonb_typeof(p_payload->'doc_types') = 'array' then
    perform public.set_team_doc_types(
      array(select jsonb_array_elements_text(p_payload->'doc_types'))
    );
  end if;

  return jsonb_build_object(
    'categories_saved', v_cat_saved,
    'categories_deleted', v_cat_deleted,
    'terms_saved', v_term_saved,
    'terms_deleted', v_term_deleted,
    'aliases_saved', v_alias_saved,
    'aliases_deleted', v_alias_deleted
  );
end $$;
revoke all on function public.bulk_upsert_recognition(jsonb) from public, anon;
grant execute on function public.bulk_upsert_recognition(jsonb) to authenticated;
