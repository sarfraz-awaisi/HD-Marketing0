-- Update 099: Auto Shuffle without percentages, and the protected pipeline's
-- 15 working days. Apply after 098. Safe to rerun. Still Shadow Mode only:
-- nothing here moves a lead, ends a protection or adds a live mode, job or
-- transfer function. Adds one setting, replaces shuffle_settings_save and
-- shuffle_preview, and drops the percentages saved with receiving agents
-- (an audit entry records it). No lead, call, follow-up, visit, deal,
-- protection, assignment or team is changed. Auto Assignment (091) and its
-- percentages are separate and unchanged.
--
-- * No percentages. Receiving agents are a list (empty: every active
--   agent). Saved percentages are dropped (audited); a percentage sent now
--   is refused with a clear message.
-- * Workload-aware choice, after every existing limit (leave, the team
--   boundary of 098, earlier agents, the open and uncalled caps, the daily
--   caps from all sources and the shuffle caps): the receiving agent with
--   the fewest leads not called yet, then the fewest received today (from
--   any source), then the fewest open leads, each counting the leads this
--   dry run already planned for them. A full tie goes to the agent first
--   in md5(lead id || agent id): fixed for a lead, so the run can be
--   checked again, but not the same agent every time. Each move shows the
--   receiving agent's numbers when chosen.
-- * Schedules: a receiving agent whose own work days (individual,
--   department or role shift, 048) leave out today (on a CRM work day) or
--   the next work day is skipped, as approved leave already was.
-- * Protected pipeline (095), counted in COMPLETED working days (the start
--   day and today do not count; the CRM's work days, less holidays and the
--   agent's approved leave) since the latest verified customer contact of
--   the assignment: an answered call recorded by the agent or an
--   administrator, or a visit the agent completed. Notes, unanswered calls
--   and protecting again never restart the clock. States:
--   - active: under the protected days less 3;
--   - approaching: in the last 3 working days of the protection;
--   - blocked: a customer commitment ahead (a booked site visit or a
--     follow-up the customer agreed to) or an open deal still in time;
--   - kept: an administrator kept or extended the protection (095 review)
--     and its next review date is ahead;
--   - review (administrators decide; never moved): an open deal with no
--     contact for the protected days, a latest answered outcome of Wrong
--     number, Not interested or Closed lost, a booked outcome without its
--     record, a follow-up ahead the customer did not agree to, high
--     contact exposure or no safe receiving agent;
--   - eligible: protected days reached with none of the above; planned like
--     any other lead ("Protected, no customer contact"), within every
--     limit. A live mode would first end the protection with its own audit
--     entry; there is none.
--   - waiting: eligible but left out for now (cooldown, rotation limit,
--     recent contact by anyone, the day's limits);
--   - excluded: the agent is no longer active (offboarding decides).
--   Do Not Contact still comes first.
-- * Commitments the CRM cannot back (every lead, protected or not): a
--   booked visit with no answered call of the assignment before it was
--   booked, a commitment moved 3 or more times (visit date changes and
--   customer-requested follow-up reschedules), or one more than 30 days
--   ahead no longer keeps a lead silently: it is listed for administrators'
--   review (never moved, nothing cancelled). For a protected lead this
--   applies once its protected days are reached. Within the protected days a lead is
--   still left out with the reason "protected", as before. The 095 page,
--   its 7 and 14 day signals and its reviews are unchanged.
begin;
set local lock_timeout='5s';
do $$ begin
 if to_regprocedure('public.shuffle_preview(uuid,integer,integer,integer,integer)') is null
  and to_regprocedure('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)') is null then
  raise exception 'Apply CRM updates up to 098 before update 099.';
 end if;
 if to_regprocedure('public.shuffle_preview(uuid,integer,integer,integer,integer)') is not null
  and position('Update 098' in pg_get_functiondef(to_regprocedure('public.shuffle_preview(uuid,integer,integer,integer,integer)')))=0 then
  raise exception 'Apply CRM updates up to 098 before update 099.';
 end if;
 if to_regclass('crm_private.lead_protections') is null or to_regclass('public.team_members') is null
  or to_regprocedure('public.employee_schedule_rule(uuid,date)') is null
  or to_regprocedure('public.lead_agent_uncalled(uuid)') is null then
  raise exception 'Apply CRM updates up to 098 before update 099.';
 end if;
end $$;

alter table crm_private.shuffle_settings
 add column if not exists protected_inactive_days smallint not null default 15
  check(protected_inactive_days between 15 and 60);

-- Drop the saved percentages, keeping the agents, with an audit entry.
do $$
declare before jsonb;
begin
 select to_jsonb(s)-'id'-'updated_at'-'updated_by' into before from crm_private.shuffle_settings s
  where s.id and exists(select 1 from jsonb_array_elements(s.receivers) e where e.value ? 'percent');
 if before is null then return;end if;
 update crm_private.shuffle_settings set receivers=(select coalesce(jsonb_agg(jsonb_build_object('agent_id',e.v->>'agent_id') order by e.n),'[]'::jsonb)
   from jsonb_array_elements(receivers) with ordinality e(v,n)),updated_at=now()
  where id;
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
  values(null,'auto_shuffle.settings_saved','auto_shuffle','settings','update-099',
   jsonb_build_object('before',before,'after',
    (select to_jsonb(s)-'id'-'updated_at'-'updated_by' from crm_private.shuffle_settings s where s.id),
    'note','Update 099: receiving percentages removed; the receiving agents are kept.'));
end $$;

create or replace function public.shuffle_settings_save(p_actor uuid,p_settings jsonb,p_request text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare r jsonb;seen uuid[]='{}';a uuid;before jsonb;
begin
 perform public.accounts_admin(p_actor);
 if jsonb_typeof(p_settings) is distinct from 'object' then
  raise exception 'Choose valid Auto Shuffle settings.' using errcode='22023';
 end if;
 if p_settings ? 'mode' and p_settings->>'mode' not in ('off','shadow') then
  raise exception 'Choose Off or Shadow. Live transfers are not available.' using errcode='22023';
 end if;
 if p_settings ? 'receivers' and jsonb_typeof(p_settings->'receivers') is distinct from 'array' then
  raise exception 'Choose valid receiving agents.' using errcode='22023';
 end if;
 -- Update 099: agents only; percentages are refused.
 for r in select * from jsonb_array_elements(coalesce(p_settings->'receivers','[]'::jsonb)) loop
  if jsonb_typeof(r)='object' and r ? 'percent' then
   raise exception 'Choose receiving agents only: Auto Shuffle no longer uses percentages (it follows each agent''s workload).' using errcode='22023';
  end if;
  a=case when jsonb_typeof(r)='object' then (r->>'agent_id')::uuid end;
  if a is null or a=any(seen)
   or not exists(select 1 from public.profiles p where p.id=a and p.role='agent' and p.active) then
   raise exception 'Choose active agents, each once.' using errcode='22023';
  end if;
  seen=seen||a;
 end loop;
 insert into crm_private.shuffle_settings(id) values(true) on conflict do nothing;
 select to_jsonb(s)-'id'-'updated_at'-'updated_by' into before from crm_private.shuffle_settings s where s.id;
 update crm_private.shuffle_settings set
  mode=coalesce(p_settings->>'mode',mode),
  never_worked_days=coalesce((p_settings->>'never_worked_days')::smallint,never_worked_days),
  interested_days=coalesce((p_settings->>'interested_days')::smallint,interested_days),
  missed_followup_days=coalesce((p_settings->>'missed_followup_days')::smallint,missed_followup_days),
  low_priority_days=coalesce((p_settings->>'low_priority_days')::smallint,low_priority_days),
  low_priority_outcomes=coalesce((select array_agg(x) from jsonb_array_elements_text(p_settings->'low_priority_outcomes') x),
   case when p_settings ? 'low_priority_outcomes' then '{}'::text[] end,low_priority_outcomes),
  max_rotations=coalesce((p_settings->>'max_rotations')::smallint,max_rotations),
  cooldown_hours=coalesce((p_settings->>'cooldown_hours')::smallint,cooldown_hours),
  allow_previous_agents=coalesce((p_settings->>'allow_previous_agents')::boolean,allow_previous_agents),
  daily_cap=coalesce((p_settings->>'daily_cap')::smallint,daily_cap),
  workload_cap=coalesce((p_settings->>'workload_cap')::integer,workload_cap),
  contact_gap_hours=coalesce((p_settings->>'contact_gap_hours')::smallint,contact_gap_hours),
  max_agents_contacted=coalesce((p_settings->>'max_agents_contacted')::smallint,max_agents_contacted),
  uncalled_cap=coalesce((p_settings->>'uncalled_cap')::integer,uncalled_cap),
  agent_daily_shuffle_cap=coalesce((p_settings->>'agent_daily_shuffle_cap')::smallint,agent_daily_shuffle_cap),
  total_daily_shuffle_cap=coalesce((p_settings->>'total_daily_shuffle_cap')::smallint,total_daily_shuffle_cap),
  protected_inactive_days=coalesce((p_settings->>'protected_inactive_days')::smallint,protected_inactive_days),
  receivers=case when p_settings ? 'receivers' then
   (select coalesce(jsonb_agg(jsonb_build_object('agent_id',x) order by n),'[]'::jsonb) from unnest(seen) with ordinality u(x,n))
   else receivers end,
  updated_by=p_actor,updated_at=now()
 where id;
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
  values(p_actor,'auto_shuffle.settings_saved','auto_shuffle','settings',p_request,
   jsonb_build_object('before',before,'after',
    (select to_jsonb(s)-'id'-'updated_at'-'updated_by' from crm_private.shuffle_settings s where s.id)));
 return public.shuffle_settings_get(p_actor);
end $$;

-- The dry run. Reads only; every lead keeps its agent and every protection
-- stays. The sixth argument (protected list page) has a default, so callers
-- of the 097 form keep working.
drop function if exists public.shuffle_preview(uuid,integer,integer,integer,integer);
create or replace function public.shuffle_preview(p_actor uuid,p_move_page integer default 1,
 p_excluded_page integer default 1,p_page_size integer default 50,p_review_page integer default 1,
 p_protected_page integer default 1) returns jsonb
language plpgsql security definer set search_path='' as $$
declare s crm_private.shuffle_settings;l record;ix integer;best integer;reason text;rkey text;
 r_ids uuid[];r_names text[];r_open integer[];r_today integer[];r_uncalled integer[];r_shuffled integer[];
 r_leave boolean[];r_off boolean[];r_alloc integer[];
 shuffled_total integer;b_prev boolean;b_leave boolean;b_off boolean;b_cap boolean;b_day boolean;flags jsonb;v_team uuid;v_members uuid[];
 v_rule text;v_days integer;v_pre text;pstate text;pdetail text;basis jsonb;d integer;
 page_size integer=least(greatest(coalesce(p_page_size,50),1),200);
 move_page integer=least(greatest(coalesce(p_move_page,1),1),100000);
 excluded_page integer=least(greatest(coalesce(p_excluded_page,1),1),100000);
 review_page integer=least(greatest(coalesce(p_review_page,1),1),100000);
 protected_page integer=least(greatest(coalesce(p_protected_page,1),1),100000);
 moves jsonb='[]';excluded jsonb='[]';reviews jsonb='[]';prows jsonb='[]';rule_counts jsonb='{}';reason_counts jsonb='{}';review jsonb='{}';
 prot jsonb='{"active":0,"approaching":0,"blocked":0,"kept":0,"review":0,"eligible":0,"waiting":0,"excluded":0}';
 scanned integer=0;commitments integer=0;deals integer=0;n_moves integer=0;n_excluded integer=0;n_review integer=0;
 n_prot integer=0;n_plist integer=0;
 day_start timestamptz=date_trunc('day',now() at time zone 'Asia/Karachi') at time zone 'Asia/Karachi';
 today date=(now() at time zone 'Asia/Karachi')::date;next_day date;today_work boolean;
begin
 perform public.accounts_admin(p_actor);
 insert into crm_private.shuffle_settings(id) values(true) on conflict do nothing;
 select * into s from crm_private.shuffle_settings where id;
 -- The next work day: a receiver on leave or off then would miss the first call.
 select min(g.d)::date into next_day from public.crm_settings st
  cross join generate_series(today+1,today+31,interval '1 day') g(d)
  where st.id and extract(isodow from g.d)::smallint=any(st.work_days)
   and not exists(select 1 from public.attendance_holidays h where h.holiday_date=g.d::date);
 select coalesce(bool_or(extract(isodow from today)::smallint=any(st.work_days)),false)
   and not exists(select 1 from public.attendance_holidays h where h.holiday_date=today)
  into today_work from public.crm_settings st where st.id;
 select array_agg(x.id order by x.name,x.id),array_agg(x.name order by x.name,x.id),
  array_agg(x.open_leads order by x.name,x.id),array_agg(x.today_received order by x.name,x.id),
  array_agg(x.uncalled order by x.name,x.id),array_agg(x.shuffled order by x.name,x.id),array_agg(x.on_leave order by x.name,x.id),
  array_agg(x.day_off order by x.name,x.id)
 into r_ids,r_names,r_open,r_today,r_uncalled,r_shuffled,r_leave,r_off
 from (select p.id,p.name,coalesce(o.n,0)::integer open_leads,
   coalesce(o.uncalled,0)::integer uncalled,coalesce(t.n,0)::integer today_received,coalesce(t.shuffled,0)::integer shuffled,
   exists(select 1 from public.attendance_leave_requests q where q.user_id=p.id and q.status='approved'
    and (today between q.start_date and q.end_date or next_day between q.start_date and q.end_date)) on_leave,
   -- Update 099: the agent's own work days (048), today on a CRM work day and the next work day.
   (today_work and not coalesce(extract(isodow from today)::smallint=any((select r.work_days from public.employee_schedule_rule(p.id,today) r)::smallint[]),true))
    or (next_day is not null and not coalesce(extract(isodow from next_day)::smallint=any((select r.work_days from public.employee_schedule_rule(p.id,next_day) r)::smallint[]),true)) day_off
  from public.profiles p
  left join (select le.assigned_agent a,count(*) n,count(*) filter (where public.lead_agent_uncalled(le.id)) uncalled
   from public.leads le where le.assigned_agent is not null and le.deleted_at is null and le.status not in ('won','lost')
    and not public.lead_contact_blocked(le.id) group by 1) o on o.a=p.id
  left join (select a.agent_id a,count(distinct a.lead_id) n,count(distinct a.lead_id) filter (where a.reason='auto_shuffle') shuffled
   from public.assignments a
   where a.created_at>=day_start and a.reason is distinct from 'dnc_custody' group by 1) t on t.a=p.id
  where p.role='agent' and p.active
   and (jsonb_array_length(s.receivers)=0 or exists(select 1 from jsonb_array_elements(s.receivers) e where e->>'agent_id'=p.id::text))) x;
 r_alloc=array_fill(0,array[coalesce(cardinality(r_ids),0)]);
 select count(*) into shuffled_total from public.assignments a where a.created_at>=day_start and a.reason='auto_shuffle';
 for l in
  with base as materialized (
   select le.id,le.lead_no,le.name,le.assigned_agent agent,p.name agent_name,p.active agent_active,
    coalesce(le.assigned_at,(select max(a.created_at) from public.assignments a
     where a.lead_id=le.id and a.agent_id=le.assigned_agent),le.created_at) since
   from public.leads le join public.profiles p on p.id=le.assigned_agent
   where le.assigned_agent is not null and le.deleted_at is null and le.status not in ('won','lost')),
  asg as (
   select a.lead_id,max(a.created_at) last_assigned,count(*) filter (where a.reason='auto_shuffle') rotations,
    array_agg(distinct a.agent_id) filter (where a.agent_id is not null) prev
   from public.assignments a where a.lead_id in (select id from base) group by a.lead_id),
  -- Every call on these leads, credited to whoever recorded it (063).
  cc as materialized (
   select c.id,c.lead_id,c.status,c.outcome,c.started_at,c.created_at,
    coalesce((select a.actor_id from public.audit_log a where a.entity='calls' and a.entity_id=c.id::text
      and a.action in ('create','call.manual_logged') order by a.id limit 1),c.agent_id) who
   from public.calls c where c.lead_id in (select id from base)),
  -- The current agent's own calls in this assignment.
  mine as materialized (
   select c.* from cc c join base b on b.id=c.lead_id and c.who=b.agent and c.created_at>=b.since),
  cl as (
   select distinct on (m.lead_id) m.lead_id,m.outcome,m.started_at
   from mine m where m.outcome is not null order by m.lead_id,m.started_at desc,m.created_at desc,m.id desc),
  cs as (
   select distinct on (m.lead_id) m.lead_id,m.outcome,m.started_at
   from mine m where m.outcome is not null and m.outcome not in ('No answer','Busy','Number off')
   order by m.lead_id,m.started_at desc,m.created_at desc,m.id desc),
  ca as (
   select m.lead_id,max(m.started_at) filter (where m.status='completed') last_answered from mine m group by m.lead_id),
  -- Anyone's answered calls (contact gap) and how many agents called the customer.
  ox as (
   select c.lead_id,max(c.started_at) filter (where c.status='completed') last_answered_any,count(distinct p.id) callers
   from cc c left join public.profiles p on p.id=c.who and p.role='agent' group by c.lead_id),
  vs as (
   select v.lead_id,max(v.updated_at) filter (where v.status='completed' and v.agent_id=b.agent and v.updated_at>=b.since) last_visit,
    bool_or(v.status='scheduled' and v.scheduled_at>=now()) visit_ahead,
    -- Update 099: how far ahead, booked without an answered call of this
    -- assignment, and how often its date was changed (crm_mutate's audit).
    max(v.scheduled_at) filter (where v.status='scheduled' and v.scheduled_at>=now()) visit_until,
    bool_or(v.status='scheduled' and v.scheduled_at>=now() and not exists(select 1 from cc c where c.lead_id=v.lead_id
     and c.status='completed' and c.created_at>=b.since and c.created_at<=v.created_at+interval '5 minutes')) visit_unsupported,
    coalesce(sum((select count(*) from public.audit_log a where a.entity='visits' and a.entity_id=v.id::text and a.action='update'
     and a.metadata->'fields' ? 'scheduled_at')) filter (where v.status='scheduled' and v.scheduled_at>=now()),0) visit_moves
   from public.visits v join base b on b.id=v.lead_id group by v.lead_id),
  dl as (
   select d.lead_id from public.deals d where d.stage in ('discussion','negotiation') and d.lead_id in (select id from base)),
  fu as (
   select f.id,f.lead_id,f.due_at,f.created_at
   from public.followups f join base b on b.id=f.lead_id and f.agent_id=b.agent where f.status='pending'),
  -- The effective due date of followup_effective_due (095), for all at once.
  ev as (
   select x.followup_id,x.id,
    case when x.event='created' then x.new_due_at else coalesce(x.old_due_at,x.new_due_at) end first_due,
    case when x.event in ('rescheduled','reopened') then x.new_due_at end moved_to,
    x.event in ('rescheduled','reopened') and x.new_due_at is not null
     and x.reason='customer_requested' and x.customer_contact_at is not null verified
   from crm_private.followup_changes x where x.followup_id in (select id from fu)),
  ek as (select e.followup_id,max(e.id) filter (where e.verified) k from ev e group by e.followup_id),
  ed as (
   select e.followup_id,k.k is not null verified,
    case when k.k is not null then least(min(e.moved_to) filter (where e.id=k.k),min(e.moved_to) filter (where e.id>k.k))
     else least((array_agg(e.first_due order by e.id))[1],min(e.moved_to)) end due
   from ev e join ek k on k.followup_id=e.followup_id group by e.followup_id,k.k),
  -- A customer commitment needs an answered call of THIS assignment.
  eff as (
   select fu.lead_id,coalesce(ed.due,fu.due_at) due,
    coalesce(ed.verified,false) or exists(select 1 from cc c join base b on b.id=c.lead_id
     where c.lead_id=fu.lead_id and c.status='completed' and c.created_at>=b.since
      and c.started_at between fu.created_at-interval '24 hours' and fu.created_at+interval '5 minutes') customer
   from fu left join ed on ed.followup_id=fu.id),
  fl as (
   select e.lead_id,min(e.due) filter (where e.due<now()) overdue_due,bool_or(e.due>=now()) followup_ahead,
    coalesce(bool_or(e.due>=now() and e.customer),false) commitment,
    max(e.due) filter (where e.due>=now() and e.customer) commit_until
   from eff e group by e.lead_id),
  -- Update 099: customer-requested reschedules of the agent's pending follow-ups.
  vr as (select f.lead_id,count(*) filter (where e.verified) n from fu f join ev e on e.followup_id=f.id group by f.lead_id),
  dn as (
   select b.id from base b
   where exists(select 1 from crm_private.contact_blocks k where k.cleared_at is null and k.lead_id=b.id)
    or exists(select 1 from crm_private.lead_phones ph join crm_private.contact_blocks k
     on k.cleared_at is null and k.phone=ph.phone where ph.lead_id=b.id)),
  pr as (
   select pt.lead_id,max(pt.review_after) review_after from crm_private.lead_protections pt
   where pt.ended_at is null and pt.lead_id in (select id from base) group by pt.lead_id),
  -- Update 099: verified customer contact of a protected lead's assignment:
  -- an answered call recorded by its agent or an administrator (as 095
  -- accepts for protecting it).
  pc as (
   select c.lead_id,max(c.started_at) last_answered
   from cc c join base b on b.id=c.lead_id and c.created_at>=b.since
   where c.status='completed' and c.lead_id in (select lead_id from pr)
    and (c.who=b.agent or exists(select 1 from public.profiles ad where ad.id=c.who and ad.role='admin'))
   group by c.lead_id),
  facts as (
   select b.*,cl.outcome last_outcome,cl.started_at last_outcome_at,cs.outcome standing,cs.started_at standing_at,
    greatest(ca.last_answered,vs.last_visit) last_contact,
    vs.last_visit,coalesce(vs.visit_ahead,false) or coalesce(fl.commitment,false) commitment,
    case when coalesce(vs.visit_ahead,false) or coalesce(fl.commitment,false) then
     case when coalesce(vs.visit_unsupported,false) then 'commitment_unsupported'
      when coalesce(vs.visit_moves,0)+coalesce(vr.n,0)>=3 then 'commitment_postponed'
      when greatest(vs.visit_until,fl.commit_until)>now()+interval '30 days' then 'commitment_distant' end end commit_flag,
    coalesce(fl.followup_ahead,false) followup_ahead,fl.overdue_due,dl.lead_id is not null open_deal,
    ox.last_answered_any,coalesce(ox.callers,0) callers,
    dn.id is not null dnc,pr.lead_id is not null protected,pr.review_after,
    greatest(pc.last_answered,vs.last_visit) p_contact,asg.last_assigned,coalesce(asg.rotations,0) rotations,
    coalesce(asg.prev,'{}') prev
   from base b left join cl on cl.lead_id=b.id left join cs on cs.lead_id=b.id left join ca on ca.lead_id=b.id
    left join ox on ox.lead_id=b.id left join vs on vs.lead_id=b.id
    left join dl on dl.lead_id=b.id left join fl on fl.lead_id=b.id left join dn on dn.id=b.id
    left join pr on pr.lead_id=b.id left join pc on pc.lead_id=b.id left join asg on asg.lead_id=b.id
    left join vr on vr.lead_id=b.id),
  kinds as (
   select f.*,kd.kind,kd.review_key,kd.detail,
    case kd.kind when 'missed_followup' then f.overdue_due
     when 'interested' then coalesce(f.last_contact,f.standing_at,f.since)
     when 'deal' then coalesce(f.last_contact,f.standing_at,f.since)
     when 'never_worked' then f.since
     when 'low_priority' then coalesce(greatest(f.last_contact,f.last_outcome_at),f.since)
     when 'review' then coalesce(greatest(f.last_contact,f.last_outcome_at),f.since) end from_at,
    case when f.protected then coalesce(f.p_contact,f.since) end p_from
   from facts f cross join lateral (select case
     when f.standing in ('Wrong number','Not interested','Closed lost') then 'review'
     when f.commitment and f.commit_flag is not null then 'review'
     when f.commitment then 'commitment'
     when f.open_deal then 'deal'
     when f.overdue_due is not null and (f.last_contact is null or f.last_contact<f.overdue_due) then 'missed_followup'
     when f.standing='Interested' then 'interested'
     when f.standing='Site visit scheduled' and f.last_visit>=f.standing_at then 'interested'
     when f.standing='Follow-up required' and f.followup_ahead then null
     when f.standing in ('Follow-up required','Site visit scheduled','Deal discussion') then 'review'
     when f.last_outcome is null then 'never_worked'
     when f.last_outcome=any(s.low_priority_outcomes) then 'low_priority' end kind,
    case when coalesce(f.standing,'') not in ('Wrong number','Not interested','Closed lost') and f.commitment
      and f.commit_flag is not null then f.commit_flag
     else case f.standing when 'Follow-up required' then 'followup_missing' when 'Site visit scheduled' then 'visit_missing'
     when 'Deal discussion' then 'deal_missing' else f.standing end end review_key,
    case when f.overdue_due is not null and f.last_outcome_at>f.overdue_due then 'attempted' end detail) kd),
  -- Completed working days as working_days_between (095): the start day and
  -- today do not count. One calendar per agent.
  bounds as (
   select greatest(least(coalesce(least(min((k.from_at at time zone 'Asia/Karachi')::date),
     min((k.p_from at time zone 'Asia/Karachi')::date)),today),today),today-1460) lo
   from kinds k where k.from_at is not null or k.p_from is not null),
  cal as (
   select g.d::date d,extract(isodow from g.d)::smallint=any(st.work_days)
     and not exists(select 1 from public.attendance_holidays h where h.holiday_date=g.d::date) wd
   from bounds bd cross join public.crm_settings st cross join generate_series(bd.lo,today,interval '1 day') g(d)
   where st.id),
  acal as (
   select ag.agent,c.d,(sum(case when c.wd and not exists(select 1 from public.attendance_leave_requests q
      where q.user_id=ag.agent and q.status='approved' and c.d between q.start_date and q.end_date) then 1 else 0 end)
     over (partition by ag.agent order by c.d))::integer cum
   from (select distinct k.agent from kinds k where k.from_at is not null or k.p_from is not null) ag cross join cal c),
  timed as (
   select k.*,case when k.from_at is null or (k.from_at at time zone 'Asia/Karachi')::date>=today then 0
     else greatest(coalesce(c2.cum,0)-coalesce(c1.cum,0),0) end days,
    case when k.p_from is null or (k.p_from at time zone 'Asia/Karachi')::date>=today then 0
     else greatest(coalesce(c4.cum,0)-coalesce(c3.cum,0),0) end p_days
   from kinds k cross join bounds bd
   left join acal c1 on c1.agent=k.agent and c1.d=greatest((k.from_at at time zone 'Asia/Karachi')::date,bd.lo)
   left join acal c2 on c2.agent=k.agent
    and c2.d=least(today-1,greatest((k.from_at at time zone 'Asia/Karachi')::date,bd.lo)+730)
   left join acal c3 on c3.agent=k.agent and c3.d=greatest((k.p_from at time zone 'Asia/Karachi')::date,bd.lo)
   left join acal c4 on c4.agent=k.agent
    and c4.d=least(today-1,greatest((k.p_from at time zone 'Asia/Karachi')::date,bd.lo)+730))
  select t.id,t.lead_no,t.name,t.agent,t.agent_name,t.agent_active,t.kind,t.review_key,t.detail,t.days,t.prev,t.callers,
   t.commitment,t.commit_flag,t.open_deal,t.followup_ahead,t.review_after,t.p_days,
   t.callers>=s.max_agents_contacted high_exposure,
   case when t.kind in ('missed_followup','interested','never_worked','low_priority')
    and t.days>=case t.kind when 'missed_followup' then s.missed_followup_days when 'interested' then s.interested_days
     when 'never_worked' then s.never_worked_days else s.low_priority_days end then t.kind end rule,
   case when t.dnc then 'do_not_contact' when t.protected then 'protected'
    when not t.agent_active then 'agent_inactive'
    when t.last_assigned>now()-make_interval(hours=>s.cooldown_hours) then 'cooldown'
    when t.rotations>=s.max_rotations then 'max_rotations'
    when t.last_answered_any>now()-make_interval(hours=>s.contact_gap_hours) then 'recent_contact' end pre_reason,
   -- For a protected lead past its protected days: the same limits, protection aside.
   case when t.last_assigned>now()-make_interval(hours=>s.cooldown_hours) then 'cooldown'
    when t.rotations>=s.max_rotations then 'max_rotations'
    when t.last_answered_any>now()-make_interval(hours=>s.contact_gap_hours) then 'recent_contact' end later_reason
  from timed t order by t.since,t.lead_no
 loop
  scanned=scanned+1;
  v_rule=l.rule;v_days=l.days;v_pre=l.pre_reason;pstate=null;pdetail=null;best=null;basis=null;
  -- Update 099: a protected lead (Do Not Contact comes first).
  if v_pre='protected' then
   pstate=case
    when not l.agent_active then 'excluded'
    when l.commitment and l.commit_flag is null then 'blocked'
    when l.open_deal and l.p_days<s.protected_inactive_days then 'blocked'
    when l.review_after>now() then 'kept'
    when l.open_deal then 'review'
    when l.p_days<s.protected_inactive_days-3 then 'active'
    when l.p_days<s.protected_inactive_days then 'approaching'
    when l.kind='review' then 'review'
    when l.followup_ahead then 'review'
    else 'candidate' end;
   pdetail=case pstate when 'excluded' then 'agent_inactive'
    when 'blocked' then case when l.commitment and l.commit_flag is null then 'commitment' else 'deal' end
    when 'kept' then to_char(l.review_after at time zone 'Asia/Karachi','YYYY-MM-DD')
    when 'review' then case when l.open_deal then 'deal_stale' when l.kind='review' then l.review_key else 'followup_unverified' end end;
   if pstate='candidate' then
    v_rule='protected_inactive';v_days=l.p_days;v_pre=l.later_reason;
   else
    n_prot=n_prot+1;prot=jsonb_set(prot,array[pstate],to_jsonb((prot->>pstate)::integer+1));
    if pstate<>'active' then
     n_plist=n_plist+1;
     if n_plist>(protected_page-1)*page_size and n_plist<=protected_page*page_size then
      prows=prows||jsonb_build_object('lead_id',l.id,'lead_no',l.lead_no,'name',l.name,'state',pstate,'detail',pdetail,
       'working_days',l.p_days,'from',jsonb_build_object('id',l.agent,'name',l.agent_name));
     end if;
    end if;
    if pstate='review' then
     n_review=n_review+1;
     review=jsonb_set(review,array[pdetail],to_jsonb(coalesce((review->>pdetail)::integer,0)+1));
     if n_review>(review_page-1)*page_size and n_review<=review_page*page_size then
      reviews=reviews||jsonb_build_object('lead_id',l.id,'lead_no',l.lead_no,'name',l.name,'reason',pdetail,
       'rule','protected_inactive','protected',true,'working_days',l.p_days,'from',jsonb_build_object('id',l.agent,'name',l.agent_name));
     end if;
     continue;
    end if;
    -- Within its protected days: left out as before (097).
    continue when l.kind in ('review','deal');
    if l.kind='commitment' then commitments=commitments+1;continue;end if;
    continue when l.rule is null;
   end if;
  end if;
  if pstate is null then
   if l.kind in ('review','deal') then
    continue when v_pre='do_not_contact';
    if l.kind='deal' and l.days<s.interested_days then deals=deals+1;continue;end if;
    rkey=case when l.kind='deal' then 'deal_stale' else l.review_key end;
    n_review=n_review+1;
    review=jsonb_set(review,array[rkey],to_jsonb(coalesce((review->>rkey)::integer,0)+1));
    if n_review>(review_page-1)*page_size and n_review<=review_page*page_size then
     reviews=reviews||jsonb_build_object('lead_id',l.id,'lead_no',l.lead_no,'name',l.name,'reason',rkey,
      'working_days',l.days,'from',jsonb_build_object('id',l.agent,'name',l.agent_name));
    end if;
    continue;
   end if;
   if l.kind='commitment' then commitments=commitments+1;continue;end if;
   if v_rule is null then continue;end if;
  end if;
  reason=v_pre;rkey=null;flags=null;b_prev=false;b_leave=false;b_off=false;b_cap=false;b_day=false;
  if reason is null and l.high_exposure then rkey='high_exposure';flags=to_jsonb(l.callers);end if;
  if reason is null and rkey is null and shuffled_total+n_moves>=s.total_daily_shuffle_cap then reason='daily_limit';end if;
  if reason is null and rkey is null then
   -- Update 098: a team's lead only to a current member of the same team;
   -- with none, it is for review (no safe receiver).
   select tl.team_id,(select array_agg(m.agent_id) from public.team_members m where m.team_id=tl.team_id and m.left_at is null)
    into v_team,v_members from public.leads tl where tl.id=l.id;
   for ix in 1..coalesce(cardinality(r_ids),0) loop
    continue when r_ids[ix]=l.agent;
    continue when v_team is not null and not (r_ids[ix]=any(coalesce(v_members,'{}')));
    if not s.allow_previous_agents and r_ids[ix]=any(l.prev) then b_prev=true;continue;end if;
    if r_leave[ix] then b_leave=true;continue;end if;
    if r_off[ix] then b_off=true;continue;end if;
    if r_open[ix]+r_alloc[ix]>=s.workload_cap or r_uncalled[ix]+r_alloc[ix]>=s.uncalled_cap then b_cap=true;continue;end if;
    if r_today[ix]+r_alloc[ix]>=s.daily_cap or r_shuffled[ix]+r_alloc[ix]>=s.agent_daily_shuffle_cap then b_day=true;continue;end if;
    -- Update 099: no percentages. Fewest not called yet, then fewest
    -- received today, then fewest open, counting this run's plan; then a
    -- fixed per-lead order.
    if best is null then best=ix;continue;end if;
    d=(r_uncalled[ix]+r_alloc[ix])-(r_uncalled[best]+r_alloc[best]);
    if d=0 then d=(r_today[ix]+r_alloc[ix])-(r_today[best]+r_alloc[best]);end if;
    if d=0 then d=(r_open[ix]+r_alloc[ix])-(r_open[best]+r_alloc[best]);end if;
    if d<0 or (d=0 and md5(l.id::text||r_ids[ix]::text) collate "C"<md5(l.id::text||r_ids[best]::text) collate "C") then best=ix;end if;
   end loop;
   -- Full for today: the lead waits. Otherwise no safe receiver: review.
   if best is null and b_day then reason='daily_limit';
   elsif best is null then rkey='no_safe_receiver';
    flags=(select coalesce(jsonb_agg(x),'[]') from unnest(array[case when v_team is not null then 'team_only' end,case when b_prev then 'earlier_agents' end,
     case when b_leave then 'leave' end,case when b_off then 'day_off' end,case when b_cap then 'capacity' end]) x where x is not null);
   end if;
  end if;
  if rkey is not null then
   n_review=n_review+1;
   review=jsonb_set(review,array[rkey],to_jsonb(coalesce((review->>rkey)::integer,0)+1));
   if n_review>(review_page-1)*page_size and n_review<=review_page*page_size then
    reviews=reviews||(jsonb_build_object('lead_id',l.id,'lead_no',l.lead_no,'name',l.name,'reason',rkey,'rule',v_rule,
     'working_days',v_days,'detail',flags,'from',jsonb_build_object('id',l.agent,'name',l.agent_name))
     ||case when pstate='candidate' then '{"protected":true}'::jsonb else '{}'::jsonb end);
   end if;
   if pstate='candidate' then pstate='review';pdetail=rkey;end if;
  elsif reason is null then
   basis=jsonb_build_object('uncalled',r_uncalled[best]+r_alloc[best],'received_today',r_today[best]+r_alloc[best],
    'open_leads',r_open[best]+r_alloc[best]);
   r_alloc[best]=r_alloc[best]+1;n_moves=n_moves+1;
   rule_counts=jsonb_set(rule_counts,array[v_rule],to_jsonb(coalesce((rule_counts->>v_rule)::integer,0)+1));
   if n_moves>(move_page-1)*page_size and n_moves<=move_page*page_size then
    moves=moves||jsonb_build_object('lead_id',l.id,'lead_no',l.lead_no,'name',l.name,'rule',v_rule,'working_days',v_days,
     'detail',l.detail,'from',jsonb_build_object('id',l.agent,'name',l.agent_name),
     'to',jsonb_build_object('id',r_ids[best],'name',r_names[best]),'basis',basis);
   end if;
   if pstate='candidate' then pstate='eligible';end if;
  else
   n_excluded=n_excluded+1;
   reason_counts=jsonb_set(reason_counts,array[reason],to_jsonb(coalesce((reason_counts->>reason)::integer,0)+1));
   if n_excluded>(excluded_page-1)*page_size and n_excluded<=excluded_page*page_size then
    excluded=excluded||jsonb_build_object('lead_id',l.id,'lead_no',l.lead_no,'name',l.name,'rule',v_rule,
     'reason',reason,'working_days',v_days,'detail',l.detail,'from',jsonb_build_object('id',l.agent,'name',l.agent_name));
   end if;
   if pstate='candidate' then pstate='waiting';pdetail=reason;end if;
  end if;
  -- A protected lead past its protected days, as it ended up.
  if pstate in ('review','eligible','waiting') then
   n_prot=n_prot+1;prot=jsonb_set(prot,array[pstate],to_jsonb((prot->>pstate)::integer+1));
   n_plist=n_plist+1;
   if n_plist>(protected_page-1)*page_size and n_plist<=protected_page*page_size then
    prows=prows||jsonb_build_object('lead_id',l.id,'lead_no',l.lead_no,'name',l.name,'state',pstate,'detail',pdetail,
     'working_days',l.p_days,'from',jsonb_build_object('id',l.agent,'name',l.agent_name),
     'to',case when pstate='eligible' then jsonb_build_object('id',r_ids[best],'name',r_names[best]) end);
   end if;
  end if;
 end loop;
 return jsonb_build_object('mode',s.mode,'generated_at',now(),'changes_made',false,
  'settings',to_jsonb(s)-'id'-'updated_by',
  'totals',jsonb_build_object('scanned',scanned,'would_move',n_moves,'excluded',n_excluded,
   'commitments',commitments,'active_deals',deals,'for_review',n_review,'review',review,
   'shuffled_today',shuffled_total),
  'rule_counts',rule_counts,'exclusion_counts',reason_counts,
  'page_size',page_size,'move_page',move_page,'excluded_page',excluded_page,'review_page',review_page,
  'protected_page',protected_page,
  'would_move',moves,'excluded',excluded,'for_review',reviews,'next_work_day',next_day,
  'protected',jsonb_build_object('after_days',s.protected_inactive_days,'approaching_from',greatest(s.protected_inactive_days-3,0),
   'total',n_prot,'listed',n_plist,'states',prot),
  'protected_leads',prows,
  'distribution',(select coalesce(jsonb_agg(jsonb_build_object('agent_id',r_ids[g.n],'name',r_names[g.n],
    'projected',r_alloc[g.n],'open_leads',r_open[g.n],'uncalled',r_uncalled[g.n],
    'today_received',r_today[g.n],'shuffled_today',r_shuffled[g.n],'on_leave',r_leave[g.n],'day_off',r_off[g.n]) order by g.n),'[]'::jsonb)
   from generate_subscripts(r_ids,1) g(n)));
end $$;

revoke all on function public.shuffle_settings_save(uuid,jsonb,text),
 public.shuffle_preview(uuid,integer,integer,integer,integer,integer) from public,anon,authenticated;
grant execute on function public.shuffle_settings_save(uuid,jsonb,text),
 public.shuffle_preview(uuid,integer,integer,integer,integer,integer) to service_role;
notify pgrst,'reload schema';
commit;
