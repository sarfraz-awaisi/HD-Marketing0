-- Update 114: disabled agents leave Auto Shuffle, Auto Assign and the
-- attendance counts. Apply after 113. Safe to rerun.
--
-- Owner rule (2026-12-28): a disabled account shows only on the Accounts
-- page, where an administrator can enable it again; everywhere else the CRM
-- leaves it out. The pages now list active accounts only, so a disabled agent
-- kept in these saved settings could no longer be unticked (and the Auto
-- Shuffle page could not be saved: it refuses agents who are not active).
--
-- When an agent stops being an active agent (disabled, deleted or given
-- another role), and once now for every such agent already saved:
-- * Auto Shuffle: they leave the receiving agents and the excluded agents.
--   If they were the last receiving agent, Auto Shuffle is turned Off
--   (an empty list would mean every agent receives).
-- * Auto Assign: their row leaves the agents; their percentage is shared
--   among the others in proportion, so the total stays 100 and the batches
--   go on with the other agents (before, with the limits off, a disabled
--   agent stopped every batch until an administrator saved the settings).
--   If nobody is left, batches stop, as with any settings without agents,
--   until an administrator chooses agents.
-- Each change is written to Audit history. Enabling the account again does
-- not put them back: an administrator ticks them again.
--
-- Attendance: the Daily summary, the Overview counts, the leave and
-- correction lists and n8n's attendance list leave disabled accounts out, as
-- the Attendance pages now do.
begin;
set local lock_timeout='5s';
do $$ begin
 if to_regprocedure('public.n8n_records(uuid,jsonb)') is null
  or to_regclass('crm_private.shuffle_settings') is null or to_regclass('crm_private.auto_assign_rules') is null then
  raise exception 'Apply CRM updates up to 113 before update 114.';
 end if;
end $$;

create or replace function crm_private.leave_automation(p_agent uuid,p_why text)
returns void language plpgsql security definer set search_path='' as $$
declare before jsonb;v_pct numeric;v_rest numeric;v_left numeric;v_rules jsonb;v_off boolean;
begin
 -- Auto Shuffle (updates 099 and 102): saved as [{agent_id}].
 select to_jsonb(s)-'id'-'updated_at'-'updated_by' into before from crm_private.shuffle_settings s
  where s.id and (s.receivers @> jsonb_build_array(jsonb_build_object('agent_id',p_agent::text))
   or s.excluded_agents @> jsonb_build_array(jsonb_build_object('agent_id',p_agent::text)));
 if before is not null then
  v_off=jsonb_array_length(before->'receivers')>0
   and not exists(select 1 from jsonb_array_elements(before->'receivers') e where e->>'agent_id'<>p_agent::text);
  update crm_private.shuffle_settings s set
   receivers=(select coalesce(jsonb_agg(e order by n),'[]'::jsonb) from jsonb_array_elements(s.receivers) with ordinality x(e,n)
    where e->>'agent_id'<>p_agent::text),
   excluded_agents=(select coalesce(jsonb_agg(e order by n),'[]'::jsonb) from jsonb_array_elements(s.excluded_agents) with ordinality x(e,n)
    where e->>'agent_id'<>p_agent::text),
   mode=case when v_off then 'off' else s.mode end
  where s.id;
  insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
  values(null,'auto_shuffle.settings_saved','auto_shuffle','settings','update-114',
   jsonb_build_object('before',before,'after',
    (select to_jsonb(s)-'id'-'updated_at'-'updated_by' from crm_private.shuffle_settings s where s.id),
    'account',p_agent,
    'note',p_why||': the agent left the receiving and excluded agents'
     ||case when v_off then '; they were the last receiving agent, so Auto Shuffle was turned Off' else '' end||'.'));
 end if;

 -- Auto Assign (update 091): one row per agent, percentages adding up to 100.
 select percent into v_pct from crm_private.auto_assign_rules where agent_id=p_agent;
 if found then
  delete from crm_private.auto_assign_rules where agent_id=p_agent;
  select coalesce(sum(percent),0) into v_rest from crm_private.auto_assign_rules where agent_id is not null;
  if v_rest>0 then
   update crm_private.auto_assign_rules set percent=round(percent*100/v_rest,2) where agent_id is not null;
   select 100-sum(percent) into v_left from crm_private.auto_assign_rules where agent_id is not null;
   if v_left<>0 then
    update crm_private.auto_assign_rules set percent=percent+v_left
     where agent_id=(select agent_id from crm_private.auto_assign_rules order by percent desc,position limit 1);
   end if;
  end if;
  update crm_private.auto_assign_rules r set position=x.n
   from (select agent_id,row_number() over(order by position,agent_id) n from crm_private.auto_assign_rules) x
   where r.agent_id=x.agent_id and r.position<>x.n;
  -- An administrator's page opened before this must be reloaded to save.
  update crm_private.auto_assign_settings set version=version+1 where id;
  select coalesce(jsonb_agg(jsonb_build_object('agent_id',agent_id,'percent',percent) order by position),'[]'::jsonb)
   into v_rules from crm_private.auto_assign_rules where agent_id is not null;
  insert into public.audit_log(actor_id,action,entity,request_id,metadata)
  select null,'lead.auto_assign_settings','leads','update-114',
   jsonb_build_object('version',s.version,'state',s.state,'batch_size',s.batch_size,'scope',s.scope,'agents',v_rules,
    'account',p_agent,'removed_percent',v_pct,
    'note',p_why||': the agent left Auto Assign; their '||v_pct::text||'% was shared among the other agents in proportion'
     ||case when jsonb_array_length(v_rules)=0 then ' (no agent is left: choose agents to restart the batches)' else '' end||'.')
  from crm_private.auto_assign_settings s where s.id;
 end if;
end $$;
revoke all on function crm_private.leave_automation(uuid,text) from public,anon,authenticated;

create or replace function crm_private.agent_left_automation()
returns trigger language plpgsql security definer set search_path='' as $$
begin
 if old.role='agent' and coalesce(old.active,false) and old.deleted_at is null
  and (not coalesce(new.active,false) or new.role is distinct from 'agent' or new.deleted_at is not null) then
  perform crm_private.leave_automation(old.id,case
   when new.deleted_at is not null then 'Account deleted'
   when new.role is distinct from 'agent' then 'Role changed'
   else 'Account disabled' end);
 end if;
 return null;
end $$;
revoke all on function crm_private.agent_left_automation() from public,anon,authenticated;
drop trigger if exists agent_left_automation on public.profiles;
create trigger agent_left_automation after update of active,role,deleted_at on public.profiles
 for each row execute function crm_private.agent_left_automation();

-- Once: every agent already saved in these settings who is not an active
-- agent now (in production: two disabled receiving agents of Auto Shuffle).
do $$
declare a uuid;
begin
 for a in
  select distinct x.id from (
   select (e->>'agent_id')::uuid id from crm_private.shuffle_settings s cross join jsonb_array_elements(s.receivers) e where s.id
   union select (e->>'agent_id')::uuid from crm_private.shuffle_settings s cross join jsonb_array_elements(s.excluded_agents) e where s.id
   union select agent_id from crm_private.auto_assign_rules where agent_id is not null) x
  where not exists(select 1 from public.profiles p where p.id=x.id and p.role='agent' and p.active and p.deleted_at is null)
 loop
  perform crm_private.leave_automation(a,'Update 114: not an active agent');
 end loop;
end $$;

-- Attendance: Daily, Weekly and Monthly now ask for active accounts only
-- (the API), so the Daily summary, the Overview counts and the leave and
-- correction lists leave disabled accounts out too, as update 089 did for
-- deleted ones. As in updates 061 to 113: each text must appear exactly once,
-- or the update stops and changes nothing; on a rerun the edited text is
-- found and left alone.
do $patch$
declare item record;body text;n integer;
begin
 for item in select * from (values
  ('public.attendance_daily(uuid,date,text,text,text,text,text,integer,integer)',
   $t$   -- Update 089: never a deleted account.
   and p.deleted_at is null
$t$,
   $t$   -- Update 089: never a deleted account. Update 114: nor a disabled one.
   and p.deleted_at is null and p.active
$t$),
  ('public.attendance_overview(uuid)',
   $t$  where (a.eligible or a.record_id is not null) and p.deleted_at is null)$t$,
   $t$  where (a.eligible or a.record_id is not null) and p.deleted_at is null and p.active)$t$),
  ('public.attendance_overview(uuid)',
   $t$x.state in ('checked_in','incomplete') and p.deleted_at is null)$t$,
   $t$x.state in ('checked_in','incomplete') and p.deleted_at is null and p.active)$t$),
  ('public.attendance_overview(uuid)',
   $t$public.attendance_leave_requests x join public.profiles p on p.id=x.user_id
   where x.status='pending' and p.deleted_at is null)$t$,
   $t$public.attendance_leave_requests x join public.profiles p on p.id=x.user_id
   where x.status='pending' and p.deleted_at is null and p.active)$t$),
  ('public.attendance_overview(uuid)',
   $t$public.attendance_corrections x join public.profiles p on p.id=x.user_id
   where x.status='pending' and p.deleted_at is null)$t$,
   $t$public.attendance_corrections x join public.profiles p on p.id=x.user_id
   where x.status='pending' and p.deleted_at is null and p.active)$t$),
  ('public.attendance_leave_page(uuid,boolean,text,uuid,integer,integer,uuid)',
   $t$join public.profiles p on p.id=l.user_id and p.deleted_at is null$t$,
   $t$join public.profiles p on p.id=l.user_id and p.deleted_at is null and p.active$t$),
  ('public.attendance_correction_page(uuid,boolean,text,uuid,integer,integer)',
   $t$join public.profiles p on p.id=c.user_id and p.deleted_at is null$t$,
   $t$join public.profiles p on p.id=c.user_id and p.deleted_at is null and p.active$t$),
  -- The n8n attendance list (update 113), as the Attendance pages.
  ('public.n8n_records(uuid,jsonb)',
   $t$   where (d.eligible or d.record_id is not null) and (v_role is null or p.role=v_role)
$t$,
   $t$   where (d.eligible or d.record_id is not null) and (v_role is null or p.role=v_role)
    -- Update 114: active accounts only.
    and p.active and p.deleted_at is null
$t$)
 ) v(fn,old_text,new_text) loop
  body=pg_get_functiondef(item.fn::regprocedure);
  if position(item.new_text in body)>0 then continue;end if;
  n=(length(body)-length(replace(body,item.old_text,'')))/length(item.old_text);
  if n<>1 then
   raise exception 'Update 114 found an unexpected version of %: apply CRM updates up to 113 exactly. (%)',item.fn,left(item.old_text,60);
  end if;
  execute replace(body,item.old_text,item.new_text);
 end loop;
end $patch$;

notify pgrst,'reload schema';
commit;
