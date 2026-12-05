-- Update 097: Auto Shuffle Phase 4A, fairer Shadow Mode rules. Apply after
-- 096. Safe to rerun. Still Shadow Mode only: nothing here moves a lead, and
-- there is still no live mode, job or transfer function. Adds five settings
-- (the existing settings keep their values) and replaces
-- shuffle_settings_save and shuffle_preview. No lead, call, follow-up,
-- visit, deal, assignment or audit entry is changed.
--
-- * Credit: a call counts for whoever recorded it (the audit log), as Team
--   performance, the Daily KPIs and Never Worked count calls (updates 063,
--   081, 090). An administrator's call on an agent's lead is not the
--   agent's work.
-- * Days are COMPLETED working days: neither the day the clock starts nor
--   today counts. A lead received on Monday has 3 on Friday. Work days,
--   holidays and the current agent's approved leave as in 095.
-- * A lead's standing is its latest substantive outcome in the current
--   assignment: any saved outcome except No answer, Busy and Number off.
--   Later unanswered calls never erase it and never restart its clock. In
--   order:
--   - Wrong number, Not interested, Closed lost: administrators' review;
--   - a customer commitment ahead keeps the lead: a booked site visit, or a
--     pending follow-up the customer agreed to (set within 24 hours after an
--     answered call of this assignment, or a verified customer-requested
--     reschedule). An earlier agent's call no longer counts. Customer
--     contact means an answered call recorded by the current agent or a
--     visit they completed; notes stay as context but never restart a clock;
--   - an open deal (discussion or negotiation) is never moved: kept while
--     there was meaningful contact within the Interested days, otherwise
--     administrators' review;
--   - missed follow-up: its effective due date passed by the missed
--     follow-up days and the customer has not been reached since (an
--     answered call or a completed visit after it resolves it). Unanswered
--     attempts after it are shown ("attempted"), but neither restart nor
--     shorten the clock;
--   - Interested, or Site visit scheduled with a completed visit: moved after
--     the Interested days without customer contact;
--   - Follow-up required waits while a follow-up is booked ahead. Without a
--     supporting record (Follow-up required with no follow-up ahead, Site
--     visit scheduled with no visit ahead or completed, Deal discussion with
--     no open deal): administrators' review, never moved;
--   - no outcome at all: never worked; only unanswered outcomes: low
--     priority, from the latest attempt.
-- * Left out, in order: Do Not Contact, protected, current agent no longer
--   active (offboarding decides), cooldown, rotation limit, someone spoke
--   to the customer within the contact gap (new), the day's limits reached
--   (new; the lead waits for a later day).
-- * Administrators' review, never moved automatically (new): a customer
--   already called by the most agents allowed (high contact exposure; an
--   administrator may still reassign it by hand, audited), and a lead with
--   no safe receiving agent (earlier agents, leave or capacity). Do Not
--   Contact and protected leads are never listed for review.
-- * Receiving agents: never one on approved leave today or on the next work
--   day; under the daily cap (distinct leads received today from any
--   source; Do Not Contact records moved by an administrator do not count),
--   the workload cap (open leads, blocked ones not counted), the new cap of
--   leads they have not called yet (as Never Worked counts them, update 090)
--   and the new caps of shuffled leads per agent and in all per day (pilot
--   planning). Percentages decide the order, counting today's shuffled
--   leads; ties go to fewer uncalled, then fewer open leads. No percentage
--   ever overrides a cap.
-- * The review leads are listed, paged, with their reason.
begin;
set local lock_timeout='5s';

alter table crm_private.shuffle_settings
 add column if not exists contact_gap_hours smallint not null default 48 check(contact_gap_hours between 0 and 720),
 add column if not exists max_agents_contacted smallint not null default 3 check(max_agents_contacted between 1 and 20),
 add column if not exists uncalled_cap integer not null default 150 check(uncalled_cap between 1 and 100000),
 add column if not exists agent_daily_shuffle_cap smallint not null default 10 check(agent_daily_shuffle_cap between 1 and 500),
 add column if not exists total_daily_shuffle_cap smallint not null default 30 check(total_daily_shuffle_cap between 1 and 5000);

create or replace function public.shuffle_settings_save(p_actor uuid,p_settings jsonb,p_request text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare r jsonb;seen uuid[]='{}';total integer=0;a uuid;pct integer;before jsonb;
begin
 perform public.accounts_admin(p_actor);
 if jsonb_typeof(p_settings) is distinct from 'object' then
  raise exception 'Choose valid Auto Shuffle settings.' using errcode='22023';
 end if;
 if p_settings ? 'mode' and p_settings->>'mode' not in ('off','shadow') then
  raise exception 'Choose Off or Shadow. Live transfers are not available.' using errcode='22023';
 end if;
 for r in select * from jsonb_array_elements(coalesce(p_settings->'receivers','[]'::jsonb)) loop
  a=(r->>'agent_id')::uuid;pct=(r->>'percent')::integer;
  if a is null or pct is null or pct<1 or pct>100 or a=any(seen)
   or not exists(select 1 from public.profiles p where p.id=a and p.role='agent' and p.active) then
   raise exception 'Choose active agents once each, with 1 to 100 percent.' using errcode='22023';
  end if;
  seen=seen||a;total=total+pct;
 end loop;
 if cardinality(seen)>0 and total<>100 then
  raise exception 'Choose receiving percentages that add up to 100.' using errcode='22023';
 end if;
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
  receivers=coalesce(p_settings->'receivers',receivers),
  updated_by=p_actor,updated_at=now()
 where id;
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
  values(p_actor,'auto_shuffle.settings_saved','auto_shuffle','settings',p_request,
   jsonb_build_object('before',before,'after',
    (select to_jsonb(s)-'id'-'updated_at'-'updated_by' from crm_private.shuffle_settings s where s.id)));
 return public.shuffle_settings_get(p_actor);
end $$;

-- The dry run. Reads only; every lead keeps its agent. One set-based query
-- gathers every assigned lead's facts; receivers are then chosen in memory,
-- lead by lead, oldest first. The fifth argument (review list page) has a
-- default, so callers of the 096 form keep working.
drop function if exists public.shuffle_preview(uuid,integer,integer,integer);
create or replace function public.shuffle_preview(p_actor uuid,p_move_page integer default 1,
 p_excluded_page integer default 1,p_page_size integer default 50,p_review_page integer default 1) returns jsonb
language plpgsql security definer set search_path='' as $$
declare s crm_private.shuffle_settings;l record;ix integer;best integer;best_score numeric;sc numeric;reason text;rkey text;
 r_ids uuid[];r_names text[];r_pct numeric[];r_open integer[];r_today integer[];r_uncalled integer[];r_shuffled integer[];r_leave boolean[];r_alloc integer[];
 shuffled_total integer;b_prev boolean;b_leave boolean;b_cap boolean;b_day boolean;flags jsonb;
 page_size integer=least(greatest(coalesce(p_page_size,50),1),200);
 move_page integer=least(greatest(coalesce(p_move_page,1),1),100000);
 excluded_page integer=least(greatest(coalesce(p_excluded_page,1),1),100000);
 review_page integer=least(greatest(coalesce(p_review_page,1),1),100000);
 moves jsonb='[]';excluded jsonb='[]';reviews jsonb='[]';rule_counts jsonb='{}';reason_counts jsonb='{}';review jsonb='{}';
 scanned integer=0;commitments integer=0;deals integer=0;n_moves integer=0;n_excluded integer=0;n_review integer=0;
 day_start timestamptz=date_trunc('day',now() at time zone 'Asia/Karachi') at time zone 'Asia/Karachi';
 today date=(now() at time zone 'Asia/Karachi')::date;next_day date;
begin
 perform public.accounts_admin(p_actor);
 insert into crm_private.shuffle_settings(id) values(true) on conflict do nothing;
 select * into s from crm_private.shuffle_settings where id;
 -- The next work day: a receiver on leave then would miss the first call.
 select min(g.d)::date into next_day from public.crm_settings st
  cross join generate_series(today+1,today+31,interval '1 day') g(d)
  where st.id and extract(isodow from g.d)::smallint=any(st.work_days)
   and not exists(select 1 from public.attendance_holidays h where h.holiday_date=g.d::date);
 select array_agg(x.id order by x.name,x.id),array_agg(x.name order by x.name,x.id),array_agg(x.percent order by x.name,x.id),
  array_agg(x.open_leads order by x.name,x.id),array_agg(x.today_received order by x.name,x.id),
  array_agg(x.uncalled order by x.name,x.id),array_agg(x.shuffled order by x.name,x.id),array_agg(x.on_leave order by x.name,x.id)
 into r_ids,r_names,r_pct,r_open,r_today,r_uncalled,r_shuffled,r_leave
 from (select p.id,p.name,coalesce((e.e->>'percent')::numeric,1) percent,coalesce(o.n,0)::integer open_leads,
   coalesce(o.uncalled,0)::integer uncalled,coalesce(t.n,0)::integer today_received,coalesce(t.shuffled,0)::integer shuffled,
   exists(select 1 from public.attendance_leave_requests q where q.user_id=p.id and q.status='approved'
    and (today between q.start_date and q.end_date or next_day between q.start_date and q.end_date)) on_leave
  from public.profiles p
  left join lateral (select e from jsonb_array_elements(s.receivers) e where (e->>'agent_id')::uuid=p.id) e on true
  left join (select le.assigned_agent a,count(*) n,count(*) filter (where public.lead_agent_uncalled(le.id)) uncalled
   from public.leads le where le.assigned_agent is not null and le.deleted_at is null and le.status not in ('won','lost')
    and not public.lead_contact_blocked(le.id) group by 1) o on o.a=p.id
  left join (select a.agent_id a,count(distinct a.lead_id) n,count(distinct a.lead_id) filter (where a.reason='auto_shuffle') shuffled
   from public.assignments a
   where a.created_at>=day_start and a.reason is distinct from 'dnc_custody' group by 1) t on t.a=p.id
  where p.role='agent' and p.active and (jsonb_array_length(s.receivers)=0 or e.e is not null)) x;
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
    bool_or(v.status='scheduled' and v.scheduled_at>=now()) visit_ahead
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
    coalesce(bool_or(e.due>=now() and e.customer),false) commitment
   from eff e group by e.lead_id),
  dn as (
   select b.id from base b
   where exists(select 1 from crm_private.contact_blocks k where k.cleared_at is null and k.lead_id=b.id)
    or exists(select 1 from crm_private.lead_phones ph join crm_private.contact_blocks k
     on k.cleared_at is null and k.phone=ph.phone where ph.lead_id=b.id)),
  pr as (
   select distinct pt.lead_id from crm_private.lead_protections pt
   where pt.ended_at is null and pt.lead_id in (select id from base)),
  facts as (
   select b.*,cl.outcome last_outcome,cl.started_at last_outcome_at,cs.outcome standing,cs.started_at standing_at,
    greatest(ca.last_answered,vs.last_visit) last_contact,
    vs.last_visit,coalesce(vs.visit_ahead,false) or coalesce(fl.commitment,false) commitment,
    coalesce(fl.followup_ahead,false) followup_ahead,fl.overdue_due,dl.lead_id is not null open_deal,
    ox.last_answered_any,coalesce(ox.callers,0) callers,
    dn.id is not null dnc,pr.lead_id is not null protected,asg.last_assigned,coalesce(asg.rotations,0) rotations,
    coalesce(asg.prev,'{}') prev
   from base b left join cl on cl.lead_id=b.id left join cs on cs.lead_id=b.id left join ca on ca.lead_id=b.id
    left join ox on ox.lead_id=b.id left join vs on vs.lead_id=b.id
    left join dl on dl.lead_id=b.id left join fl on fl.lead_id=b.id left join dn on dn.id=b.id
    left join pr on pr.lead_id=b.id left join asg on asg.lead_id=b.id),
  kinds as (
   select f.*,kd.kind,kd.review_key,kd.detail,
    case kd.kind when 'missed_followup' then f.overdue_due
     when 'interested' then coalesce(f.last_contact,f.standing_at,f.since)
     when 'deal' then coalesce(f.last_contact,f.standing_at,f.since)
     when 'never_worked' then f.since
     when 'low_priority' then coalesce(greatest(f.last_contact,f.last_outcome_at),f.since)
     when 'review' then coalesce(greatest(f.last_contact,f.last_outcome_at),f.since) end from_at
   from facts f cross join lateral (select case
     when f.standing in ('Wrong number','Not interested','Closed lost') then 'review'
     when f.commitment then 'commitment'
     when f.open_deal then 'deal'
     when f.overdue_due is not null and (f.last_contact is null or f.last_contact<f.overdue_due) then 'missed_followup'
     when f.standing='Interested' then 'interested'
     when f.standing='Site visit scheduled' and f.last_visit>=f.standing_at then 'interested'
     when f.standing='Follow-up required' and f.followup_ahead then null
     when f.standing in ('Follow-up required','Site visit scheduled','Deal discussion') then 'review'
     when f.last_outcome is null then 'never_worked'
     when f.last_outcome=any(s.low_priority_outcomes) then 'low_priority' end kind,
    case f.standing when 'Follow-up required' then 'followup_missing' when 'Site visit scheduled' then 'visit_missing'
     when 'Deal discussion' then 'deal_missing' else f.standing end review_key,
    case when f.overdue_due is not null and f.last_outcome_at>f.overdue_due then 'attempted' end detail) kd),
  -- Completed working days as working_days_between (095): the start day and
  -- today do not count. One calendar per agent.
  bounds as (
   select greatest(least(coalesce(min((k.from_at at time zone 'Asia/Karachi')::date),today),today),today-1460) lo
   from kinds k where k.from_at is not null),
  cal as (
   select g.d::date d,extract(isodow from g.d)::smallint=any(st.work_days)
     and not exists(select 1 from public.attendance_holidays h where h.holiday_date=g.d::date) wd
   from bounds bd cross join public.crm_settings st cross join generate_series(bd.lo,today,interval '1 day') g(d)
   where st.id),
  acal as (
   select ag.agent,c.d,(sum(case when c.wd and not exists(select 1 from public.attendance_leave_requests q
      where q.user_id=ag.agent and q.status='approved' and c.d between q.start_date and q.end_date) then 1 else 0 end)
     over (partition by ag.agent order by c.d))::integer cum
   from (select distinct k.agent from kinds k where k.from_at is not null) ag cross join cal c),
  timed as (
   select k.*,case when k.from_at is null or (k.from_at at time zone 'Asia/Karachi')::date>=today then 0
     else greatest(coalesce(c2.cum,0)-coalesce(c1.cum,0),0) end days
   from kinds k cross join bounds bd
   left join acal c1 on c1.agent=k.agent and c1.d=greatest((k.from_at at time zone 'Asia/Karachi')::date,bd.lo)
   left join acal c2 on c2.agent=k.agent
    and c2.d=least(today-1,greatest((k.from_at at time zone 'Asia/Karachi')::date,bd.lo)+730))
  select t.id,t.lead_no,t.name,t.agent,t.agent_name,t.kind,t.review_key,t.detail,t.days,t.prev,t.callers,
   t.callers>=s.max_agents_contacted high_exposure,
   case when t.kind in ('missed_followup','interested','never_worked','low_priority')
    and t.days>=case t.kind when 'missed_followup' then s.missed_followup_days when 'interested' then s.interested_days
     when 'never_worked' then s.never_worked_days else s.low_priority_days end then t.kind end rule,
   case when t.dnc then 'do_not_contact' when t.protected then 'protected'
    when not t.agent_active then 'agent_inactive'
    when t.last_assigned>now()-make_interval(hours=>s.cooldown_hours) then 'cooldown'
    when t.rotations>=s.max_rotations then 'max_rotations'
    when t.last_answered_any>now()-make_interval(hours=>s.contact_gap_hours) then 'recent_contact' end pre_reason
  from timed t order by t.since,t.lead_no
 loop
  scanned=scanned+1;
  if l.kind in ('review','deal') then
   continue when l.pre_reason in ('do_not_contact','protected');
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
  if l.rule is null then continue;end if;
  reason=l.pre_reason;rkey=null;flags=null;best=null;best_score=null;b_prev=false;b_leave=false;b_cap=false;b_day=false;
  if reason is null and l.high_exposure then rkey='high_exposure';flags=to_jsonb(l.callers);end if;
  if reason is null and rkey is null and shuffled_total+n_moves>=s.total_daily_shuffle_cap then reason='daily_limit';end if;
  if reason is null and rkey is null then
   for ix in 1..coalesce(cardinality(r_ids),0) loop
    continue when r_ids[ix]=l.agent;
    if not s.allow_previous_agents and r_ids[ix]=any(l.prev) then b_prev=true;continue;end if;
    if r_leave[ix] then b_leave=true;continue;end if;
    if r_open[ix]+r_alloc[ix]>=s.workload_cap or r_uncalled[ix]+r_alloc[ix]>=s.uncalled_cap then b_cap=true;continue;end if;
    if r_today[ix]+r_alloc[ix]>=s.daily_cap or r_shuffled[ix]+r_alloc[ix]>=s.agent_daily_shuffle_cap then b_day=true;continue;end if;
    sc=(r_shuffled[ix]+r_alloc[ix]+1)/r_pct[ix];
    if best is null or sc<best_score or (sc=best_score and (r_uncalled[ix]+r_alloc[ix],r_open[ix]+r_alloc[ix])
      <(r_uncalled[best]+r_alloc[best],r_open[best]+r_alloc[best])) then best=ix;best_score=sc;end if;
   end loop;
   -- Full for today: the lead waits. Otherwise no safe receiver: review.
   if best is null and b_day then reason='daily_limit';
   elsif best is null then rkey='no_safe_receiver';
    flags=(select coalesce(jsonb_agg(x),'[]') from unnest(array[case when b_prev then 'earlier_agents' end,
     case when b_leave then 'leave' end,case when b_cap then 'capacity' end]) x where x is not null);
   end if;
  end if;
  if rkey is not null then
   n_review=n_review+1;
   review=jsonb_set(review,array[rkey],to_jsonb(coalesce((review->>rkey)::integer,0)+1));
   if n_review>(review_page-1)*page_size and n_review<=review_page*page_size then
    reviews=reviews||jsonb_build_object('lead_id',l.id,'lead_no',l.lead_no,'name',l.name,'reason',rkey,'rule',l.rule,
     'working_days',l.days,'detail',flags,'from',jsonb_build_object('id',l.agent,'name',l.agent_name));
   end if;
   continue;
  end if;
  if reason is null then
   r_alloc[best]=r_alloc[best]+1;n_moves=n_moves+1;
   rule_counts=jsonb_set(rule_counts,array[l.rule],to_jsonb(coalesce((rule_counts->>l.rule)::integer,0)+1));
   if n_moves>(move_page-1)*page_size and n_moves<=move_page*page_size then
    moves=moves||jsonb_build_object('lead_id',l.id,'lead_no',l.lead_no,'name',l.name,'rule',l.rule,'working_days',l.days,
     'detail',l.detail,'from',jsonb_build_object('id',l.agent,'name',l.agent_name),
     'to',jsonb_build_object('id',r_ids[best],'name',r_names[best]));
   end if;
  else
   n_excluded=n_excluded+1;
   reason_counts=jsonb_set(reason_counts,array[reason],to_jsonb(coalesce((reason_counts->>reason)::integer,0)+1));
   if n_excluded>(excluded_page-1)*page_size and n_excluded<=excluded_page*page_size then
    excluded=excluded||jsonb_build_object('lead_id',l.id,'lead_no',l.lead_no,'name',l.name,'rule',l.rule,
     'reason',reason,'working_days',l.days,'detail',l.detail,'from',jsonb_build_object('id',l.agent,'name',l.agent_name));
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
  'would_move',moves,'excluded',excluded,'for_review',reviews,'next_work_day',next_day,
  'distribution',(select coalesce(jsonb_agg(jsonb_build_object('agent_id',r_ids[g.n],'name',r_names[g.n],
    'percent',r_pct[g.n],'projected',r_alloc[g.n],'open_leads',r_open[g.n],'uncalled',r_uncalled[g.n],
    'today_received',r_today[g.n],'shuffled_today',r_shuffled[g.n],'on_leave',r_leave[g.n]) order by g.n),'[]'::jsonb) from generate_subscripts(r_ids,1) g(n)));
end $$;

revoke all on function public.shuffle_settings_save(uuid,jsonb,text),
 public.shuffle_preview(uuid,integer,integer,integer,integer) from public,anon,authenticated;
grant execute on function public.shuffle_settings_save(uuid,jsonb,text),
 public.shuffle_preview(uuid,integer,integer,integer,integer) to service_role;
notify pgrst,'reload schema';
commit;
