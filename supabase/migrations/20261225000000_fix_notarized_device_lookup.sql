-- Forward-only hotfix for private.record_notarized_revision() and private.audit_master_data_change().
-- Fixes:
--   1. device_sessions has no `device_key` column and private.jwt_session_id() does not exist;
--      resolve `device_key` via member_devices join + `nullif(auth.jwt()->>'session_id', '')`.
--   2. teams uses `stamp_language` (not `stamp_lang`) in audit diff comparison.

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

  select d.device_key
    into v_device_key
    from public.device_sessions s
    join public.member_devices d on d.id = s.device_id
   where s.session_id = nullif(auth.jwt()->>'session_id', '')
     and s.user_id = auth.uid()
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
        'stamp_language', v_old_j->'stamp_language',
        'stamp_config', v_old_j->'stamp_config'
      );
      v_new_cmp := jsonb_build_object(
        'name', v_new_j->'name',
        'recognition_config', v_new_j->'recognition_config',
        'doc_types', v_new_j->'doc_types',
        'default_grade_id', v_new_j->'default_grade_id',
        'stamp_language', v_new_j->'stamp_language',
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
