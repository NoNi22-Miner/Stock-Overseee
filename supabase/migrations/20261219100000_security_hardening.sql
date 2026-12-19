-- Workplace Security Hardening:
--   1. Company-only signup / team creation gate (`signup_policy()`, `dev_set_signup_policy()`, `create_team()`).
--      Defaults to `'closed'` automatically when at least one team already exists so external internet
--      users cannot register junk teams on a workplace deployment.
--   2. Restrict `resolve_stock_shortage` write-offs (`mark_counted`, `dismiss`) strictly to `owner` / `oversee`
--      while allowing `staff` (scoped) to run `deduct_remaining` once missing IN stock is recorded.

-- =============================================================================
-- 1. Company-Only Team Creation Gate (`private.team_signup_config`)
-- =============================================================================

create table if not exists private.team_signup_config (
  id               int primary key default 1 check (id = 1),
  mode             text not null check (mode in ('open', 'invite', 'closed')),
  invite_code_hash text,
  updated_at       timestamptz not null default now()
);

revoke all on table private.team_signup_config from public, anon, authenticated;

insert into private.team_signup_config (id, mode)
values (
  1,
  case when exists (select 1 from public.teams) then 'closed' else 'open' end
)
on conflict (id) do nothing;

create or replace function public.signup_policy()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select mode from private.team_signup_config where id = 1), 'closed');
$$;
revoke all on function public.signup_policy() from public;
grant execute on function public.signup_policy() to anon, authenticated;

create or replace function public.dev_set_signup_policy(
  p_mode        text,
  p_invite_code text default null
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_mode text := lower(trim(coalesce(p_mode, '')));
  v_code text := regexp_replace(coalesce(p_invite_code, ''), '[^A-Za-z0-9]', '', 'g');
  v_hash text;
begin
  perform private.require_developer();
  if v_mode not in ('open', 'invite', 'closed') then
    raise exception 'Unknown signup policy mode: %', p_mode;
  end if;

  if v_mode = 'invite' then
    if length(v_code) >= 4 then
      v_hash := private.code_hash(p_invite_code);
    else
      select invite_code_hash into v_hash from private.team_signup_config where id = 1;
      if v_hash is null then
        raise exception 'Enter a company invite code (at least 4 letters/numbers)';
      end if;
    end if;
  else
    v_hash := null;
  end if;

  insert into private.team_signup_config (id, mode, invite_code_hash, updated_at)
  values (1, v_mode, v_hash, now())
  on conflict (id) do update set
    mode             = excluded.mode,
    invite_code_hash = case
                         when excluded.mode = 'invite' then coalesce(excluded.invite_code_hash, private.team_signup_config.invite_code_hash)
                         else null
                       end,
    updated_at       = now();

  return v_mode;
end $$;
revoke all on function public.dev_set_signup_policy(text, text) from public, anon;
grant execute on function public.dev_set_signup_policy(text, text) to authenticated;

drop function if exists public.create_team(text, text);
create or replace function public.create_team(
  p_team_name    text,
  p_display_name text default '',
  p_invite_code  text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid   uuid := auth.uid();
  v_email text;
  v_team  uuid;
  v_grade uuid;
  v_mode  text;
  v_hash  text;
  v_is_dev boolean := false;
begin
  if v_uid is null then
    raise exception 'Not signed in';
  end if;
  select email into v_email from auth.users where id = v_uid;
  if v_email is null or v_email like '%@users.stock-overseee.invalid' then
    raise exception 'This account cannot create a team';
  end if;
  if exists (select 1 from public.profiles where id = v_uid and (team_id is not null or role is not null)) then
    raise exception 'You already belong to a team';
  end if;

  select exists (select 1 from private.developers where user_id = v_uid) into v_is_dev;
  if not v_is_dev then
    select mode, invite_code_hash into v_mode, v_hash
      from private.team_signup_config
     where id = 1;
    v_mode := coalesce(v_mode, 'closed');
    if v_mode = 'closed' then
      raise exception 'New team registration is disabled for this workplace instance. Ask your Team Leader for an account.';
    elsif v_mode = 'invite' then
      if v_hash is null or length(trim(coalesce(p_invite_code, ''))) = 0 or private.code_hash(p_invite_code) <> v_hash then
        raise exception 'Invalid company setup invite code.';
      end if;
    end if;
  end if;

  if length(trim(coalesce(p_team_name, ''))) = 0 then
    raise exception 'Enter a team name';
  end if;

  insert into public.teams (name) values (trim(p_team_name)) returning id into v_team;
  insert into public.profiles (id, team_id, role, display_name)
  values (v_uid, v_team, 'owner', coalesce(nullif(trim(p_display_name), ''), 'Team Leader'))
  on conflict (id) do update
    set team_id = excluded.team_id, role = 'owner', display_name = excluded.display_name, is_active = true;
  insert into public.locations (team_id, code, name, kind) values (v_team, 'WRH', 'Warehouse', 'warehouse');
  insert into public.recognition_terms (team_id, kind, name)
  values (v_team, 'grade', 'A'), (v_team, 'grade', 'B'), (v_team, 'grade', 'C');
  select id into v_grade from public.recognition_terms
   where team_id = v_team and kind = 'grade' and name = 'B';
  update public.teams set default_grade_id = v_grade where id = v_team;
  return v_team;
end $$;
revoke all on function public.create_team(text, text, text) from public, anon;
grant execute on function public.create_team(text, text, text) to authenticated;

-- =============================================================================
-- 2. Restrict Shortage Write-Offs (`mark_counted`, `dismiss`) to Owner/Oversee
-- =============================================================================

create or replace function public.resolve_stock_shortage(
  p_shortage_id uuid,
  p_mode        text, -- 'deduct_remaining' | 'mark_counted' | 'dismiss'
  p_note        text default null
)
returns public.stock_shortages
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team  uuid := public.my_team();
  v_actor text := public.actor_name();
  s       public.stock_shortages;
begin
  if auth.uid() is null or v_team is null or not public.has_role('owner', 'oversee', 'staff') then
    raise exception 'You are not allowed to resolve shortages';
  end if;
  if p_mode not in ('deduct_remaining', 'mark_counted', 'dismiss') then
    raise exception 'Unknown resolve mode %', p_mode;
  end if;
  if p_mode in ('mark_counted', 'dismiss') and not public.has_role('owner', 'oversee') then
    raise exception 'Only Team Leader or Oversee can mark shortages counted or dismiss them';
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

  if p_mode = 'deduct_remaining' then
    update public.stock_levels
       set qty = qty - s.missing_qty, updated_at = now()
     where product_id = s.product_id and location_id = s.location_id and qty >= s.missing_qty;
    if not found then
      raise exception 'Not enough stock yet at this location to deduct the remaining % — record the missing IN first', s.missing_qty;
    end if;

    insert into public.movements (
      team_id, kind, product_id, from_location_id, qty, note, created_by, actor_name,
      doc_type, doc_number, doc_at, journal_code, container_number, customer_name
    ) values (
      v_team, 'OUT', s.product_id, s.location_id, s.missing_qty,
      'Shortage reconciled (' || coalesce(s.journal_code, s.job_ref) || ')' || coalesce(' · ' || nullif(trim(p_note), ''), ''),
      auth.uid(), v_actor,
      case when s.job_ref is not null and s.job_ref <> 'STOCK-OVERSEE' then 'OVC' else null end,
      coalesce(s.journal_code, nullif(s.job_ref, 'STOCK-OVERSEE')),
      now(),
      s.journal_code,
      s.container_number,
      nullif(trim(coalesce(s.customer_name, '')), '')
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
