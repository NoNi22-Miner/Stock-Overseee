-- Team-wide configurable Scanner & Recognition rules so phones can search faster
-- (e.g. by Size + Label / Brand / Mark) and offer type selection cleanly.

alter table public.teams
  add column if not exists recognition_config jsonb not null default '{}'::jsonb;

create or replace function public.set_recognition_config(p_config jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team  uuid := public.my_team();
  v_mode  text;
  v_fast  boolean;
  v_auto  boolean;
  v_words jsonb;
  v_clean jsonb;
begin
  if v_team is null or not public.has_role('owner', 'oversee') then
    raise exception 'Only the Team Leader or an Oversee can change recognition rules';
  end if;
  if p_config is null or jsonb_typeof(p_config) <> 'object' then
    raise exception 'Recognition rules must be an object';
  end if;

  v_mode := coalesce(nullif(trim(p_config->>'match_mode'), ''), 'size_label');
  if v_mode not in ('size_label', 'balanced', 'full') then
    raise exception 'Unknown recognition match mode %', v_mode;
  end if;

  v_fast := coalesce((p_config->>'fast_ocr')::boolean, true);
  v_auto := coalesce((p_config->>'auto_pick_single')::boolean, true);

  select coalesce(jsonb_agg(w order by ord), '[]'::jsonb) into v_words
    from (
      select distinct on (upper(trim(val)))
             upper(trim(regexp_replace(val, '\s+', ' ', 'g'))) as w,
             min(ord) as ord
        from jsonb_array_elements_text(coalesce(p_config->'ignore_words', '[]'::jsonb)) with ordinality t(val, ord)
       where trim(val) <> '' and char_length(trim(val)) <= 40
       group by upper(trim(val)), upper(trim(regexp_replace(val, '\s+', ' ', 'g')))
       order by upper(trim(val)), ord
       limit 40
    ) cleaned;

  v_clean := jsonb_build_object(
    'match_mode', v_mode,
    'fast_ocr', v_fast,
    'auto_pick_single', v_auto,
    'ignore_words', v_words
  );

  update public.teams
     set recognition_config = v_clean
   where id = v_team;

  return v_clean;
end $$;

revoke all on function public.set_recognition_config(jsonb) from public;
grant execute on function public.set_recognition_config(jsonb) to authenticated;
