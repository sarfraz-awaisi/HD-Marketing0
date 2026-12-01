-- Update 093: an agent's own Lead pipeline shows every lead they have called.
-- Apply after 092. Safe to rerun. No table, row or permission changes for
-- existing data: two functions are edited and one is added.
--
-- * agent_lead_list (the agent's Lead pipeline): a lead of the agent's is in
--   the pipeline once a call on it in its current assignment has an outcome
--   saved, any outcome (No answer, Busy, Wrong number and Number off too),
--   or was answered, as before. Latest call first. Assigned leads is
--   unchanged.
-- * agent_pipeline_attribution: My pipeline counts those leads, and
--   Personally called those with such a call the agent made themselves.
--   "Answered by" still names who logged the latest answered call.
-- * agent_moved_leads: the leads the agent called themselves (a call they
--   logged, with an outcome saved) that are no longer theirs: moved to
--   another agent or left with no agent. Read-only and only the agent's own
--   history: the lead's name and HD number, and the agent's own calls,
--   latest outcome, temperature and note. No phone number, and nothing of
--   whoever has the lead now (the fresh start of updates 061 and 067 stays).
--   Leads in Deleted leads never show.
-- Administrators' Agent pipeline, the agent list and the pipeline export
-- (agent_spoken_leads, updates 055 and 074) are unchanged.
begin;
set local lock_timeout='5s';
do $$ begin
 if to_regprocedure('public.agent_lead_list(uuid,jsonb)') is null
  or to_regprocedure('public.agent_pipeline_attribution(uuid,uuid[])') is null
  or to_regprocedure('public.auto_assign_save(uuid,integer,text,integer,text,jsonb,text)') is null
  or position('Update 092' in pg_get_functiondef('public.auto_assign_save(uuid,integer,text,integer,text,jsonb,text)'::regprocedure))=0 then
  raise exception 'Apply CRM updates up to 092 before update 093.';
 end if;
end $$;

-- Checked edits, as in updates 061 to 092: each text must appear exactly
-- once, or the update stops and changes nothing. On a rerun the edited text
-- is found and left alone.
do $patch$
declare item record;body text;n integer;
begin
 for item in select * from (values
  ('public.agent_lead_list(uuid,jsonb)',
   $t$   lc.started_at contact_at,lc.outcome contact_outcome,$t$,
   $t$   lc.started_at contact_at,lc.outcome contact_outcome,lo.started_at called_at,$t$),
  ('public.agent_lead_list(uuid,jsonb)',
   $t$  -- The latest temperature saved with a call, chosen as in update 050.$t$,
   $t$  -- Update 093: the latest call with an outcome saved, any outcome.
  left join lateral (select c.started_at from public.calls c where c.lead_id=l.id and c.outcome is not null
   and c.created_at>=coalesce((w.ws->>'since')::timestamptz,'-infinity')
   order by c.started_at desc,c.created_at desc,c.id desc limit 1) lo on true
  -- The latest temperature saved with a call, chosen as in update 050.$t$),
  ('public.agent_lead_list(uuid,jsonb)',
   $t$  where (v_view='assigned' or m.contact_at is not null)$t$,
   $t$  where (v_view='assigned' or m.contact_at is not null or m.called_at is not null)$t$),
  ('public.agent_lead_list(uuid,jsonb)',
   $t$    case when v_sort in ('contact','followup','temperature') then h.contact_at end desc nulls last,$t$,
   $t$    case when v_sort in ('contact','followup','temperature') then greatest(h.contact_at,h.called_at) end desc nulls last,$t$),
  ('public.agent_pipeline_attribution(uuid,uuid[])',
   $t$  select l.id,lc.id call_id,lc.recorder,$t$,
   $t$  select l.id,lc.id call_id,lc.recorder,
   -- Update 093: any call with an outcome saved, or answered, in this
   -- assignment puts the lead in the pipeline.
   exists(select 1 from public.calls c where c.lead_id=l.id and (c.status='completed' or c.outcome is not null)
    and c.created_at>=coalesce(w.since,'-infinity')) called,$t$),
  ('public.agent_pipeline_attribution(uuid,uuid[])',
   $t$c.status='completed' and c.agent_id=p_actor$t$,
   $t$(c.status='completed' or c.outcome is not null) and c.agent_id=p_actor$t$),
  ('public.agent_pipeline_attribution(uuid,uuid[])',
   $t$'pipeline',count(*) filter (where m.call_id is not null)$t$,
   $t$'pipeline',count(*) filter (where m.called)$t$)
 ) v(fn,old_text,new_text) loop
  body=pg_get_functiondef(item.fn::regprocedure);
  if position(item.new_text in body)>0 then continue;end if;
  n=(length(body)-length(replace(body,item.old_text,'')))/length(item.old_text);
  if n<>1 then
   raise exception 'Update 093 found an unexpected version of %: apply CRM updates up to 092 exactly.',item.fn;
  end if;
  execute replace(body,item.old_text,item.new_text);
 end loop;
end $patch$;

-- The leads an agent called that are no longer theirs, 20 to a page, latest
-- call first; search by name or HD number. Only calls the agent made and
-- logged themselves count, as in agent_spoken_leads (update 055).
create or replace function public.agent_moved_leads(p_actor uuid,p_query jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare q jsonb=coalesce(p_query,'{}'::jsonb);v_search text;v_page integer;v_limit constant integer=20;
 v_no bigint;v_like text;result jsonb;
begin
 perform 1 from public.profiles p where p.id=p_actor and p.active and p.role='agent' and p.deleted_at is null for share;
 if not found then raise exception 'Agent access required' using errcode='42501';end if;
 if jsonb_typeof(q)<>'object' or exists(select 1 from jsonb_each(q) e where e.key not in ('search','page')
   or jsonb_typeof(e.value) not in ('string','number')) then
  raise exception 'Choose valid filters' using errcode='22023';end if;
 begin
  v_page=coalesce((q->>'page')::integer,1);
 exception when others then raise exception 'Choose valid filters' using errcode='22023';
 end;
 v_search=nullif(btrim(coalesce(q->>'search','')),'');
 if v_page not between 1 and 100000 or length(coalesce(v_search,''))>100 then
  raise exception 'Choose valid filters' using errcode='22023';end if;
 if v_search ~* '^hd-?[0-9]{1,18}$' then v_no=regexp_replace(v_search,'[^0-9]','','g')::bigint;
 elsif v_search is not null then
  v_like='%'||replace(replace(replace(v_search,'\','\\'),'%','\%'),'_','\_')||'%';
 end if;
 with own as (
  select c.id,c.lead_id,c.started_at,c.created_at,c.outcome,c.status,c.notes,c.deal_tags
  from public.calls c join public.leads l on l.id=c.lead_id
  where c.agent_id=p_actor and c.outcome is not null and l.deleted_at is null
   and l.assigned_agent is distinct from p_actor
   and (select a.actor_id from public.audit_log a where a.entity='calls' and a.entity_id=c.id::text
    and a.action in ('create','call.manual_logged') order by a.id limit 1)=p_actor
 ), per as (
  select o.lead_id,count(*) calls,
   (array_agg(o.started_at order by o.started_at desc,o.created_at desc,o.id desc))[1] last_call_at,
   (array_agg(o.outcome order by o.started_at desc,o.created_at desc,o.id desc))[1] last_call_outcome,
   (array_agg(o.status='completed' order by o.started_at desc,o.created_at desc,o.id desc))[1] last_call_connected
  from own o group by o.lead_id
 ), hits as (
  select p.*,l.lead_no,l.name from per p join public.leads l on l.id=p.lead_id
  where (v_no is null and v_like is null) or (v_no is not null and l.lead_no=v_no) or (v_like is not null and l.name ilike v_like)
 ), ordered as (
  select h.*,row_number() over(order by h.last_call_at desc,h.lead_no desc) rn from hits h
 )
 select jsonb_build_object('page',v_page,'limit',v_limit,'count',(select count(*) from hits),'total',(select count(*) from per),
  'data',coalesce((select jsonb_agg(jsonb_build_object('id',o.lead_id,'lead_no',o.lead_no,'name',o.name,'calls',o.calls,
     'last_call_at',o.last_call_at,'last_call_outcome',o.last_call_outcome,'last_call_connected',o.last_call_connected,
     -- The latest temperature the agent saved with their own calls.
     'temperature',(select case t.tag when 'Hot lead' then 'hot' when 'Warm lead' then 'warm' when 'Cold lead' then 'cold' end
       from own x cross join lateral unnest(x.deal_tags) t(tag)
       where x.lead_id=o.lead_id and t.tag in ('Hot lead','Warm lead','Cold lead')
       order by x.started_at desc,x.created_at desc,x.id desc limit 1))
     -- The agent's own latest note: a call's notes or a lead note they wrote.
     ||coalesce((select jsonb_build_object('note',y.body,'note_at',y.at) from (
       select x.notes body,x.created_at at from own x where x.lead_id=o.lead_id and btrim(coalesce(x.notes,''))<>''
       union all
       select n.body,n.created_at from public.notes n where n.lead_id=o.lead_id and btrim(n.body)<>''
        and exists(select 1 from public.audit_log a where a.entity='notes' and a.entity_id=n.id::text
         and a.action='create' and a.actor_id=p_actor)) y order by y.at desc limit 1),
      jsonb_build_object('note',null,'note_at',null))
    order by o.rn) from ordered o where o.rn>(v_page-1)*v_limit and o.rn<=v_page*v_limit),'[]'::jsonb))
 into result;
 return result;
end $$;

-- Browsers reach none of this: the server's service role calls it for the
-- signed-in agent.
revoke all on function public.agent_moved_leads(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.agent_moved_leads(uuid,jsonb) to service_role;
notify pgrst,'reload schema';
commit;
