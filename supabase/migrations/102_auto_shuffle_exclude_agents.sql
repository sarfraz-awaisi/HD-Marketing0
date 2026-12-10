-- Update 102: Exclude agents from Auto Shuffle. Apply after 101. Safe to
-- rerun. Applying it moves no lead and changes no setting: the list starts
-- empty, and the mode stays as saved.
--
-- An administrator can exclude active agents from Auto Shuffle (owner
-- requests, 2026-12-09 and 12-10). For each excluded agent:
-- * their leads are not checked by any Auto Shuffle rule: the dry run leaves
--   them out entirely (not moved, not on the review list, not counted as
--   protected); the dry run reports how many leads that is (left_alone);
-- * they receive no lead from Auto Shuffle, even when every active agent
--   can receive: an agent cannot be both a receiving agent and excluded;
-- * no Auto Shuffle handover (Live run, review Move or Undo) takes a lead
--   from them, and only Undo gives one to them: a lead an earlier run moved
--   away from them may go back;
-- * no review decision (Close as Lost, Keep, Move) applies to their leads,
--   even from a review list loaded before they were excluded.
-- Auto Assignment (091), administrators' and Team Leads' own moves, and
-- offboarding are unchanged.
begin;
set local lock_timeout='5s';
do $$ begin
 if to_regprocedure('public.shuffle_run(uuid,text,text,timestamptz)') is null
  or to_regprocedure('public.shuffle_handover(uuid,uuid,uuid,text,text)') is null
  or to_regprocedure('public.shuffle_review_action(uuid,text,uuid[],jsonb,uuid,integer,text,text,text)') is null then
  raise exception 'Apply CRM updates up to 101 before update 102.';
 end if;
end $$;

-- ---------------------------------------------------------------- settings
alter table crm_private.shuffle_settings
 add column if not exists excluded_agents jsonb not null default '[]'::jsonb;
alter table crm_private.shuffle_settings drop constraint if exists shuffle_settings_excluded_agents_check;
alter table crm_private.shuffle_settings add constraint shuffle_settings_excluded_agents_check
 check(jsonb_typeof(excluded_agents)='array');

-- Whether this agent is excluded from Auto Shuffle (internal).
create or replace function public.shuffle_left_alone(p_agent uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select p_agent is not null and exists(select 1 from crm_private.shuffle_settings s
  cross join jsonb_array_elements(s.excluded_agents) e where s.id and e->>'agent_id'=p_agent::text)
$$;

-- ------------------------------------------------------------ checked edits
-- As in updates 061 to 101: each text must appear exactly once, or the
-- update stops and changes nothing. On a rerun the edited text is found and
-- left alone.
do $patch$
declare item record;body text;n integer;
begin
 for item in select * from (values
  -- Settings: the excluded agents, active agents, each once, none of them
  -- also a receiving agent.
  ('public.shuffle_settings_save(uuid,jsonb,text)',
   $t$declare r jsonb;seen uuid[]='{}';a uuid;before jsonb;$t$,
   $t$declare r jsonb;seen uuid[]='{}';a uuid;before jsonb;alone uuid[]='{}';v_alone uuid[];v_recv uuid[];v_both text;$t$),
  ('public.shuffle_settings_save(uuid,jsonb,text)',
   $t$  seen=seen||a;
 end loop;$t$,
   $t$  seen=seen||a;
 end loop;
 -- Update 102: agents excluded from Auto Shuffle (their leads stay; they receive none).
 if p_settings ? 'excluded_agents' and jsonb_typeof(p_settings->'excluded_agents') is distinct from 'array' then
  raise exception 'Choose valid agents to exclude from Auto Shuffle.' using errcode='22023';
 end if;
 for r in select * from jsonb_array_elements(coalesce(p_settings->'excluded_agents','[]'::jsonb)) loop
  a=case when jsonb_typeof(r)='object' then (r->>'agent_id')::uuid end;
  if a is null or a=any(alone)
   or not exists(select 1 from public.profiles p where p.id=a and p.role='agent' and p.active) then
   raise exception 'Choose active agents to exclude from Auto Shuffle, each once.' using errcode='22023';
  end if;
  alone=alone||a;
 end loop;
 v_alone=case when p_settings ? 'excluded_agents' then alone else
  (select coalesce(array_agg((e->>'agent_id')::uuid),'{}') from crm_private.shuffle_settings x
    cross join jsonb_array_elements(x.excluded_agents) e where x.id) end;
 v_recv=case when p_settings ? 'receivers' then seen else
  (select coalesce(array_agg((e->>'agent_id')::uuid),'{}') from crm_private.shuffle_settings x
    cross join jsonb_array_elements(x.receivers) e where x.id) end;
 select p.name into v_both from public.profiles p where p.id=any(v_alone) and p.id=any(v_recv) order by p.name limit 1;
 if v_both is not null then
  raise exception 'Choose receiving agents who are not excluded: % is ticked in both lists.',v_both
   using errcode='22023';
 end if;$t$),
  ('public.shuffle_settings_save(uuid,jsonb,text)',
   $t$  run_at=coalesce((p_settings->>'run_at')::time,run_at),$t$,
   $t$  run_at=coalesce((p_settings->>'run_at')::time,run_at),
  excluded_agents=case when p_settings ? 'excluded_agents' then
   (select coalesce(jsonb_agg(jsonb_build_object('agent_id',x) order by n),'[]'::jsonb) from unnest(alone) with ordinality u(x,n))
   else excluded_agents end,$t$),
  -- The dry run: an excluded agent never receives, and their leads are
  -- left out before any rule.
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$   and (jsonb_array_length(s.receivers)=0 or exists(select 1 from jsonb_array_elements(s.receivers) e where e->>'agent_id'=p.id::text))) x;$t$,
   $t$   and (jsonb_array_length(s.receivers)=0 or exists(select 1 from jsonb_array_elements(s.receivers) e where e->>'agent_id'=p.id::text))
   -- Update 102: an agent excluded from Auto Shuffle receives nothing.
   and not exists(select 1 from jsonb_array_elements(s.excluded_agents) e where e->>'agent_id'=p.id::text)) x;$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$   where le.assigned_agent is not null and le.deleted_at is null and le.status not in ('won','lost')),$t$,
   $t$   where le.assigned_agent is not null and le.deleted_at is null and le.status not in ('won','lost')
    -- Update 102: the leads of an agent excluded from Auto Shuffle are not checked.
    and not exists(select 1 from jsonb_array_elements(s.excluded_agents) e where e->>'agent_id'=le.assigned_agent::text)),$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$   'shuffled_today',shuffled_total),$t$,
   $t$   'shuffled_today',shuffled_total,
   'left_alone',(select count(*) from public.leads le where le.deleted_at is null and le.status not in ('won','lost')
    and exists(select 1 from jsonb_array_elements(s.excluded_agents) e where e->>'agent_id'=le.assigned_agent::text))),$t$),
  -- Every Auto Shuffle handover (Live run, review Move, Undo).
  ('public.shuffle_handover(uuid,uuid,uuid,text,text)',
   $t$ if not found then raise exception 'Lead not found.' using errcode='P0002';end if;$t$,
   $t$ if not found then raise exception 'Lead not found.' using errcode='P0002';end if;
 -- Update 102: never from an excluded agent; to one only by Undo.
 if public.shuffle_left_alone(v_from) then
  raise exception '% is excluded from Auto Shuffle: the lead stays with them.',
   coalesce((select p.name from public.profiles p where p.id=v_from),'this agent') using errcode='HS409';
 end if;
 if p_reason<>'shuffle_undo' and public.shuffle_left_alone(p_to) then
  raise exception '% is excluded from Auto Shuffle: they receive no leads from it.',
   coalesce((select p.name from public.profiles p where p.id=p_to),'this agent') using errcode='HS409';
 end if;$t$),
  -- Review decisions.
  ('public.shuffle_review_action(uuid,text,uuid[],jsonb,uuid,integer,text,text,text)',
   $t$  if not found then raise exception 'Choose an active agent to move these leads to.' using errcode='22023';end if;$t$,
   $t$  if not found then raise exception 'Choose an active agent to move these leads to.' using errcode='22023';end if;
  -- Update 102.
  if public.shuffle_left_alone(p_agent) then
   raise exception 'Choose another agent: this agent is excluded from Auto Shuffle.' using errcode='22023';
  end if;$t$),
  ('public.shuffle_review_action(uuid,text,uuid[],jsonb,uuid,integer,text,text,text)',
   $t$    raise exception 'Its agent changed since you chose it: reload the review list.' using errcode='HS409';
   end if;$t$,
   $t$    raise exception 'Its agent changed since you chose it: reload the review list.' using errcode='HS409';
   end if;
   -- Update 102: no review decision on the leads of an excluded agent.
   if public.shuffle_left_alone(v_lead.assigned_agent) then
    raise exception 'Its agent is excluded from Auto Shuffle: change it from All leads instead.' using errcode='HS409';
   end if;$t$)
 ) v(fn,old_text,new_text) loop
  body=pg_get_functiondef(item.fn::regprocedure);
  if position(item.new_text in body)>0 then continue;end if;
  n=(length(body)-length(replace(body,item.old_text,'')))/length(item.old_text);
  if n<>1 then
   raise exception 'Update 102 found an unexpected version of %: apply CRM updates up to 101 exactly.',item.fn;
  end if;
  execute replace(body,item.old_text,item.new_text);
 end loop;
end $patch$;

-- Internal: called only inside the Auto Shuffle functions above.
revoke all on function public.shuffle_left_alone(uuid) from public,anon,authenticated,service_role;
notify pgrst,'reload schema';
commit;
