-- Update 108: lead date filters, and Auto Shuffle's "already worked" rule.
-- Apply after 107. Safe to rerun. Changes three functions; no row changes and
-- no lead moves.
--
-- Owner requests, 2026-12-19:
-- * All leads can show the leads of one day or of several days (Pakistan
--   days, from and to included). Administrators: the day the lead was added
--   to the CRM. Agents: the day the lead was assigned to them.
-- * Auto Shuffle never gives a lead to an agent who has already worked it 3
--   times. Only calls the customer answered count, whatever came of them
--   (Not interested, Interested, Follow-up required…). No answer, Busy,
--   Number off, Wrong number and calls without a saved outcome do not.
--   Counted over the lead's whole history and credited to whoever recorded
--   the call. It applies also when "Allow moving a lead back to an agent who
--   had it before" is on. When nobody else can take the lead it is listed for
--   administrators' review, with this reason.
begin;
set local lock_timeout='5s';
do $$ begin
 if to_regprocedure('public.admin_lead_list(uuid,jsonb)') is null
  or to_regprocedure('public.agent_lead_list(uuid,jsonb)') is null
  or coalesce(position('Update 103' in pg_get_functiondef(to_regprocedure('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)'))),0)=0 then
  raise exception 'Apply CRM updates up to 107 before update 108.';
 end if;
end $$;

-- As in updates 061 to 103: each text must appear exactly once, or the
-- update stops and changes nothing. On a rerun the edited text is found and
-- left alone.
do $patch$
declare item record;body text;n integer;
begin
 for item in select * from (values
  -- ------------------------------------------------ administrators' All leads
  ('public.admin_lead_list(uuid,jsonb)',
   $t$v_first integer;v_limit constant integer=20;$t$,
   $t$v_first integer;v_from timestamptz;v_to timestamptz;v_limit constant integer=20;$t$),
  ('public.admin_lead_list(uuid,jsonb)',
   $t$'never_assigned','reassignable','outcomes','team')$t$,
   $t$'never_assigned','reassignable','outcomes','team','from','to')$t$),
  ('public.admin_lead_list(uuid,jsonb)',
   $t$v_import=(q->>'import')::uuid;v_usage=(q->>'usage')::integer;
$t$,
   $t$v_import=(q->>'import')::uuid;v_usage=(q->>'usage')::integer;
  -- Update 108: Pakistan days, both included.
  v_from=(q->>'from')::date::timestamp at time zone 'Asia/Karachi';v_to=((q->>'to')::date+1)::timestamp at time zone 'Asia/Karachi';
$t$),
  ('public.admin_lead_list(uuid,jsonb)',
   $t$ if v_page not between 1 and 100000 or (v_usage is not null$t$,
   $t$ if coalesce(q->>'from','2000-01-01')!~'^\d{4}-\d{2}-\d{2}$' or coalesce(q->>'to','2000-01-01')!~'^\d{4}-\d{2}-\d{2}$' or v_from>=v_to then
  raise exception 'Choose valid lead filters' using errcode='22023';end if;
 if v_page not between 1 and 100000 or (v_usage is not null$t$),
  ('public.admin_lead_list(uuid,jsonb)',
   $t$   and (v_import is null or l.import_id=v_import)
$t$,
   $t$   and (v_import is null or l.import_id=v_import)
   -- Update 108: the day the lead was added to the CRM.
   and (v_from is null or l.created_at>=v_from) and (v_to is null or l.created_at<v_to)
$t$),
  -- ----------------------------------------------------- agents' All my leads
  ('public.agent_lead_list(uuid,jsonb)',
   $t$v_page integer;v_limit constant integer=20;$t$,
   $t$v_page integer;v_from timestamptz;v_to timestamptz;v_limit constant integer=20;$t$),
  ('public.agent_lead_list(uuid,jsonb)',
   $t$    'focus','category','protection')
$t$,
   $t$    'focus','category','protection','from','to')
$t$),
  ('public.agent_lead_list(uuid,jsonb)',
   $t$  v_page=coalesce((q->>'page')::integer,1);
$t$,
   $t$  v_page=coalesce((q->>'page')::integer,1);
  -- Update 108: Pakistan days, both included.
  v_from=(q->>'from')::date::timestamp at time zone 'Asia/Karachi';v_to=((q->>'to')::date+1)::timestamp at time zone 'Asia/Karachi';
$t$),
  ('public.agent_lead_list(uuid,jsonb)',
   $t$ -- Each view keeps to its own filters and sorts.
$t$,
   $t$ if coalesce(q->>'from','2000-01-01')!~'^\d{4}-\d{2}-\d{2}$' or coalesce(q->>'to','2000-01-01')!~'^\d{4}-\d{2}-\d{2}$' or v_from>=v_to
  or (v_view='pipeline' and (q ? 'from' or q ? 'to')) then
  raise exception 'Choose valid lead filters' using errcode='22023';end if;
 -- Each view keeps to its own filters and sorts.
$t$),
  ('public.agent_lead_list(uuid,jsonb)',
   $t$  where l.assigned_agent=p_actor and l.deleted_at is null and (v_import is null or l.import_id=v_import)
$t$,
   $t$  where l.assigned_agent=p_actor and l.deleted_at is null and (v_import is null or l.import_id=v_import)
   -- Update 108: the day the lead was assigned to this agent.
   and ((v_from is null and v_to is null) or (select (v_from is null or g.at>=v_from) and (v_to is null or g.at<v_to)
    from (select coalesce(l.assigned_at,(select max(a.created_at) from public.assignments a where a.lead_id=l.id and a.agent_id=p_actor),l.created_at) at) g))
$t$),
  -- ------------------------------------------------------------ Auto Shuffle
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$shuffled_total integer;b_prev boolean;$t$,
   $t$shuffled_total integer;b_worked boolean;b_prev boolean;$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$  -- The current agent's own calls in this assignment.
$t$,
   $t$  -- Update 108: who has spoken with the customer 3 times or more: calls the
  -- customer answered, with an outcome saved, over the lead's whole history.
  wk as (
   select x.lead_id,array_agg(x.who) worked from (select c.lead_id,c.who from cc c
     where c.status='completed' and c.outcome is not null and c.outcome not in ('No answer','Busy','Number off','Wrong number')
     group by c.lead_id,c.who having count(*)>=3) x group by x.lead_id),
  -- The current agent's own calls in this assignment.
$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$t.days,t.prev,t.callers,
$t$,
   $t$t.days,t.prev,wk.worked,t.callers,
$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$  from timed t order by t.since,t.lead_no$t$,
   $t$  from timed t left join wk on wk.lead_id=t.id order by t.since,t.lead_no$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$reason=v_pre;rkey=null;flags=null;b_prev=false;$t$,
   $t$reason=v_pre;rkey=null;flags=null;b_worked=false;b_prev=false;$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$    if not s.allow_previous_agents and r_ids[ix]=any(l.prev) then$t$,
   $t$    -- Update 108: never to an agent who already worked this lead 3 times.
    if r_ids[ix]=any(l.worked) then b_worked=true;continue;end if;
    if not s.allow_previous_agents and r_ids[ix]=any(l.prev) then$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$'team_only' end,case when b_prev then$t$,
   $t$'team_only' end,case when b_worked then 'worked_3_times' end,case when b_prev then$t$)
 ) v(fn,old_text,new_text) loop
  body=pg_get_functiondef(item.fn::regprocedure);
  if position(item.new_text in body)>0 then continue;end if;
  n=(length(body)-length(replace(body,item.old_text,'')))/length(item.old_text);
  if n<>1 then
   raise exception 'Update 108 found an unexpected version of %: apply CRM updates up to 107 exactly. (%)',item.fn,left(item.old_text,60);
  end if;
  execute replace(body,item.old_text,item.new_text);
 end loop;
end $patch$;

notify pgrst,'reload schema';
commit;
