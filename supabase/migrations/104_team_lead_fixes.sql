-- Update 104: Team Lead fixes. Apply after 103. Safe to rerun.
-- Applying it moves no lead and changes no setting; it changes what four
-- existing actions do from now on.
--
-- Owner decisions, 2026-12-12:
-- * Disable access (offboarding) with "Share equally" or "Give all to one
--   agent": a lead in a team stays in its team. Share equally gives it to
--   the least busy other current member of that team who can receive; Give
--   all to one agent gives it to the chosen agent only if they are a current
--   member of its team. Otherwise the lead stays in the team with no agent
--   (its pending follow-ups, visits and reminders go to the administrator, as
--   with Keep with admin) for its Team Lead or an administrator to assign.
--   Until now one such lead stopped the whole offboarding. Leads in no team,
--   and Keep with admin, work as before.
-- * A Team Lead no longer moves a lead being worked on: one with a member
--   and a hot latest call (Interested, Follow-up required, Site visit
--   scheduled, Deal discussion, Closed lost), a pending follow-up, a
--   scheduled site visit or an open deal (the rule administrators already
--   meet when moving a member to another team), nor a lead with no agent
--   whose pending follow-up or scheduled visit the move would cancel. Such a
--   lead is listed as not changed: an administrator decides. Until now the
--   move went through and cancelled them without a word.
-- * A lead restored from Deleted leads whose team was deactivated in the
--   meantime comes back to the company pool, not into the inactive team
--   where no agent could be given it.
begin;
set local lock_timeout='5s';
do $$ begin
 if to_regprocedure('public.team_assign_leads(uuid,uuid[],uuid,text)') is null
  or to_regprocedure('public.team_lead_protection(uuid)') is null
  or to_regprocedure('public.receiver_room(uuid)') is null
  or not exists(select 1 from pg_attribute where attrelid=to_regclass('crm_private.shuffle_settings')
   and attname='run_days' and not attisdropped) then
  raise exception 'Apply CRM updates up to 103 before update 104.';
 end if;
end $$;

-- ------------------------------------------------------------ checked edits
-- As in updates 061 to 103: each text must appear exactly once, or the
-- update stops and changes nothing. On a rerun the edited text is found and
-- left alone.
do $patch$
declare item record;body text;n integer;
begin
 for item in select * from (values
  -- Offboarding: a count of the leads that stay in their team.
  ('public.offboard_agent(uuid,text,text,uuid,text,uuid,text,jsonb)',
   $t$  n integer=0; f integer=0; v integer=0; r integer=0;$t$,
   $t$  n integer=0; f integer=0; v integer=0; r integer=0;
  tp integer=0; -- Update 104: leads left in their team with no agent.$t$),
  -- Offboarding, Share equally: only leads in no team need another agent.
  ('public.offboard_agent(uuid,text,text,uuid,text,uuid,text,jsonb)',
   $t$    if loads='{}'::jsonb and exists(select 1 from public.active_leads where assigned_agent=p_agent) then$t$,
   $t$    -- Update 104: a team's lead without a member to take it stays in its team.
    if loads='{}'::jsonb and exists(select 1 from public.active_leads a join public.leads tl on tl.id=a.id
      where a.assigned_agent=p_agent and tl.team_id is null) then$t$),
  -- Offboarding: a team's lead goes to a member of its team, or stays in it.
  ('public.offboard_agent(uuid,text,text,uuid,text,uuid,text,jsonb)',
   $t$  for item in select id from public.active_leads where assigned_agent=p_agent order by id loop
    chosen=p_target;
    if p_mode='equal' then$t$,
   $t$  for item in select a.id,tl.team_id from public.active_leads a join public.leads tl on tl.id=a.id
    where a.assigned_agent=p_agent order by a.id loop
    chosen=p_target;
    -- Update 104 (owner, 2026-12-12): a lead in a team stays in its team.
    -- Share equally: the least busy other current member who can receive.
    -- One agent: that agent only if they are a current member of the team.
    -- Otherwise no agent: the lead waits in the team for its Team Lead or an
    -- administrator, its work with the administrator as in Keep with admin.
    if item.team_id is not null and p_mode<>'admin' then
      if p_mode='equal' then
        chosen=null;
        select j.key::uuid,j.value::bigint into chosen,workload from jsonb_each_text(loads) j
          join public.team_members tm on tm.agent_id=j.key::uuid and tm.team_id=item.team_id and tm.left_at is null
         where public.receiver_room(j.key::uuid) is distinct from 0 order by j.value::bigint,j.key limit 1;
        if chosen is not null then loads=jsonb_set(loads,array[chosen::text],to_jsonb(workload+1));end if;
      elsif not exists(select 1 from public.team_members tm where tm.team_id=item.team_id
        and tm.agent_id=p_target and tm.left_at is null) then
        chosen=null;
      end if;
      if chosen is null then
        transferred=public.handover_lead(item.id,p_actor,null,p_request);
        tp=tp+1;
      else
        select jsonb_build_object(
          'followups',(select count(*) from public.followups where lead_id=item.id and status='pending' and agent_id is distinct from chosen),
          'visits',(select count(*) from public.visits where lead_id=item.id and status='scheduled' and agent_id is distinct from chosen),
          'reminders',(select count(*) from public.reminders m join public.followups x on x.id=m.followup_id where x.lead_id=item.id and x.status='pending' and m.read_at is null and m.due_at>now() and m.agent_id is distinct from chosen)) into transferred;
        perform public.assign_lead(item.id,p_actor,chosen,p_request);
      end if;
      n=n+1; f=f+(transferred->>'followups')::integer; v=v+(transferred->>'visits')::integer; r=r+(transferred->>'reminders')::integer;
      continue;
    end if;
    if p_mode='equal' then$t$),
  ('public.offboard_agent(uuid,text,text,uuid,text,uuid,text,jsonb)',
   $t$  counts=jsonb_build_object('leads',n,'followups',f,'visits',v,'reminders',r,'mode',p_mode,'target',p_target);$t$,
   $t$  counts=jsonb_build_object('leads',n,'followups',f,'visits',v,'reminders',r,'mode',p_mode,'target',p_target,
    'team_pool',tp); -- Update 104$t$),
  -- Offboarding preview: how many of the agent's leads are in a team.
  ('public.offboard_preview(uuid,text,text,uuid)',
   $t$    'leads',(select count(*) from public.active_leads where assigned_agent=p_agent),$t$,
   $t$    'leads',(select count(*) from public.active_leads where assigned_agent=p_agent),
    -- Update 104: these stay in their team (see offboard_agent).
    'team_leads',(select count(*) from public.active_leads a join public.leads tl on tl.id=a.id
      where a.assigned_agent=p_agent and tl.team_id is not null),$t$),
  -- Team Lead Assign: never a lead being worked on, never cancelling work.
  ('public.team_assign_leads(uuid,uuid[],uuid,text)',
   $t$   when exists(select 1 from crm_private.lead_protections pt where pt.lead_id=r.id and pt.ended_at is null)
    then 'Protected: an administrator decides'
  end;$t$,
   $t$   when exists(select 1 from crm_private.lead_protections pt where pt.lead_id=r.id and pt.ended_at is null)
    then 'Protected: an administrator decides'
   -- Update 104 (owner, 2026-12-12): a member's lead being worked on stays
   -- with them (as when an administrator moves a member), and a move never
   -- cancels a pending follow-up or scheduled site visit.
   when r.assigned_agent is not null and public.team_lead_protection(r.id) is not null
    then 'Being worked on ('||public.team_lead_protection(r.id)||'): an administrator decides'
   when exists(select 1 from public.followups x where x.lead_id=r.id and x.status='pending')
    then 'Open follow-up: an administrator decides'
   when exists(select 1 from public.visits x where x.lead_id=r.id and x.status='scheduled')
    then 'Scheduled site visit: an administrator decides'
  end;$t$),
  -- Restore: out of a team that was deactivated meanwhile.
  ('public.restore_leads(uuid[],uuid,text)',
   $t$deleted_at=null,deleted_by=null,delete_reason=null,deleted_batch=null,assigned_agent=null where id=item$t$,
   $t$deleted_at=null,deleted_by=null,delete_reason=null,deleted_batch=null,assigned_agent=null,
   -- Update 104: to the company pool if its team was deactivated meanwhile.
   team_id=case when exists(select 1 from public.teams t where t.id=team_id and not t.active) then null else team_id end
   where id=item$t$)
 ) v(fn,old_text,new_text) loop
  body=pg_get_functiondef(item.fn::regprocedure);
  if position(item.new_text in body)>0 then continue;end if;
  n=(length(body)-length(replace(body,item.old_text,'')))/length(item.old_text);
  if n<>1 then
   raise exception 'Update 104 found an unexpected version of %: apply CRM updates up to 103 exactly.',item.fn;
  end if;
  execute replace(body,item.old_text,item.new_text);
 end loop;
end $patch$;

notify pgrst,'reload schema';
commit;
