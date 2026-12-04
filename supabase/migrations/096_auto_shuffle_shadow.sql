-- Update 096: Smart Auto Shuffle, Phase 3 — settings and Shadow Mode preview.
--
-- Shadow Mode never changes a lead. This update adds no transfer function
-- for Auto Shuffle, no job and no trigger that moves leads: its preview only
-- reads and reports which leads WOULD move, to whom and why, and which are
-- left out and why. The only modes are off and shadow; live transfers need
-- a later, separately approved update.
--
-- Do Not Contact: a blocked lead can no longer move from one agent to
-- another (095 refused unassigned -> agent). Manual, bulk and automatic
-- assignment all refuse it. The one exception is an administrator moving
-- the Do Not Contact records of an employee who has left or been disabled
-- to an active agent, with a reason and confirmation (dnc_custody_transfer
-- below): the block, the masked number and the call refusals stay, no
-- first-call deadline or follow-up comes with it, and every lead moved is
-- recorded.
begin;
set local lock_timeout='5s';

-- Each Do Not Contact record moved by an administrator. Written only by
-- dnc_custody_transfer; the guard below lets a blocked lead change agent
-- only for a row written in the same transaction, for that lead, from that
-- agent to that agent.
create table if not exists crm_private.dnc_custody_transfers(
 id bigint generated always as identity primary key,
 lead_id uuid not null references public.leads(id) on delete cascade,
 from_agent uuid not null,
 to_agent uuid not null,
 actor_id uuid not null,
 reason text not null check (char_length(btrim(reason)) between 10 and 500),
 request_id text,
 txid bigint not null default txid_current(),
 created_at timestamptz not null default now());
create index if not exists dnc_custody_transfers_lead on crm_private.dnc_custody_transfers(lead_id,txid);
alter table crm_private.dnc_custody_transfers enable row level security;
revoke all on crm_private.dnc_custody_transfers from public,anon,authenticated;

create or replace function public.guard_contact_block_owner() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if new.assigned_agent is not null and new.assigned_agent is distinct from old.assigned_agent
  and public.lead_contact_blocked(new.id)
  and not exists(select 1 from crm_private.dnc_custody_transfers t where t.lead_id=new.id
   and t.from_agent=old.assigned_agent and t.to_agent=new.assigned_agent and t.txid=txid_current()) then
  raise exception 'HD-%: this customer asked not to be contacted (Do Not Contact). Clear the block before giving the lead to an agent.',
   lpad(new.lead_no::text,6,'0') using errcode='22023';
 end if;
 return new;
end $$;

-- A moved Do Not Contact record tells its new keeper nothing to call:
-- no "New lead assigned · first call due" message. Checked edit.
do $patch$
declare f oid;body text;
 old_text text:='if new.assigned_agent is not null then';
 new_text text:='if new.assigned_agent is not null and not exists(select 1 from crm_private.dnc_custody_transfers t where t.lead_id=new.id and t.txid=txid_current()) then';
begin
 select p.oid into strict f from pg_proc p where p.proname='notify_lead_owner' and p.pronamespace='public'::regnamespace;
 body=pg_get_functiondef(f);
 if position(new_text in body)>0 then return;end if;
 if (length(body)-length(replace(body,old_text,'')))/length(old_text)<>1 then
  raise exception 'Update 096 stopped: notify_lead_owner is not the expected version. Nothing was changed.';
 end if;
 execute replace(body,old_text,new_text);
end $patch$;

-- Bulk assignment named every refusal "Assignment unavailable"; a Do Not
-- Contact refusal now keeps its message (HD-number and what to do). Checked
-- edit, as in 061 to 095: the text must appear exactly once; a rerun finds
-- the new text and changes nothing.
do $patch$
declare f oid;body text;
 old_text text:='else ''Assignment unavailable; check the lead and active agents'' end;';
 new_text text:='when sqlerrm like ''HD-%asked not to be contacted%'' then sqlerrm else ''Assignment unavailable; check the lead and active agents'' end;';
begin
 select p.oid into strict f from pg_proc p where p.proname='assign_leads_bulk' and p.pronamespace='public'::regnamespace;
 body=pg_get_functiondef(f);
 if position(new_text in body)>0 then return;end if;
 if (length(body)-length(replace(body,old_text,'')))/length(old_text)<>1 then
  raise exception 'Update 096 stopped: assign_leads_bulk is not the expected version. Nothing was changed.';
 end if;
 execute replace(body,old_text,new_text);
end $patch$;

-- Meta: a selection with blocked leads still assigns nothing (one
-- transaction), but now names every blocked lead at once, before any
-- assignment, instead of stopping at the first. Checked edit.
do $patch$
declare f oid;body text;
 old_text text:='for target_lead in select l.id from public.active_leads l where l.id=any(p_leads) order by l.id loop';
 new_text text:='declare blocked text[];begin
  select array_agg(''HD-''||lpad(l.lead_no::text,6,''0'') order by l.lead_no) into blocked from public.leads l
   where l.id=any(p_leads) and public.lead_contact_blocked(l.id);
  if blocked is not null then
   raise exception ''%: this customer asked not to be contacted (Do Not Contact).% Remove blocked leads from the selection; nothing was assigned.'',
    blocked[1],case when cardinality(blocked)>1 then '' Also blocked: ''||array_to_string(blocked[2:],'', '')||''.'' else '''' end
    using errcode=''22023'';
  end if;
 end;
 for target_lead in select l.id from public.active_leads l where l.id=any(p_leads) order by l.id loop';
begin
 select p.oid into strict f from pg_proc p where p.proname='meta_assign' and p.pronamespace='public'::regnamespace;
 body=pg_get_functiondef(f);
 if position(new_text in body)>0 then return;end if;
 if (length(body)-length(replace(body,old_text,'')))/length(old_text)<>1 then
  raise exception 'Update 096 stopped: meta_assign is not the expected version. Nothing was changed.';
 end if;
 execute replace(body,old_text,new_text);
end $patch$;

-- One row of settings. Days are working days (work days, holidays and the
-- agent's approved leave excluded, as in 095).
create table if not exists crm_private.shuffle_settings(
 id boolean primary key default true check(id),
 mode text not null default 'off' check(mode in ('off','shadow')),
 never_worked_days smallint not null default 3 check(never_worked_days between 1 and 30),
 interested_days smallint not null default 5 check(interested_days between 1 and 30),
 missed_followup_days smallint not null default 6 check(missed_followup_days between 1 and 30),
 low_priority_days smallint not null default 2 check(low_priority_days between 1 and 30),
 low_priority_outcomes text[] not null default array['Busy','Number off','No answer']
  check(low_priority_outcomes <@ array['Busy','Number off','No answer']),
 max_rotations smallint not null default 2 check(max_rotations between 0 and 5),
 cooldown_hours smallint not null default 48 check(cooldown_hours between 0 and 720),
 allow_previous_agents boolean not null default false,
 daily_cap smallint not null default 20 check(daily_cap between 1 and 500),
 workload_cap integer not null default 300 check(workload_cap between 1 and 100000),
 receivers jsonb not null default '[]' check(jsonb_typeof(receivers)='array'),
 updated_by uuid, -- who saved last (no foreign key: people can be removed; the audit log keeps the history)
 updated_at timestamptz not null default now());
alter table crm_private.shuffle_settings drop constraint if exists shuffle_settings_updated_by_fkey;
insert into crm_private.shuffle_settings(id) values(true) on conflict do nothing;
alter table crm_private.shuffle_settings enable row level security;
revoke all on crm_private.shuffle_settings from public,anon,authenticated;

create or replace function public.shuffle_settings_get(p_actor uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v jsonb;
begin
 perform public.accounts_admin(p_actor);
 insert into crm_private.shuffle_settings(id) values(true) on conflict do nothing;
 select to_jsonb(s)-'id'-'updated_by'||jsonb_build_object(
   'updated_by_name',(select p.name from public.profiles p where p.id=s.updated_by),
   'agents',(select coalesce(jsonb_agg(jsonb_build_object('id',p.id,'name',p.name) order by p.name),'[]')
     from public.profiles p where p.role='agent' and p.active))
  into v from crm_private.shuffle_settings s where s.id;
 return v;
end $$;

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
-- gathers every assigned lead's facts (no per-lead queries); receivers are
-- then chosen in memory, lead by lead, oldest first. Rules, in order:
-- - Wrong number, Not interested and Closed lost are never moved: counted
--   for review;
-- - a customer commitment ahead keeps the lead: a pending follow-up still
--   due that the customer agreed to (set within 24 hours after an answered
--   call, or a verified customer-requested reschedule) or a site visit
--   scheduled ahead;
-- - a genuinely overdue follow-up: moved when overdue by the missed
--   follow-up days. Its due date is the effective one from 095: an internal
--   postponement never moves it later; a verified customer request does;
-- - otherwise (no follow-up, or only internal ones ahead) by outcome:
--   Interested with no meaningful contact (answered call, meaningful note,
--   completed visit), never worked (no saved outcome since the assignment),
--   or Busy / Number off / No answer as chosen.
-- Then Do Not Contact, protected, cooldown and rotation limits leave a lead
-- out, in that order, and so does having no eligible receiver: never the
-- current agent, one on approved leave today, an earlier agent of the lead
-- (unless allowed), or one at the daily or workload cap. Attendance
-- check-in is not required. Working days are counted as in 095 (work days,
-- holidays and the agent's approved leave), over at most the last 4 years.
-- Lists are paged; totals and counts cover every lead.
drop function if exists public.shuffle_preview(uuid,integer);
create or replace function public.shuffle_preview(p_actor uuid,p_move_page integer default 1,
 p_excluded_page integer default 1,p_page_size integer default 50) returns jsonb
language plpgsql security definer set search_path='' as $$
declare s crm_private.shuffle_settings;l record;ix integer;best integer;best_score numeric;sc numeric;reason text;
 r_ids uuid[];r_names text[];r_pct numeric[];r_open integer[];r_today integer[];r_leave boolean[];r_alloc integer[];
 page_size integer=least(greatest(coalesce(p_page_size,50),1),200);
 move_page integer=least(greatest(coalesce(p_move_page,1),1),100000);
 excluded_page integer=least(greatest(coalesce(p_excluded_page,1),1),100000);
 moves jsonb='[]';excluded jsonb='[]';rule_counts jsonb='{}';reason_counts jsonb='{}';review jsonb='{}';
 scanned integer=0;commitments integer=0;n_moves integer=0;n_excluded integer=0;
 day_start timestamptz=date_trunc('day',now() at time zone 'Asia/Karachi') at time zone 'Asia/Karachi';
 today date=(now() at time zone 'Asia/Karachi')::date;
begin
 perform public.accounts_admin(p_actor);
 insert into crm_private.shuffle_settings(id) values(true) on conflict do nothing;
 select * into s from crm_private.shuffle_settings where id;
 select array_agg(x.id order by x.name,x.id),array_agg(x.name order by x.name,x.id),array_agg(x.percent order by x.name,x.id),
  array_agg(x.open_leads order by x.name,x.id),array_agg(x.today_received order by x.name,x.id),array_agg(x.on_leave order by x.name,x.id)
 into r_ids,r_names,r_pct,r_open,r_today,r_leave
 from (select p.id,p.name,coalesce((e.e->>'percent')::numeric,1) percent,coalesce(o.n,0)::integer open_leads,
   coalesce(t.n,0)::integer today_received,
   exists(select 1 from public.attendance_leave_requests q where q.user_id=p.id and q.status='approved'
    and today between q.start_date and q.end_date) on_leave
  from public.profiles p
  left join lateral (select e from jsonb_array_elements(s.receivers) e where (e->>'agent_id')::uuid=p.id) e on true
  left join (select le.assigned_agent a,count(*) n from public.leads le where le.assigned_agent is not null
   and le.deleted_at is null and le.status not in ('won','lost') group by 1) o on o.a=p.id
  left join (select a.agent_id a,count(*) n from public.assignments a where a.created_at>=day_start group by 1) t on t.a=p.id
  where p.role='agent' and p.active and (jsonb_array_length(s.receivers)=0 or e.e is not null)) x;
 r_alloc=array_fill(0,array[coalesce(cardinality(r_ids),0)]);
 for l in
  with base as materialized (
   select le.id,le.lead_no,le.name,le.assigned_agent agent,p.name agent_name,
    coalesce(le.assigned_at,(select max(a.created_at) from public.assignments a
     where a.lead_id=le.id and a.agent_id=le.assigned_agent),le.created_at) since
   from public.leads le join public.profiles p on p.id=le.assigned_agent
   where le.assigned_agent is not null and le.deleted_at is null and le.status not in ('won','lost')),
  asg as (
   select a.lead_id,max(a.created_at) last_assigned,count(*) filter (where a.reason='auto_shuffle') rotations,
    array_agg(distinct a.agent_id) filter (where a.agent_id is not null) prev
   from public.assignments a where a.lead_id in (select id from base) group by a.lead_id),
  cl as (
   select distinct on (c.lead_id) c.lead_id,c.outcome
   from public.calls c join base b on b.id=c.lead_id and c.agent_id=b.agent and c.created_at>=b.since
   where c.outcome is not null order by c.lead_id,c.started_at desc,c.created_at desc,c.id desc),
  ca as (
   select c.lead_id,max(c.started_at) filter (where c.outcome is not null) last_outcome_at,
    max(c.started_at) filter (where c.status='completed') last_completed
   from public.calls c join base b on b.id=c.lead_id and c.agent_id=b.agent and c.created_at>=b.since
   group by c.lead_id),
  nt as (
   select n.lead_id,max(n.created_at) last_note
   from public.notes n join base b on b.id=n.lead_id and n.agent_id=b.agent and n.created_at>=b.since
   where public.meaningful_note(n.body) group by n.lead_id),
  vs as (
   select v.lead_id,max(v.updated_at) filter (where v.status='completed' and v.updated_at>=b.since) last_visit,
    bool_or(v.status='scheduled' and v.scheduled_at>=now()) visit_ahead
   from public.visits v join base b on b.id=v.lead_id group by v.lead_id),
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
  eff as (
   select fu.lead_id,coalesce(ed.due,fu.due_at) due,
    coalesce(ed.verified,false) or exists(select 1 from public.calls c where c.lead_id=fu.lead_id and c.status='completed'
     and c.started_at between fu.created_at-interval '24 hours' and fu.created_at+interval '5 minutes') customer
   from fu left join ed on ed.followup_id=fu.id),
  fl as (
   select e.lead_id,min(e.due) filter (where e.due<now()) overdue_due,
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
   select b.*,cl.outcome last_outcome,ca.last_outcome_at,greatest(ca.last_completed,nt.last_note,vs.last_visit) last_contact,
    coalesce(vs.visit_ahead,false) or coalesce(fl.commitment,false) commitment,fl.overdue_due,
    dn.id is not null dnc,pr.lead_id is not null protected,asg.last_assigned,coalesce(asg.rotations,0) rotations,
    coalesce(asg.prev,'{}') prev
   from base b left join cl on cl.lead_id=b.id left join ca on ca.lead_id=b.id left join nt on nt.lead_id=b.id
    left join vs on vs.lead_id=b.id left join fl on fl.lead_id=b.id left join dn on dn.id=b.id
    left join pr on pr.lead_id=b.id left join asg on asg.lead_id=b.id),
  kinds as (
   select f.*,kd.kind,
    case kd.kind when 'missed_followup' then f.overdue_due
     when 'interested' then coalesce(f.last_contact,f.last_outcome_at,f.since)
     when 'never_worked' then f.since
     when 'low_priority' then coalesce(greatest(f.last_contact,f.last_outcome_at),f.since) end from_at
   from facts f cross join lateral (select case
     when f.last_outcome in ('Wrong number','Not interested','Closed lost') then 'review'
     when f.commitment then 'commitment'
     when f.overdue_due is not null then 'missed_followup'
     when f.last_outcome='Interested' then 'interested'
     when f.last_outcome is null then 'never_worked'
     when f.last_outcome=any(s.low_priority_outcomes) then 'low_priority' end kind) kd),
  -- Working days as working_days_between (095), from one calendar per agent.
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
   select k.*,case when k.from_at is null or k.from_at>=now() then 0
     else coalesce(c2.cum,0)-coalesce(c1.cum,0) end days
   from kinds k cross join bounds bd
   left join acal c1 on c1.agent=k.agent and c1.d=greatest((k.from_at at time zone 'Asia/Karachi')::date,bd.lo)
   left join acal c2 on c2.agent=k.agent
    and c2.d=least(today,greatest((k.from_at at time zone 'Asia/Karachi')::date,bd.lo)+730))
  select t.id,t.lead_no,t.name,t.agent,t.agent_name,t.kind,t.days,t.prev,t.last_outcome,
   case when t.kind in ('missed_followup','interested','never_worked','low_priority')
    and t.days>=case t.kind when 'missed_followup' then s.missed_followup_days when 'interested' then s.interested_days
     when 'never_worked' then s.never_worked_days else s.low_priority_days end then t.kind end rule,
   case when t.dnc then 'do_not_contact' when t.protected then 'protected'
    when t.last_assigned>now()-make_interval(hours=>s.cooldown_hours) then 'cooldown'
    when t.rotations>=s.max_rotations then 'max_rotations' end pre_reason
  from timed t order by t.since,t.lead_no
 loop
  scanned=scanned+1;
  if l.kind='review' then
   review=jsonb_set(review,array[l.last_outcome],to_jsonb(coalesce((review->>l.last_outcome)::integer,0)+1));
   continue;
  end if;
  if l.kind='commitment' then commitments=commitments+1;continue;end if;
  if l.rule is null then continue;end if;
  reason=l.pre_reason;best=null;best_score=null;
  if reason is null then
   for ix in 1..coalesce(cardinality(r_ids),0) loop
    continue when r_ids[ix]=l.agent or r_leave[ix] or (not s.allow_previous_agents and r_ids[ix]=any(l.prev))
     or r_today[ix]+r_alloc[ix]>=s.daily_cap or r_open[ix]+r_alloc[ix]>=s.workload_cap;
    sc=(r_alloc[ix]+1)/r_pct[ix];
    if best is null or sc<best_score or (sc=best_score and r_open[ix]<r_open[best]) then best=ix;best_score=sc;end if;
   end loop;
   if best is null then reason='no_eligible_receiver';end if;
  end if;
  if reason is null then
   r_alloc[best]=r_alloc[best]+1;n_moves=n_moves+1;
   rule_counts=jsonb_set(rule_counts,array[l.rule],to_jsonb(coalesce((rule_counts->>l.rule)::integer,0)+1));
   if n_moves>(move_page-1)*page_size and n_moves<=move_page*page_size then
    moves=moves||jsonb_build_object('lead_id',l.id,'lead_no',l.lead_no,'name',l.name,'rule',l.rule,'working_days',l.days,
     'from',jsonb_build_object('id',l.agent,'name',l.agent_name),'to',jsonb_build_object('id',r_ids[best],'name',r_names[best]));
   end if;
  else
   n_excluded=n_excluded+1;
   reason_counts=jsonb_set(reason_counts,array[reason],to_jsonb(coalesce((reason_counts->>reason)::integer,0)+1));
   if n_excluded>(excluded_page-1)*page_size and n_excluded<=excluded_page*page_size then
    excluded=excluded||jsonb_build_object('lead_id',l.id,'lead_no',l.lead_no,'name',l.name,'rule',l.rule,
     'reason',reason,'working_days',l.days,'from',jsonb_build_object('id',l.agent,'name',l.agent_name));
   end if;
  end if;
 end loop;
 return jsonb_build_object('mode',s.mode,'generated_at',now(),'changes_made',false,
  'settings',to_jsonb(s)-'id'-'updated_by',
  'totals',jsonb_build_object('scanned',scanned,'would_move',n_moves,'excluded',n_excluded,
   'commitments',commitments,'review',review),
  'rule_counts',rule_counts,'exclusion_counts',reason_counts,
  'page_size',page_size,'move_page',move_page,'excluded_page',excluded_page,
  'would_move',moves,'excluded',excluded,
  'distribution',(select coalesce(jsonb_agg(jsonb_build_object('agent_id',r_ids[g.n],'name',r_names[g.n],
    'percent',r_pct[g.n],'projected',r_alloc[g.n],'open_leads',r_open[g.n],'today_received',r_today[g.n],
    'on_leave',r_leave[g.n]) order by g.n),'[]'::jsonb) from generate_subscripts(r_ids,1) g(n)));
end $$;

-- Former employees (left: disabled or removal requested) who still hold
-- Do Not Contact records, and the active agents who can keep them.
create or replace function public.dnc_custody_overview(p_actor uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
 perform public.accounts_admin(p_actor);
 return jsonb_build_object(
  'former',(select coalesce(jsonb_agg(jsonb_build_object('id',y.id,'name',y.name,'records',y.n) order by y.name),'[]'::jsonb)
   from (select p.id,p.name,count(*)::integer n from public.profiles p
    join public.leads le on le.assigned_agent=p.id and le.deleted_at is null
    where p.role='agent' and (not p.active or p.deletion_requested_at is not null or p.deleted_at is not null)
     and public.lead_contact_blocked(le.id) group by p.id,p.name) y),
  'receivers',(select coalesce(jsonb_agg(jsonb_build_object('id',p.id,'name',p.name) order by p.name),'[]'::jsonb)
   from public.profiles p where p.role='agent' and p.active and p.deletion_requested_at is null and p.deleted_at is null));
end $$;

-- Moves every Do Not Contact record a former employee still holds to one
-- active agent. Administrators only, with a reason and the word TRANSFER.
-- Records only: the block stays, pending follow-ups and scheduled visits
-- are cancelled (kept in history), and there is no first-call deadline.
create or replace function public.dnc_custody_transfer(p_actor uuid,p_from uuid,p_to uuid,p_reason text,
 p_confirm text,p_request text default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare ids uuid[];item uuid;n integer=0;
begin
 perform pg_advisory_xact_lock(873420);
 perform public.accounts_admin(p_actor);
 if p_confirm is distinct from 'TRANSFER' then
  raise exception 'Type TRANSFER to confirm moving these Do Not Contact records.' using errcode='22023';
 end if;
 if char_length(btrim(coalesce(p_reason,''))) not between 10 and 500 then
  raise exception 'Give a reason of 10 to 500 characters.' using errcode='22023';
 end if;
 perform 1 from public.profiles p where p.id=p_from and p.role='agent'
  and (not p.active or p.deletion_requested_at is not null or p.deleted_at is not null) for share;
 if not found then raise exception 'Choose an employee who has left or been disabled.' using errcode='22023';end if;
 perform 1 from public.profiles p where p.id=p_to and p.id<>p_from and p.role='agent' and p.active
  and p.deletion_requested_at is null and p.deleted_at is null for share;
 if not found then raise exception 'Choose an active agent to keep these records.' using errcode='22023';end if;
 select array_agg(le.id order by le.lead_no) into ids from public.leads le
  where le.assigned_agent=p_from and le.deleted_at is null and public.lead_contact_blocked(le.id);
 if ids is null then raise exception 'This employee holds no Do Not Contact records.' using errcode='22023';end if;
 perform set_config('hd.actor_id',p_actor::text,true);
 foreach item in array ids loop
  with gone as (update public.followups set status='cancelled' where lead_id=item and status='pending' returning id,agent_id)
  insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
   select p_actor,'followup.dnc_custody_cancelled','followups',gone.id::text,p_request,
    jsonb_build_object('lead_id',item,'user_id',gone.agent_id) from gone;
  with gone as (update public.visits set status='cancelled' where lead_id=item and status='scheduled' returning id,agent_id)
  insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
   select p_actor,'visit.dnc_custody_cancelled','visits',gone.id::text,p_request,
    jsonb_build_object('lead_id',item,'user_id',gone.agent_id) from gone;
  delete from public.reminders m using public.followups x
   where m.followup_id=x.id and x.lead_id=item and x.status='cancelled' and m.read_at is null;
  insert into crm_private.dnc_custody_transfers(lead_id,from_agent,to_agent,actor_id,reason,request_id)
   values(item,p_from,p_to,p_actor,btrim(p_reason),p_request);
  perform public.handover_lead(item,p_actor,p_to,p_request);
  update public.leads set call_due_at=null where id=item;
  update public.assignments set reason='dnc_custody',call_due_at=null
   where id=(select a.id from public.assignments a where a.lead_id=item order by a.created_at desc,a.id desc limit 1);
  n=n+1;
 end loop;
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
  values(p_actor,'dnc.custody_transferred','profiles',p_from::text,p_request,
   jsonb_build_object('from_agent',p_from,'to_agent',p_to,'reason',btrim(p_reason),'records',n,'lead_ids',to_jsonb(ids)));
 return jsonb_build_object('transferred',n,'from_agent',p_from,'to_agent',p_to);
end $$;

revoke all on function public.shuffle_settings_get(uuid),public.shuffle_settings_save(uuid,jsonb,text),
 public.shuffle_preview(uuid,integer,integer,integer),public.dnc_custody_overview(uuid),
 public.dnc_custody_transfer(uuid,uuid,uuid,text,text,text) from public,anon,authenticated;
grant execute on function public.shuffle_settings_get(uuid),public.shuffle_settings_save(uuid,jsonb,text),
 public.shuffle_preview(uuid,integer,integer,integer),public.dnc_custody_overview(uuid),
 public.dnc_custody_transfer(uuid,uuid,uuid,text,text,text) to service_role;
notify pgrst,'reload schema';
commit;
