-- Season management migration. Run as one transaction in Supabase SQL Editor.
-- Existing event and signup IDs are preserved. Repeat execution is safe.
begin;
alter table public.app_state add column if not exists active_season text not null default 'Fall 2026';
alter table public.app_state add column if not exists seasons jsonb not null default '["Fall 2026"]'::jsonb;
update public.app_state set events = coalesce((select jsonb_agg(case when item ? 'season' then item else item || '{"season":"Fall 2026"}'::jsonb end order by ord) from jsonb_array_elements(events) with ordinality as e(item,ord)), '[]'::jsonb) where id=1;
create or replace function public.get_public_events()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'season', (select active_season from public.app_state where id = 1),
    'events',
    coalesce((
      select jsonb_agg(
        jsonb_set(event_item, '{slots}', coalesce((
          select jsonb_agg(
            jsonb_set(slot_item, '{claimedBy}', coalesce((
              select jsonb_agg(jsonb_build_object(
                'id', signup_item->'id',
                'publicName', signup_item->'publicName'
              ))
              from jsonb_array_elements(coalesce(slot_item->'claimedBy', '[]'::jsonb)) signup_item
            ), '[]'::jsonb))
          )
          from jsonb_array_elements(coalesce(event_item->'slots', '[]'::jsonb)) slot_item
        ), '[]'::jsonb))
      )
      from public.app_state state,
        jsonb_array_elements(state.events) event_item
      where state.id = 1 and event_item->>'season' = state.active_season
    ), '[]'::jsonb)
  );
$$;

revoke all on function public.get_public_events() from public;
grant execute on function public.get_public_events() to anon, authenticated;

-- Lock the single state record while claiming a position so two parents cannot
-- take the final opening simultaneously.
create or replace function public.claim_coach_slot(
  p_event_id text,
  p_slot_id text,
  p_signup jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  current_events jsonb;
  current_season text;
  event_index integer;
  slot_index integer;
  selected_slot jsonb;
  claimed jsonb;
begin
  select events, active_season into current_events, current_season
  from public.app_state
  where id = 1
  for update;

  select ordinality - 1 into event_index
  from jsonb_array_elements(current_events) with ordinality item(value, ordinality)
  where value->>'id' = p_event_id and value->>'season' = current_season
  limit 1;

  if event_index is null then
    raise exception 'Coaching group no longer exists';
  end if;

  select ordinality - 1, value into slot_index, selected_slot
  from jsonb_array_elements(current_events->event_index->'slots')
    with ordinality item(value, ordinality)
  where value->>'id' = p_slot_id
  limit 1;

  if slot_index is null then
    raise exception 'Coaching position no longer exists';
  end if;

  claimed := coalesce(selected_slot->'claimedBy', '[]'::jsonb);
  if jsonb_array_length(claimed) >= coalesce((selected_slot->>'count')::integer, 0) then
    raise exception 'This coaching position has just been filled';
  end if;

  current_events := jsonb_set(
    current_events,
    array[event_index::text, 'slots', slot_index::text, 'claimedBy'],
    claimed || jsonb_build_array(p_signup)
  );

  update public.app_state
  set events = current_events, updated_at = now()
  where id = 1;

  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.claim_coach_slot(text, text, jsonb) from public;
grant execute on function public.claim_coach_slot(text, text, jsonb) to anon, authenticated;


create or replace function public.get_admin_events()
returns jsonb language sql stable security definer set search_path=public as $$
 select jsonb_build_object('events',events,'season',active_season,'seasons',seasons,'revision',updated_at)
 from public.app_state where id=1 and auth.role()='authenticated' and lower(auth.jwt()->>'email')='scott@cvsoccer.club';
$$;
-- Require a revision on every organizer write so a concurrent signup is never overwritten.
create or replace function public.save_season_events(p_events jsonb,p_revision timestamptz)
returns jsonb language plpgsql security definer set search_path=public as $$
declare current_state public.app_state%rowtype;
begin
 if auth.role() is distinct from 'authenticated' or lower(auth.jwt()->>'email') is distinct from 'scott@cvsoccer.club' then raise exception 'Administrator sign-in required'; end if;
 select * into current_state from public.app_state where id=1 for update;
 if current_state.updated_at is distinct from p_revision then raise exception 'Data changed. Refresh and retry.'; end if;
 if jsonb_typeof(p_events) is distinct from 'array' or exists(select 1 from jsonb_array_elements(p_events) e where e->>'season' is null or not (current_state.seasons ? (e->>'season'))) then raise exception 'Invalid season data'; end if;
 if (select count(*) from jsonb_array_elements(p_events)) <> (select count(distinct e->>'id') from jsonb_array_elements(p_events) e) then raise exception 'Invalid event IDs'; end if;
 -- Archived events must remain unchanged, even if an old browser submits a save.
 if (select coalesce(jsonb_agg(e order by e->>'id'),'[]'::jsonb) from jsonb_array_elements(current_state.events) e where e->>'season' <> current_state.active_season)
 is distinct from (select coalesce(jsonb_agg(e order by e->>'id'),'[]'::jsonb) from jsonb_array_elements(p_events) e where e->>'season' <> current_state.active_season) then raise exception 'Archived events are read-only'; end if;
 update public.app_state set events=p_events,updated_at=clock_timestamp() where id=1;
 return jsonb_build_object('ok',true);
end; $$;
create or replace function public.manage_coach_season(p_name text,p_source text default null,p_date text default null)
returns jsonb language plpgsql security definer set search_path=public as $$
declare s public.app_state%rowtype; new_events jsonb;
begin
 if auth.role() is distinct from 'authenticated' or lower(auth.jwt()->>'email') is distinct from 'scott@cvsoccer.club' then raise exception 'Administrator sign-in required'; end if;
 if p_name is null or p_name !~ '^(Spring|Summer|Fall|Winter) [0-9]{4}$' then raise exception 'Use a season name such as Spring 2027'; end if;
 select * into s from public.app_state where id=1 for update;
 if s.seasons ? p_name then
   if p_source is not null then raise exception 'Season already exists'; end if;
   update public.app_state set active_season=p_name,updated_at=clock_timestamp() where id=1;
 else
   if p_source is not null and not (s.seasons ? p_source) then raise exception 'Unknown source season'; end if;
   if p_date is not null then perform p_date::date; end if;
   select coalesce(jsonb_agg(
      (e - 'id' - 'season' - 'date' - 'slots') || jsonb_build_object('id',gen_random_uuid()::text,'season',p_name,'date',coalesce(p_date,''),'slots',
       (select coalesce(jsonb_agg((slot - 'id' - 'claimedBy') || jsonb_build_object('id',gen_random_uuid()::text,'claimedBy','[]'::jsonb) order by n),'[]'::jsonb) from jsonb_array_elements(e->'slots') with ordinality as a(slot,n)))
      order by ord),'[]'::jsonb) into new_events from jsonb_array_elements(s.events) with ordinality as a(e,ord) where e->>'season'=p_source;
   update public.app_state set events=s.events || new_events,seasons=s.seasons || jsonb_build_array(p_name),active_season=p_name,updated_at=clock_timestamp() where id=1;
 end if;
 return jsonb_build_object('ok',true);
end; $$;
revoke all on function public.save_season_events(jsonb,timestamptz), public.manage_coach_season(text,text,text) from public,anon;
grant execute on function public.save_season_events(jsonb,timestamptz), public.manage_coach_season(text,text,text) to authenticated;
-- Disable outdated organizer clients: they cannot safely preserve season data.
revoke execute on function public.save_admin_events(jsonb) from public,anon,authenticated;
commit;
