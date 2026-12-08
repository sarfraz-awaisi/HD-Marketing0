-- Update 101: Auto Shuffle Live, and administrators' decisions on the review
-- list. Apply after 100. Safe to rerun. Applying it moves no lead and changes
-- no setting: the mode stays as saved (Off or Shadow) until an administrator
-- chooses Live, typing LIVE (owner decisions, 2026-12-08).
--
-- * Live mode. Once each CRM work day (not a holiday) the background job
--   autoShuffleLeads (only when JOBS_ENABLED names it) moves the leads the
--   dry run plans (099 and 100: the same rules, limits and receiving agents),
--   at most 100 per part and 10 parts a day, within the daily limits. The run
--   starts at the run time (default 10:00 Pakistan) and may start up to two
--   hours later (a worker restart), never after the first-call cutoff (the
--   CRM's closing time less its first-call grace). A day whose run did not
--   start in time is recorded as missed: there is no catch-up later that day.
--   It acts as the administrator who saved the settings, as Auto Assignment
--   does (091); if they can no longer make changes, the day's run is recorded
--   as failed with that reason and nothing moves. Run now (administrators,
--   while Live) works on CRM work days until the first-call cutoff. A run
--   that stops with an error is recorded (failed) and tried again a minute
--   later, at most three times a day.
-- * Every move is decided again at the moment it is made. The run plans,
--   locks the planned leads (a lead an agent is saving at that moment is
--   skipped, not waited for), plans again, and moves only a lead both plans
--   agree on, from the same agent, to the receiver the second plan chooses;
--   everything else stays with its agent, recorded with why. Every other
--   assignment (Auto Assignment, administrators' and Team Leads' moves,
--   offboarding) waits for the same assignment lock (022), and agents'
--   calls, follow-ups and visits wait for the lead's lock, so nothing the
--   second plan did not see can change the lead before it moves. Switching
--   Auto Shuffle off (or to Shadow) stops the moves still to come in a run.
-- * A move (public.shuffle_handover) never takes an open deal, a site visit
--   still marked scheduled (ahead or not resolved), or a Do Not Contact lead.
--   The earlier agent's pending follow-ups are cancelled by the fresh start
--   (067) and kept in history (cancelling is not completing); the new agent
--   gets one follow-up in their place, through crm_mutate as the
--   administrator: by their first-call deadline when one was overdue, or at
--   the earliest booked time otherwise, with an audit entry naming the
--   follow-ups it replaces. The dry run sends a lead with a visit still
--   marked scheduled after its time to the review list (visit_unresolved),
--   and a lead whose receivers' own shifts end before a first call could be
--   made waits for a later run (shift_ending).
-- * Each move goes through handover_lead, as an administrator's move: its
--   audit entry, the receiving limits of 100, the new agent's first-call
--   deadline and notification, the earlier agent's "No longer yours" view
--   (093). The assignment is marked auto_shuffle, which the rotation limit
--   and the daily limits count. A protected lead past its protected days
--   ends its protection (095's owner_changed entry).
-- * History: every run (scheduled, Run now, missed or failed, by whom) and
--   every planned move, moved or skipped with why. The job's heartbeat is
--   recorded as every other job's (026, 091).
-- * Undo, within 48 hours, by an administrator: each lead of the run goes
--   back to its earlier agent through the same handover (marked
--   shuffle_undo), unless anything happened since: it moved on, closed or
--   was deleted; a call, follow-up, visit, deal or note was recorded on it;
--   Do Not Contact or protection; the earlier agent is inactive, on leave
--   today, or no longer in the lead's team; or the receiving limits refuse.
--   Each lead kept is listed with why, for an administrator to review.
-- * Review list decisions, one lead or up to 200 at once, each checked
--   against the agent shown when the administrator chose it, and audited:
--   Close as Lost (a lost reason; refused with an open deal, a visit marked
--   scheduled, a follow-up booked ahead or a protection), Keep with its
--   agent for 1 to 30 days (a reason), or Move to an agent chosen by the
--   administrator (a reason; the same handover, marked shuffle_review).
--   Every lead not done is listed with why.
begin;
set local lock_timeout='5s';
do $$ begin
 if to_regprocedure('public.receiver_eligibility(text,uuid[],timestamptz)') is null
  or coalesce(position('Update 100' in pg_get_functiondef(to_regprocedure('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)'))),0)=0
  or to_regprocedure('public.handover_lead(uuid,uuid,uuid,text)') is null
  or to_regprocedure('public.advance_lead_status(uuid,text,uuid,text,text,text)') is null
  or to_regprocedure('public.crm_mutate(text,uuid,jsonb,uuid,text)') is null
  or to_regprocedure('public.followup_effective_due(uuid)') is null
  or to_regprocedure('public.first_call_due(timestamptz)') is null
  or to_regprocedure('public.employee_schedule_rule(uuid,date)') is null
  or to_regclass('crm_private.worker_lease') is null then
  raise exception 'Apply CRM updates up to 100 before update 101.';
 end if;
end $$;

-- ---------------------------------------------------------------- settings
alter table crm_private.shuffle_settings drop constraint if exists shuffle_settings_mode_check;
alter table crm_private.shuffle_settings add constraint shuffle_settings_mode_check check(mode in ('off','shadow','live'));
alter table crm_private.shuffle_settings
 add column if not exists run_at time not null default '10:00' check(run_at between '07:00' and '19:00');

-- The worker may report the new job (091's list, plus this one).
alter table public.job_heartbeats drop constraint if exists job_heartbeats_job_check,
 add constraint job_heartbeats_job_check check(job=any(array['deleteOldRecordings','reportInactiveLeadOwners',
  'leadResponseCheck','followUpReminders','missingOutcomeCheck','cleanupPropertyPhotos','cleanupKnowledgeFiles',
  'processMetaLeads','attendanceReconciliation','autoAssignLeads','autoShuffleLeads']));

-- ------------------------------------------------------------------ tables
create table if not exists crm_private.shuffle_runs(
 id uuid primary key default gen_random_uuid(),
 trigger text not null check(trigger in ('schedule','manual')),
 actor_id uuid references public.profiles(id) on delete set null,
 run_on date not null,
 part integer not null default 1 check(part>=1),
 status text not null,
 planned integer not null default 0 check(planned>=0),
 moved integer not null default 0 check(moved>=0),
 skipped integer not null default 0 check(skipped>=0),
 more boolean not null default false,
 reason text check(reason is null or length(reason)<=500),
 settings jsonb not null default '{}',
 summary jsonb not null default '{}',
 request_id text,
 created_at timestamptz not null default now(),
 undone_at timestamptz,
 undone_by uuid references public.profiles(id) on delete set null,
 undo_summary jsonb
);
-- missed: the scheduled run did not start in its window that day.
alter table crm_private.shuffle_runs drop constraint if exists shuffle_runs_status_check;
alter table crm_private.shuffle_runs add constraint shuffle_runs_status_check
 check(status in ('moved','nothing','skipped','failed','missed'));
-- One scheduled run (in parts) per Pakistan day.
create unique index if not exists shuffle_runs_schedule_part on crm_private.shuffle_runs(run_on,part) where trigger='schedule';
create index if not exists shuffle_runs_created on crm_private.shuffle_runs(created_at desc);

create table if not exists crm_private.shuffle_moves(
 id bigint generated always as identity primary key,
 run_id uuid not null references crm_private.shuffle_runs(id) on delete cascade,
 lead_id uuid not null references public.leads(id) on delete cascade,
 from_agent uuid references public.profiles(id) on delete set null,
 to_agent uuid references public.profiles(id) on delete set null,
 rule text not null check(rule ~ '^[a-z_]{1,40}$'),
 working_days integer,
 basis jsonb,
 status text not null check(status in ('moved','skipped','undone')),
 note text check(note is null or length(note)<=300),
 created_at timestamptz not null default now(),
 undone_at timestamptz
);
-- The follow-up handed over with the lead (shuffle_handover), and on Undo.
alter table crm_private.shuffle_moves add column if not exists followup jsonb;
create index if not exists shuffle_moves_run on crm_private.shuffle_moves(run_id,id);
create index if not exists shuffle_moves_lead on crm_private.shuffle_moves(lead_id);

create table if not exists crm_private.shuffle_keeps(
 id uuid primary key default gen_random_uuid(),
 lead_id uuid not null references public.leads(id) on delete cascade,
 agent_id uuid not null references public.profiles(id) on delete cascade,
 kept_until timestamptz not null,
 reason text not null check(length(btrim(reason)) between 5 and 300),
 created_by uuid references public.profiles(id) on delete set null,
 created_at timestamptz not null default now(),
 ended_at timestamptz,
 check(kept_until>created_at and kept_until<=created_at+interval '30 days 1 minute')
);
create unique index if not exists shuffle_keeps_current on crm_private.shuffle_keeps(lead_id) where ended_at is null;

alter table crm_private.shuffle_runs enable row level security;
alter table crm_private.shuffle_moves enable row level security;
alter table crm_private.shuffle_keeps enable row level security;
revoke all on crm_private.shuffle_runs,crm_private.shuffle_moves,crm_private.shuffle_keeps from public,anon,authenticated;

-- ------------------------------------------------------ the day's schedule
-- What the scheduled run does at p_now: off (not Live), not_work_day,
-- done_today, not_due (before the run time), due, missed (its window passed
-- and it never started today) or closed (its window passed after it
-- started). The window: from the run time for two hours, and only while a
-- lead given now would have today's first-call deadline (038).
create or replace function public.shuffle_schedule_state(p_now timestamptz) returns text
language plpgsql stable security definer set search_path='' as $$
declare s crm_private.shuffle_settings;st public.crm_settings;
 v_day date=(p_now at time zone 'Asia/Karachi')::date;v_time time=(p_now at time zone 'Asia/Karachi')::time;
begin
 select * into s from crm_private.shuffle_settings where id;
 if not found or s.mode is distinct from 'live' then return 'off';end if;
 select * into st from public.crm_settings where id;
 if not coalesce(extract(isodow from v_day)::smallint=any(st.work_days),false)
  or exists(select 1 from public.attendance_holidays h where h.holiday_date=v_day) then
  return 'not_work_day';
 end if;
 if exists(select 1 from crm_private.shuffle_runs r where r.trigger='schedule' and r.run_on=v_day
   and (not r.more or r.part>=10)) then
  return 'done_today';
 end if;
 if v_time<s.run_at then return 'not_due';end if;
 if v_time>=s.run_at+interval '2 hours' or (public.first_call_due(p_now) at time zone 'Asia/Karachi')::date<>v_day then
  return case when exists(select 1 from crm_private.shuffle_runs r where r.trigger='schedule' and r.run_on=v_day)
   then 'closed' else 'missed' end;
 end if;
 return 'due';
end $$;

-- --------------------------------------------------------- one lead moved
-- Internal (no grants): the caller holds the assignment lock and has checked
-- the administrator. p_reason: auto_shuffle, shuffle_undo or shuffle_review.
-- Returns what happened to the follow-ups: cancelled (by 067), the one given
-- in their place (followup_id, due_at, missed) or carried (the lead's first
-- agent keeps them: handover_lead reassigns them instead).
create or replace function public.shuffle_handover(p_lead uuid,p_actor uuid,p_to uuid,p_request text,p_reason text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_from uuid;v_ids uuid[];v_ahead timestamptz;v_missed timestamptz;v_visit timestamptz;v_due timestamptz;
 v_new jsonb;v_text text;v_cancelled integer;
begin
 if p_reason is null or p_reason not in ('auto_shuffle','shuffle_undo','shuffle_review') then
  raise exception 'Unknown handover.' using errcode='22023';
 end if;
 select l.assigned_agent into v_from from public.leads l where l.id=p_lead and l.deleted_at is null for update;
 if not found then raise exception 'Lead not found.' using errcode='P0002';end if;
 if public.lead_contact_blocked(p_lead) then
  raise exception 'The customer asked not to be contacted (Do Not Contact): the lead is not moved.' using errcode='HS409';
 end if;
 if exists(select 1 from public.deals d where d.lead_id=p_lead and d.stage in ('discussion','negotiation')) then
  raise exception 'It has an open deal, which is never handed over automatically: the lead stays with its agent.' using errcode='HS409';
 end if;
 select min(v.scheduled_at) into v_visit from public.visits v where v.lead_id=p_lead and v.status='scheduled';
 if v_visit is not null then
  raise exception 'It has a site visit marked scheduled for %: it stays with its agent until the visit is completed or cancelled.',
   to_char(v_visit at time zone 'Asia/Karachi','DD Mon YYYY HH24:MI') using errcode='HS409';
 end if;
 -- The pending follow-ups before the move: the earliest booked ahead, and
 -- the earliest effectively overdue (095: an internal postponement does
 -- not move it). One given in place of a missed follow-up (an earlier
 -- handover, then Undo or a review Move) stays missed, with its first due.
 select array_agg(f.id order by f.due_at,f.id),min(f.due_at) filter (where f.due_at>=now() and h.missed_due is null),
   least(min(e.due) filter (where e.due<now()),min(h.missed_due))
  into v_ids,v_ahead,v_missed
  from public.followups f cross join lateral (select public.followup_effective_due(f.id) due) e
  left join lateral (select (a.metadata->>'missed_due')::timestamptz missed_due from public.audit_log a
   where a.entity='followups' and a.entity_id=f.id::text and a.action='followup.handover' order by a.id desc limit 1) h on true
  where f.lead_id=p_lead and f.status='pending';
 perform set_config('hd.assignment_reason',p_reason,true);
 perform public.handover_lead(p_lead,p_actor,p_to,p_request);
 perform set_config('hd.assignment_reason','',true);
 if v_ids is null then return jsonb_build_object('cancelled',0);end if;
 select count(*) into v_cancelled from public.followups f where f.id=any(v_ids) and f.status='cancelled';
 if v_cancelled=0 then
  return jsonb_build_object('cancelled',0,'carried',cardinality(v_ids));
 end if;
 -- One follow-up in their place: never a copy per cancelled one.
 if exists(select 1 from public.followups f where f.lead_id=p_lead and f.status='pending') then
  raise exception 'The lead still has a pending follow-up after the move.' using errcode='HS409';
 end if;
 select case when v_missed is not null or v_ahead is null then coalesce(l.call_due_at,now()+interval '1 day') else v_ahead end
  into v_due from public.leads l where l.id=p_lead;
 v_text=case p_reason when 'shuffle_undo' then 'Back with you: an administrator undid an Auto Shuffle move. '
   when 'shuffle_review' then 'Moved to you by an administrator (Auto Shuffle review list). '
   else 'Moved to you by Auto Shuffle. ' end
  ||case when v_missed is not null then
    'A follow-up on this lead (due '||to_char(v_missed at time zone 'Asia/Karachi','DD Mon HH24:MI')
    ||') was not done before the move: call the customer and save the outcome.'
   else 'A follow-up was booked for '||to_char(v_ahead at time zone 'Asia/Karachi','DD Mon HH24:MI')
    ||' before the move: call the customer then and save the outcome.' end;
 v_new=public.crm_mutate('followups',null,jsonb_build_object('lead_id',p_lead,'due_at',v_due,'notes',v_text),
  p_actor,p_request);
 perform set_config('hd.changed_fields','',true);
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
  values(p_actor,'followup.handover','followups',v_new->>'id',p_request,jsonb_build_object('lead_id',p_lead,
   'agent_id',p_to,'previous_agent_id',v_from,'replaces',to_jsonb(v_ids),'missed',v_missed is not null,'missed_due',v_missed,
   'due_on',to_char(v_due at time zone 'Asia/Karachi','YYYY-MM-DD'),'reason',p_reason));
 return jsonb_build_object('cancelled',v_cancelled,'followup_id',v_new->>'id','due_at',v_due,'missed',v_missed is not null);
end $$;
revoke all on function public.shuffle_handover(uuid,uuid,uuid,text,text) from public,anon,authenticated,service_role;

-- ------------------------------------------------------------------ a run
-- One part of a run: at most 100 of the moves the dry run plans now. p_actor:
-- the administrator pressing Run now (manual), or null (schedule: the
-- administrator who saved the settings). p_now: the time the run decides
-- its day and window with (tests; null: now). Returns the status (moved,
-- skipped, nothing, failed, missed, or for a schedule off, not_work_day,
-- not_due, done_today, closed), the run and whether more is planned.
create or replace function public.shuffle_run(p_actor uuid,p_trigger text,p_request text default null,
 p_now timestamptz default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare s crm_private.shuffle_settings;st public.crm_settings;v_now timestamptz=coalesce(p_now,now());
 v_day date=(coalesce(p_now,now()) at time zone 'Asia/Karachi')::date;v_state text;
 v_actor uuid;v_part integer=1;v_plan jsonb;v_fresh jsonb;v_next jsonb='{}';v_planned integer;
 v_ids uuid[];v_locked uuid[]='{}';v_run uuid;m jsonb;f jsonb;v_lead uuid;v_from uuid;v_to uuid;v_res jsonb;
 n_moved integer=0;n_skipped integer=0;v_rules jsonb='{}';v_by jsonb='{}';v_status text;v_more boolean;
 v_problem text;v_stop text;v_note text;
 v_size constant integer=100;
begin
 if p_trigger is null or p_trigger not in ('schedule','manual') then
  raise exception 'Choose a scheduled run or Run now.' using errcode='22023';
 end if;
 -- The job asks every minute: when nothing is due it answers at once,
 -- without taking the assignment lock or writing anything.
 if p_trigger='schedule' then
  v_state=public.shuffle_schedule_state(v_now);
  if v_state not in ('due','missed') then return jsonb_build_object('status',v_state,'more',false);end if;
 end if;
 -- One run at a time, never alongside another assignment (022's lock);
 -- then everything is read again.
 perform pg_advisory_xact_lock(873420);
 insert into crm_private.shuffle_settings(id) values(true) on conflict do nothing;
 select * into s from crm_private.shuffle_settings where id;
 select * into st from public.crm_settings where id;
 if p_trigger='manual' then
  perform public.accounts_admin(p_actor);
  if s.mode is distinct from 'live' then
   raise exception 'Choose Live mode first: Run now moves leads only while Auto Shuffle is Live.' using errcode='22023';
  end if;
  if not coalesce(extract(isodow from v_day)::smallint=any(st.work_days),false)
   or exists(select 1 from public.attendance_holidays h where h.holiday_date=v_day) then
   raise exception 'Run now works on CRM work days only (not on days off or holidays).' using errcode='HS409';
  end if;
  if (public.first_call_due(v_now) at time zone 'Asia/Karachi')::date<>v_day then
   raise exception 'Run now works until % on work days, so that the receiving agents can make the first calls before the CRM closes. Try again on the next work day.',
    to_char(st.work_end-make_interval(mins=>st.first_call_grace_minutes),'HH24:MI') using errcode='HS409';
  end if;
  v_actor=p_actor;
  select coalesce(max(r.part),0)+1 into v_part from crm_private.shuffle_runs r where r.trigger='manual' and r.run_on=v_day;
 else
  v_state=public.shuffle_schedule_state(v_now);
  if v_state='missed' then
   -- Recorded once: no catch-up later today.
   insert into crm_private.shuffle_runs(trigger,actor_id,run_on,part,status,reason,settings,request_id)
    values('schedule',null,v_day,1,'missed','Today''s scheduled run did not start between '||to_char(s.run_at,'HH24:MI')
     ||' and '||to_char(s.run_at+interval '2 hours','HH24:MI')||' (the worker was not running, or Live was chosen later). '
     ||'No leads moved on schedule today; it runs again on the next work day.',to_jsonb(s)-'id',p_request)
    on conflict (run_on,part) where trigger='schedule' do nothing returning id into v_run;
   if v_run is not null then
    insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
     values(null,'auto_shuffle.run_missed','auto_shuffle',v_run::text,p_request,jsonb_build_object('run_on',v_day));
   end if;
   return jsonb_build_object('status','missed','run_id',v_run,'more',false);
  end if;
  if v_state<>'due' then return jsonb_build_object('status',v_state,'more',false);end if;
  select coalesce(max(r.part),0)+1 into v_part from crm_private.shuffle_runs r where r.trigger='schedule' and r.run_on=v_day;
  -- As Auto Assignment (091): the administrator who saved the settings.
  v_actor=s.updated_by;
  if v_actor is null or not exists(select 1 from public.profiles p where p.id=v_actor and p.active
    and p.role='admin' and p.deleted_at is null) then
   v_problem='The administrator who saved the Auto Shuffle settings can no longer make changes. '
    ||'An administrator should open Auto Shuffle and save the settings again.';
   insert into crm_private.shuffle_runs(trigger,actor_id,run_on,part,status,reason,settings,request_id)
    values('schedule',null,v_day,v_part,'failed',v_problem,to_jsonb(s)-'id',p_request) returning id into v_run;
   insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
    values(null,'auto_shuffle.run_failed','auto_shuffle',v_run::text,p_request,jsonb_build_object('reason',v_problem));
   return jsonb_build_object('status','failed','run_id',v_run,'reason',v_problem,'more',false);
  end if;
 end if;
 -- 1. The dry run's plan now (099, 100): its first 100 moves.
 v_plan=public.shuffle_preview(v_actor,1,1,v_size,1,1);
 v_planned=coalesce((v_plan->'totals'->>'would_move')::integer,0);
 insert into crm_private.shuffle_runs(trigger,actor_id,run_on,part,status,planned,settings,request_id)
  values(p_trigger,v_actor,v_day,v_part,case when v_planned=0 then 'nothing' else 'moved' end,v_planned,
   to_jsonb(s)-'id',p_request) returning id into v_run;
 if v_planned>0 then
  -- 2. Those leads locked. One an agent is saving right now (a call, a
  -- follow-up, a visit) is not waited for: it is skipped and stays.
  select array_agg((x->>'lead_id')::uuid) into v_ids from jsonb_array_elements(v_plan->'would_move') x;
  with k as (select l.id from public.leads l where l.id=any(v_ids) order by l.id for update skip locked)
  select coalesce(array_agg(k.id),'{}') into v_locked from k;
  -- 3. The plan again, with everything saved until now: only what it still
  -- plans moves, to the receiver it chooses.
  v_fresh=public.shuffle_preview(v_actor,1,1,200,1,1);
  select coalesce(jsonb_object_agg(x->>'lead_id',x),'{}') into v_next from jsonb_array_elements(v_fresh->'would_move') x;
 end if;
 perform set_config('hd.actor_id',v_actor::text,true);
 perform set_config('hd.request_id',coalesce(p_request,''),true);
 for m in select x from jsonb_array_elements(coalesce(v_plan->'would_move','[]'::jsonb)) x loop
  v_lead=(m->>'lead_id')::uuid;v_from=(m->'from'->>'id')::uuid;f=v_next->(m->>'lead_id');v_note=null;v_res=null;
  v_to=coalesce((f->'to'->>'id')::uuid,(m->'to'->>'id')::uuid);
  -- The kill switch: Off or Shadow saved during the run stops what is left.
  if v_stop is null and (select x.mode from crm_private.shuffle_settings x where x.id) is distinct from 'live' then
   v_stop='Auto Shuffle was switched off during this run: the lead stays with its agent.';
  end if;
  if v_stop is not null then v_note=v_stop;
  elsif not (v_lead=any(v_locked)) then
   v_note='An agent was saving work on this lead when the run reached it: it stays with its agent.';
  elsif f is null then
   v_note='Its situation changed before the move (a call, follow-up, visit, deal, block or limit): it stays with its agent.';
  elsif (f->'from'->>'id')::uuid is distinct from v_from then
   v_note='It moved to another agent before the run reached it.';
  else
   begin
    v_res=public.shuffle_handover(v_lead,v_actor,v_to,coalesce(p_request,'auto-shuffle'),'auto_shuffle');
    insert into crm_private.shuffle_moves(run_id,lead_id,from_agent,to_agent,rule,working_days,basis,status,followup)
     values(v_run,v_lead,v_from,v_to,f->>'rule',(f->>'working_days')::integer,f->'basis','moved',
      case when (v_res->>'cancelled')::integer>0 or v_res ? 'carried' then v_res end);
    n_moved=n_moved+1;
    v_rules=jsonb_set(v_rules,array[f->>'rule'],to_jsonb(coalesce((v_rules->>(f->>'rule'))::integer,0)+1));
    v_by=jsonb_set(v_by,array[v_to::text],to_jsonb(coalesce((v_by->>v_to::text)::integer,0)+1));
   exception when others then
    -- Nothing of this lead's move is kept: it stays with its agent.
    v_note=left(sqlerrm,300);
   end;
  end if;
  if v_note is not null then
   insert into crm_private.shuffle_moves(run_id,lead_id,from_agent,to_agent,rule,working_days,basis,status,note)
    values(v_run,v_lead,v_from,v_to,coalesce(f->>'rule',m->>'rule'),(coalesce(f,m)->>'working_days')::integer,
     coalesce(f,m)->'basis','skipped',v_note);
   n_skipped=n_skipped+1;
  end if;
 end loop;
 v_status=case when v_planned=0 then 'nothing' when n_moved=0 then 'skipped' else 'moved' end;
 -- Another part only after real moves, and never after the kill switch.
 v_more=v_stop is null and n_moved>0 and coalesce((v_fresh->'totals'->>'would_move')::integer,0)>n_moved;
 update crm_private.shuffle_runs set status=v_status,moved=n_moved,skipped=n_skipped,more=v_more,
  reason=case when v_stop is not null then 'Stopped: Auto Shuffle was switched off during the run.' end,
  summary=jsonb_build_object('rules',v_rules,'receivers',v_by,'totals',v_plan->'totals','stopped',v_stop is not null)
  where id=v_run;
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
  values(v_actor,'auto_shuffle.run','auto_shuffle',v_run::text,p_request,jsonb_build_object('trigger',p_trigger,
   'part',v_part,'planned',v_planned,'moved',n_moved,'skipped',n_skipped,'more',v_more,'stopped',v_stop is not null));
 return jsonb_build_object('status',v_status,'run_id',v_run,'planned',v_planned,'moved',n_moved,
  'skipped',n_skipped,'more',v_more,'stopped',v_stop is not null);
end $$;

-- A scheduled part that stopped with an error (the job reports it; nothing
-- of that part was kept). Tried again a minute later, three times a day at
-- most; then the day is over and the run list says why.
create or replace function public.shuffle_run_failed(p_message text,p_request text default null,p_now timestamptz default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_day date=(coalesce(p_now,now()) at time zone 'Asia/Karachi')::date;n integer;v_more boolean;v_run uuid;
begin
 if (select x.mode from crm_private.shuffle_settings x where x.id) is distinct from 'live' then
  return jsonb_build_object('status','off','more',false);
 end if;
 select count(*) filter (where r.status='failed') into n from crm_private.shuffle_runs r
  where r.trigger='schedule' and r.run_on=v_day;
 v_more=n+1<3;
 insert into crm_private.shuffle_runs(trigger,actor_id,run_on,part,status,more,reason,request_id)
  select 'schedule',null,v_day,coalesce(max(r.part),0)+1,'failed',v_more,
   left('The scheduled run stopped with an error and moved nothing: '
    ||left(coalesce(nullif(btrim(regexp_replace(p_message,'\s+',' ','g')),''),'unknown error'),200)
    ||case when v_more then ' It is tried again in a minute.'
     else ' It is not tried again today: check the worker, then press Run now or wait for the next work day.' end,500),p_request
  from crm_private.shuffle_runs r where r.trigger='schedule' and r.run_on=v_day
  on conflict (run_on,part) where trigger='schedule' do nothing returning id into v_run;
 if v_run is not null then
  insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
   values(null,'auto_shuffle.run_failed','auto_shuffle',v_run::text,p_request,
    jsonb_build_object('failures_today',n+1,'retry',v_more));
 end if;
 return jsonb_build_object('status','failed','run_id',v_run,'more',v_more);
end $$;

-- One run and its moves (lead numbers, names and agents' names).
create or replace function public.shuffle_run_moves(p_actor uuid,p_run uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v jsonb;
begin
 perform public.accounts_admin(p_actor);
 select jsonb_build_object('id',r.id,'trigger',r.trigger,'actor',(select p.name from public.profiles p where p.id=r.actor_id),
   'run_on',r.run_on,'part',r.part,'status',r.status,'planned',r.planned,'moved',r.moved,'skipped',r.skipped,
   'more',r.more,'reason',r.reason,'created_at',r.created_at,'undone_at',r.undone_at,
   'undone_by',(select p.name from public.profiles p where p.id=r.undone_by),'undo_summary',r.undo_summary,
   'can_undo',r.undone_at is null and r.moved>0 and r.created_at>=now()-interval '48 hours',
   'moves',(select coalesce(jsonb_agg(jsonb_build_object('lead_id',m.lead_id,'lead_no',l.lead_no,'name',l.name,
     'rule',m.rule,'working_days',m.working_days,'status',m.status,'note',m.note,'basis',m.basis,'followup',m.followup,
     'from',jsonb_build_object('id',m.from_agent,'name',fa.name),'to',jsonb_build_object('id',m.to_agent,'name',ta.name))
     order by m.id),'[]'::jsonb)
    from crm_private.shuffle_moves m join public.leads l on l.id=m.lead_id
    left join public.profiles fa on fa.id=m.from_agent left join public.profiles ta on ta.id=m.to_agent
    where m.run_id=r.id))
  into v from crm_private.shuffle_runs r where r.id=p_run;
 if v is null then raise exception 'Run not found' using errcode='P0002';end if;
 return v;
end $$;

-- The runs, newest first, and what happens next: the mode, the run time and
-- its window, the Run now cutoff, the next scheduled day and whether the
-- background worker runs the job.
create or replace function public.shuffle_runs_list(p_actor uuid,p_page integer default 1,p_page_size integer default 20)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s crm_private.shuffle_settings;st public.crm_settings;size integer=least(greatest(coalesce(p_page_size,20),1),50);
 page integer=least(greatest(coalesce(p_page,1),1),100000);today date=(now() at time zone 'Asia/Karachi')::date;
 v_next date;v_state text;
begin
 perform public.accounts_admin(p_actor);
 insert into crm_private.shuffle_settings(id) values(true) on conflict do nothing;
 select * into s from crm_private.shuffle_settings where id;
 select * into st from public.crm_settings where id;
 v_state=public.shuffle_schedule_state(now());
 if s.mode='live' then
  if v_state in ('due','not_due') then v_next=today;
  else
   select min(g.d)::date into v_next from generate_series(today+1,today+31,interval '1 day') g(d)
    where extract(isodow from g.d)::smallint=any(st.work_days)
     and not exists(select 1 from public.attendance_holidays h where h.holiday_date=g.d::date);
  end if;
 end if;
 return jsonb_build_object('mode',s.mode,'run_at',to_char(s.run_at,'HH24:MI'),
  'run_until',to_char(least(s.run_at+interval '2 hours',st.work_end-make_interval(mins=>st.first_call_grace_minutes)),'HH24:MI'),
  'run_now_until',to_char(st.work_end-make_interval(mins=>st.first_call_grace_minutes),'HH24:MI'),
  'today',v_state,'next_run_on',v_next,
  'worker_runs_job',exists(select 1 from crm_private.worker_lease w where w.id and w.expires_at>now()
   and 'autoShuffleLeads'=any(w.jobs)),
  'job_last_run_at',(select h.last_run_at from public.job_heartbeats h where h.job='autoShuffleLeads'),
  'job_last_status',(select h.last_status from public.job_heartbeats h where h.job='autoShuffleLeads'),
  'total',(select count(*) from crm_private.shuffle_runs),'page',page,'page_size',size,
  'runs',(select coalesce(jsonb_agg(jsonb_build_object('id',x.id,'trigger',x.trigger,
    'actor',(select p.name from public.profiles p where p.id=x.actor_id),'run_on',x.run_on,'part',x.part,
    'status',x.status,'planned',x.planned,'moved',x.moved,'skipped',x.skipped,'more',x.more,'reason',x.reason,
    'created_at',x.created_at,'undone_at',x.undone_at,
    'undone_by',(select p.name from public.profiles p where p.id=x.undone_by),'undo_summary',x.undo_summary,
    'can_undo',x.undone_at is null and x.moved>0 and x.created_at>=now()-interval '48 hours')
    order by x.created_at desc,x.id),'[]'::jsonb)
   from (select * from crm_private.shuffle_runs r order by r.created_at desc,r.id limit size offset (page-1)*size) x));
end $$;

-- ----------------------------------------------------------------- undo
-- Each lead the run moved goes back to its earlier agent, only when nothing
-- happened on it since the move; otherwise it stays, listed with why, for
-- an administrator to review. The way back is the same handover (all hard
-- rules and the receiving limits), marked shuffle_undo; the follow-up handed
-- over goes back the same way (one, never the cancelled originals again).
create or replace function public.shuffle_run_undo(p_actor uuid,p_run uuid,p_request text default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r crm_private.shuffle_runs;mv record;v_lead public.leads;n_back integer=0;n_kept integer=0;v_note text;v_res jsonb;
 today date=(now() at time zone 'Asia/Karachi')::date;
begin
 perform pg_advisory_xact_lock(873420);
 perform public.accounts_admin(p_actor);
 select * into r from crm_private.shuffle_runs where id=p_run for update;
 if not found then raise exception 'Run not found' using errcode='P0002';end if;
 if r.undone_at is not null then raise exception 'This run was already undone.' using errcode='HS409';end if;
 if r.moved=0 then raise exception 'This run moved no lead: there is nothing to undo.' using errcode='HS409';end if;
 if r.created_at<now()-interval '48 hours' then
  raise exception 'A run can be undone within 48 hours only. Move these leads from All leads instead.' using errcode='HS409';
 end if;
 perform set_config('hd.actor_id',p_actor::text,true);
 perform set_config('hd.request_id',coalesce(p_request,''),true);
 for mv in select m.*,(select p.name from public.profiles p where p.id=m.to_agent) to_name
  from crm_private.shuffle_moves m where m.run_id=p_run and m.status='moved' order by m.id loop
  v_note=null;v_res=null;
  select l.* into v_lead from public.leads l where l.id=mv.lead_id for update;
  if not found or v_lead.deleted_at is not null then
   v_note='Not undone: the lead was deleted.';
  elsif v_lead.status in ('won','lost') then
   v_note='Not undone: the lead was closed as '||initcap(v_lead.status)||' since.';
  elsif v_lead.assigned_agent is distinct from mv.to_agent
   or exists(select 1 from public.assignments a where a.lead_id=mv.lead_id and a.created_at>mv.created_at) then
   v_note='Not undone: the lead moved to another agent since.';
  elsif exists(select 1 from public.calls c where c.lead_id=mv.lead_id and c.created_at>mv.created_at) then
   v_note='Not undone: a call was recorded on it after the move ('||coalesce(mv.to_name,'the new agent')||' is working it).';
  elsif exists(select 1 from public.followups f where f.lead_id=mv.lead_id
    and (f.created_at>mv.created_at or f.updated_at>mv.created_at)) then
   v_note='Not undone: a follow-up was booked, changed or done on it after the move.';
  elsif exists(select 1 from public.visits v where v.lead_id=mv.lead_id
    and (v.created_at>mv.created_at or v.updated_at>mv.created_at)) then
   v_note='Not undone: a site visit was booked or changed on it after the move.';
  elsif exists(select 1 from public.deals d where d.lead_id=mv.lead_id
    and (d.created_at>mv.created_at or d.updated_at>mv.created_at)) then
   v_note='Not undone: a deal was opened or changed on it after the move.';
  elsif exists(select 1 from public.notes n where n.lead_id=mv.lead_id and n.created_at>mv.created_at) then
   v_note='Not undone: a note was added to it after the move.';
  elsif public.lead_contact_blocked(mv.lead_id) then
   v_note='Not undone: the customer asked not to be contacted (Do Not Contact).';
  elsif exists(select 1 from crm_private.lead_protections pt where pt.lead_id=mv.lead_id and pt.ended_at is null) then
   v_note='Not undone: the lead is protected now.';
  elsif not exists(select 1 from public.profiles p where p.id=mv.from_agent and p.active and p.role='agent'
    and p.deleted_at is null) then
   v_note='Not undone: the earlier agent is no longer active.';
  elsif exists(select 1 from public.attendance_leave_requests q where q.user_id=mv.from_agent and q.status='approved'
    and today between q.start_date and q.end_date) then
   v_note='Not undone: the earlier agent is on approved leave today.';
  elsif v_lead.team_id is not null and not exists(select 1 from public.team_members tm where tm.team_id=v_lead.team_id
    and tm.agent_id=mv.from_agent and tm.left_at is null) then
   v_note='Not undone: the earlier agent is no longer in this lead''s team.';
  else
   begin
    v_res=public.shuffle_handover(mv.lead_id,p_actor,mv.from_agent,p_request,'shuffle_undo');
    update crm_private.shuffle_moves set status='undone',undone_at=now(),note=null,
     followup=case when (v_res->>'cancelled')::integer>0 then coalesce(followup,'{}'::jsonb)||jsonb_build_object('undo',v_res)
      else followup end
     where id=mv.id;
    insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
     values(p_actor,'auto_shuffle.move_undone','leads',mv.lead_id::text,p_request,jsonb_build_object('run_id',p_run,
      'from_agent',mv.to_agent,'to_agent',mv.from_agent,'followup',v_res));
    n_back=n_back+1;
   exception when others then
    v_note='Not undone: '||left(sqlerrm,250);
   end;
  end if;
  if v_note is not null then
   update crm_private.shuffle_moves set note=v_note where id=mv.id;
   n_kept=n_kept+1;
  end if;
 end loop;
 update crm_private.shuffle_runs set undone_at=now(),undone_by=p_actor,
  undo_summary=jsonb_build_object('undone',n_back,'kept',n_kept) where id=p_run;
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
  values(p_actor,'auto_shuffle.run_undone','auto_shuffle',p_run::text,p_request,
   jsonb_build_object('undone',n_back,'kept',n_kept));
 return jsonb_build_object('undone',n_back,'kept',n_kept,'run',public.shuffle_run_moves(p_actor,p_run));
end $$;

-- ------------------------------------------------- review list decisions
-- p_action: close_lost (p_lost_reason, optional note p_reason), keep
-- (p_days 1 to 30, p_reason) or move (p_agent, p_reason). Up to 200 leads.
-- p_expected: each chosen lead and the agent the administrator saw with it
-- ({"lead id": "agent id" or null}); a lead whose agent changed since is not
-- done. Each lead that cannot be done is listed with why (skipped: its state
-- refuses it; failed: an unexpected error), and the others go on.
drop function if exists public.shuffle_review_action(uuid,text,uuid[],uuid,integer,text,text,text);
create or replace function public.shuffle_review_action(p_actor uuid,p_action text,p_leads uuid[],p_expected jsonb,
 p_agent uuid default null,p_days integer default null,p_reason text default null,
 p_lost_reason text default null,p_request text default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_id uuid;v_lead public.leads;v_no bigint;n_done integer=0;n_skipped integer=0;n_failed integer=0;
 v_done jsonb='[]';v_rows jsonb='[]';v_when timestamptz;v_res jsonb;v_state text;
 v_note text=nullif(btrim(coalesce(p_reason,'')),'');
begin
 perform pg_advisory_xact_lock(873420);
 perform public.accounts_admin(p_actor);
 if p_action is null or p_action not in ('close_lost','keep','move') then
  raise exception 'Choose Close as Lost, Keep or Move.' using errcode='22023';
 end if;
 if p_leads is null or cardinality(p_leads) not between 1 and 200 then
  raise exception 'Choose 1 to 200 leads.' using errcode='22023';
 end if;
 if jsonb_typeof(p_expected) is distinct from 'object' then
  raise exception 'Reload the review list and choose the leads again.' using errcode='22023';
 end if;
 if p_action='close_lost' then
  if p_lost_reason is null or p_lost_reason not in ('not_interested','wrong_number','no_response',
    'bought_elsewhere','price','location','budget','other') then
   raise exception 'Choose why these leads are lost.' using errcode='22023';
  end if;
  if char_length(coalesce(v_note,''))>500 then
   raise exception 'Choose a note of 500 characters or fewer.' using errcode='22023';
  end if;
 elsif p_action='keep' then
  if p_days is null or p_days not between 1 and 30 then
   raise exception 'Choose 1 to 30 days to keep these leads with their agents.' using errcode='22023';
  end if;
  if char_length(coalesce(v_note,'')) not between 5 and 300 then
   raise exception 'Choose a reason of 5 to 300 characters for keeping these leads.' using errcode='22023';
  end if;
 else
  perform 1 from public.profiles p where p.id=p_agent and p.active and p.role='agent' and p.deleted_at is null;
  if not found then raise exception 'Choose an active agent to move these leads to.' using errcode='22023';end if;
  if char_length(coalesce(v_note,'')) not between 5 and 300 then
   raise exception 'Choose a reason of 5 to 300 characters for moving these leads.' using errcode='22023';
  end if;
 end if;
 perform set_config('hd.actor_id',p_actor::text,true);
 perform set_config('hd.request_id',coalesce(p_request,''),true);
 foreach v_id in array array(select distinct x from unnest(p_leads) x where x is not null) loop
  v_no=null;v_res=null;
  begin
   select l.* into v_lead from public.leads l where l.id=v_id and l.deleted_at is null for update;
   if not found then raise exception 'Lead not found (it may have been deleted).' using errcode='P0002';end if;
   v_no=v_lead.lead_no;
   if not (p_expected ? v_id::text) then
    raise exception 'Not among the leads you confirmed: reload the review list.' using errcode='HS409';
   end if;
   if (p_expected->>v_id::text) is distinct from v_lead.assigned_agent::text then
    raise exception 'Its agent changed since you chose it: reload the review list.' using errcode='HS409';
   end if;
   if v_lead.status in ('won','lost') then
    raise exception 'Already closed as %.',initcap(v_lead.status) using errcode='HS409';
   end if;
   if p_action='close_lost' then
    -- Never closes a commitment, a deal or a protected lead.
    if exists(select 1 from public.deals d where d.lead_id=v_id and d.stage in ('discussion','negotiation')) then
     raise exception 'It has an open deal: close or update the deal first.' using errcode='HS409';
    end if;
    select min(v.scheduled_at) into v_when from public.visits v where v.lead_id=v_id and v.status='scheduled';
    if v_when is not null then
     raise exception 'It has a site visit marked scheduled for %: complete or cancel the visit first.',
      to_char(v_when at time zone 'Asia/Karachi','DD Mon YYYY HH24:MI') using errcode='HS409';
    end if;
    select min(f.due_at) into v_when from public.followups f where f.lead_id=v_id and f.status='pending' and f.due_at>=now();
    if v_when is not null then
     raise exception 'It has a follow-up booked for %: the customer may be expecting a call.',
      to_char(v_when at time zone 'Asia/Karachi','DD Mon YYYY HH24:MI') using errcode='HS409';
    end if;
    if exists(select 1 from crm_private.lead_protections pt where pt.lead_id=v_id and pt.ended_at is null) then
     raise exception 'It is a protected lead: end its protection first.' using errcode='HS409';
    end if;
    perform public.advance_lead_status(v_id,'lost',p_actor,p_request,p_lost_reason,v_note);
   elsif p_action='keep' then
    if v_lead.assigned_agent is null then raise exception 'This lead has no agent to keep it.' using errcode='HS409';end if;
    update crm_private.shuffle_keeps set ended_at=now() where lead_id=v_id and ended_at is null;
    insert into crm_private.shuffle_keeps(lead_id,agent_id,kept_until,reason,created_by)
     values(v_id,v_lead.assigned_agent,now()+make_interval(days=>p_days),v_note,p_actor);
   else
    if v_lead.assigned_agent is not distinct from p_agent then
     raise exception 'Already with this agent.' using errcode='HS409';
    end if;
    if v_lead.team_id is not null and not exists(select 1 from public.team_members tm where tm.team_id=v_lead.team_id
      and tm.agent_id=p_agent and tm.left_at is null) then
     raise exception 'The chosen agent is not in this lead''s team.' using errcode='HS409';
    end if;
    v_res=public.shuffle_handover(v_id,p_actor,p_agent,p_request,'shuffle_review');
   end if;
   insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
    values(p_actor,'auto_shuffle.review_'||p_action,'leads',v_id::text,p_request,jsonb_strip_nulls(jsonb_build_object(
     'agent_id',v_lead.assigned_agent,'to_agent',case when p_action='move' then p_agent end,
     'days',case when p_action='keep' then p_days end,
     'lost_reason',case when p_action='close_lost' then p_lost_reason end,'note',v_note,
     'followup',case when (v_res->>'cancelled')::integer>0 then v_res end)));
   n_done=n_done+1;
   v_done=v_done||jsonb_build_object('lead_id',v_id,'lead_no',v_no);
  exception when others then
   get stacked diagnostics v_state=returned_sqlstate;
   if v_state in ('HS409','P0002','HC409','22023') then n_skipped=n_skipped+1;else n_failed=n_failed+1;end if;
   v_rows=v_rows||jsonb_build_object('lead_id',v_id,'lead_no',v_no,'reason',left(sqlerrm,300),
    'kind',case when v_state in ('HS409','P0002','HC409','22023') then 'skipped' else 'failed' end);
  end;
 end loop;
 return jsonb_build_object('done',n_done,'skipped',n_skipped,'failed',n_failed,'done_leads',v_done,'not_done',v_rows);
end $$;

-- ------------------------------------------------------------ checked edits
-- As in updates 061 to 100: each text must appear exactly once, or the
-- update stops and changes nothing. On a rerun the edited text is found and
-- left alone.
do $patch$
declare item record;body text;n integer;
begin
 for item in select * from (values
  -- Settings: Live (typing LIVE to switch it on) and the run time, early
  -- enough for the first calls of the day.
  ('public.shuffle_settings_save(uuid,jsonb,text)',
   $t$ if p_settings ? 'mode' and p_settings->>'mode' not in ('off','shadow') then
  raise exception 'Choose Off or Shadow. Live transfers are not available.' using errcode='22023';$t$,
   $t$ if p_settings ? 'mode' and p_settings->>'mode' not in ('off','shadow','live') then
  raise exception 'Choose Off, Shadow or Live.' using errcode='22023';
 end if;
 -- Update 101: switching to Live needs the word LIVE (leads will move).
 if p_settings->>'mode'='live' and p_settings->>'confirm' is distinct from 'LIVE'
  and (select x.mode from crm_private.shuffle_settings x where x.id) is distinct from 'live' then
  raise exception 'Choose Live by typing LIVE: Auto Shuffle will then move leads to other agents each working morning.' using errcode='22023';
 end if;
 if p_settings ? 'run_at' and (coalesce(p_settings->>'run_at','') !~ '^([01][0-9]|2[0-3]):[0-5][0-9](:00)?$'
   or (p_settings->>'run_at')::time not between '07:00' and '19:00') then
  raise exception 'Choose a run time between 07:00 and 19:00.' using errcode='22023';
 end if;
 if p_settings ? 'run_at' and exists(select 1 from public.crm_settings c where c.id
   and (p_settings->>'run_at')::time>=c.work_end-make_interval(mins=>c.first_call_grace_minutes)) then
  raise exception 'Choose a run time before %: leads moved later could not get their first call before the CRM closes.',
   (select to_char(c.work_end-make_interval(mins=>c.first_call_grace_minutes),'HH24:MI') from public.crm_settings c where c.id)
   using errcode='22023';$t$),
  ('public.shuffle_settings_save(uuid,jsonb,text)',
   $t$  protected_inactive_days=coalesce((p_settings->>'protected_inactive_days')::smallint,protected_inactive_days),$t$,
   $t$  protected_inactive_days=coalesce((p_settings->>'protected_inactive_days')::smallint,protected_inactive_days),
  run_at=coalesce((p_settings->>'run_at')::time,run_at),$t$),
  -- The dry run (099, 100): a lead an administrator kept with its agent is
  -- left out until then, shown as kept.
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$   case when t.dnc then 'do_not_contact' when t.protected then 'protected'$t$,
   $t$   case when t.dnc then 'do_not_contact'
    -- Update 101: kept with its agent by an administrator (review list).
    when exists(select 1 from crm_private.shuffle_keeps k where k.lead_id=t.id and k.agent_id=t.agent
     and k.ended_at is null and k.kept_until>now()) then 'kept'
    when t.protected then 'protected'$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$  v_rule=l.rule;v_days=l.days;v_pre=l.pre_reason;pstate=null;pdetail=null;best=null;basis=null;$t$,
   $t$  v_rule=l.rule;v_days=l.days;v_pre=l.pre_reason;pstate=null;pdetail=null;best=null;basis=null;
  -- Update 101: kept by an administrator: left out, with the date.
  if v_pre='kept' then
   n_excluded=n_excluded+1;
   reason_counts=jsonb_set(reason_counts,'{kept}',to_jsonb(coalesce((reason_counts->>'kept')::integer,0)+1));
   if n_excluded>(excluded_page-1)*page_size and n_excluded<=excluded_page*page_size then
    excluded=excluded||jsonb_build_object('lead_id',l.id,'lead_no',l.lead_no,'name',l.name,'rule',l.rule,
     'reason','kept','working_days',l.days,
     'detail',(select to_char(max(k.kept_until) at time zone 'Asia/Karachi','YYYY-MM-DD') from crm_private.shuffle_keeps k
      where k.lead_id=l.id and k.ended_at is null),
     'from',jsonb_build_object('id',l.agent,'name',l.agent_name));
   end if;
   continue;
  end if;$t$),
  -- A visit still marked scheduled after its time is not resolved: the lead
  -- goes to the review list (visit_unresolved), never moves.
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$    bool_or(v.status='scheduled' and v.scheduled_at>=now()) visit_ahead,
$t$,
   $t$    bool_or(v.status='scheduled' and v.scheduled_at>=now()) visit_ahead,
    -- Update 101: a visit still marked scheduled after its time.
    bool_or(v.status='scheduled' and v.scheduled_at<now()) visit_past,
$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$    coalesce(fl.followup_ahead,false) followup_ahead,fl.overdue_due,dl.lead_id is not null open_deal,
$t$,
   $t$    coalesce(fl.followup_ahead,false) followup_ahead,fl.overdue_due,dl.lead_id is not null open_deal,
    coalesce(vs.visit_past,false) visit_past,
$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$     when f.open_deal then 'deal'
$t$,
   $t$     when f.open_deal then 'deal'
     when f.visit_past then 'review'
$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$      and f.commit_flag is not null then f.commit_flag
     else case f.standing$t$,
   $t$      and f.commit_flag is not null then f.commit_flag
     when coalesce(f.standing,'') not in ('Wrong number','Not interested','Closed lost') and not f.commitment
      and not f.open_deal and f.visit_past then 'visit_unresolved'
     else case f.standing$t$),
  -- A receiver whose own shift (048) ends today before a first call could be
  -- made (the CRM's first-call grace) receives nothing now: the lead waits
  -- for a later run (shift_ending). The CRM's own hours are the run's window.
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$r_leave boolean[];r_off boolean[];r_alloc integer[];r_ok boolean[];r_why jsonb[];b_inactive boolean;$t$,
   $t$r_leave boolean[];r_off boolean[];r_alloc integer[];r_ok boolean[];r_why jsonb[];b_inactive boolean;r_late boolean[];b_late boolean;$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$  array_agg(x.day_off order by x.name,x.id)
 into r_ids,r_names,r_open,r_today,r_uncalled,r_shuffled,r_leave,r_off
$t$,
   $t$  array_agg(x.day_off order by x.name,x.id),array_agg(x.late order by x.name,x.id)
 into r_ids,r_names,r_open,r_today,r_uncalled,r_shuffled,r_leave,r_off,r_late
$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$ day_off
  from public.profiles p
$t$,
   $t$ day_off,
   -- Update 101: their own shift ends today too soon for a first call.
   today_work and coalesce((select ((today+r.shift_end) at time zone 'Asia/Karachi')<now()+make_interval(mins=>c.first_call_grace_minutes)
    from public.employee_schedule_rule(p.id,today) r cross join public.crm_settings c
    where c.id and r.shift_start is not null and r.shift_end is not null and r.shift_start<r.shift_end limit 1),false) late
  from public.profiles p
$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$    if r_off[ix] then b_off=true;continue;end if;
$t$,
   $t$    if r_off[ix] then b_off=true;continue;end if;
    if r_late[ix] then b_late=true;continue;end if;
$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$reason=v_pre;rkey=null;flags=null;b_prev=false;b_leave=false;b_off=false;b_cap=false;b_day=false;b_inactive=false;$t$,
   $t$reason=v_pre;rkey=null;flags=null;b_prev=false;b_leave=false;b_off=false;b_cap=false;b_day=false;b_inactive=false;b_late=false;$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$   if best is null and b_day then reason='daily_limit';
$t$,
   $t$   if best is null and b_day then reason='daily_limit';
   elsif best is null and b_late then reason='shift_ending';
$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$'day_off',r_off[g.n],$t$,
   $t$'day_off',r_off[g.n],'shift_ending',r_late[g.n],$t$),
  -- Notifications: the earlier agent's says Auto Shuffle moved the lead, or
  -- that an administrator undid the move; the agent who gets a lead back
  -- from an Undo is told so.
  ('public.notify_lead_owner()',
   $t$   'An administrator moved '||new.name||case when new.assigned_agent is null then ' back to the admin team.' else ' to another agent.' end,null,new.id,$t$,
   $t$   case when current_setting('hd.assignment_reason',true)='auto_shuffle'
    then 'Auto Shuffle moved '||new.name||' to another agent (no customer contact within the shuffle rules).'
    when current_setting('hd.assignment_reason',true)='shuffle_undo'
    then 'An administrator undid an Auto Shuffle move: '||new.name||' went back to its earlier agent.'
    else 'An administrator moved '||new.name||case when new.assigned_agent is null then ' back to the admin team.' else ' to another agent.' end end,null,new.id,$t$),
  ('public.notify_lead_owner()',
   $t$   '%s of your leads were reassigned','An administrator moved them out of your list.',null);$t$,
   $t$   '%s of your leads were reassigned',case when current_setting('hd.assignment_reason',true)='auto_shuffle'
    then 'Auto Shuffle moved them out of your list (no customer contact within the shuffle rules).'
    when current_setting('hd.assignment_reason',true)='shuffle_undo'
    then 'An administrator undid an Auto Shuffle move: they went back to their earlier agents.'
    else 'An administrator moved them out of your list.' end,null);$t$),
  ('public.notify_lead_owner()',
   $t$'lead_assigned',grp,'New lead assigned: '||label,
   new.name||' · First call due by '||public.format_pk_time(new.call_due_at),'/leads/'||new.id,new.id,
   '%s new leads assigned to you','Open My leads and make the first calls before their deadlines.',$t$,
   $t$'lead_assigned',grp,
   case when current_setting('hd.assignment_reason',true)='shuffle_undo' then 'Lead back with you: ' else 'New lead assigned: ' end||label,
   new.name||case when current_setting('hd.assignment_reason',true)='shuffle_undo' then ' · An administrator undid an Auto Shuffle move' else '' end
    ||' · First call due by '||public.format_pk_time(new.call_due_at),'/leads/'||new.id,new.id,
   case when current_setting('hd.assignment_reason',true)='shuffle_undo' then '%s leads are back with you' else '%s new leads assigned to you' end,
   case when current_setting('hd.assignment_reason',true)='shuffle_undo' then 'An administrator undid an Auto Shuffle move. ' else '' end
    ||'Open My leads and make the first calls before their deadlines.',$t$)
 ) v(fn,old_text,new_text) loop
  body=pg_get_functiondef(item.fn::regprocedure);
  if position(item.new_text in body)>0 then continue;end if;
  n=(length(body)-length(replace(body,item.old_text,'')))/length(item.old_text);
  if n<>1 then
   raise exception 'Update 101 found an unexpected version of %: apply CRM updates up to 100 exactly.',item.fn;
  end if;
  execute replace(body,item.old_text,item.new_text);
 end loop;
end $patch$;

-- Browsers reach none of this: the server's service role calls the API
-- functions and checks the administrator first. The API functions are
-- volatile (PostgREST, update 048). shuffle_handover and
-- shuffle_schedule_state are internal.
revoke all on function public.shuffle_schedule_state(timestamptz) from public,anon,authenticated,service_role;
revoke all on function public.shuffle_run(uuid,text,text,timestamptz),public.shuffle_run_failed(text,text,timestamptz),
 public.shuffle_run_moves(uuid,uuid),public.shuffle_runs_list(uuid,integer,integer),public.shuffle_run_undo(uuid,uuid,text),
 public.shuffle_review_action(uuid,text,uuid[],jsonb,uuid,integer,text,text,text) from public,anon,authenticated;
grant execute on function public.shuffle_run(uuid,text,text,timestamptz),public.shuffle_run_failed(text,text,timestamptz),
 public.shuffle_run_moves(uuid,uuid),public.shuffle_runs_list(uuid,integer,integer),public.shuffle_run_undo(uuid,uuid,text),
 public.shuffle_review_action(uuid,text,uuid[],jsonb,uuid,integer,text,text,text) to service_role;
notify pgrst,'reload schema';
commit;
