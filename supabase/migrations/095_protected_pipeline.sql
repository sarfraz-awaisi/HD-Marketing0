-- Update 095: protected Lead pipeline, Do Not Contact and follow-up history.
-- Apply after 094. Safe to rerun. Adds private tables and functions; edits
-- eight functions with checked edits. No existing row is changed: no lead,
-- assignment, call, follow-up, visit or deal is updated or deleted, and no
-- lead is protected or blocked by this update.
--
-- * Protected pipeline. The agent a lead is assigned to can add it to "My
--   Lead Pipeline" (protection) when the lead's latest answered call in their
--   assignment is Interested, Follow-up required, Deal discussion or Site
--   visit scheduled, logged by them or an administrator, and the supporting
--   record exists: a pending follow-up of theirs (Follow-up required), a
--   scheduled visit of theirs (Site visit scheduled), an open deal or a note
--   (Deal discussion), and for Interested a note about what the customer
--   wants or a next step (follow-up, visit or open deal). A note means the
--   agent's own words on the call or the lead, not a tag. There is no limit
--   on how many leads an agent protects.
--   Protection belongs to the agent and the assignment. It ends, with an
--   audit entry, when the lead leaves the agent or is deleted, becomes Won
--   or Lost, or is put on Do Not Contact; when the agent withdraws it; or
--   when an administrator releases it with a reason. It never moves to
--   another agent, and nothing here moves a lead.
--   Monitoring, in working days (the CRM's work days, less holidays and the
--   agent's approved leave), from the latest answered call or completed
--   visit of the assignment: 7 days shows "attention required"; 14 days, a
--   follow-up more than 6 days overdue or a newer answered outcome that is
--   not one of the four puts it in the administrators' Needs review queue.
--   The lead stays protected throughout. An administrator keeps it (next
--   review in 14 days), extends it to a chosen date or releases it, always
--   with a reason; every review is kept, with no limit on extensions.
--   Patterns (short calls, frequent postponing, many overdue follow-ups,
--   protect-and-withdraw cycles, repeated extensions) are flagged for
--   administrators; nothing is done automatically.
-- * Do Not Contact. The lead's agent or an administrator records that the
--   customer asked not to be contacted, with a reason. It covers the lead
--   and its number: the CRM keeps one lead per number
--   (crm_private.lead_phones is unique), so repeat inquiries reach the same
--   lead, and a later lead with exactly that number (after the first was
--   erased) is covered too. Only the exact full number is matched; never
--   partial digits, names or e-mail. Records stay; outreach stops: no
--   number is shown or revealed (lists, lead pages, Reveal, the pipeline
--   export), no call can be logged or placed, Auto Assign and the stale-lead
--   job skip the lead, and a lead with no agent cannot be given to one (a
--   file assignment skips it). An agent-to-agent transfer (offboarding)
--   still moves it. Only an administrator can clear it, with a reason.
-- * Follow-up history. Every follow-up creation, time change, completion,
--   cancellation, reopening and agent change is recorded with the old and
--   new time and status, who did it when the CRM knows (otherwise
--   "system"), and for time changes made from the follow-up form the
--   reason: customer asked (checked against an answered call in the
--   previous 24 hours) or internal. A follow-up's effective due time moves
--   only with a checked customer request, so postponing does not hide a
--   missed callback.
-- Edited with checked edits: agent_lead_list (focused pipeline, protection,
-- Do Not Contact), reveal_phone, lead_contact_phones, private_phone and
-- log_manual_call (Do Not Contact), auto_assign_pool, run_crm_job_037 and
-- assign_lead_import (not given out). handover_lead, assign_lead,
-- crm_mutate, the KPIs and the Auto Assign settings are unchanged.
begin;
set local lock_timeout='5s';
do $$ begin
 if to_regprocedure('public.agent_lead_list(uuid,jsonb)') is null
  or position('Update 094' in pg_get_functiondef('public.agent_lead_list(uuid,jsonb)'::regprocedure))=0
  or to_regprocedure('public.log_manual_call(uuid,uuid,jsonb,text)') is null
  or to_regprocedure('public.reveal_phone(uuid,uuid,text,integer)') is null
  or to_regprocedure('public.lead_contact_phones(uuid,uuid[],text)') is null
  or to_regprocedure('public.private_phone(uuid)') is null
  or to_regprocedure('public.auto_assign_pool(timestamptz)') is null
  or to_regprocedure('public.assign_lead_import(uuid,uuid,uuid,text)') is null
  or to_regprocedure('public.run_crm_job_037(text,jsonb)') is null
  or to_regprocedure('public.crm_mutate(text,uuid,jsonb,uuid,text)') is null
  or to_regprocedure('public.accounts_admin(uuid)') is null then
  raise exception 'Apply CRM updates up to 094 before update 095.';
 end if;
end $$;

-- ---------------------------------------------------------------- tables
create table if not exists crm_private.lead_protections(
 id uuid primary key default gen_random_uuid(),
 lead_id uuid not null references public.leads(id) on delete cascade,
 agent_id uuid not null references public.profiles(id),
 -- The assignment it belongs to (the lead's assigned_at when protected).
 assigned_at timestamptz not null,
 category text not null check (category in ('interested','follow_up','deal_discussion','site_visit')),
 call_id uuid references public.calls(id) on delete set null,
 evidence jsonb not null default '{}'::jsonb,
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 review_after timestamptz,
 review_count integer not null default 0 check (review_count>=0),
 extension_count integer not null default 0 check (extension_count>=0),
 ended_at timestamptz,
 ended_by uuid references public.profiles(id),
 end_reason text check (end_reason in ('released','withdrawn','owner_changed','lead_deleted','won','lost','do_not_contact')),
 end_note text check (char_length(end_note)<=1000),
 constraint lead_protections_end check ((ended_at is null)=(end_reason is null))
);
create unique index if not exists lead_protections_one_open on crm_private.lead_protections(lead_id) where ended_at is null;
create index if not exists lead_protections_agent_open on crm_private.lead_protections(agent_id) where ended_at is null;
create index if not exists lead_protections_lead on crm_private.lead_protections(lead_id,created_at desc);

create table if not exists crm_private.lead_protection_events(
 id bigint generated always as identity primary key,
 protection_id uuid not null references crm_private.lead_protections(id) on delete cascade,
 lead_id uuid not null references public.leads(id) on delete cascade,
 actor_id uuid references public.profiles(id),
 action text not null check (action in ('protected','updated','kept','extended','released','withdrawn','ended')),
 reason text check (char_length(reason)<=1000),
 review_after timestamptz,
 details jsonb not null default '{}'::jsonb,
 created_at timestamptz not null default now()
);
create index if not exists lead_protection_events_protection on crm_private.lead_protection_events(protection_id,id);

create table if not exists crm_private.contact_blocks(
 id uuid primary key default gen_random_uuid(),
 -- The lead it was recorded on (kept empty if that lead is later erased)
 -- and the lead's full number then, the CRM's one-number-one-lead key.
 lead_id uuid references public.leads(id) on delete set null,
 phone text,
 reason text not null check (char_length(btrim(reason)) between 5 and 500),
 created_by uuid references public.profiles(id),
 created_at timestamptz not null default now(),
 cleared_at timestamptz,
 cleared_by uuid references public.profiles(id),
 clear_reason text check (char_length(btrim(clear_reason)) between 10 and 500),
 constraint contact_blocks_clear check ((cleared_at is null)=(clear_reason is null))
);
create unique index if not exists contact_blocks_open_phone on crm_private.contact_blocks(phone) where cleared_at is null and phone is not null;
create unique index if not exists contact_blocks_open_lead on crm_private.contact_blocks(lead_id) where cleared_at is null and lead_id is not null;

create table if not exists crm_private.followup_changes(
 id bigint generated always as identity primary key,
 followup_id uuid not null references public.followups(id) on delete cascade,
 lead_id uuid not null references public.leads(id) on delete cascade,
 event text not null check (event in ('created','rescheduled','completed','cancelled','reopened','reassigned','updated')),
 old_due_at timestamptz,
 new_due_at timestamptz,
 old_status text,
 new_status text,
 old_agent_id uuid,
 new_agent_id uuid,
 -- Who made the change when the CRM knows (hd.actor_id, set by the CRM's
 -- own write functions); otherwise none, shown as the system.
 actor_id uuid references public.profiles(id),
 actor_known boolean not null,
 reason text not null check (reason in ('customer_requested','internal','not_given','system')),
 note text check (char_length(note)<=500),
 -- The answered call that backs a "customer asked" change, if any.
 customer_contact_at timestamptz,
 created_at timestamptz not null default now()
);
create index if not exists followup_changes_followup on crm_private.followup_changes(followup_id,id);
create index if not exists followup_changes_lead on crm_private.followup_changes(lead_id,created_at desc);
create index if not exists followup_changes_actor on crm_private.followup_changes(actor_id,created_at desc) where actor_id is not null;

alter table crm_private.lead_protections enable row level security;
alter table crm_private.lead_protection_events enable row level security;
alter table crm_private.contact_blocks enable row level security;
alter table crm_private.followup_changes enable row level security;
revoke all on crm_private.lead_protections,crm_private.lead_protection_events,crm_private.contact_blocks,
 crm_private.followup_changes from public,anon,authenticated;

-- --------------------------------------------------------------- helpers
-- Whole working days after p_from's day up to and including p_to's day, in
-- Pakistan time: the CRM's work days, less holidays and, for an agent, their
-- approved leave.
create or replace function public.working_days_between(p_from timestamptz,p_to timestamptz,p_agent uuid)
returns integer language sql stable security definer set search_path='' as $$
 select case when p_from is null or p_to is null or p_to<=p_from then 0 else (
  select count(*)::integer from public.crm_settings s
  cross join generate_series((p_from at time zone 'Asia/Karachi')::date+1,
   least((p_to at time zone 'Asia/Karachi')::date,(p_from at time zone 'Asia/Karachi')::date+730),interval '1 day') g(d)
  where s.id and extract(isodow from g.d)::smallint=any(s.work_days)
   and not exists(select 1 from public.attendance_holidays h where h.holiday_date=g.d::date)
   and (p_agent is null or not exists(select 1 from public.attendance_leave_requests r where r.user_id=p_agent
    and r.status='approved' and g.d::date between r.start_date and r.end_date))) end
$$;

-- A note written in words: at least two words, eight letters and four
-- different letters. A minimum, never proof on its own: it only counts
-- together with an answered call and is watched by the reviews below.
create or replace function public.meaningful_note(p_text text) returns boolean
language sql immutable set search_path='' as $$
 with t as (select btrim(regexp_replace(coalesce(p_text,''),'\s+',' ','g')) v),
 l as (select v,regexp_replace(v,'[[:space:][:punct:][:digit:]]','','g') letters from t)
 select char_length(letters)>=8 and coalesce(array_length(regexp_split_to_array(v,' '),1),0)>=2
  and (select count(distinct ch) from regexp_split_to_table(lower(letters),'') ch)>=4 from l
$$;

-- Do Not Contact: an open block on the lead, or on its exact full number.
create or replace function public.lead_contact_blocked(p_lead uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from crm_private.contact_blocks b where b.cleared_at is null
  and (b.lead_id=p_lead or b.phone=(select p.phone from crm_private.lead_phones p where p.lead_id=p_lead)))
$$;

-- The CRM user behind the current change, when one of its write functions
-- set it; otherwise null (the system).
create or replace function public.crm_known_actor() returns uuid
language plpgsql stable security definer set search_path='' as $$
declare v uuid;
begin
 begin v=nullif(current_setting('hd.actor_id',true),'')::uuid;
 exception when others then return null;
 end;
 if v is not null and exists(select 1 from public.profiles p where p.id=v) then return v;end if;
 return null;
end $$;

-- ------------------------------------------------------ follow-up history
create or replace function public.record_followup_change() returns trigger
language plpgsql security definer set search_path='' as $$
declare v_event text;v_actor uuid;v_reason text;v_note text;v_contact timestamptz;
begin
 if tg_op='INSERT' then v_event='created';
 elsif new.status is distinct from old.status then
  v_event=case when new.status='completed' then 'completed' when new.status='cancelled' then 'cancelled'
   when new.status='pending' then 'reopened' else 'updated' end;
 elsif new.due_at is distinct from old.due_at then v_event='rescheduled';
 elsif new.agent_id is distinct from old.agent_id then v_event='reassigned';
 elsif new.lead_id is distinct from old.lead_id then v_event='updated';
 else return null;end if;
 v_actor=public.crm_known_actor();
 -- The reason travels from followup_change, in this transaction only.
 v_reason=nullif(current_setting('hd.followup_reason',true),'');
 if v_event not in ('rescheduled','reopened') or v_reason is null or v_reason not in ('customer_requested','internal') then
  v_reason=case when v_actor is not null then 'not_given' else 'system' end;
 end if;
 if v_reason<>'system' then v_note=left(nullif(btrim(current_setting('hd.followup_note',true)),''),500);end if;
 if v_reason='customer_requested' then
  select max(c.started_at) into v_contact from public.calls c where c.lead_id=new.lead_id and c.status='completed'
   and c.started_at>=now()-interval '24 hours';
 end if;
 insert into crm_private.followup_changes(followup_id,lead_id,event,old_due_at,new_due_at,old_status,new_status,
  old_agent_id,new_agent_id,actor_id,actor_known,reason,note,customer_contact_at)
 values(new.id,new.lead_id,v_event,case when tg_op='UPDATE' then old.due_at end,new.due_at,
  case when tg_op='UPDATE' then old.status end,new.status,case when tg_op='UPDATE' then old.agent_id end,new.agent_id,
  v_actor,v_actor is not null,v_reason,v_note,v_contact);
 return null;
end $$;
drop trigger if exists record_followup_change on public.followups;
create trigger record_followup_change after insert or update of due_at,status,agent_id,lead_id on public.followups
 for each row execute function public.record_followup_change();

-- The time a follow-up is really due: its first known time, moved later
-- only by a customer request backed by an answered call (an earlier time
-- always counts). Without history (made before update 095), its due time.
create or replace function public.followup_effective_due(p_followup uuid) returns timestamptz
language plpgsql stable security definer set search_path='' as $$
declare v_due timestamptz;e record;eff timestamptz;
begin
 select f.due_at into v_due from public.followups f where f.id=p_followup;
 if not found then return null;end if;
 for e in select * from crm_private.followup_changes x where x.followup_id=p_followup order by x.id loop
  if eff is null then eff=case when e.event='created' then e.new_due_at else coalesce(e.old_due_at,e.new_due_at) end;end if;
  if e.event in ('rescheduled','reopened') and e.new_due_at is not null then
   eff=case when e.reason='customer_requested' and e.customer_contact_at is not null then e.new_due_at
    else least(eff,e.new_due_at) end;
  end if;
 end loop;
 return coalesce(eff,v_due);
end $$;

-- A follow-up time change from the follow-up form, with its reason: the
-- reason is set for this transaction, then the CRM's own write function
-- makes the change with its usual checks and audit.
create or replace function public.followup_change(p_actor uuid,p_followup uuid,p_data jsonb,p_reason text,p_note text,p_request text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
 if p_reason is null or p_reason not in ('customer_requested','internal') then
  raise exception 'Choose why the follow-up time changed: the customer asked, or an internal reason' using errcode='22023';end if;
 if p_note is not null and char_length(p_note)>500 then
  raise exception 'Choose a note of 500 characters or fewer' using errcode='22023';end if;
 perform set_config('hd.followup_reason',p_reason,true);
 perform set_config('hd.followup_note',coalesce(btrim(p_note),''),true);
 result=public.crm_mutate('followups',p_followup,p_data,p_actor,p_request);
 perform set_config('hd.followup_reason','',true);
 perform set_config('hd.followup_note','',true);
 return result;
end $$;

-- A follow-up's history: administrators, or the agent the lead or the
-- follow-up belongs to.
create or replace function public.followup_history(p_actor uuid,p_followup uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_role text;f public.followups;v_owner uuid;
begin
 select role into v_role from public.profiles where id=p_actor and active;
 if not found then raise exception 'Forbidden' using errcode='42501';end if;
 select * into f from public.followups where id=p_followup;
 if not found then raise exception 'Follow-up not found' using errcode='P0002';end if;
 select assigned_agent into v_owner from public.active_leads where id=f.lead_id;
 if v_role<>'admin' and (v_role<>'agent' or v_owner is distinct from p_actor) then
  raise exception 'Follow-up not found' using errcode='P0002';end if;
 return jsonb_build_object('id',f.id,'due_at',f.due_at,'status',f.status,
  'effective_due_at',public.followup_effective_due(f.id),
  'postponements',(select count(*) from crm_private.followup_changes x where x.followup_id=f.id
   and x.event in ('rescheduled','reopened') and x.new_due_at>coalesce(x.old_due_at,'-infinity')
   and not (x.reason='customer_requested' and x.customer_contact_at is not null)),
  'events',coalesce((select jsonb_agg(jsonb_build_object('event',x.event,'at',x.created_at,
    'old_due_at',x.old_due_at,'new_due_at',x.new_due_at,'old_status',x.old_status,'new_status',x.new_status,
    'actor_name',case when x.actor_known then coalesce(p.name,'A former user') else 'System' end,
    'reason',x.reason,'note',x.note,'customer_contact_at',x.customer_contact_at) order by x.id)
   from crm_private.followup_changes x left join public.profiles p on p.id=x.actor_id where x.followup_id=f.id),'[]'::jsonb));
end $$;

-- ----------------------------------------------------------- protection
-- What supports protecting a lead for its agent now: ok, or the reason not.
create or replace function public.lead_protection_evidence(p_lead uuid,p_agent uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare l public.leads;c public.calls;v_since timestamptz;cat text;v_fu uuid;v_visit uuid;v_deal uuid;v_note boolean;refuse text;
begin
 select * into l from public.leads where id=p_lead;
 if not found or l.deleted_at is not null then return jsonb_build_object('ok',false,'reason','Lead not found');end if;
 if l.assigned_agent is distinct from p_agent then
  return jsonb_build_object('ok',false,'reason','Only the agent the lead is assigned to can add it to their pipeline.');end if;
 if l.status in ('won','lost') then
  return jsonb_build_object('ok',false,'reason','A won or lost lead is not kept in the pipeline.');end if;
 if public.lead_contact_blocked(p_lead) then
  return jsonb_build_object('ok',false,'reason','This customer asked not to be contacted.');end if;
 v_since=coalesce(l.assigned_at,'-infinity');
 -- The latest answered call of this assignment, logged by the agent or an
 -- administrator (never someone else's, never an unanswered call).
 select x.* into c from public.calls x where x.lead_id=p_lead and x.status='completed' and x.outcome is not null
  and x.created_at>=v_since
  and exists(select 1 from public.audit_log a join public.profiles pr on pr.id=a.actor_id
   where a.entity='calls' and a.entity_id=x.id::text and a.action in ('create','call.manual_logged')
    and (a.actor_id=p_agent or pr.role='admin'))
  order by x.started_at desc,x.created_at desc,x.id desc limit 1;
 if c.id is null then
  return jsonb_build_object('ok',false,'reason','Log an answered call with the customer first: a lead joins your pipeline after a conversation marked Interested, Follow-up required, Deal discussion or Site visit scheduled.');
 end if;
 cat=case c.outcome when 'Interested' then 'interested' when 'Follow-up required' then 'follow_up'
  when 'Deal discussion' then 'deal_discussion' when 'Site visit scheduled' then 'site_visit' end;
 if cat is null then
  return jsonb_build_object('ok',false,'reason',format('Your latest conversation with this customer was marked %s. A lead joins your pipeline after a conversation marked Interested, Follow-up required, Deal discussion or Site visit scheduled.',c.outcome));
 end if;
 select f.id into v_fu from public.followups f where f.lead_id=p_lead and f.status='pending' and f.agent_id=p_agent
  and f.created_at>=v_since order by f.due_at limit 1;
 select v.id into v_visit from public.visits v where v.lead_id=p_lead and v.status='scheduled' and v.agent_id=p_agent
  and v.scheduled_at>=now()-interval '1 day' order by v.scheduled_at limit 1;
 select d.id into v_deal from public.deals d where d.lead_id=p_lead and d.stage in ('discussion','negotiation')
  and (d.agent_id=p_agent or d.created_at>=v_since) order by d.updated_at desc limit 1;
 -- The customer's words: the call's notes, or a note the agent wrote on the
 -- lead in this assignment.
 v_note=public.meaningful_note(c.notes) or exists(select 1 from public.notes n where n.lead_id=p_lead
  and n.created_at>=v_since and public.meaningful_note(n.body)
  and exists(select 1 from public.audit_log a where a.entity='notes' and a.entity_id=n.id::text
   and a.action='create' and a.actor_id=p_agent));
 refuse=case cat
  when 'interested' then case when v_fu is null and v_visit is null and v_deal is null and not v_note then
   'Add a short note about what the customer wants, or schedule the next step (a follow-up or site visit).' end
  when 'follow_up' then case when v_fu is null then
   'Schedule the follow-up first: a Follow-up required lead joins your pipeline with its next call time.'
   when not v_note then 'Add a short note about what the customer asked for, so the follow-up has its context.' end
  when 'deal_discussion' then case when v_deal is null and not v_note then
   'Add the deal, or a short note about what was discussed (price, plot or payment plan).' end
  when 'site_visit' then case when v_visit is null then
   'Schedule the site visit first: a Site visit scheduled lead joins your pipeline with its visit.' end
 end;
 return jsonb_build_object('ok',refuse is null,'reason',refuse,'category',cat,'call_id',c.id,
  'evidence',jsonb_build_object('call_id',c.id,'call_at',c.started_at,'outcome',c.outcome,
   'duration_seconds',c.duration_seconds,'followup_id',v_fu,'visit_id',v_visit,'deal_id',v_deal,'note',v_note));
end $$;

-- A protection's state for agents and administrators, worked out now.
create or replace function public.protection_status(p_protection uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare p crm_private.lead_protections;act timestamptz;inactive integer;v_fu uuid;v_fu_due timestamptz;eff timestamptz;
 overdue integer=0;postponed integer=0;changed text;flags text[]='{}';due_review boolean;state text;v_short boolean;cycles integer;
begin
 select * into p from crm_private.lead_protections where id=p_protection;
 if not found then return null;end if;
 -- The latest answered call or completed visit of the assignment.
 select greatest((select max(c.started_at) from public.calls c where c.lead_id=p.lead_id and c.status='completed'
   and c.created_at>=p.assigned_at),
  (select max(v.updated_at) from public.visits v where v.lead_id=p.lead_id and v.status='completed'
   and v.updated_at>=p.assigned_at)) into act;
 act=coalesce(act,p.created_at);
 inactive=public.working_days_between(act,now(),p.agent_id);
 select f.id,f.due_at into v_fu,v_fu_due from public.followups f where f.lead_id=p.lead_id and f.status='pending'
  and f.agent_id=p.agent_id order by f.due_at limit 1;
 if v_fu is not null then
  eff=public.followup_effective_due(v_fu);
  if eff<now() then overdue=public.working_days_between(eff,now(),p.agent_id);end if;
  select count(*) into postponed from crm_private.followup_changes x where x.followup_id=v_fu
   and x.event in ('rescheduled','reopened') and x.new_due_at>coalesce(x.old_due_at,'-infinity')
   and not (x.reason='customer_requested' and x.customer_contact_at is not null);
 end if;
 -- A newer answered call whose outcome is not one of the four.
 select c.outcome into changed from public.calls c where c.lead_id=p.lead_id and c.status='completed'
  and c.outcome is not null and c.created_at>p.created_at
  order by c.started_at desc,c.created_at desc,c.id desc limit 1;
 if changed in ('Interested','Follow-up required','Deal discussion','Site visit scheduled') then changed=null;end if;
 select c.duration_seconds<30 into v_short from public.calls c where c.id=p.call_id;
 select count(*) into cycles from crm_private.lead_protections x where x.lead_id=p.lead_id and x.agent_id=p.agent_id
  and x.created_at>=now()-interval '30 days';
 if inactive>=7 then flags=flags||'inactive_7'::text;end if;
 if inactive>=14 then flags=flags||'inactive_14'::text;end if;
 if eff<now() then flags=flags||'followup_overdue'::text;end if;
 if overdue>6 then flags=flags||'followup_missed'::text;end if;
 if changed is not null then flags=flags||'outcome_changed'::text;end if;
 if postponed>3 then flags=flags||'postponed_often'::text;end if;
 if p.extension_count>=3 then flags=flags||'extended_often'::text;end if;
 if coalesce(v_short,false) then flags=flags||'short_call'::text;end if;
 if cycles>=3 then flags=flags||'repeated_protection'::text;end if;
 if exists(select 1 from public.visits v where v.lead_id=p.lead_id and v.status='scheduled' and v.agent_id=p.agent_id
   and v.scheduled_at<now()-interval '1 day') then flags=flags||'visit_unresolved'::text;end if;
 due_review=(inactive>=14 or overdue>6 or changed is not null) and (p.review_after is null or p.review_after<=now());
 state=case when p.ended_at is not null then 'ended' when due_review then 'review'
  when inactive>=7 or eff<now() then 'attention' else 'active' end;
 return jsonb_build_object('id',p.id,'lead_id',p.lead_id,'agent_id',p.agent_id,'category',p.category,'state',state,
  'protected_at',p.created_at,'last_activity_at',act,'inactive_days',inactive,
  'followup_id',v_fu,'followup_due_at',v_fu_due,'followup_effective_due_at',eff,'followup_overdue_days',overdue,
  'postponements',postponed,'outcome_changed',changed,'review_after',p.review_after,'review_count',p.review_count,
  'extension_count',p.extension_count,'flags',to_jsonb(flags),'ended_at',p.ended_at,'end_reason',p.end_reason);
end $$;

-- Ends an open protection, with its event and audit entry.
create or replace function public.end_protection(p_protection uuid,p_actor uuid,p_reason text,p_note text,
 p_action text,p_audit text,p_request text) returns void
language plpgsql security definer set search_path='' as $$
declare v_lead uuid;
begin
 update crm_private.lead_protections set ended_at=now(),ended_by=p_actor,end_reason=p_reason,
  end_note=left(nullif(btrim(p_note),''),1000),updated_at=now()
  where id=p_protection and ended_at is null returning lead_id into v_lead;
 if v_lead is null then return;end if;
 insert into crm_private.lead_protection_events(protection_id,lead_id,actor_id,action,reason,details)
  values(p_protection,v_lead,p_actor,p_action,left(nullif(btrim(p_note),''),1000),jsonb_build_object('end_reason',p_reason));
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
  values(p_actor,p_audit,'leads',v_lead::text,p_request,
   jsonb_build_object('protection_id',p_protection,'reason',p_reason));
end $$;

-- A lead that leaves its agent, is deleted or becomes Won or Lost ends its
-- protection (never moved to the next agent).
create or replace function public.end_lead_protection() returns trigger
language plpgsql security definer set search_path='' as $$
declare v_id uuid;v_reason text;
begin
 select id into v_id from crm_private.lead_protections where lead_id=new.id and ended_at is null;
 if v_id is null then return null;end if;
 v_reason=case when new.deleted_at is not null and old.deleted_at is null then 'lead_deleted'
  when new.assigned_agent is distinct from old.assigned_agent then 'owner_changed'
  when new.status in ('won','lost') and new.status is distinct from old.status then new.status end;
 if v_reason is not null then
  perform public.end_protection(v_id,public.crm_known_actor(),v_reason,null,'ended','lead.protection_ended',
   nullif(current_setting('hd.request_id',true),''));
 end if;
 return null;
end $$;
drop trigger if exists end_lead_protection on public.leads;
create trigger end_lead_protection after update of assigned_agent,status,deleted_at on public.leads
 for each row execute function public.end_lead_protection();

-- The lead's agent adds it to My Lead Pipeline. A note, if given, is saved
-- first as the agent's own lead note (kept even when protection is refused).
create or replace function public.lead_protect(p_actor uuid,p_lead uuid,p_note text,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare ev jsonb;cur crm_private.lead_protections;v_assigned timestamptz;v_owner uuid;v_id uuid;
begin
 perform 1 from public.profiles where id=p_actor and active and role='agent' and deleted_at is null for share;
 if not found then raise exception 'Only the agent the lead is assigned to can add it to their pipeline' using errcode='42501';end if;
 perform 1 from public.active_leads where id=p_lead for update;
 select assigned_agent,assigned_at into v_owner,v_assigned from public.leads where id=p_lead and deleted_at is null;
 if not found or v_owner is distinct from p_actor then raise exception 'Lead not found' using errcode='P0002';end if;
 if p_note is not null and btrim(p_note)<>'' then
  if char_length(p_note)>2000 then raise exception 'Choose a note of 2000 characters or fewer' using errcode='22023';end if;
  perform public.crm_mutate('notes',null,jsonb_build_object('lead_id',p_lead,'body',btrim(p_note)),p_actor,p_request);
 end if;
 ev=public.lead_protection_evidence(p_lead,p_actor);
 if not (ev->>'ok')::boolean then
  return jsonb_build_object('protected',false,'reason',ev->>'reason','note_saved',p_note is not null and btrim(p_note)<>'');
 end if;
 select * into cur from crm_private.lead_protections where lead_id=p_lead and ended_at is null for update;
 if found and cur.agent_id=p_actor then
  if cur.category=ev->>'category' and cur.call_id is not distinct from (ev->>'call_id')::uuid then
   return jsonb_build_object('protected',true,'changed',false,'protection',public.protection_status(cur.id));
  end if;
  update crm_private.lead_protections set category=ev->>'category',call_id=(ev->>'call_id')::uuid,
   evidence=ev->'evidence',updated_at=now() where id=cur.id;
  insert into crm_private.lead_protection_events(protection_id,lead_id,actor_id,action,details)
   values(cur.id,p_lead,p_actor,'updated',jsonb_build_object('category',ev->>'category','previous_category',cur.category));
  insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
   values(p_actor,'lead.protection_updated','leads',p_lead::text,p_request,
    jsonb_build_object('protection_id',cur.id,'category',ev->>'category','agent_id',p_actor));
  v_id=cur.id;
 else
  if found then
   perform public.end_protection(cur.id,null,'owner_changed',null,'ended','lead.protection_ended',p_request);
  end if;
  insert into crm_private.lead_protections(lead_id,agent_id,assigned_at,category,call_id,evidence)
   values(p_lead,p_actor,coalesce(v_assigned,(select max(a.created_at) from public.assignments a
     where a.lead_id=p_lead and a.agent_id=p_actor),now()),
    ev->>'category',(ev->>'call_id')::uuid,ev->'evidence') returning id into v_id;
  insert into crm_private.lead_protection_events(protection_id,lead_id,actor_id,action,details)
   values(v_id,p_lead,p_actor,'protected',jsonb_build_object('category',ev->>'category'));
  insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
   values(p_actor,'lead.protected','leads',p_lead::text,p_request,
    jsonb_build_object('protection_id',v_id,'category',ev->>'category','agent_id',p_actor));
 end if;
 return jsonb_build_object('protected',true,'changed',true,'protection',public.protection_status(v_id));
end $$;

-- The agent takes their lead out of My Lead Pipeline.
create or replace function public.lead_unprotect(p_actor uuid,p_lead uuid,p_reason text,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_id uuid;
begin
 perform 1 from public.profiles where id=p_actor and active and role='agent' and deleted_at is null for share;
 if not found then raise exception 'Forbidden' using errcode='42501';end if;
 if p_reason is not null and char_length(p_reason)>500 then
  raise exception 'Choose a reason of 500 characters or fewer' using errcode='22023';end if;
 select p.id into v_id from crm_private.lead_protections p join public.leads l on l.id=p.lead_id
  where p.lead_id=p_lead and p.ended_at is null and p.agent_id=p_actor and l.assigned_agent=p_actor for update of p;
 if v_id is null then raise exception 'This lead is not in your protected pipeline' using errcode='P0002';end if;
 perform public.end_protection(v_id,p_actor,'withdrawn',p_reason,'withdrawn','lead.protection_released',p_request);
 return jsonb_build_object('protected',false);
end $$;

-- An administrator reviews a protection: keep it (next review in 14 days),
-- extend it to a chosen date, or release it. Always with a reason.
create or replace function public.protection_review(p_actor uuid,p_protection uuid,p_action text,p_reason text,
 p_review_after date,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare p crm_private.lead_protections;v_after timestamptz;v_today date=(now() at time zone 'Asia/Karachi')::date;
begin
 perform public.accounts_admin(p_actor);
 if p_action is null or p_action not in ('keep','extend','release')
  or p_reason is null or char_length(btrim(p_reason)) not between 10 and 1000 then
  raise exception 'Choose keep, extend or release, with a reason of 10 to 1000 characters' using errcode='22023';end if;
 if p_action='extend' and (p_review_after is null or p_review_after<=v_today or p_review_after>v_today+180) then
  raise exception 'Choose a review date from tomorrow to 180 days ahead' using errcode='22023';end if;
 select * into p from crm_private.lead_protections where id=p_protection for update;
 if not found or p.ended_at is not null then
  raise exception 'This protection has already ended' using errcode='P0002';end if;
 if p_action='release' then
  perform public.end_protection(p.id,p_actor,'released',p_reason,'released','lead.protection_released',p_request);
 else
  v_after=case when p_action='keep' then now()+interval '14 days'
   else (p_review_after::timestamp at time zone 'Asia/Karachi') end;
  update crm_private.lead_protections set review_after=v_after,review_count=review_count+1,
   extension_count=extension_count+case when p_action='extend' then 1 else 0 end,updated_at=now() where id=p.id;
  insert into crm_private.lead_protection_events(protection_id,lead_id,actor_id,action,reason,review_after)
   values(p.id,p.lead_id,p_actor,case when p_action='keep' then 'kept' else 'extended' end,btrim(p_reason),v_after);
  insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
   values(p_actor,'lead.protection_reviewed','leads',p.lead_id::text,p_request,
    jsonb_build_object('protection_id',p.id,'review',p_action,'review_after',v_after,'agent_id',p.agent_id));
 end if;
 return public.protection_status(p.id);
end $$;

-- A protection's events, latest last: administrators, or its agent.
create or replace function public.protection_history(p_actor uuid,p_protection uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_role text;p crm_private.lead_protections;
begin
 select role into v_role from public.profiles where id=p_actor and active;
 if not found then raise exception 'Forbidden' using errcode='42501';end if;
 select * into p from crm_private.lead_protections where id=p_protection;
 if not found or (v_role<>'admin' and p.agent_id is distinct from p_actor) then
  raise exception 'Protection not found' using errcode='P0002';end if;
 return jsonb_build_object('protection',public.protection_status(p.id),
  'events',coalesce((select jsonb_agg(jsonb_build_object('action',e.action,'at',e.created_at,
    'actor_name',coalesce(u.name,case when e.actor_id is null then 'System' else 'A former user' end),
    'reason',e.reason,'review_after',e.review_after,'details',e.details) order by e.id)
   from crm_private.lead_protection_events e left join public.profiles u on u.id=e.actor_id
   where e.protection_id=p.id),'[]'::jsonb));
end $$;

-- Administrators: every agent's protected leads, by state and category,
-- and the patterns worth a look. Nothing here changes a lead.
create or replace function public.protection_overview(p_actor uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
 perform public.accounts_admin(p_actor);
 with opened as (
  select p.id,p.agent_id,p.category,public.protection_status(p.id) s from crm_private.lead_protections p
  join public.leads l on l.id=p.lead_id where p.ended_at is null and l.deleted_at is null
 ), per as (
  select o.agent_id,count(*) total,
   count(*) filter (where category='interested') interested,
   count(*) filter (where category='follow_up') follow_up,
   count(*) filter (where category='deal_discussion') deal_discussion,
   count(*) filter (where category='site_visit') site_visit,
   count(*) filter (where (s->>'inactive_days')::integer<7) recently_active,
   count(*) filter (where (s->>'inactive_days')::integer>=7) inactive,
   count(*) filter (where s->>'state'='attention') attention,
   count(*) filter (where s->>'state'='review') review,
   count(*) filter (where s->'flags' ? 'followup_overdue') followups_overdue,
   count(*) filter (where s->'flags' ? 'short_call') short_calls,
   count(*) filter (where s->'flags' ? 'postponed_often') postponed_often,
   count(*) filter (where s->'flags' ? 'extended_often') extended_often,
   count(*) filter (where s->'flags' ? 'repeated_protection') repeated_protection
  from opened o group by o.agent_id
 ), moves as (
  -- Time changes in the last 30 days without a checked customer request.
  select x.actor_id agent_id,count(*) n from crm_private.followup_changes x
  where x.created_at>=now()-interval '30 days' and x.event in ('rescheduled','reopened')
   and x.new_due_at>coalesce(x.old_due_at,'-infinity')
   and not (x.reason='customer_requested' and x.customer_contact_at is not null) and x.actor_id is not null
  group by x.actor_id
 ), lst as (
  select a.id,a.name,a.active,coalesce(per.total,0) total,per.interested,per.follow_up,per.deal_discussion,
   per.site_visit,per.recently_active,per.inactive,per.attention,per.review,per.followups_overdue,per.short_calls,
   per.postponed_often,per.extended_often,per.repeated_protection,coalesce(m.n,0) unexplained_reschedules
  from public.profiles a left join per on per.agent_id=a.id left join moves m on m.agent_id=a.id
  where a.role='agent' and a.deleted_at is null and (a.active or per.total>0)
 )
 select jsonb_build_object(
  'totals',(select jsonb_build_object('protected',coalesce(sum(total),0),'attention',coalesce(sum(attention),0),
    'review',coalesce(sum(review),0),'followups_overdue',coalesce(sum(followups_overdue),0)) from per),
  'agents',coalesce((select jsonb_agg(jsonb_build_object('agent_id',r.id,'name',r.name,'active',r.active,
    'total',r.total,'interested',coalesce(r.interested,0),'follow_up',coalesce(r.follow_up,0),
    'deal_discussion',coalesce(r.deal_discussion,0),'site_visit',coalesce(r.site_visit,0),
    'recently_active',coalesce(r.recently_active,0),'inactive',coalesce(r.inactive,0),
    'attention',coalesce(r.attention,0),'review',coalesce(r.review,0),
    'followups_overdue',coalesce(r.followups_overdue,0),'unexplained_reschedules',r.unexplained_reschedules,
    -- Patterns: a warning to look at, never an action.
    'patterns',to_jsonb(array_remove(array[
      case when coalesce(r.inactive,0)>=5 and coalesce(r.inactive,0)*2>=r.total then 'mostly_inactive' end,
      case when coalesce(r.followups_overdue,0)>=5 or (coalesce(r.followups_overdue,0)>=3
        and coalesce(r.followups_overdue,0)*3>=r.total) then 'many_overdue' end,
      case when r.unexplained_reschedules>=10 then 'frequent_rescheduling' end,
      case when coalesce(r.short_calls,0)>=3 then 'short_calls' end,
      case when coalesce(r.postponed_often,0)>=1 then 'postponed_often' end,
      case when coalesce(r.extended_often,0)>=1 then 'extended_often' end,
      case when coalesce(r.repeated_protection,0)>=1 then 'repeated_protection' end],null)))
   order by coalesce(r.review,0) desc,coalesce(r.attention,0) desc,r.total desc,r.name) from lst r),'[]'::jsonb))
 into result;
 return result;
end $$;

-- Administrators: protected leads, 20 to a page, those needing review first.
create or replace function public.protection_list(p_actor uuid,p_query jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare q jsonb=coalesce(p_query,'{}'::jsonb);v_page integer;v_agent uuid;v_like text;v_no bigint;result jsonb;
begin
 perform public.accounts_admin(p_actor);
 if jsonb_typeof(q)<>'object' or exists(select 1 from jsonb_each(q) e where e.key not in ('agent','state','category','search','page')
   or jsonb_typeof(e.value) not in ('string','number')) then
  raise exception 'Choose valid filters' using errcode='22023';end if;
 begin
  v_page=coalesce((q->>'page')::integer,1);
  v_agent=(q->>'agent')::uuid;
 exception when others then raise exception 'Choose valid filters' using errcode='22023';
 end;
 if v_page not between 1 and 100000 or coalesce(q->>'state','active') not in ('active','attention','review','flagged')
  or coalesce(q->>'category','interested') not in ('interested','follow_up','deal_discussion','site_visit')
  or length(coalesce(q->>'search',''))>100 then
  raise exception 'Choose valid filters' using errcode='22023';end if;
 if nullif(btrim(coalesce(q->>'search','')),'') is not null then
  if btrim(q->>'search') ~* '^hd-?0*[0-9]{1,12}$' then v_no=regexp_replace(q->>'search','[^0-9]','','g')::bigint;
  else v_like='%'||replace(replace(replace(btrim(q->>'search'),'\','\\'),'%','\%'),'_','\_')||'%';end if;
 end if;
 with base as (
  select p.id,p.lead_id,l.lead_no,l.name,l.masked_phone,l.status lead_status,p.agent_id,a.name agent_name,
   public.protection_status(p.id) s
  from crm_private.lead_protections p join public.leads l on l.id=p.lead_id join public.profiles a on a.id=p.agent_id
  where p.ended_at is null and l.deleted_at is null and (v_agent is null or p.agent_id=v_agent)
   and (q->>'category' is null or p.category=q->>'category')
   and (v_no is null or l.lead_no=v_no) and (v_like is null or l.name ilike v_like)
 ), hits as (
  select b.* from base b where q->>'state' is null or b.s->>'state'=q->>'state'
   or (q->>'state'='flagged' and jsonb_array_length(b.s->'flags')>0)
 ), ordered as (
  select h.*,row_number() over(order by case h.s->>'state' when 'review' then 1 when 'attention' then 2 else 3 end,
   (h.s->>'inactive_days')::integer desc,h.lead_no desc) rn from hits h
 )
 select jsonb_build_object('page',v_page,'limit',20,'count',(select count(*) from hits),
  'data',coalesce((select jsonb_agg(jsonb_build_object('id',o.id,'lead_id',o.lead_id,'lead_no',o.lead_no,'name',o.name,
    'masked_phone',o.masked_phone,'lead_status',o.lead_status,'agent_id',o.agent_id,'agent_name',o.agent_name,
    'protection',o.s,
    'latest_answered',(select jsonb_build_object('outcome',c.outcome,'at',c.started_at) from public.calls c
      where c.lead_id=o.lead_id and c.status='completed' and c.outcome is not null
      order by c.started_at desc,c.created_at desc,c.id desc limit 1)) order by o.rn)
   from ordered o where o.rn>(v_page-1)*20 and o.rn<=v_page*20),'[]'::jsonb))
 into result;
 return result;
end $$;

-- ---------------------------------------------------------- Do Not Contact
create or replace function public.contact_block_record(p_actor uuid,p_lead uuid,p_reason text,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_role text;v_owner uuid;v_phone text;v_id uuid;v_open uuid;
begin
 select role into v_role from public.profiles where id=p_actor and active and deleted_at is null;
 if not found or v_role not in ('admin','agent') then raise exception 'Forbidden' using errcode='42501';end if;
 if p_reason is null or char_length(btrim(p_reason)) not between 5 and 500 then
  raise exception 'Choose a reason of 5 to 500 characters: what the customer asked' using errcode='22023';end if;
 perform 1 from public.active_leads where id=p_lead for update;
 select assigned_agent into v_owner from public.leads where id=p_lead and deleted_at is null;
 if not found or (v_role<>'admin' and v_owner is distinct from p_actor) then
  raise exception 'Lead not found' using errcode='P0002';end if;
 if public.lead_contact_blocked(p_lead) then
  raise exception 'This customer is already on Do Not Contact' using errcode='23505';end if;
 select phone into v_phone from crm_private.lead_phones where lead_id=p_lead;
 insert into crm_private.contact_blocks(lead_id,phone,reason,created_by)
  values(p_lead,v_phone,btrim(p_reason),p_actor) returning id into v_id;
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
  values(p_actor,'lead.contact_blocked','leads',p_lead::text,p_request,jsonb_build_object('block_id',v_id,'agent_id',v_owner));
 select id into v_open from crm_private.lead_protections where lead_id=p_lead and ended_at is null;
 if v_open is not null then
  perform public.end_protection(v_open,p_actor,'do_not_contact',null,'ended','lead.protection_ended',p_request);
 end if;
 return jsonb_build_object('id',v_id,'blocked',true);
end $$;

create or replace function public.contact_block_clear(p_actor uuid,p_block uuid,p_reason text,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare b crm_private.contact_blocks;
begin
 perform public.accounts_admin(p_actor);
 if p_reason is null or char_length(btrim(p_reason)) not between 10 and 500 then
  raise exception 'Choose a reason of 10 to 500 characters for clearing Do Not Contact' using errcode='22023';end if;
 select * into b from crm_private.contact_blocks where id=p_block for update;
 if not found or b.cleared_at is not null then raise exception 'This block is not open' using errcode='P0002';end if;
 update crm_private.contact_blocks set cleared_at=now(),cleared_by=p_actor,clear_reason=btrim(p_reason) where id=p_block;
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
  values(p_actor,'lead.contact_unblocked','leads',coalesce(b.lead_id::text,b.id::text),p_request,jsonb_build_object('block_id',b.id));
 return jsonb_build_object('id',b.id,'blocked',false);
end $$;

-- Administrators: Do Not Contact records, 20 to a page (open ones by default).
create or replace function public.contact_blocks_page(p_actor uuid,p_query jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare q jsonb=coalesce(p_query,'{}'::jsonb);v_page integer;v_like text;v_no bigint;result jsonb;
begin
 perform public.accounts_admin(p_actor);
 if jsonb_typeof(q)<>'object' or exists(select 1 from jsonb_each(q) e where e.key not in ('status','search','page')
   or jsonb_typeof(e.value) not in ('string','number')) then
  raise exception 'Choose valid filters' using errcode='22023';end if;
 begin v_page=coalesce((q->>'page')::integer,1);
 exception when others then raise exception 'Choose valid filters' using errcode='22023';
 end;
 if v_page not between 1 and 100000 or coalesce(q->>'status','open') not in ('open','cleared','all')
  or length(coalesce(q->>'search',''))>100 then
  raise exception 'Choose valid filters' using errcode='22023';end if;
 if nullif(btrim(coalesce(q->>'search','')),'') is not null then
  if btrim(q->>'search') ~* '^hd-?0*[0-9]{1,12}$' then v_no=regexp_replace(q->>'search','[^0-9]','','g')::bigint;
  else v_like='%'||replace(replace(replace(btrim(q->>'search'),'\','\\'),'%','\%'),'_','\_')||'%';end if;
 end if;
 with hits as (
  select b.*,l.lead_no,l.name lead_name,l.masked_phone,l.deleted_at lead_deleted_at,o.name agent_name,
   c.name created_by_name,x.name cleared_by_name,
   -- Other current leads with exactly this number (normally none: one
   -- lead per number).
   (select count(*) from crm_private.lead_phones ph join public.leads ol on ol.id=ph.lead_id
     where b.phone is not null and ph.phone=b.phone and ol.id is distinct from b.lead_id and ol.deleted_at is null) other_leads
  from crm_private.contact_blocks b left join public.leads l on l.id=b.lead_id
  left join public.profiles o on o.id=l.assigned_agent left join public.profiles c on c.id=b.created_by
  left join public.profiles x on x.id=b.cleared_by
  where (coalesce(q->>'status','open')='all' or (coalesce(q->>'status','open')='open')=(b.cleared_at is null))
   and (v_no is null or l.lead_no=v_no) and (v_like is null or l.name ilike v_like)
 )
 select jsonb_build_object('page',v_page,'limit',20,'count',(select count(*) from hits),
  'data',coalesce((select jsonb_agg(jsonb_build_object('id',h.id,'lead_id',h.lead_id,'lead_no',h.lead_no,'lead_name',h.lead_name,
    'masked_phone',h.masked_phone,'lead_deleted',h.lead_deleted_at is not null,'agent_name',h.agent_name,'reason',h.reason,
    'created_at',h.created_at,'created_by_name',h.created_by_name,'cleared_at',h.cleared_at,'cleared_by_name',h.cleared_by_name,
    'clear_reason',h.clear_reason,'other_leads',h.other_leads) order by h.created_at desc)
   from (select * from hits order by created_at desc offset (v_page-1)*20 limit 20) h),'[]'::jsonb))
 into result;
 return result;
end $$;

-- A lead's safeguards for its page: protection and Do Not Contact, for an
-- administrator or the lead's agent; for the agent, whether the lead can be
-- added to their pipeline now and why not.
create or replace function public.lead_safeguards(p_actor uuid,p_lead uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_role text;v_owner uuid;v_prot uuid;b crm_private.contact_blocks;
begin
 select role into v_role from public.profiles where id=p_actor and active and deleted_at is null;
 if not found or v_role not in ('admin','agent') then raise exception 'Forbidden' using errcode='42501';end if;
 select assigned_agent into v_owner from public.leads where id=p_lead and deleted_at is null;
 if not found or (v_role<>'admin' and v_owner is distinct from p_actor) then
  raise exception 'Lead not found' using errcode='P0002';end if;
 select id into v_prot from crm_private.lead_protections where lead_id=p_lead and ended_at is null;
 select * into b from crm_private.contact_blocks x where x.cleared_at is null
  and (x.lead_id=p_lead or x.phone=(select p.phone from crm_private.lead_phones p where p.lead_id=p_lead))
  order by x.created_at limit 1;
 return jsonb_build_object(
  'protection',case when v_prot is not null then public.protection_status(v_prot) end,
  'can_protect',case when v_role='agent' and v_prot is null then public.lead_protection_evidence(p_lead,p_actor)-'evidence' end,
  'contact_block',case when b.id is not null then jsonb_build_object('id',b.id,'reason',b.reason,'created_at',b.created_at,
   'created_by_name',(select name from public.profiles where id=b.created_by),'same_lead',b.lead_id is not distinct from p_lead) end);
end $$;

-- ----------------------------------------------- Do Not Contact assignment
-- A lead with no agent that is on Do Not Contact is not given to an agent.
-- Bulk assignment and distribution report it as failed and carry on; an
-- agent-to-agent transfer (offboarding) is allowed and the lead stays
-- uncontactable.
create or replace function public.guard_contact_block_owner() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if old.assigned_agent is null and new.assigned_agent is not null and public.lead_contact_blocked(new.id) then
  raise exception 'HD-%: this customer asked not to be contacted (Do Not Contact). Clear the block before giving the lead to an agent.',
   lpad(new.lead_no::text,6,'0') using errcode='22023';
 end if;
 return new;
end $$;
drop trigger if exists guard_contact_block_owner on public.leads;
create trigger guard_contact_block_owner before update of assigned_agent on public.leads
 for each row execute function public.guard_contact_block_owner();

-- ---------------------------------------------------------- checked edits
-- As in updates 061 to 094: each text must appear exactly once, or the
-- update stops and changes nothing. On a rerun the edited text is found and
-- left alone.
do $patch$
declare item record;body text;n integer;
begin
 for item in select * from (values
  -- The focused pipeline: the four outcomes or protected; by outcome and
  -- protection. Every other view and filter is as before.
  ('public.agent_lead_list(uuid,jsonb)',
   $t$   where e.key not in ('view','import','search','status','temperature','source','call','outcome','assignment','sort','page','country')$t$,
   $t$   where e.key not in ('view','import','search','status','temperature','source','call','outcome','assignment','sort','page','country',
    'focus','category','protection')$t$),
  ('public.agent_lead_list(uuid,jsonb)',
   $t$  or (v_view='pipeline' and (q ? 'import' or v_source is not null or v_call is not null$t$,
   $t$  -- Update 095: the focused pipeline, by outcome and protection.
  or (q ? 'focus' and (q->>'focus'<>'pipeline' or v_view<>'pipeline'))
  or (q ? 'category' and (not q ? 'focus' or q->>'category' not in ('interested','follow_up','deal_discussion','site_visit')))
  or (q ? 'protection' and (not q ? 'focus' or q->>'protection' not in ('protected','unprotected','attention','review')))
  or (v_view='pipeline' and (q ? 'import' or v_source is not null or v_call is not null$t$),
  ('public.agent_lead_list(uuid,jsonb)',
   $t$  select l.*,r.file_row,i.file_name,i.created_at file_added,$t$,
   $t$  select l.*,r.file_row,i.file_name,i.created_at file_added,pr.id protection_id,$t$),
  ('public.agent_lead_list(uuid,jsonb)',
   $t$  left join public.lead_imports i on i.id=l.import_id
$t$,
   $t$  left join public.lead_imports i on i.id=l.import_id
  -- Update 095: the lead's protection, while it is this agent's.
  left join crm_private.lead_protections pr on pr.lead_id=l.id and pr.ended_at is null and pr.agent_id=p_actor
$t$),
  ('public.agent_lead_list(uuid,jsonb)',
   $t$  where (v_view='assigned' or m.contact_at is not null or m.called_at is not null)$t$,
   $t$  where (v_view='assigned' or m.contact_at is not null or m.called_at is not null)
   and (q->>'focus' is null or m.protection_id is not null
    or m.contact_outcome in ('Interested','Follow-up required','Deal discussion','Site visit scheduled'))$t$),
  ('public.agent_lead_list(uuid,jsonb)',
   $t$  select m.* from matched m where v_temperature is null or coalesce(m.temperature,'none')=v_temperature$t$,
   $t$  select m.* from matched m where (v_temperature is null or coalesce(m.temperature,'none')=v_temperature)
   and (q->>'category' is null or m.contact_outcome=case q->>'category' when 'interested' then 'Interested'
    when 'follow_up' then 'Follow-up required' when 'deal_discussion' then 'Deal discussion' else 'Site visit scheduled' end)
   and (q->>'protection' is null or case q->>'protection' when 'protected' then m.protection_id is not null
    when 'unprotected' then m.protection_id is null
    else m.protection_id is not null and public.protection_status(m.protection_id)->>'state'=q->>'protection' end)$t$),
  ('public.agent_lead_list(uuid,jsonb)',
   $t$  'temperatures',case when v_view='pipeline' then (select jsonb_build_object($t$,
   $t$  -- Update 095: the focused pipeline by outcome, and its protected leads.
  'categories',case when q ? 'focus' then (select jsonb_build_object(
    'interested',count(*) filter (where contact_outcome='Interested'),
    'follow_up',count(*) filter (where contact_outcome='Follow-up required'),
    'deal_discussion',count(*) filter (where contact_outcome='Deal discussion'),
    'site_visit',count(*) filter (where contact_outcome='Site visit scheduled'),
    'protected',count(*) filter (where protection_id is not null),
    'needs_attention',count(*) filter (where protection_id is not null
     and public.protection_status(protection_id)->>'state' in ('attention','review')),
    'total',count(*)) from matched) end,
  'temperatures',case when v_view='pipeline' then (select jsonb_build_object($t$),
  ('public.agent_lead_list(uuid,jsonb)',
   $t$'temperature',o.temperature,'temperature_at',o.temperature_at,'next_followup_at',o.next_followup_at)$t$,
   $t$'temperature',o.temperature,'temperature_at',o.temperature_at,'next_followup_at',o.next_followup_at)
     -- Update 095: protection (while the lead is this agent's) and Do Not Contact.
     ||jsonb_build_object('protection',case when o.protection_id is not null then public.protection_status(o.protection_id) end,
      'contact_blocked',public.lead_contact_blocked(o.id))$t$),
  -- Do Not Contact: no number is revealed, shown, placed or logged.
  ('public.reveal_phone(uuid,uuid,text,integer)',
   $t$  if number is null then raise exception 'Phone unavailable' using errcode='P0002'; end if;$t$,
   $t$  if number is null then raise exception 'Phone unavailable' using errcode='P0002'; end if;
  -- Update 095: no number for a customer who asked not to be contacted.
  if public.lead_contact_blocked(p_lead) then
    raise exception 'This customer asked not to be contacted (Do Not Contact). Their number is not shown.' using errcode='HC451';
  end if;$t$),
  ('public.lead_contact_phones(uuid,uuid[],text)',
   $t$  insert into crm_private.phone_reveals(user_id,lead_id)
    select p_actor,l.id from public.active_leads l join crm_private.lead_phones p on p.lead_id=l.id where l.id=any(p_leads);
  insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
    select p_actor,'lead.phone_revealed','leads',l.id::text,p_request,
      jsonb_build_object('fields',jsonb_build_array('user_id','lead_id','revealed_at'))
    from public.active_leads l join crm_private.lead_phones p on p.lead_id=l.id where l.id=any(p_leads);
  select jsonb_build_object('phones',coalesce(jsonb_object_agg(l.id::text,p.phone),'{}'::jsonb))
    into result from public.active_leads l left join crm_private.lead_phones p on p.lead_id=l.id where l.id=any(p_leads);$t$,
   $t$  -- Update 095: no number for a customer who asked not to be contacted;
  -- those leads are listed under blocked, and no reveal is recorded.
  insert into crm_private.phone_reveals(user_id,lead_id)
    select p_actor,l.id from public.active_leads l join crm_private.lead_phones p on p.lead_id=l.id where l.id=any(p_leads)
      and not public.lead_contact_blocked(l.id);
  insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
    select p_actor,'lead.phone_revealed','leads',l.id::text,p_request,
      jsonb_build_object('fields',jsonb_build_array('user_id','lead_id','revealed_at'))
    from public.active_leads l join crm_private.lead_phones p on p.lead_id=l.id where l.id=any(p_leads)
      and not public.lead_contact_blocked(l.id);
  select jsonb_build_object('phones',coalesce(jsonb_object_agg(l.id::text,
      case when not public.lead_contact_blocked(l.id) then p.phone end),'{}'::jsonb),
    'blocked',coalesce(jsonb_agg(l.id) filter (where public.lead_contact_blocked(l.id)),'[]'::jsonb))
    into result from public.active_leads l left join crm_private.lead_phones p on p.lead_id=l.id where l.id=any(p_leads);$t$),
  ('public.private_phone(uuid)',
   $t$ select p.phone from crm_private.lead_phones p join public.active_leads l on l.id=p.lead_id where l.id=p_lead$t$,
   $t$ select p.phone from crm_private.lead_phones p join public.active_leads l on l.id=p.lead_id where l.id=p_lead
  -- Update 095: none for a customer who asked not to be contacted.
  and not public.lead_contact_blocked(p_lead)$t$),
  ('public.log_manual_call(uuid,uuid,jsonb,text)',
   $t$  if not found then raise exception 'Lead not found' using errcode='P0002'; end if;
  if p_data is null or jsonb_typeof(p_data)<>'object' then$t$,
   $t$  if not found then raise exception 'Lead not found' using errcode='P0002'; end if;
  -- Update 095: no call is logged with a customer who asked not to be contacted.
  if public.lead_contact_blocked(p_lead) then
    raise exception 'This customer asked not to be contacted (Do Not Contact). Calls cannot be logged.' using errcode='HC451';
  end if;
  if p_data is null or jsonb_typeof(p_data)<>'object' then$t$),
  -- Do Not Contact: not given out automatically, nor with a file.
  ('public.auto_assign_pool(timestamptz)',
   $t$  and l.status not in ('won','lost')
  and (p_since is null$t$,
   $t$  and l.status not in ('won','lost')
  -- Update 095: never a customer who asked not to be contacted.
  and not public.lead_contact_blocked(l.id)
  and (p_since is null$t$),
  ('public.run_crm_job_037(text,jsonb)',
   $t$not l.meta_pending_assignment and (l.assigned_agent is null or exists$t$,
   $t$not l.meta_pending_assignment and not public.lead_contact_blocked(l.id) and (l.assigned_agent is null or exists$t$),
  ('public.assign_lead_import(uuid,uuid,uuid,text)',
   $t$    if lead.assigned_agent is distinct from p_agent then$t$,
   $t$    -- Update 095: a customer who asked not to be contacted is not given out.
    if lead.assigned_agent is distinct from p_agent
      and not (lead.assigned_agent is null and public.lead_contact_blocked(lead.id)) then$t$)
 ) v(fn,old_text,new_text) loop
  body=pg_get_functiondef(item.fn::regprocedure);
  if position(item.new_text in body)>0 then continue;end if;
  n=(length(body)-length(replace(body,item.old_text,'')))/length(item.old_text);
  if n<>1 then
   raise exception 'Update 095 found an unexpected version of %: apply CRM updates up to 094 exactly.',item.fn;
  end if;
  execute replace(body,item.old_text,item.new_text);
 end loop;
end $patch$;

-- ------------------------------------------------------------- privileges
-- Browsers reach none of this. Helpers run only inside the CRM's own
-- functions; the server's service role calls the rest for the signed-in
-- user, and each checks that user again. Functions the server calls are
-- volatile (update 048).
revoke all on function public.working_days_between(timestamptz,timestamptz,uuid),public.meaningful_note(text),
 public.lead_contact_blocked(uuid),public.crm_known_actor(),public.record_followup_change(),
 public.followup_effective_due(uuid),public.lead_protection_evidence(uuid,uuid),public.protection_status(uuid),
 public.end_protection(uuid,uuid,text,text,text,text,text),public.end_lead_protection(),public.guard_contact_block_owner()
 from public,anon,authenticated,service_role;
revoke all on function public.followup_change(uuid,uuid,jsonb,text,text,text),public.followup_history(uuid,uuid),
 public.lead_protect(uuid,uuid,text,text),public.lead_unprotect(uuid,uuid,text,text),
 public.protection_review(uuid,uuid,text,text,date,text),public.protection_history(uuid,uuid),
 public.protection_overview(uuid),public.protection_list(uuid,jsonb),
 public.contact_block_record(uuid,uuid,text,text),public.contact_block_clear(uuid,uuid,text,text),
 public.contact_blocks_page(uuid,jsonb),public.lead_safeguards(uuid,uuid) from public,anon,authenticated;
grant execute on function public.followup_change(uuid,uuid,jsonb,text,text,text),public.followup_history(uuid,uuid),
 public.lead_protect(uuid,uuid,text,text),public.lead_unprotect(uuid,uuid,text,text),
 public.protection_review(uuid,uuid,text,text,date,text),public.protection_history(uuid,uuid),
 public.protection_overview(uuid),public.protection_list(uuid,jsonb),
 public.contact_block_record(uuid,uuid,text,text),public.contact_block_clear(uuid,uuid,text,text),
 public.contact_blocks_page(uuid,jsonb),public.lead_safeguards(uuid,uuid) to service_role;
notify pgrst,'reload schema';
commit;
