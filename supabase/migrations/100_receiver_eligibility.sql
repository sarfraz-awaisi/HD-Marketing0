-- Update 100: who may receive leads, and how many. Apply after 099. Safe to
-- rerun. No lead, call, assignment, protection, team or employee is
-- changed by the update itself, and no account is deactivated: it adds two
-- private tables and seven columns, replaces the Auto Assignment functions
-- of 091 (keeping their percentages, lock and all-or-nothing batches),
-- adds one receiver check to the Auto Shuffle dry run of 099 (still Shadow
-- Mode only: nothing moves) and one to the functions every assignment goes
-- through (handover_lead and its callers' automatic choices). The
-- receiving limits are off when it is applied: assignments work as before
-- until an administrator switches them on.
--
-- * One receiving policy for both systems (receiver_eligibility), with each
--   system's own thresholds (crm_private.receiver_policy). For each agent:
--   - account active (never overridable);
--   - approved leave and the agent's own work days (individual, department
--     or role shift, 048) on the receiving day: today on a CRM work day,
--     otherwise the next one. Auto Shuffle also checks the next work day,
--     as in 099;
--   - an administrator's hold (time-limited, audited);
--   - activity: a call outcome the agent saved themselves (any outcome, as
--     Daily KPIs "Calls completed", 081; notes alone never count) on enough
--     of their last applicable working days. A working day applies only if
--     it is a CRM work day, not a holiday, in the agent's own work days, not
--     approved leave, and the agent had leads at its start: a day with
--     nothing to call is never held against anyone. Plus presence today or
--     on the previous scheduled working day (CRM work day, own work days,
--     not leave or a holiday, leads or not): a saved outcome, or a check-in.
--     Attendance only ever counts for the agent, never against them.
--   Auto Assignment: 3 of the last 5 applicable days; with fewer days of
--   history (a new hire, someone back after a long absence) at most 2 missed
--   of those there are, and an agent who joined in the last 14 days with no
--   lead history yet qualifies, so a new hire can receive first leads.
--   Auto Shuffle: 3 of the last 5, no reduced history and no new-hire rule:
--   leads another agent left are only for agents with a proven record.
--   No outcome is ever taken as proof that someone left: an agent who fails
--   the check is only "not receiving now", with the reason shown.
-- * Administrators' exceptions (crm_private.receiver_exceptions), 1 to 14
--   days, with a reason and an audit entry: Activate (counts as active, for
--   a new hire or someone back) or Hold (receives nothing). Neither passes a
--   disabled account, leave, the schedule, the limits below, Do Not Contact
--   or team boundaries.
-- * Receiving limits, one switch in Auto Assign Settings. OFF when this
--   update is applied, so applying it changes no assignment: an
--   administrator switches it on once the agents' receiving has been
--   checked (owner decision). While on, an agent with 150 leads not called
--   yet, 300 open leads or 50 leads received today (from every source)
--   takes no more; each takes at most what is left under the three; and
--   the receiving policy applies to every assignment, not only Auto
--   Assignment's: an administrator's (one lead, bulk, Assign to agents,
--   file assignment, handover), a Team Lead's and an import's agent column
--   (owner decision). A refusal names the agent and why (HC409); removing
--   an agent from a lead, or a lead staying with its agent, is never
--   refused; an imported lead whose agent cannot receive is imported
--   without an agent, with a warning, and waits in Unassigned. Automatic
--   choices (round-robin, the stale-lead job, offboarding's turns) take
--   only agents who can receive. An agent disabled after Auto Assignment
--   was saved is then skipped instead of stopping it. Off, every
--   assignment works as before. The saved percentages never change: for
--   each batch they are rescaled among the agents who can receive (their
--   percentages over the sum of theirs), each within their room, and a
--   carried balance is kept between -1 and 1 so nobody gets a catch-up burst
--   afterwards. When the agents can take fewer leads than a batch, only that
--   many are assigned (oldest first); the rest wait in the pool, oldest
--   first, until someone has room. No lead is ever lost or given to anyone
--   else's team: the pool has never had team leads (098).
-- * Under the assignment lock, the receiving agents' accounts are locked
--   (FOR SHARE) before they are checked, so disabling one waits for the
--   batch; then every check is made again for that batch.
begin;
set local lock_timeout='5s';
do $$ begin
 if coalesce(position('Update 099' in pg_get_functiondef(to_regprocedure('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)'))),0)=0
  or to_regprocedure('public.auto_assign_run(uuid,text)') is null
  or to_regprocedure('public.employee_schedule_rule(uuid,date)') is null
  or to_regprocedure('public.lead_agent_uncalled(uuid)') is null
  or to_regclass('public.team_members') is null then
  raise exception 'Apply CRM updates up to 099 before update 100.';
 end if;
end $$;

-- ----------------------------------------------------------------- tables
create table if not exists crm_private.receiver_policy(
 purpose text primary key check(purpose in ('assign','shuffle')),
 window_days smallint not null check(window_days between 1 and 10),
 min_active_days smallint not null check(min_active_days between 1 and 10),
 require_recent boolean not null,
 reduced_history boolean not null,
 new_hire_days smallint not null check(new_hire_days between 0 and 60),
 lookback_days smallint not null check(lookback_days between 14 and 120),
 updated_at timestamptz not null default now(),
 check(min_active_days<=window_days)
);
insert into crm_private.receiver_policy(purpose,window_days,min_active_days,require_recent,reduced_history,new_hire_days,lookback_days)
values('assign',5,3,true,true,14,60),('shuffle',5,3,true,false,0,60) on conflict(purpose) do nothing;

create table if not exists crm_private.receiver_exceptions(
 id uuid primary key default gen_random_uuid(),
 agent_id uuid not null references public.profiles(id),
 kind text not null check(kind in ('activate','hold')),
 purpose text not null check(purpose in ('assign','shuffle','both')),
 reason text not null check(length(btrim(reason)) between 5 and 300),
 starts_at timestamptz not null default now(),
 expires_at timestamptz not null,
 created_by uuid not null references public.profiles(id),
 created_at timestamptz not null default now(),
 revoked_at timestamptz,
 revoked_by uuid references public.profiles(id),
 revoke_reason text check(revoke_reason is null or length(revoke_reason)<=300),
 check(expires_at>starts_at and expires_at<=starts_at+interval '14 days')
);
create index if not exists receiver_exceptions_agent on crm_private.receiver_exceptions(agent_id,expires_at) where revoked_at is null;
alter table crm_private.receiver_policy enable row level security;
alter table crm_private.receiver_exceptions enable row level security;
revoke all on crm_private.receiver_policy,crm_private.receiver_exceptions from public,anon,authenticated;

alter table crm_private.auto_assign_settings
 add column if not exists protection boolean not null default false,
 add column if not exists uncalled_cap integer not null default 150 check(uncalled_cap between 1 and 2000),
 add column if not exists open_cap integer not null default 300 check(open_cap between 1 and 5000),
 add column if not exists daily_cap integer not null default 50 check(daily_cap between 1 and 500),
 add column if not exists held_reason text check(held_reason is null or held_reason in ('no_eligible_receiver','receivers_full')),
 add column if not exists held_since timestamptz;
-- Each batch: who could receive and why not (agent ids and reason codes).
alter table crm_private.auto_assign_batches add column if not exists receivers jsonb;

-- ---------------------------------------------------------- the policy
-- The agent's own work days (048) include p_day (no day: true).
create or replace function public.receiver_works_on(p_user uuid,p_day date) returns boolean
language sql stable security definer set search_path='' as $$
 select p_day is null or coalesce(extract(isodow from p_day)::smallint
  =any((select r.work_days from public.employee_schedule_rule(p_user,p_day) r)::smallint[]),true)
$$;

-- The agent had leads to work at the start of p_day (Pakistan): one they
-- hold now since before then, or one given to them before then and not
-- moved on before then (lead not deleted by then).
create or replace function public.receiver_had_work(p_agent uuid,p_day date) returns boolean
language sql stable security definer set search_path='' as $$
 with b as (select (p_day::timestamp at time zone 'Asia/Karachi') ds)
 select exists(select 1 from public.leads l,b where l.assigned_agent=p_agent and l.deleted_at is null
   and l.status not in ('won','lost') and coalesce(l.assigned_at,l.created_at)<b.ds)
  or exists(select 1 from public.assignments a join public.leads l on l.id=a.lead_id,b
   where a.agent_id=p_agent and a.created_at<b.ds and (l.deleted_at is null or l.deleted_at>b.ds)
    and not exists(select 1 from public.assignments n where n.lead_id=a.lead_id and n.created_at>a.created_at and n.created_at<b.ds))
$$;

-- The agent saved a call outcome on p_day (Pakistan), logged by them (an
-- administrator's call on their lead counts for the administrator, 063).
create or replace function public.receiver_active_on(p_agent uuid,p_day date) returns boolean
language sql stable security definer set search_path='' as $$
 with b as (select (p_day::timestamp at time zone 'Asia/Karachi') ds,((p_day+1)::timestamp at time zone 'Asia/Karachi') de)
 select exists(select 1 from public.calls c,b where c.agent_id=p_agent and c.outcome is not null
  and c.started_at>=b.ds-interval '7 days' and c.started_at<b.de and c.created_at>=b.ds and c.created_at<b.de
  and coalesce(public.report_recorded_by('calls',c.id),c.agent_id)=p_agent)
$$;

-- Each agent (p_agents; null: every active agent) for p_purpose 'assign'
-- or 'shuffle': eligible, the reasons when not, and the facts behind them.
-- Reasons: disabled, leave, day_off, hold, no_history, inactive,
-- not_recent. Capacity is each system's own (below, and 099's caps).
create or replace function public.receiver_eligibility(p_purpose text,p_agents uuid[] default null,p_now timestamptz default null)
returns table(agent_id uuid,eligible boolean,reasons text[],receiving_day date,new_hire boolean,joined date,
 window_days integer,active_days integer,required_days integer,recent boolean,active_today boolean,checked_in_today boolean,
 previous_day date,last_active_day date,schedule_conflict boolean,exception_kind text,exception_until timestamptz)
language plpgsql stable security definer set search_path='' as $$
declare pol crm_private.receiver_policy;st public.crm_settings;p record;
 v_now timestamptz=coalesce(p_now,now());today date=(coalesce(p_now,now()) at time zone 'Asia/Karachi')::date;
 rday date;nday date;d date;v_days date[];v_act boolean[];v_hold timestamptz;v_on timestamptz;n integer;v_prev date;v_floor date;
begin
 if p_purpose is null or p_purpose not in ('assign','shuffle') then
  raise exception 'Choose assign or shuffle' using errcode='22023';end if;
 select * into pol from crm_private.receiver_policy x where x.purpose=p_purpose;
 select * into st from public.crm_settings x where x.id;
 -- The receiving day (today on a CRM work day, otherwise the next one) and
 -- the next work day after today.
 select min(g.d)::date into rday from generate_series(today,today+31,interval '1 day') g(d)
  where extract(isodow from g.d)::smallint=any(st.work_days)
   and not exists(select 1 from public.attendance_holidays h where h.holiday_date=g.d::date);
 select min(g.d)::date into nday from generate_series(today+1,today+31,interval '1 day') g(d)
  where extract(isodow from g.d)::smallint=any(st.work_days)
   and not exists(select 1 from public.attendance_holidays h where h.holiday_date=g.d::date);
 for p in select pr.id,pr.active,pr.role,pr.deleted_at,coalesce(pr.joined_on,(pr.created_at at time zone 'Asia/Karachi')::date) joined
  from public.profiles pr
  where case when p_agents is null then pr.role='agent' and pr.active and pr.deleted_at is null else pr.id=any(p_agents) end
  order by pr.id
 loop
  agent_id=p.id;reasons='{}';receiving_day=rday;joined=p.joined;
  new_hire=pol.new_hire_days>0 and p.joined>today-pol.new_hire_days;
  window_days=0;active_days=0;required_days=0;recent=false;active_today=false;checked_in_today=false;
  previous_day=null;last_active_day=null;schedule_conflict=false;exception_kind=null;exception_until=null;
  if not coalesce(p.active,false) or p.deleted_at is not null or p.role is distinct from 'agent' then
   eligible=false;reasons=array['disabled'];return next;continue;
  end if;
  if exists(select 1 from public.attendance_leave_requests q where q.user_id=p.id and q.status='approved'
    and (rday between q.start_date and q.end_date or (p_purpose='shuffle' and nday between q.start_date and q.end_date))) then
   reasons=reasons||'leave'::text;end if;
  if not public.receiver_works_on(p.id,rday) or (p_purpose='shuffle' and not public.receiver_works_on(p.id,nday)) then
   reasons=reasons||'day_off'::text;
   -- Saved outcomes on 2 or more of the last 10 days the shift marks off
   -- (CRM work days): the shift is probably wrong.
   select count(*) into n from generate_series(today-10,today,interval '1 day') g(d)
    where extract(isodow from g.d)::smallint=any(st.work_days)
     and not public.receiver_works_on(p.id,g.d::date) and public.receiver_active_on(p.id,g.d::date);
   schedule_conflict=n>=2;
  end if;
  select max(e.expires_at) filter(where e.kind='hold'),max(e.expires_at) filter(where e.kind='activate')
   into v_hold,v_on from crm_private.receiver_exceptions e
   where e.agent_id=p.id and e.revoked_at is null and e.starts_at<=v_now and e.expires_at>v_now and e.purpose in (p_purpose,'both');
  if v_hold is not null then reasons=reasons||'hold'::text;exception_kind='hold';exception_until=v_hold;
  elsif v_on is not null then exception_kind='activate';exception_until=v_on;end if;
  -- The previous scheduled working day, and the last applicable working
  -- days (those with leads at their start), newest first. No day up to the
  -- one the agent first got a lead can have had leads at its start.
  select coalesce((min(a.created_at) at time zone 'Asia/Karachi')::date,today) into v_floor
   from public.assignments a where a.agent_id=p.id;
  v_days='{}';v_act='{}';v_prev=null;d=today-1;
  while d>=today-pol.lookback_days and coalesce(cardinality(v_days),0)<pol.window_days and (d>v_floor or v_prev is null) loop
   if extract(isodow from d)::smallint=any(st.work_days)
    and not exists(select 1 from public.attendance_holidays h where h.holiday_date=d)
    and not exists(select 1 from public.attendance_leave_requests q where q.user_id=p.id and q.status='approved'
     and d between q.start_date and q.end_date)
    and public.receiver_works_on(p.id,d) then
    v_prev=coalesce(v_prev,d);
    if d>v_floor and public.receiver_had_work(p.id,d) then v_days=v_days||d;v_act=v_act||public.receiver_active_on(p.id,d);end if;
   end if;
   d=d-1;
  end loop;
  previous_day=v_prev;
  window_days=coalesce(cardinality(v_days),0);
  active_days=(select count(*) from unnest(v_act) x(a) where x.a);
  active_today=public.receiver_active_on(p.id,today);
  checked_in_today=exists(select 1 from public.attendance_records r where r.user_id=p.id and r.attendance_date=today and r.check_in_at is not null);
  last_active_day=case when active_today then today else
   (select max(x.d) from unnest(v_days,v_act) x(d,a) where x.a) end;
  required_days=case when pol.reduced_history then greatest(0,window_days-(pol.window_days-pol.min_active_days))
   else pol.min_active_days end;
  recent=active_today or checked_in_today or (v_prev is not null and (public.receiver_active_on(p.id,v_prev)
   or exists(select 1 from public.attendance_records r where r.user_id=p.id and r.attendance_date=v_prev and r.check_in_at is not null)));
  if window_days=0 and not (pol.reduced_history and new_hire) then reasons=reasons||'no_history'::text;
  elsif active_days<required_days then reasons=reasons||'inactive'::text;end if;
  -- A new hire with no leads yet need not show presence first.
  if pol.require_recent and not recent and not (window_days=0 and pol.reduced_history and new_hire) then
   reasons=reasons||'not_recent'::text;end if;
  -- Activate: counts as active for this purpose. Nothing else.
  if exception_kind='activate' then
   reasons=array(select x from unnest(reasons) x where x not in ('no_history','inactive','not_recent'));end if;
  eligible=coalesce(cardinality(reasons),0)=0;
  return next;
 end loop;
end $$;

-- Each agent's workload, as Auto Shuffle counts it (099): open leads (not
-- Won, Lost, deleted or Do Not Contact), those not called yet by the agent
-- (090), and leads received today (Pakistan) from every source.
create or replace function public.receiver_load(p_agents uuid[],p_now timestamptz default null)
returns table(agent_id uuid,open_leads integer,uncalled integer,received_today integer,shuffled_today integer)
language sql stable security definer set search_path='' as $$
 select g.id,coalesce(o.n,0)::integer,coalesce(o.u,0)::integer,coalesce(t.n,0)::integer,coalesce(t.s,0)::integer
 from unnest(coalesce(p_agents,'{}'::uuid[])) g(id)
 left join (select le.assigned_agent a,count(*) n,count(*) filter(where public.lead_agent_uncalled(le.id)) u
  from public.leads le where le.assigned_agent=any(p_agents) and le.deleted_at is null and le.status not in ('won','lost')
   and not public.lead_contact_blocked(le.id) group by 1) o on o.a=g.id
 left join (select a.agent_id a,count(distinct a.lead_id) n,count(distinct a.lead_id) filter(where a.reason='auto_shuffle') s
  from public.assignments a
  where a.agent_id=any(p_agents) and a.reason is distinct from 'dnc_custody'
   and a.created_at>=(date_trunc('day',coalesce(p_now,now()) at time zone 'Asia/Karachi') at time zone 'Asia/Karachi')
  group by 1) t on t.a=g.id
$$;

-- ------------------------------------------------------- Auto Assignment
-- One batch's shares (091). Update 100: a rule may carry room, the most
-- that agent can take; without it, as before.
create or replace function public.auto_assign_plan(p_count integer,p_rules jsonb) returns jsonb
language plpgsql immutable set search_path='' as $$
declare k integer=jsonb_array_length(p_rules);v_ids uuid[];v_left numeric[];v_n integer[];v_room integer[];v_turn numeric[];
 v_seq uuid[]='{}';best integer;i integer;u integer;
begin
 if p_count is null or p_count<0 or k<1 then raise exception 'Choose valid shares' using errcode='22023';end if;
 select array_agg((r->>'agent_id')::uuid order by o),
  array_agg(coalesce((r->>'balance')::numeric,0)+p_count*(r->>'percent')::numeric/100 order by o),
  array_agg(0 order by o),array_agg((r->>'room')::integer order by o)
  into v_ids,v_left,v_n,v_room from jsonb_array_elements(p_rules) with ordinality x(r,o);
 for u in 1..p_count loop
  best=0;
  for i in 1..k loop
   if (v_room[i] is null or v_n[i]<v_room[i]) and (best=0 or v_left[i]>v_left[best]) then best=i;end if;
  end loop;
  if best=0 then raise exception 'Choose valid shares' using errcode='22023';end if;
  v_n[best]=v_n[best]+1;v_left[best]=v_left[best]-1;
 end loop;
 v_turn=array_fill(0::numeric,array[k]);
 for u in 1..p_count loop
  best=0;
  for i in 1..k loop
   if v_n[i]>0 then
    v_turn[i]=v_turn[i]+v_n[i];
    if best=0 or v_turn[i]>v_turn[best] then best=i;end if;
   end if;
  end loop;
  v_turn[best]=v_turn[best]-p_count;v_seq=v_seq||v_ids[best];
 end loop;
 return jsonb_build_object('sequence',to_jsonb(v_seq),
  'agents',(select jsonb_agg(jsonb_build_object('agent_id',v_ids[g.n],'count',v_n[g.n],'balance',v_left[g.n]) order by g.n)
   from generate_series(1,k) g(n)));
end $$;

-- The agents of p_rules ([{agent_id, percent, balance}], in order) now:
-- can_receive, the reasons when not (the policy's and the three limits),
-- room (null: no limits) and the share each would get now: their
-- percentage over the sum of the percentages of those who can receive.
-- The saved percentages are never changed.
create or replace function public.auto_assign_receivers(p_rules jsonb,p_protect boolean,p_uncalled integer,p_open integer,p_daily integer)
returns jsonb language sql stable security definer set search_path='' as $$
 with r as (select (x.r->>'agent_id')::uuid id,(x.r->>'percent')::numeric pct,coalesce((x.r->>'balance')::numeric,0) bal,x.o
   from jsonb_array_elements(coalesce(p_rules,'[]'::jsonb)) with ordinality x(r,o)),
 ids as (select coalesce(array_agg(r.id),'{}'::uuid[]) a from r),
 e as (select * from public.receiver_eligibility('assign',(select ids.a from ids))),
 ld as (select * from public.receiver_load((select ids.a from ids))),
 c as (select r.*,e.window_days,e.active_days,e.required_days,e.recent,e.new_hire,e.exception_kind,e.exception_until,
   e.schedule_conflict,e.last_active_day,coalesce(ld.open_leads,0) open_leads,coalesce(ld.uncalled,0) uncalled,
   coalesce(ld.received_today,0) received_today,
   coalesce(e.reasons,array['disabled'])
    ||case when coalesce(ld.uncalled,0)>=p_uncalled then array['uncalled_cap'] else '{}'::text[] end
    ||case when coalesce(ld.open_leads,0)>=p_open then array['open_cap'] else '{}'::text[] end
    ||case when coalesce(ld.received_today,0)>=p_daily then array['daily_cap'] else '{}'::text[] end why,
   case when p_protect then greatest(0,least(p_uncalled-coalesce(ld.uncalled,0),p_open-coalesce(ld.open_leads,0),
    p_daily-coalesce(ld.received_today,0))) end room
  from r left join e on e.agent_id=r.id left join ld on ld.agent_id=r.id),
 f as (select c.*,case when p_protect then cardinality(c.why)=0 else true end can from c),
 tot as (select sum(f.pct) filter(where f.can) s from f)
 select coalesce(jsonb_agg(jsonb_build_object('agent_id',f.id,'percent',f.pct,'balance',f.bal,'can_receive',f.can,
   'reasons',to_jsonb(f.why),'room',f.room,'uncalled',f.uncalled,'open_leads',f.open_leads,'received_today',f.received_today,
   'window_days',f.window_days,'active_days',f.active_days,'required_days',f.required_days,'recent',f.recent,
   'new_hire',f.new_hire,'last_active_day',f.last_active_day,'schedule_conflict',f.schedule_conflict,
   'exception',f.exception_kind,'exception_until',f.exception_until,
   'effective_percent',case when f.can then round(f.pct*100/nullif(tot.s,0),2) else 0 end) order by f.o),'[]'::jsonb)
 from f,tot
$$;

-- The next batch now (n leads at most): its shares among those who can
-- receive; every agent of the settings listed, 0 for the others.
create or replace function public.auto_assign_next(p_n integer,p_receivers jsonb) returns jsonb
language plpgsql immutable set search_path='' as $$
declare v_take jsonb;v_plan jsonb;v_tot numeric;v_n integer=p_n;
begin
 select sum((x->>'percent')::numeric) filter(where (x->>'can_receive')::boolean),
  least(p_n,coalesce(sum(coalesce((x->>'room')::integer,p_n)) filter(where (x->>'can_receive')::boolean),0))
  into v_tot,v_n from jsonb_array_elements(coalesce(p_receivers,'[]'::jsonb)) x;
 if v_tot is not null and v_n>0 then
  select jsonb_agg(jsonb_build_object('agent_id',x->>'agent_id','percent',(x->>'percent')::numeric*100/v_tot,
    'balance',x->'balance','room',x->'room') order by o)
   into v_take from jsonb_array_elements(p_receivers) with ordinality y(x,o) where (x->>'can_receive')::boolean;
  v_plan=public.auto_assign_plan(v_n,v_take);
 end if;
 return jsonb_build_object('count',coalesce(v_n,0),'plan',v_plan,
  'agents',(select coalesce(jsonb_agg(jsonb_build_object('agent_id',x->>'agent_id',
    'count',coalesce((a->>'count')::integer,0),'balance',coalesce(a->'balance',x->'balance')) order by o),'[]'::jsonb)
   from jsonb_array_elements(coalesce(p_receivers,'[]'::jsonb)) with ordinality y(x,o)
   left join jsonb_array_elements(coalesce(v_plan->'agents','[]'::jsonb)) a on a->>'agent_id'=x->>'agent_id'));
end $$;

-- The leads waiting, for the status: how many, the oldest, how long.
create or replace function public.auto_assign_pending(p_since timestamptz) returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object('waiting',count(*),'oldest_at',min(p.created_at),
  'over_1_day',count(*) filter(where p.created_at<now()-interval '1 day'),
  'over_3_days',count(*) filter(where p.created_at<now()-interval '3 days'))
 from public.auto_assign_pool(p_since) p
$$;

-- What a capacity setting would refuse, or null. p_capacity: {protection,
-- uncalled_cap, open_cap, daily_cap}, each optional.
create or replace function public.auto_assign_capacity_problem(p_capacity jsonb) returns text
language sql immutable set search_path='' as $$
 select case
  when p_capacity is null then null
  when jsonb_typeof(p_capacity)<>'object' or exists(select 1 from jsonb_object_keys(p_capacity) k
    where k not in ('protection','uncalled_cap','open_cap','daily_cap')) then 'Choose valid limits'
  when p_capacity ? 'protection' and jsonb_typeof(p_capacity->'protection')<>'boolean' then 'Choose valid limits'
  when exists(select 1 from (values('uncalled_cap',2000),('open_cap',5000),('daily_cap',500)) v(k,hi)
    where p_capacity ? v.k and (jsonb_typeof(p_capacity->v.k)<>'number' or (p_capacity->>v.k)::numeric<>round((p_capacity->>v.k)::numeric)
     or (p_capacity->>v.k)::numeric<1 or (p_capacity->>v.k)::numeric>v.hi))
   then 'Choose whole-number limits: not called yet 1 to 2,000, open 1 to 5,000, received today 1 to 500'
 end
$$;

-- A saved setting's problem (091) that stops the batches, or null. With the
-- limits on, an agent disabled since the settings were saved no longer
-- stops Auto Assignment for everyone: they cannot receive, as anyone else
-- who cannot, and the others go on (their saved percentages unchanged).
-- auto_assign_problem checks an agent's account last, so this message
-- means every other check passed. With the limits off, as 091.
create or replace function public.auto_assign_runs_despite(p_protection boolean,p_problem text) returns text
language sql immutable set search_path='' as $$
 select case when coalesce(p_protection,false) and p_problem like 'Not an active agent: %' then null else p_problem end
$$;

create or replace function public.auto_assign_status(p_actor uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare s record;v_rules jsonb;v_recv jsonb;v_next jsonb;v_since timestamptz;
begin
 perform public.accounts_admin(p_actor);
 select * into s from crm_private.auto_assign_settings where id;
 select coalesce(jsonb_agg(jsonb_build_object('agent_id',r.agent_id,'name',p.name,'percent',r.percent,'balance',r.balance,
   'active',coalesce(p.active and p.role='agent' and p.deleted_at is null,false)) order by r.position),'[]'::jsonb)
  into v_rules from crm_private.auto_assign_rules r left join public.profiles p on p.id=r.agent_id;
 -- Update 100: who can receive now and the leads waiting.
 if jsonb_array_length(v_rules)>0 then
  v_recv=public.auto_assign_receivers(v_rules,s.protection,s.uncalled_cap,s.open_cap,s.daily_cap);
  v_next=public.auto_assign_next(s.batch_size,v_recv);
 end if;
 v_since=case when s.scope='new' and s.state<>'off' then s.active_since end;
 return jsonb_build_object('version',s.version,'state',s.state,'batch_size',s.batch_size,'scope',s.scope,
  'active_since',s.active_since,'updated_at',s.updated_at,'updated_by',s.updated_by,
  'updated_by_name',(select name from public.profiles where id=s.updated_by),
  'last_batch_at',s.last_batch_at,'last_error',s.last_error,'last_error_at',s.last_error_at,'failures',s.failures,
  'rules',v_rules,'problem',case when jsonb_array_length(v_rules)>0 then public.auto_assign_runs_despite(s.protection,
   public.auto_assign_problem(s.batch_size,v_rules)) end,
  'counts',public.auto_assign_counts(s.scope,case when s.state='off' then null else s.active_since end,s.batch_size),
  'next',v_next->'agents',
  'capacity',jsonb_build_object('protection',s.protection,'uncalled_cap',s.uncalled_cap,'open_cap',s.open_cap,'daily_cap',s.daily_cap),
  'receivers',(select coalesce(jsonb_agg(x||jsonb_build_object('name',p.name) order by o),'[]'::jsonb)
   from jsonb_array_elements(coalesce(v_recv,'[]'::jsonb)) with ordinality y(x,o) left join public.profiles p on p.id::text=x->>'agent_id'),
  'pending',public.auto_assign_pending(v_since)||jsonb_build_object('held_reason',s.held_reason,'held_since',s.held_since,
   'next_batch',coalesce((v_next->>'count')::integer,0),
   'can_receive',(select count(*) from jsonb_array_elements(coalesce(v_recv,'[]'::jsonb)) x where (x->>'can_receive')::boolean)),
  'today',(select coalesce(sum(b.assigned),0) from crm_private.auto_assign_batches b where b.status='assigned'
    and (b.created_at at time zone 'Asia/Karachi')::date=(now() at time zone 'Asia/Karachi')::date),
  'worker',(select jsonb_build_object('running',coalesce(bool_or(w.expires_at>now()),false),
     'has_job',coalesce(bool_or(w.expires_at>now() and 'autoAssignLeads'=any(w.jobs)),false),
     'last_run_at',(select h.last_run_at from public.job_heartbeats h where h.job='autoAssignLeads'),
     'last_status',(select h.last_status from public.job_heartbeats h where h.job='autoAssignLeads'))
    from crm_private.worker_lease w),
  'batches',(select coalesce(jsonb_agg(x.b order by x.created_at desc),'[]'::jsonb) from (
    select b.created_at,jsonb_build_object('id',b.id,'created_at',b.created_at,'trigger',b.trigger,
     'actor_name',(select name from public.profiles where id=b.actor_id),'config_version',b.config_version,
     'batch_size',b.batch_size,'assigned',b.assigned,'status',b.status,'reason',b.reason,
     'not_receiving',(select count(*) from jsonb_array_elements(coalesce(b.receivers,'[]'::jsonb)) r where not (r->>'can_receive')::boolean),
     'allocation',(select coalesce(jsonb_agg(a.v||jsonb_build_object('name',p.name) order by a.o),'[]'::jsonb)
      from jsonb_array_elements(b.allocation) with ordinality a(v,o) left join public.profiles p on p.id::text=a.v->>'agent_id')) b
    from crm_private.auto_assign_batches b order by b.created_at desc limit 10) x));
end $$;

-- A setting before saving: one batch's shares from the percentages (091),
-- and (update 100) who could receive now under the limits given and the
-- next batch now.
drop function if exists public.auto_assign_preview(uuid,integer,jsonb,text);
create or replace function public.auto_assign_preview(p_actor uuid,p_batch integer,p_rules jsonb,p_scope text,p_capacity jsonb default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_problem text;s record;v_recv jsonb;
begin
 perform public.accounts_admin(p_actor);
 if p_scope is null or p_scope not in ('new','backlog') then raise exception 'Choose which leads to include' using errcode='22023';end if;
 v_problem=coalesce(public.auto_assign_problem(p_batch,p_rules),public.auto_assign_capacity_problem(p_capacity));
 if v_problem is not null then raise exception 'Choose valid settings: %',v_problem using errcode='22023';end if;
 select * into s from crm_private.auto_assign_settings where id;
 v_recv=public.auto_assign_receivers((select jsonb_agg(r-'balance' order by o) from jsonb_array_elements(p_rules) with ordinality x(r,o)),
  coalesce((p_capacity->>'protection')::boolean,s.protection),coalesce((p_capacity->>'uncalled_cap')::integer,s.uncalled_cap),
  coalesce((p_capacity->>'open_cap')::integer,s.open_cap),coalesce((p_capacity->>'daily_cap')::integer,s.daily_cap));
 return jsonb_build_object('agents',public.auto_assign_plan(p_batch,
   (select jsonb_agg(r-'balance' order by o) from jsonb_array_elements(p_rules) with ordinality x(r,o)))->'agents',
  'counts',public.auto_assign_counts(p_scope,case when s.state='off' then null else s.active_since end,p_batch),
  'receivers',(select coalesce(jsonb_agg(x||jsonb_build_object('name',p.name) order by o),'[]'::jsonb)
   from jsonb_array_elements(v_recv) with ordinality y(x,o) left join public.profiles p on p.id::text=x->>'agent_id'),
  'now',public.auto_assign_next(p_batch,v_recv)->'agents');
end $$;

-- Save the settings (091; the rule rows are removed with a WHERE clause,
-- 092). Update 100: p_capacity, the limits (null: unchanged).
drop function if exists public.auto_assign_save(uuid,integer,text,integer,text,jsonb,text);
create or replace function public.auto_assign_save(p_actor uuid,p_version integer,p_state text,p_batch integer,
 p_scope text,p_rules jsonb,p_request text,p_capacity jsonb default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare s record;v_problem text;
begin
 perform public.accounts_admin(p_actor);
 if p_state is null or p_state not in ('on','off','paused') or p_scope is null or p_scope not in ('new','backlog') then
  raise exception 'Choose valid settings' using errcode='22023';end if;
 v_problem=coalesce(public.auto_assign_problem(p_batch,p_rules),public.auto_assign_capacity_problem(p_capacity));
 if v_problem is not null then raise exception 'Choose valid settings: %',v_problem using errcode='22023';end if;
 select * into s from crm_private.auto_assign_settings where id for update;
 if p_version is distinct from s.version then
  raise exception 'Another administrator changed these settings after you opened them. Check them and save again.' using errcode='HA409';end if;
 delete from crm_private.auto_assign_rules where agent_id is not null;
 insert into crm_private.auto_assign_rules(agent_id,percent,position,balance)
  select (r->>'agent_id')::uuid,(r->>'percent')::numeric,o,0 from jsonb_array_elements(p_rules) with ordinality x(r,o);
 update crm_private.auto_assign_settings set version=s.version+1,state=p_state,batch_size=p_batch,scope=p_scope,
  active_since=case when p_state='on' and (s.state='off' or s.active_since is null) then now() else s.active_since end,
  updated_by=p_actor,updated_at=now(),failures=case when p_state='on' then 0 else failures end,
  last_error=case when p_state='on' then null else last_error end,
  protection=coalesce((p_capacity->>'protection')::boolean,protection),
  uncalled_cap=coalesce((p_capacity->>'uncalled_cap')::integer,uncalled_cap),
  open_cap=coalesce((p_capacity->>'open_cap')::integer,open_cap),
  daily_cap=coalesce((p_capacity->>'daily_cap')::integer,daily_cap),
  held_reason=null,held_since=null where id;
 insert into public.audit_log(actor_id,action,entity,request_id,metadata)
 values(p_actor,'lead.auto_assign_settings','leads',p_request,jsonb_build_object('version',s.version+1,'state',p_state,
  'batch_size',p_batch,'scope',p_scope,'agents',(select jsonb_agg(jsonb_build_object('agent_id',r->>'agent_id','percent',r->'percent'))
   from jsonb_array_elements(p_rules) r),
  'capacity',(select jsonb_build_object('protection',x.protection,'uncalled_cap',x.uncalled_cap,'open_cap',x.open_cap,'daily_cap',x.daily_cap)
   from crm_private.auto_assign_settings x where x.id)));
 return public.auto_assign_status(p_actor);
end $$;

-- One batch, if one is due (091). Update 100: only agents who can receive
-- now take leads, each within their room; when they can take fewer than a
-- batch, that many are assigned and the rest wait (held when none can).
create or replace function public.auto_assign_run(p_actor uuid,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare s record;v_actor uuid;v_since timestamptz;v_waiting integer;v_ids uuid[];v_rules jsonb;v_plan jsonb;
 v_batch uuid=gen_random_uuid();v_trigger text=case when p_actor is null then 'automatic' else 'manual' end;
 v_problem text;v_reason text;v_alloc jsonb;i integer;v_recv jsonb;v_room integer;v_n integer;v_hold text;v_take jsonb;v_summary jsonb;
begin
 perform pg_advisory_xact_lock(873420);
 if p_actor is not null then perform public.accounts_admin(p_actor);end if;
 select * into s from crm_private.auto_assign_settings where id for update;
 if s.state<>'on' then return jsonb_build_object('status',s.state,'more',false);end if;
 v_actor=coalesce(p_actor,s.updated_by);
 -- Update 100: the receiving agents' accounts first (disabling one waits
 -- for this batch), then every check on them.
 perform 1 from public.profiles p where p.id in (select r.agent_id from crm_private.auto_assign_rules r) order by p.id for share;
 select jsonb_agg(jsonb_build_object('agent_id',agent_id,'percent',percent,'balance',balance) order by position)
  into v_rules from crm_private.auto_assign_rules;
 v_problem=public.auto_assign_runs_despite(s.protection,public.auto_assign_problem(s.batch_size,v_rules));
 if v_problem is null and not exists(select 1 from public.profiles where id=v_actor and active and role='admin' and deleted_at is null) then
  v_problem='The administrator who saved the settings is no longer active: an administrator must review and save them';end if;
 -- A setting that no longer works stops until an administrator fixes it.
 if v_problem is not null then
  update crm_private.auto_assign_settings set state='error',failures=failures+1,last_error=left(v_problem,300),last_error_at=now() where id;
  insert into crm_private.auto_assign_batches(id,trigger,actor_id,config_version,batch_size,status,reason)
  values(v_batch,v_trigger,p_actor,s.version,s.batch_size,'failed',left(v_problem,300));
  return jsonb_build_object('status','failed','reason',v_problem,'more',false);
 end if;
 v_since=case when s.scope='new' then s.active_since end;
 select count(*) into v_waiting from public.auto_assign_pool(v_since);
 if v_waiting<s.batch_size then return jsonb_build_object('status','waiting','waiting',v_waiting,'more',false);end if;
 -- Update 100: who can receive now and how many each can take.
 v_recv=public.auto_assign_receivers(v_rules,s.protection,s.uncalled_cap,s.open_cap,s.daily_cap);
 select coalesce(jsonb_agg(jsonb_build_object('agent_id',x->'agent_id','can_receive',x->'can_receive','reasons',x->'reasons',
   'room',x->'room','effective_percent',x->'effective_percent') order by o),'[]'::jsonb)
  into v_summary from jsonb_array_elements(v_recv) with ordinality y(x,o);
 if s.protection then
  select coalesce(sum((x->>'room')::integer) filter(where (x->>'can_receive')::boolean),0) into v_room from jsonb_array_elements(v_recv) x;
 else v_room=s.batch_size;end if;
 if v_room<=0 then
  -- Nobody can take a lead now: the leads wait in the pool, oldest first.
  v_hold=case when exists(select 1 from jsonb_array_elements(v_recv) x where jsonb_array_length(x->'reasons')>0
    and not exists(select 1 from jsonb_array_elements_text(x->'reasons') w where w not in ('uncalled_cap','open_cap','daily_cap')))
   then 'receivers_full' else 'no_eligible_receiver' end;
  update crm_private.auto_assign_settings set held_reason=v_hold,held_since=coalesce(held_since,now())
   where id and held_reason is distinct from v_hold;
  return jsonb_build_object('status','held','hold',v_hold,'waiting',v_waiting,'receivers',v_summary,'more',false,
   'reason',case v_hold when 'receivers_full'
    then 'Every agent who can receive is at a limit (not called yet, open or received today): the leads wait, oldest first, until one has room.'
    else 'No agent in the settings can receive now (not active enough, on leave, off or held): the leads wait, oldest first.' end);
 end if;
 v_n=least(s.batch_size,v_room);
 -- The oldest leads, locked, then checked again: none taken in between.
 select array_agg(x.id order by x.created_at,x.id) into v_ids from (select p.id,p.created_at from public.auto_assign_pool(v_since) p
  order by p.created_at,p.id limit v_n) x;
 perform 1 from public.leads where id=any(v_ids) order by id for update;
 if (select count(*) from public.auto_assign_pool(v_since) p where p.id=any(v_ids))<>v_n then
  insert into crm_private.auto_assign_batches(id,trigger,actor_id,config_version,batch_size,status,reason)
  values(v_batch,v_trigger,p_actor,s.version,s.batch_size,'skipped','Leads changed while the batch was prepared; it is tried again next time');
  return jsonb_build_object('status','skipped','more',false);
 end if;
 -- The saved percentages, rescaled among the agents who can receive.
 v_plan=public.auto_assign_next(v_n,v_recv)->'plan';
 select jsonb_agg(jsonb_build_object('agent_id',r->>'agent_id','count',coalesce((a->>'count')::integer,0),'percent',r->'percent') order by o)
  into v_alloc from jsonb_array_elements(v_rules) with ordinality x(r,o)
  left join jsonb_array_elements(v_plan->'agents') a on a->>'agent_id'=r->>'agent_id';
 -- All of the batch or none of it.
 begin
  for i in 1..v_n loop
   perform public.assign_lead(v_ids[i],v_actor,(v_plan->'sequence'->>(i-1))::uuid,'job:auto-assign:'||v_batch);
  end loop;
  -- A balance stays between -1 and 1: an agent who could not take their
  -- share is owed at most one lead, never a burst later.
  update crm_private.auto_assign_rules r set balance=greatest(-1,least(1,(a->>'balance')::numeric))
   from jsonb_array_elements(v_plan->'agents') a where r.agent_id=(a->>'agent_id')::uuid;
  insert into crm_private.auto_assign_batches(id,trigger,actor_id,config_version,batch_size,assigned,allocation,lead_ids,status,receivers)
  values(v_batch,v_trigger,p_actor,s.version,s.batch_size,v_n,v_alloc,v_ids,'assigned',v_summary);
  update crm_private.auto_assign_settings set last_batch_at=now(),failures=0,last_error=null,last_error_at=null,
   held_reason=null,held_since=null where id;
  insert into public.audit_log(actor_id,action,entity,request_id,metadata)
  values(v_actor,'lead.auto_assigned','leads','job:auto-assign:'||v_batch,jsonb_build_object('batch_id',v_batch,
   'trigger',v_trigger,'request',p_request,'config_version',s.version,'batch_size',s.batch_size,'assigned',v_n,
   'allocation',v_alloc,'receivers',v_summary));
 exception when others then
  v_reason=case sqlstate when '42501' then 'The administrator who saved the settings may no longer assign leads'
   when 'P0002' then 'A lead changed while the batch was being assigned'
   else 'The CRM could not assign the batch (code '||sqlstate||')' end;
  update crm_private.auto_assign_settings set failures=failures+1,last_error=v_reason,last_error_at=now(),
   state=case when failures+1>=3 then 'error' else state end where id;
  insert into crm_private.auto_assign_batches(id,trigger,actor_id,config_version,batch_size,status,reason)
  values(v_batch,v_trigger,p_actor,s.version,s.batch_size,'failed',v_reason);
  return jsonb_build_object('status','failed','reason',v_reason,'more',false);
 end;
 return jsonb_build_object('status','assigned','batch_id',v_batch,'assigned',v_n,'allocation',v_alloc,'receivers',v_summary,
  'capped',v_n<s.batch_size,'more',v_waiting-v_n>=s.batch_size and (not s.protection or v_room-v_n>0));
end $$;

-- ------------------------------------------- administrators' exceptions
-- Every active agent, for both systems: eligible or why not, the facts,
-- the limits and the current exceptions. Agent ids, names and counts only.
create or replace function public.receiver_eligibility_list(p_actor uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare s record;sh record;v_sh boolean;v_ids uuid[];
begin
 perform public.accounts_admin(p_actor);
 select * into s from crm_private.auto_assign_settings where id;
 select * into sh from crm_private.shuffle_settings where id;
 v_sh=found;
 select coalesce(array_agg(p.id),'{}') into v_ids from public.profiles p
  where p.role='agent' and ((p.active and p.deleted_at is null)
   or exists(select 1 from crm_private.auto_assign_rules r where r.agent_id=p.id));
 return jsonb_build_object('generated_at',now(),
  'policy',(select jsonb_object_agg(x.purpose,to_jsonb(x)-'purpose'-'updated_at') from crm_private.receiver_policy x),
  'capacity',jsonb_build_object('protection',s.protection,'uncalled_cap',s.uncalled_cap,'open_cap',s.open_cap,'daily_cap',s.daily_cap),
  'shuffle_capacity',case when not v_sh then null else jsonb_build_object('uncalled_cap',sh.uncalled_cap,'open_cap',sh.workload_cap,
   'daily_cap',sh.daily_cap,'agent_daily_shuffle_cap',sh.agent_daily_shuffle_cap) end,
  'agents',(select coalesce(jsonb_agg(jsonb_build_object('agent_id',p.id,'name',p.name,'uid',p.uid,
    'team',(select t.name from public.team_members m join public.teams t on t.id=m.team_id where m.agent_id=p.id and m.left_at is null limit 1),
    'in_auto_assign',exists(select 1 from crm_private.auto_assign_rules r where r.agent_id=p.id),
    'in_shuffle',v_sh and (jsonb_array_length(sh.receivers)=0 or exists(select 1 from jsonb_array_elements(sh.receivers) e where e->>'agent_id'=p.id::text)),
    'load',jsonb_build_object('open_leads',ld.open_leads,'uncalled',ld.uncalled,'received_today',ld.received_today),
    'assign',to_jsonb(a)-'agent_id','shuffle',to_jsonb(b)-'agent_id') order by lower(p.name),p.id),'[]'::jsonb)
   from public.profiles p
   join public.receiver_eligibility('assign',v_ids) a on a.agent_id=p.id
   join public.receiver_eligibility('shuffle',v_ids) b on b.agent_id=p.id
   join public.receiver_load(v_ids) ld on ld.agent_id=p.id),
  'exceptions',(select coalesce(jsonb_agg(jsonb_build_object('id',e.id,'agent_id',e.agent_id,'agent_name',p.name,'kind',e.kind,
    'purpose',e.purpose,'reason',e.reason,'starts_at',e.starts_at,'expires_at',e.expires_at,'created_at',e.created_at,
    'created_by_name',(select c.name from public.profiles c where c.id=e.created_by)) order by e.expires_at,e.id),'[]'::jsonb)
   from crm_private.receiver_exceptions e join public.profiles p on p.id=e.agent_id
   where e.revoked_at is null and e.expires_at>now()));
end $$;

-- Activate or hold one active agent for 1 to 14 days, with a reason. A new
-- exception of the same kind replaces the current one (both audited).
create or replace function public.receiver_exception_save(p_actor uuid,p_agent uuid,p_kind text,p_purpose text,
 p_days integer,p_reason text,p_request text default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_id uuid;v_until timestamptz;v_old uuid[];
begin
 perform public.accounts_admin(p_actor);
 if p_kind is null or p_kind not in ('activate','hold') then raise exception 'Choose activate or hold' using errcode='22023';end if;
 if p_purpose is null or p_purpose not in ('assign','shuffle','both') then
  raise exception 'Choose Auto Assignment, Auto Shuffle or both' using errcode='22023';end if;
 if p_days is null or p_days not between 1 and 14 then raise exception 'Choose 1 to 14 days' using errcode='22023';end if;
 if p_reason is null or length(btrim(p_reason)) not between 5 and 300 then
  raise exception 'Choose a reason of 5 to 300 characters' using errcode='22023';end if;
 -- Never for a disabled account (and it stays active until this is saved).
 perform 1 from public.profiles where id=p_agent and role='agent' and active and deleted_at is null for share;
 if not found then raise exception 'Choose an active agent: a disabled account cannot receive leads' using errcode='22023';end if;
 v_until=now()+make_interval(days=>p_days);
 with x as (update crm_private.receiver_exceptions set revoked_at=now(),revoked_by=p_actor,revoke_reason='Replaced by a new exception'
  where agent_id=p_agent and kind=p_kind and revoked_at is null and expires_at>now() returning id)
 select coalesce(array_agg(x.id),'{}') into v_old from x;
 insert into crm_private.receiver_exceptions(agent_id,kind,purpose,reason,expires_at,created_by)
 values(p_agent,p_kind,p_purpose,btrim(p_reason),v_until,p_actor) returning id into v_id;
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
 values(p_actor,'receiver.exception_saved','profiles',p_agent::text,p_request,jsonb_build_object('exception_id',v_id,
  'kind',p_kind,'purpose',p_purpose,'days',p_days,'expires_at',v_until,'reason',btrim(p_reason),'replaced',to_jsonb(v_old)));
 return public.receiver_eligibility_list(p_actor);
end $$;

create or replace function public.receiver_exception_end(p_actor uuid,p_id uuid,p_request text default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare e record;
begin
 perform public.accounts_admin(p_actor);
 update crm_private.receiver_exceptions set revoked_at=now(),revoked_by=p_actor,revoke_reason='Ended by an administrator'
  where id=p_id and revoked_at is null and expires_at>now() returning * into e;
 if not found then raise exception 'Choose a current exception: this one has already ended' using errcode='P0002';end if;
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
 values(p_actor,'receiver.exception_ended','profiles',e.agent_id::text,p_request,jsonb_build_object('exception_id',e.id,
  'kind',e.kind,'purpose',e.purpose,'expires_at',e.expires_at));
 return public.receiver_eligibility_list(p_actor);
end $$;

-- ------------------------------------------------------- every assignment
-- With the receiving limits on, every lead given to an agent (by an
-- administrator, a Team Lead, an import, Auto Assignment or a job) goes to
-- an agent who can receive now: Auto Assignment's policy and limits. Every
-- assignment goes through handover_lead under the assignment lock, which
-- asks receiver_take (checked edit below). Within one request an agent's
-- room is worked out once and then counted down (a setting local to the
-- transaction), so a request of 500 leads costs one check per agent.

-- The agent's room now: null with the limits off (no limit), 0 when they
-- cannot receive.
create or replace function public.receiver_room(p_agent uuid) returns integer
language plpgsql volatile security definer set search_path='' as $$
declare s record;v_key text='hd.recv_'||replace(p_agent::text,'-','');v_c jsonb;v_r jsonb;
begin
 select x.protection,x.uncalled_cap,x.open_cap,x.daily_cap into s from crm_private.auto_assign_settings x where x.id;
 if not coalesce(s.protection,false) or p_agent is null then return null;end if;
 v_c=nullif(current_setting(v_key,true),'')::jsonb;
 if v_c is null then
  v_r=public.auto_assign_receivers(jsonb_build_array(jsonb_build_object('agent_id',p_agent,'percent',100)),
   true,s.uncalled_cap,s.open_cap,s.daily_cap)->0;
  v_c=jsonb_build_object('room',case when (v_r->>'can_receive')::boolean then coalesce((v_r->>'room')::integer,0) else 0 end,
   'reasons',coalesce(v_r->'reasons','["disabled"]'::jsonb),'uncalled',v_r->'uncalled','open_leads',v_r->'open_leads',
   'received_today',v_r->'received_today');
  v_c=v_c||jsonb_build_object('initial',v_c->'room');
  perform set_config(v_key,v_c::text,true);
 end if;
 return (v_c->>'room')::integer;
end $$;

-- p_agent is about to receive p_lead: refused (HC409, the agent and why in
-- plain words) when they cannot; otherwise their room for this request is
-- one less. A lead already theirs, or the limits off: nothing to check.
create or replace function public.receiver_take(p_agent uuid,p_lead uuid) returns void
language plpgsql volatile security definer set search_path='' as $$
declare v_room integer;v_key text='hd.recv_'||replace(p_agent::text,'-','');v_c jsonb;s record;v_name text;v_words text;
begin
 if p_agent is null or exists(select 1 from public.leads where id=p_lead and assigned_agent=p_agent) then return;end if;
 v_room=public.receiver_room(p_agent);
 if v_room is null then return;end if;
 v_c=current_setting(v_key)::jsonb;
 if v_room>0 then
  perform set_config(v_key,jsonb_set(v_c,'{room}',to_jsonb(v_room-1))::text,true);
  return;
 end if;
 select coalesce(p.name,'This agent') into v_name from public.profiles p where p.id=p_agent;
 v_name=coalesce(v_name,'This agent');
 if (v_c->>'initial')::integer>0 then
  raise exception 'Choose another agent or fewer leads: % can take % more lead% now (receiving limits).',
   v_name,v_c->>'initial',case when v_c->>'initial'='1' then '' else 's' end using errcode='HC409';
 end if;
 select x.uncalled_cap,x.open_cap,x.daily_cap into s from crm_private.auto_assign_settings x where x.id;
 select string_agg(case w
   when 'disabled' then 'account disabled'
   when 'leave' then 'on approved leave'
   when 'day_off' then 'not a working day in their shift'
   when 'hold' then 'held by an administrator'
   when 'no_history' then 'no lead work to judge yet'
   when 'inactive' then 'not enough saved call outcomes on recent working days'
   when 'not_recent' then 'no saved call outcome or check-in today or on their previous working day'
   when 'uncalled_cap' then (v_c->>'uncalled')||' leads not called yet (limit '||s.uncalled_cap||')'
   when 'open_cap' then (v_c->>'open_leads')||' open leads (limit '||s.open_cap||')'
   when 'daily_cap' then (v_c->>'received_today')||' leads received today (limit '||s.daily_cap||')'
   else w end,'; ' order by o) into v_words
  from jsonb_array_elements_text(v_c->'reasons') with ordinality x(w,o);
 raise exception 'Choose another agent: % cannot receive leads now (%).%',v_name,coalesce(v_words,'receiving limits'),
  case when v_c->'reasons' ?| array['no_history','inactive','not_recent']
   then ' An administrator can activate them in Auto Assign Settings, Receiving eligibility.' else '' end
  using errcode='HC409';
end $$;

-- A planned assignment (Assign to agents' preview): each agent who would
-- get more leads than they can receive now, with why. Nothing with the
-- limits off. p_counts: [{agent_id, count}], the leads each would get.
create or replace function public.receiver_assign_check(p_actor uuid,p_counts jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare s record;
begin
 perform public.accounts_admin(p_actor);
 select x.protection,x.uncalled_cap,x.open_cap,x.daily_cap into s from crm_private.auto_assign_settings x where x.id;
 if not coalesce(s.protection,false) then return jsonb_build_object('protection',false,'refused','[]'::jsonb);end if;
 if jsonb_typeof(p_counts) is distinct from 'array' or jsonb_array_length(p_counts)>50 then
  raise exception 'Choose 1 to 50 agents' using errcode='22023';end if;
 return jsonb_build_object('protection',true,
  'caps',jsonb_build_object('uncalled_cap',s.uncalled_cap,'open_cap',s.open_cap,'daily_cap',s.daily_cap),
  'refused',(select coalesce(jsonb_agg(y.r||jsonb_build_object('name',p.name,'count',c.n) order by p.name,c.id),'[]'::jsonb)
   from (select (x->>'agent_id')::uuid id,sum((x->>'count')::integer)::integer n from jsonb_array_elements(p_counts) x
     where (x->>'count')::integer>0 group by 1) c
   cross join lateral (select public.auto_assign_receivers(jsonb_build_array(jsonb_build_object('agent_id',c.id,'percent',100)),
     true,s.uncalled_cap,s.open_cap,s.daily_cap)->0 r) y
   left join public.profiles p on p.id=c.id
   where not coalesce((y.r->>'can_receive')::boolean,false) or coalesce((y.r->>'room')::integer,0)<c.n));
end $$;

-- ------------------------------------------------------------ checked edits
-- Auto Shuffle (099) dry run: a receiving agent must also pass the shared
-- policy with Auto Shuffle's thresholds. As in updates 061 to 099: each
-- text must appear exactly once, or the update stops and changes nothing.
-- On a rerun the edited text is found and left alone.
do $patch$
declare item record;body text;n integer;
begin
 for item in select * from (values
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$ r_leave boolean[];r_off boolean[];r_alloc integer[];$t$,
   $t$ r_leave boolean[];r_off boolean[];r_alloc integer[];r_ok boolean[];r_why jsonb[];b_inactive boolean;$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$ r_alloc=array_fill(0,array[coalesce(cardinality(r_ids),0)]);$t$,
   $t$ r_alloc=array_fill(0,array[coalesce(cardinality(r_ids),0)]);
 -- Update 100: the shared receiving policy, Auto Shuffle thresholds.
 if coalesce(cardinality(r_ids),0)>0 then
  select array_agg(coalesce(e.eligible,false) order by g.n),array_agg(to_jsonb(coalesce(e.reasons,array['disabled'])) order by g.n)
   into r_ok,r_why from unnest(r_ids) with ordinality g(id,n) left join public.receiver_eligibility('shuffle',r_ids) e on e.agent_id=g.id;
 end if;$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$b_prev=false;b_leave=false;b_off=false;b_cap=false;b_day=false;$t$,
   $t$b_prev=false;b_leave=false;b_off=false;b_cap=false;b_day=false;b_inactive=false;$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$    if r_off[ix] then b_off=true;continue;end if;$t$,
   $t$    if r_off[ix] then b_off=true;continue;end if;
    -- Update 100: not active enough, held, or no history yet.
    if not r_ok[ix] then b_inactive=true;continue;end if;$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$case when b_cap then 'capacity' end]) x where x is not null);$t$,
   $t$case when b_cap then 'capacity' end,case when b_inactive then 'not_eligible' end]) x where x is not null);$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$'on_leave',r_leave[g.n],'day_off',r_off[g.n]) order by g.n)$t$,
   $t$'on_leave',r_leave[g.n],'day_off',r_off[g.n],'eligible',r_ok[g.n],'reasons',r_why[g.n]) order by g.n)$t$),
  -- Every assignment (022, Team Leads since 098): with the receiving limits
  -- on, only an agent who can receive now gets the lead.
  ('public.handover_lead(uuid,uuid,uuid,text)',
   $t$  recipient=coalesce(p_owner,p_actor);$t$,
   $t$  -- Update 100: with the receiving limits on, only an agent who can
  -- receive now gets the lead; removing an agent is never refused.
  if p_owner is not null then perform public.receiver_take(p_owner,p_lead);end if;
  recipient=coalesce(p_owner,p_actor);$t$),
  -- The CRM's own choice of agent (assign_lead with no agent, as the
  -- stale-lead job): only agents who can receive.
  ('public.assign_lead_023(uuid,uuid,uuid,text)',
   $t$group by p.id order by max(a.created_at) nulls first,p.id limit 1;$t$,
   $t$group by p.id
      -- Update 100: with the receiving limits on, only an agent who can receive.
      having public.receiver_room(p.id) is distinct from 0
      order by max(a.created_at) nulls first,p.id limit 1;$t$),
  ('public.assign_lead_023(uuid,uuid,uuid,text)',
   $t$if chosen is null then raise exception 'No active agent' using errcode='22023'; end if;$t$,
   $t$if chosen is null then raise exception 'No active agent%',case when exists(select 1 from crm_private.auto_assign_settings x
    where x.id and x.protection) then ' can receive leads now' else '' end using errcode='22023'; end if;$t$),
  -- Bulk assignment (030): round-robin takes the next agent in turn who can
  -- still receive; a lead an agent cannot receive is reported with why.
  ('public.assign_leads_bulk(uuid[],uuid,text,uuid,text)',
   $t$chosen=recipients[1+(rr_index%cardinality(recipients))];rr_index=rr_index+1;$t$,
   $t$-- Update 100: with the receiving limits on, the next agent in turn who
    -- can still receive.
    chosen=null;
    for turn in 1..cardinality(recipients) loop
     chosen=recipients[1+(rr_index%cardinality(recipients))];rr_index=rr_index+1;
     exit when public.receiver_room(chosen) is distinct from 0;
     chosen=null;
    end loop;
    if chosen is null then
     raise exception 'Choose fewer leads: no agent who can receive has room now (receiving limits).' using errcode='HC409';end if;$t$),
  ('public.assign_leads_bulk(uuid[],uuid,text,uuid,text)',
   $t$exception when sqlstate 'P0002' or sqlstate '22023' then$t$,
   $t$exception when sqlstate 'P0002' or sqlstate '22023' or sqlstate 'HC409' then$t$),
  ('public.assign_leads_bulk(uuid[],uuid,text,uuid,text)',
   $t$reason=case when sqlstate='P0002' then 'Lead not found' when$t$,
   $t$reason=case when sqlstate='P0002' then 'Lead not found' when sqlstate='HC409' then sqlerrm when$t$),
  -- Offboarding (022, 032) "share equally": the least busy of the agents
  -- who can receive now and still have room; when none has room for every
  -- lead, nothing moves (Keep with admin and one agent stay possible).
  ('public.offboard_agent(uuid,text,text,uuid,text,uuid,text,jsonb)',
   $t$      into loads from public.profiles p where p.active and p.role='agent' and p.id<>p_agent;$t$,
   $t$      into loads from public.profiles p where p.active and p.role='agent' and p.id<>p_agent
       -- Update 100: with the receiving limits on, only agents who can receive.
       and public.receiver_room(p.id) is distinct from 0;$t$),
  ('public.offboard_agent(uuid,text,text,uuid,text,uuid,text,jsonb)',
   $t$      raise exception 'No other active agents. Choose Keep with admin.' using errcode='22023'; end if;$t$,
   $t$      -- Update 100: with the receiving limits on, say so (409), not the
      -- Accounts page's general "check the account fields" error.
      if exists(select 1 from crm_private.auto_assign_settings x where x.id and x.protection) then
       raise exception 'Choose Keep with admin or one agent: no other agent can receive leads now (receiving limits).'
        using errcode='HC409';end if;
      raise exception 'No other active agents. Choose Keep with admin.' using errcode='22023'; end if;$t$),
  ('public.offboard_agent(uuid,text,text,uuid,text,uuid,text,jsonb)',
   $t$      select key::uuid,value::bigint into chosen,workload from jsonb_each_text(loads) order by value::bigint,key limit 1;$t$,
   $t$      -- Update 100: the least busy agent who still has room (limits on).
      select key::uuid,value::bigint into chosen,workload from jsonb_each_text(loads)
       where public.receiver_room(key::uuid) is distinct from 0 order by value::bigint,key limit 1;
      if chosen is null then raise exception 'Choose Keep with admin or one agent: the agents who can receive have no room for all of these leads now (receiving limits).'
       using errcode='HC409'; end if;$t$),
  -- Imports (014): an agent column naming someone who cannot receive now
  -- never stops the row: the lead is imported without an agent.
  ('public.import_leads(text,text,text,jsonb,uuid,text)',
   $t$        created=public.create_lead(r->'data',r->>'phone',p_actor,p_request);$t$,
   $t$        -- Update 100: an agent who cannot receive now does not stop the
        -- row: the lead is imported without an agent and waits in
        -- Unassigned, with a warning.
        begin
          created=public.create_lead(r->'data',r->>'phone',p_actor,p_request);
        exception when sqlstate 'HC409' then
          created=public.create_lead((r->'data')-'assigned_agent',r->>'phone',p_actor,p_request);
          r=jsonb_set(r,'{warnings}',coalesce(case when jsonb_typeof(r->'warnings')='array' then r->'warnings' end,'[]'::jsonb)
           ||jsonb_build_array('Imported without an agent: '||regexp_replace(sqlerrm,'^Choose another agent( or fewer leads)?: ','')));
        end;$t$)
 ) v(fn,old_text,new_text) loop
  body=pg_get_functiondef(item.fn::regprocedure);
  if position(item.new_text in body)>0 then continue;end if;
  n=(length(body)-length(replace(body,item.old_text,'')))/length(item.old_text);
  if n<>1 then
   raise exception 'Update 100 found an unexpected version of %: apply CRM updates up to 099 exactly.',item.fn;
  end if;
  execute replace(body,item.old_text,item.new_text);
 end loop;
end $patch$;

-- Browsers reach none of this: the server's service role calls the API
-- functions and checks the administrator first; the helpers are for the
-- database only. The API functions are volatile (PostgREST, update 048).
revoke all on function public.receiver_works_on(uuid,date),public.receiver_had_work(uuid,date),
 public.receiver_active_on(uuid,date),public.receiver_eligibility(text,uuid[],timestamptz),
 public.receiver_load(uuid[],timestamptz),public.auto_assign_receivers(jsonb,boolean,integer,integer,integer),
 public.auto_assign_next(integer,jsonb),public.auto_assign_pending(timestamptz),public.auto_assign_capacity_problem(jsonb),
 public.auto_assign_plan(integer,jsonb),public.auto_assign_runs_despite(boolean,text),
 public.receiver_room(uuid),public.receiver_take(uuid,uuid) from public,anon,authenticated,service_role;
revoke all on function public.auto_assign_status(uuid),
 public.auto_assign_preview(uuid,integer,jsonb,text,jsonb),public.auto_assign_save(uuid,integer,text,integer,text,jsonb,text,jsonb),
 public.auto_assign_run(uuid,text),public.receiver_eligibility_list(uuid),
 public.receiver_exception_save(uuid,uuid,text,text,integer,text,text),public.receiver_exception_end(uuid,uuid,text),
 public.receiver_assign_check(uuid,jsonb)
 from public,anon,authenticated;
grant execute on function public.auto_assign_status(uuid),
 public.auto_assign_preview(uuid,integer,jsonb,text,jsonb),public.auto_assign_save(uuid,integer,text,integer,text,jsonb,text,jsonb),
 public.auto_assign_run(uuid,text),public.receiver_eligibility_list(uuid),
 public.receiver_exception_save(uuid,uuid,text,text,integer,text,text),public.receiver_exception_end(uuid,uuid,text),
 public.receiver_assign_check(uuid,jsonb)
 to service_role;
notify pgrst,'reload schema';
commit;
