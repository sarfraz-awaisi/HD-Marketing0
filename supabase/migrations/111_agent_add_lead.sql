-- Update 111: agents add leads themselves, from All my leads (+ Add lead).
-- Apply after 110. Safe to rerun. Adds one function; changes no row and no
-- existing function, so applying it moves or changes no lead.
--
-- Owner's request, 2026-12-23: an agent can add a lead like an
-- administrator does. The lead is the agent's own from the start:
-- * it is given to the agent who added it, with the same first-call deadline
--   and assignment history as a lead an administrator gives them;
-- * the agent gets no "New lead assigned" notification for it;
-- * receiving limits never refuse it (the agent brought the customer);
-- * a number already in the CRM is refused, without the customer's name:
--   "already your lead HD-…", or "already in the CRM as HD-…" for anyone
--   else's lead or a lead with no agent, or "in Deleted leads (HD-…)";
-- * sources: manual, WhatsApp or other (CSV and Meta stay for imports);
-- * Audit history records the agent as the one who created and assigned it.
-- Administrators' Add lead, imports, Auto Assign and Auto Shuffle are
-- unchanged: Auto Assign only gives out leads with no agent, and Auto Shuffle
-- treats these leads like any other lead of the agent.
begin;
set local lock_timeout='5s';
do $$ begin
 if to_regprocedure('public.create_lead(jsonb,text,uuid,text)') is null
  or to_regprocedure('public.first_call_due(timestamptz)') is null
  or to_regclass('crm_private.lead_phones') is null then
  raise exception 'Apply CRM updates up to 110 before update 111.';
 end if;
end $$;

create or replace function public.agent_create_lead(p_data jsonb,p_phone text,p_actor uuid,p_request text)
returns public.leads language plpgsql volatile security definer set search_path='' as $$
declare number text;existing public.leads;result public.leads;v_source text;
begin
 -- The same lock as every lead creation and assignment.
 perform pg_advisory_xact_lock(873420);
 perform id from public.profiles where id=p_actor and active and role='agent' for share;
 if not found then raise exception 'Agent access required' using errcode='42501';end if;
 if btrim(coalesce(p_data->>'name',''))='' then raise exception 'Choose a customer name' using errcode='22023';end if;
 v_source=coalesce(nullif(p_data->>'source',''),'manual');
 if v_source not in ('manual','WhatsApp','other') then
  raise exception 'Choose the source: manual, WhatsApp or other' using errcode='22023';end if;
 number=public.normalize_lead_phone(p_phone);
 select l.* into existing from public.leads l join crm_private.lead_phones p on p.lead_id=l.id where p.phone=number;
 if found then
  if existing.deleted_at is not null then
   raise exception 'This number is in Deleted leads (%). Ask an administrator to restore it.',
    public.format_lead_no(existing.lead_no) using errcode='23505';
  elsif existing.assigned_agent=p_actor then
   raise exception 'This number is already your lead %.',public.format_lead_no(existing.lead_no) using errcode='23505';
  else
   raise exception 'This number is already in the CRM as %. Ask an administrator.',
    public.format_lead_no(existing.lead_no) using errcode='23505';
  end if;
 end if;
 -- Given to the agent on insert: track_lead_owner sets assigned_at and the
 -- first-call deadline, as for any lead an agent receives.
 insert into public.leads(name,masked_phone,email,source,property_id,budget_min,budget_max,preferred_location,assigned_agent,last_activity_at)
 values(btrim(p_data->>'name'),left(number,3)||'******'||right(number,3),nullif(btrim(coalesce(p_data->>'email','')),''),v_source,
  nullif(p_data->>'property_id','')::uuid,coalesce((p_data->>'budget_min')::numeric,0),(p_data->>'budget_max')::numeric,
  nullif(btrim(coalesce(p_data->>'preferred_location','')),''),p_actor,now())
 returning * into result;
 insert into crm_private.lead_phones(lead_id,phone) values(result.id,number);
 insert into public.assignments(lead_id,agent_id,actor_id) values(result.id,p_actor,p_actor);
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata) values
  (p_actor,'create','leads',result.id::text,p_request,jsonb_build_object('added_by','agent')),
  (p_actor,'assign','leads',result.id::text,p_request,jsonb_build_object('agent_id',p_actor));
 -- The agent added the lead: no "New lead assigned" notification to them.
 delete from public.notifications n where n.user_id=p_actor and n.type='lead_assigned'
  and n.lead_id=result.id and n.group_key='tx:'||txid_current()::text;
 return result;
end $$;
revoke all on function public.agent_create_lead(jsonb,text,uuid,text) from public,anon,authenticated;
grant execute on function public.agent_create_lead(jsonb,text,uuid,text) to service_role;

notify pgrst,'reload schema';
commit;
