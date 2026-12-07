-- Update 098: sales teams and Team Leads. Apply after 097. Safe to rerun.
-- The update itself changes no lead, call, assignment or account: it adds
-- two empty tables, a team column that is empty for every lead, the
-- functions below and checked edits. No lead is put in a team until an
-- administrator allocates it.
--
-- * A team has a name and at most one Team Lead: an active agent account
--   that is one of the team's members and leads no other team. A Team Lead
--   keeps the agent role, their login and everything an agent has. What
--   they may do as Team Lead is worked out here, from the teams and
--   memberships, on every call (team_led_by), never from the browser.
-- * Memberships keep their history: joining opens one, leaving or moving
--   closes it (left_at) and nothing is deleted. An agent is in one team at a
--   time. Only administrators change teams and memberships. An earlier
--   membership gives no access to anything.
-- * leads.team_id: the team a lead is allocated to; empty, the company pool
--   that administrators manage. A lead in a team has no agent or one of the
--   team's current members: a trigger refuses any other owner, whichever
--   way the lead is assigned, so a team's lead never goes to another team's
--   agent unseen.
-- * An agent leaving or moving team: their leads in the old team stay in
--   that team and go back to its pool (no agent, through handover_lead as
--   Unassign does, so assignment history, calls, audit entries and credit
--   stay right) once an administrator has seen how many. Leads someone is
--   working on (Won or Lost, the latest call outcome one of the five of
--   update 088, an open follow-up, a scheduled site visit or an open deal)
--   stop the move until an administrator gives them to another member of
--   the team. Their leads outside the team stay with them.
-- * A Team Lead sees and works only their own team, now: its leads (the
--   All leads list scoped to the team), their history and full numbers
--   (with every Do Not Contact and daily-limit rule), Team performance, Daily
--   KPI facts and attendance of its current members, read-only. They assign
--   and reassign the team's leads among its current members (or back to the
--   team's pool) under the assignment lock; never Won or Lost, protected,
--   Do Not Contact or incoming social leads, and never across teams.
-- * Automatic assignment (update 091) never takes a lead in a team. The
--   Auto Shuffle preview (update 097) proposes a team's lead only to a
--   current member of the same team; with none, the lead is for review.
begin;
set local lock_timeout='5s';
do $$ begin
 if to_regprocedure('public.agent_moved_leads(uuid,jsonb)') is null
  or to_regprocedure('public.auto_assign_pool(timestamp with time zone)') is null
  or to_regprocedure('public.handover_lead(uuid,uuid,uuid,text)') is null
  or to_regprocedure('public.admin_lead_list(uuid,jsonb)') is null
  or to_regprocedure('public.shuffle_preview(uuid,integer,integer,integer,integer)') is null
  or to_regprocedure('public.lead_contact_blocked(uuid)') is null then
  raise exception 'Apply CRM updates up to 097 before update 098.';
 end if;
end $$;

-- ------------------------------------------------------------------ tables
create table if not exists public.teams(
 id uuid primary key default gen_random_uuid(),
 name text not null check(name=btrim(name) and length(name) between 2 and 60),
 lead_id uuid references public.profiles(id),
 active boolean not null default true,
 created_by uuid references public.profiles(id),
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 constraint teams_inactive_no_lead check(active or lead_id is null)
);
create unique index if not exists teams_name on public.teams(lower(name));
-- A Team Lead leads one team.
create unique index if not exists teams_lead on public.teams(lead_id) where lead_id is not null;
do $$ begin
 if not exists(select 1 from pg_trigger where tgrelid='public.teams'::regclass and tgname='touch_updated') then
  create trigger touch_updated before update on public.teams for each row execute function public.touch_updated();
 end if;
end $$;

create table if not exists public.team_members(
 id uuid primary key default gen_random_uuid(),
 team_id uuid not null references public.teams(id),
 agent_id uuid not null references public.profiles(id),
 joined_at timestamptz not null default now(),
 left_at timestamptz,
 added_by uuid references public.profiles(id),
 removed_by uuid references public.profiles(id),
 constraint team_members_dates check(left_at is null or left_at>=joined_at)
);
-- One current team per agent; earlier memberships stay as they were.
create unique index if not exists team_members_current on public.team_members(agent_id) where left_at is null;
create index if not exists team_members_team on public.team_members(team_id,joined_at);

-- As every CRM table: no browser access; the server reaches them only
-- through the functions below.
alter table public.teams enable row level security;
alter table public.team_members enable row level security;
revoke all on public.teams,public.team_members from public,anon,authenticated,service_role;

alter table public.leads add column if not exists team_id uuid references public.teams(id);
create index if not exists leads_team on public.leads(team_id) where team_id is not null;

-- ---------------------------------------------------------- ownership rule
-- A lead in a team has no agent or a current member of that team, whichever
-- function assigns it (assign, bulk, distribute, offboarding, automatic).
-- Every one of them assigns through handover_lead under the assignment lock,
-- as membership changes below do, so the check cannot race a move.
create or replace function public.guard_team_lead_owner() returns trigger
language plpgsql security definer set search_path='' as $$
declare v_name text;
begin
 if new.team_id is null or new.assigned_agent is null then return new;end if;
 if tg_op='UPDATE' and new.team_id is not distinct from old.team_id
  and new.assigned_agent is not distinct from old.assigned_agent then return new;end if;
 if exists(select 1 from public.team_members m where m.team_id=new.team_id
   and m.agent_id=new.assigned_agent and m.left_at is null) then return new;end if;
 select t.name into v_name from public.teams t where t.id=new.team_id;
 raise exception 'Choose a member of the team "%" for lead HD-%, or take the lead out of that team first.',
  v_name,lpad(coalesce(new.lead_no::text,'0'),6,'0') using errcode='22023';
end $$;
do $$ begin
 if not exists(select 1 from pg_trigger where tgrelid='public.leads'::regclass and tgname='guard_team_owner') then
  create trigger guard_team_owner before insert or update of assigned_agent,team_id on public.leads
   for each row execute function public.guard_team_lead_owner();
 end if;
end $$;

-- ------------------------------------------------------------- team access
-- The team p_actor leads now, or null: an active agent account that is the
-- Team Lead of an active team and one of its current members. Every Team
-- Lead function asks this first, so a Team Lead who is replaced, removed,
-- moved, disabled or deleted, or whose team is deactivated, loses access at
-- once.
create or replace function public.team_led_by(p_actor uuid) returns uuid
language sql stable security definer set search_path='' as $$
 select t.id from public.teams t join public.profiles p on p.id=t.lead_id
 where t.lead_id=p_actor and t.active and p.active and p.deleted_at is null and p.role='agent'
  and exists(select 1 from public.team_members m where m.team_id=t.id and m.agent_id=p_actor and m.left_at is null)
$$;

-- Whether p_actor, as its current Team Lead, may see this lead, its history
-- and its full phone number. Only a lead that is not in Deleted leads and
-- is allocated to the team p_actor leads now; never a lead in the company
-- pool or in another team.
create or replace function public.team_lead_can_view_lead(p_actor uuid,p_lead uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select coalesce((select l.team_id is not null and l.team_id=public.team_led_by(p_actor)
  from public.leads l where l.id=p_lead and l.deleted_at is null),false)
$$;

-- Why a lead cannot simply go back to its team's pool, or null: Won or Lost,
-- its latest saved call outcome is one an agent is working on (as Never
-- Worked, update 088), or it has an open follow-up, a scheduled site visit
-- or an open deal.
create or replace function public.team_lead_protection(p_lead uuid) returns text
language sql stable security definer set search_path='' as $$
 select case
  when l.status='won' then 'Won'
  when l.status='lost' then 'Lost'
  when lo.outcome in ('Interested','Follow-up required','Site visit scheduled','Deal discussion','Closed lost')
   then 'Latest call: '||lo.outcome
  when exists(select 1 from public.followups f where f.lead_id=l.id and f.status='pending') then 'Open follow-up'
  when exists(select 1 from public.visits v where v.lead_id=l.id and v.status='scheduled') then 'Scheduled site visit'
  when exists(select 1 from public.deals d where d.lead_id=l.id and d.stage in ('discussion','negotiation')) then 'Open deal'
 end
 from public.leads l
 left join lateral (select c.outcome from public.calls c where c.lead_id=l.id and c.outcome is not null
  order by c.started_at desc,c.created_at desc,c.id desc limit 1) lo on true
 where l.id=p_lead
$$;

-- -------------------------------------------------- administrators' teams
-- Every team with its Team Lead, current members (with their leads in the
-- team), earlier members, lead counts and ownership conflicts (a team lead
-- whose agent can no longer work it: disabled, deleted or no longer an
-- agent), and every agent with their current team, for the choosers.
create or replace function public.team_overview(p_actor uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
 perform public.accounts_admin(p_actor);
 with t as (select * from public.teams),
 lead_rows as (
  select l.id,l.lead_no,l.name,l.team_id,l.assigned_agent,p.name owner,
   case when l.assigned_agent is null then null
    when not exists(select 1 from public.team_members m where m.team_id=l.team_id and m.agent_id=l.assigned_agent and m.left_at is null)
     then 'Not a member of the team'
    when not (p.active and p.deleted_at is null and p.role='agent') then 'Account disabled or removed'
   end conflict
  from public.leads l left join public.profiles p on p.id=l.assigned_agent
  where l.team_id is not null and l.deleted_at is null)
 select jsonb_build_object(
  'company_pool',(select count(*) from public.leads l where l.deleted_at is null and l.team_id is null),
  'teams',coalesce((select jsonb_agg(jsonb_build_object('id',t.id,'name',t.name,'active',t.active,'created_at',t.created_at,
    'lead',(select jsonb_build_object('id',p.id,'name',p.name,'uid',p.uid,'active',p.active and p.deleted_at is null)
      from public.profiles p where p.id=t.lead_id),
    'members',coalesce((select jsonb_agg(jsonb_build_object('id',m.id,'agent_id',p.id,'name',p.name,'uid',p.uid,
       'active',p.active and p.deleted_at is null,'joined_at',m.joined_at,'lead',p.id is not distinct from t.lead_id,
       'leads',(select count(*) from lead_rows r where r.team_id=t.id and r.assigned_agent=p.id))
      order by p.id is not distinct from t.lead_id desc,lower(p.name),p.id)
      from public.team_members m join public.profiles p on p.id=m.agent_id where m.team_id=t.id and m.left_at is null),'[]'::jsonb),
    'history',coalesce((select jsonb_agg(h.j order by h.left_at desc,h.id) from (
      select m.id,m.left_at,jsonb_build_object('id',m.id,'name',p.name,'uid',p.uid,'joined_at',m.joined_at,'left_at',m.left_at,
       'removed_by',(select r.name from public.profiles r where r.id=m.removed_by),
       'moved_to',(select x.name from public.team_members n join public.teams x on x.id=n.team_id
         where n.agent_id=m.agent_id and n.joined_at=m.left_at and n.id<>m.id limit 1)) j
      from public.team_members m join public.profiles p on p.id=m.agent_id
      where m.team_id=t.id and m.left_at is not null order by m.left_at desc limit 50) h),'[]'::jsonb),
    'leads',(select jsonb_build_object('allocated',count(*),'waiting',count(*) filter (where r.assigned_agent is null),
       'assigned',count(*) filter (where r.assigned_agent is not null),'conflicts',count(*) filter (where r.conflict is not null))
      from lead_rows r where r.team_id=t.id),
    'conflicts',coalesce((select jsonb_agg(jsonb_build_object('id',c.id,'lead_no',c.lead_no,'name',c.name,'owner',c.owner,'reason',c.conflict))
      from (select * from lead_rows r where r.team_id=t.id and r.conflict is not null order by r.lead_no limit 20) c),'[]'::jsonb))
   order by t.active desc,lower(t.name),t.id) from t),'[]'::jsonb),
  'agents',coalesce((select jsonb_agg(jsonb_build_object('id',p.id,'name',p.name,'uid',p.uid,'active',p.active,'team_id',m.team_id)
    order by lower(p.name),p.id)
   from public.profiles p left join public.team_members m on m.agent_id=p.id and m.left_at is null
   where p.role='agent' and p.deleted_at is null),'[]'::jsonb))
 into result;
 return result;
end $$;

create or replace function public.team_create(p_actor uuid,p_name text,p_lead uuid,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_id uuid;v_name text=btrim(coalesce(p_name,''));
begin
 perform public.accounts_admin(p_actor);
 perform pg_advisory_xact_lock(873420);
 if length(v_name) not between 2 and 60 then
  raise exception 'Choose a team name of 2 to 60 characters.' using errcode='HA400';end if;
 if exists(select 1 from public.teams where lower(name)=lower(v_name)) then
  raise exception 'Another team already has this name. Choose a different name.' using errcode='HA409';end if;
 insert into public.teams(name,created_by) values(v_name,p_actor) returning id into v_id;
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
  values(p_actor,'team.created','teams',v_id::text,p_request,jsonb_build_object('team_id',v_id,'name',v_name));
 if p_lead is not null then perform public.team_set_lead(p_actor,v_id,p_lead,p_request);end if;
 return jsonb_build_object('id',v_id,'name',v_name);
end $$;

-- Rename, deactivate or reactivate. A team is deactivated only once it has
-- no leads (outside Deleted leads); its memberships then close, in its
-- history, and it has no Team Lead. Teams are never deleted.
create or replace function public.team_update(p_actor uuid,p_team uuid,p_name text,p_active boolean,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare t public.teams;v_name text;v_leads integer;v_closed integer=0;
begin
 perform public.accounts_admin(p_actor);
 perform pg_advisory_xact_lock(873420);
 select * into t from public.teams where id=p_team for update;
 if not found then raise exception 'Team not found.' using errcode='HA404';end if;
 v_name=coalesce(btrim(p_name),t.name);
 if length(v_name) not between 2 and 60 then
  raise exception 'Choose a team name of 2 to 60 characters.' using errcode='HA400';end if;
 if exists(select 1 from public.teams where lower(name)=lower(v_name) and id<>p_team) then
  raise exception 'Another team already has this name. Choose a different name.' using errcode='HA409';end if;
 if p_active is false and t.active then
  select count(*) into v_leads from public.leads where team_id=p_team and deleted_at is null;
  if v_leads>0 then
   raise exception 'This team has % leads. Move them to the company pool or another team in All leads before deactivating it.',v_leads
    using errcode='HA409';end if;
  update public.teams set lead_id=null,active=false,name=v_name where id=p_team;
  update public.team_members set left_at=now(),removed_by=p_actor where team_id=p_team and left_at is null;
  get diagnostics v_closed=row_count;
 elsif v_name<>t.name or p_active is distinct from t.active and p_active is not null then
  update public.teams set name=v_name,active=coalesce(p_active,active) where id=p_team;
 else
  return jsonb_build_object('changed',false);
 end if;
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
  values(p_actor,'team.updated','teams',p_team::text,p_request,jsonb_build_object('team_id',p_team,'name',v_name,
   'before',jsonb_build_object('name',t.name,'active',t.active),
   'after',jsonb_build_object('name',v_name,'active',coalesce(p_active,t.active)),
   'members_closed',v_closed,'previous_lead_id',case when p_active is false then t.lead_id end));
 return jsonb_build_object('changed',true,'members_closed',v_closed);
end $$;

-- Choose the Team Lead (or none): an active agent already in this team, or
-- in no team (they join it). The previous Team Lead stays a member.
create or replace function public.team_set_lead(p_actor uuid,p_team uuid,p_agent uuid,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare t public.teams;v_member public.team_members;v_joined boolean=false;
begin
 perform public.accounts_admin(p_actor);
 perform pg_advisory_xact_lock(873420);
 select * into t from public.teams where id=p_team for update;
 if not found then raise exception 'Team not found.' using errcode='HA404';end if;
 if not t.active then raise exception 'Reactivate this team before choosing its Team Lead.' using errcode='HA409';end if;
 if p_agent is not distinct from t.lead_id then return jsonb_build_object('changed',false);end if;
 if p_agent is not null then
  perform 1 from public.profiles where id=p_agent and active and deleted_at is null and role='agent' for share;
  if not found then raise exception 'Choose an active agent as Team Lead.' using errcode='HA400';end if;
  select * into v_member from public.team_members where agent_id=p_agent and left_at is null for update;
  if found and v_member.team_id<>p_team then
   raise exception 'This agent is in another team. Move them to this team first, then make them Team Lead.' using errcode='HA409';end if;
  if not found then
   insert into public.team_members(team_id,agent_id,added_by) values(p_team,p_agent,p_actor) returning * into v_member;
   insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
    values(p_actor,'team.member_added','team_members',v_member.id::text,p_request,
     jsonb_build_object('team_id',p_team,'team',t.name,'user_id',p_agent));
   v_joined=true;
  end if;
 end if;
 update public.teams set lead_id=p_agent where id=p_team;
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
  values(p_actor,'team.lead_changed','teams',p_team::text,p_request,
   jsonb_build_object('team_id',p_team,'team',t.name,'user_id',p_agent,'previous_lead_id',t.lead_id));
 return jsonb_build_object('changed',true,'joined',v_joined);
end $$;

create or replace function public.team_add_member(p_actor uuid,p_team uuid,p_agent uuid,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare t public.teams;v_member public.team_members;v_team text;
begin
 perform public.accounts_admin(p_actor);
 perform pg_advisory_xact_lock(873420);
 select * into t from public.teams where id=p_team for share;
 if not found then raise exception 'Team not found.' using errcode='HA404';end if;
 if not t.active then raise exception 'Reactivate this team before adding members.' using errcode='HA409';end if;
 perform 1 from public.profiles where id=p_agent and active and deleted_at is null and role='agent' for share;
 if not found then raise exception 'Choose an active agent.' using errcode='HA400';end if;
 select * into v_member from public.team_members where agent_id=p_agent and left_at is null;
 if found then
  if v_member.team_id=p_team then return jsonb_build_object('changed',false);end if;
  select name into v_team from public.teams where id=v_member.team_id;
  raise exception 'This agent is in the team "%". Use Move to change their team.',v_team using errcode='HA409';
 end if;
 insert into public.team_members(team_id,agent_id,added_by) values(p_team,p_agent,p_actor) returning * into v_member;
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
  values(p_actor,'team.member_added','team_members',v_member.id::text,p_request,
   jsonb_build_object('team_id',p_team,'team',t.name,'user_id',p_agent));
 return jsonb_build_object('changed',true,'id',v_member.id);
end $$;

-- Move an agent to another team (p_to) or out of their team (p_to null).
-- Preview (p_apply false) changes nothing: how many of their leads in the
-- old team go back to its pool, which ones block the move because someone
-- is working on them, and how many of their other leads stay with them.
-- Applying (with the preview's token) works it out again under the
-- assignment lock and stops if anything changed. Then their old team's
-- leads go back to its pool through handover_lead, as Unassign, keeping the
-- old team; the membership closes (and the old team has no Team Lead if it
-- was them); and the new one opens. All of it or none of it.
create or replace function public.team_member_change(p_actor uuid,p_agent uuid,p_to uuid,p_apply boolean,p_token text,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_person public.profiles;v_member public.team_members;v_from public.teams;v_to public.teams;
 v_release uuid[];v_protected jsonb;v_blocked integer;v_other integer;v_token text;result jsonb;item uuid;v_new uuid;
begin
 perform public.accounts_admin(p_actor);
 if p_apply then perform pg_advisory_xact_lock(873420);end if;
 select * into v_person from public.profiles where id=p_agent;
 if not found then raise exception 'Agent not found.' using errcode='HA404';end if;
 select * into v_member from public.team_members where agent_id=p_agent and left_at is null;
 if not found then raise exception 'This agent is not in a team.' using errcode='HA409';end if;
 select * into v_from from public.teams where id=v_member.team_id;
 if p_to is not null then
  if p_to=v_member.team_id then raise exception 'Choose a different team.' using errcode='HA400';end if;
  select * into v_to from public.teams where id=p_to;
  if not found then raise exception 'Team not found.' using errcode='HA404';end if;
  if not v_to.active then raise exception 'Choose an active team.' using errcode='HA409';end if;
  if not (v_person.active and v_person.deleted_at is null and v_person.role='agent') then
   raise exception 'Only an active agent can join a team. Remove this person from their team instead.' using errcode='HA409';end if;
 end if;
 with own as (
  select l.id,l.lead_no,l.name,public.team_lead_protection(l.id) why from public.leads l
  where l.team_id=v_member.team_id and l.assigned_agent=p_agent and l.deleted_at is null)
 select coalesce(array_agg(o.id order by o.id) filter (where o.why is null),'{}'),
  count(*) filter (where o.why is not null),
  coalesce((select jsonb_agg(jsonb_build_object('id',b.id,'lead_no',b.lead_no,'name',b.name,'reason',b.why) order by b.lead_no)
   from (select * from own x where x.why is not null order by x.lead_no limit 100) b),'[]'::jsonb)
 into v_release,v_blocked,v_protected from own o;
 select count(*) into v_other from public.leads l where l.assigned_agent=p_agent and l.deleted_at is null
  and l.team_id is distinct from v_member.team_id;
 v_token=md5(concat_ws('|',p_agent,v_member.id,coalesce(p_to::text,'-'),array_to_string(v_release,','),v_blocked,
  v_protected::text,v_from.lead_id is not distinct from p_agent));
 result=jsonb_build_object(
  'agent',jsonb_build_object('id',v_person.id,'name',v_person.name,'uid',v_person.uid),
  'from',jsonb_build_object('id',v_from.id,'name',v_from.name),
  'to',case when p_to is null then null else jsonb_build_object('id',v_to.id,'name',v_to.name) end,
  'was_lead',v_from.lead_id is not distinct from p_agent,
  'release',cardinality(v_release),'protected_count',v_blocked,'protected',v_protected,
  'other_leads',v_other,'token',v_token);
 if not coalesce(p_apply,false) then return result||jsonb_build_object('applied',false);end if;
 if v_blocked>0 then
  raise exception '% of their leads in "%" are being worked on. Give them to another member of the team, or take them out of the team, before this move.',
   v_blocked,v_from.name using errcode='HA409';end if;
 if p_token is distinct from v_token then
  raise exception 'This agent''s team or leads changed since the preview. Review the move again.' using errcode='HA409';end if;
 foreach item in array v_release loop
  perform public.handover_lead(item,p_actor,null,p_request);
 end loop;
 update public.team_members set left_at=now(),removed_by=p_actor where id=v_member.id;
 if v_from.lead_id is not distinct from p_agent then
  update public.teams set lead_id=null where id=v_from.id;
  insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
   values(p_actor,'team.lead_changed','teams',v_from.id::text,p_request,
    jsonb_build_object('team_id',v_from.id,'team',v_from.name,'user_id',null,'previous_lead_id',p_agent));
 end if;
 if p_to is not null then
  insert into public.team_members(team_id,agent_id,added_by) values(p_to,p_agent,p_actor) returning id into v_new;
 end if;
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
  values(p_actor,case when p_to is null then 'team.member_removed' else 'team.member_moved' end,'team_members',v_member.id::text,p_request,
   jsonb_build_object('user_id',p_agent,'team_id',v_from.id,'team',v_from.name,'to_team_id',p_to,'to_team',v_to.name,
    'released',cardinality(v_release),'was_lead',v_from.lead_id is not distinct from p_agent,'membership_id',v_new));
 return result||jsonb_build_object('applied',true);
end $$;

-- Allocate up to 500 leads to a team (p_team) or back to the company pool
-- (p_team null). Leads stay with their agent: a lead goes into a team only
-- with no agent or one of the team's current members; any other lead is
-- kept where it is and listed, as is an incoming social lead waiting for
-- an administrator's choice. Leads in Deleted leads are not changed.
create or replace function public.team_allocate_leads(p_actor uuid,p_leads uuid[],p_team uuid,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare t public.teams;r record;results jsonb='[]';n_done integer=0;n_same integer=0;n_kept integer=0;
begin
 perform public.accounts_admin(p_actor);
 if p_leads is null or cardinality(p_leads) not between 1 and 500 or array_position(p_leads,null) is not null then
  raise exception 'Choose 1 to 500 leads.' using errcode='HA400';end if;
 perform pg_advisory_xact_lock(873420);
 if p_team is not null then
  select * into t from public.teams where id=p_team for share;
  if not found then raise exception 'Team not found.' using errcode='HA404';end if;
  if not t.active then raise exception 'Choose an active team.' using errcode='HA409';end if;
 end if;
 for r in select l.id,l.lead_no,l.team_id,l.meta_pending_assignment pending,
   (l.assigned_agent is null or p_team is null or exists(select 1 from public.team_members m
     where m.team_id=p_team and m.agent_id=l.assigned_agent and m.left_at is null)) fits
  from public.leads l where l.id=any(p_leads) and l.deleted_at is null order by l.id for update of l
 loop
  if r.team_id is not distinct from p_team then
   n_same=n_same+1;results=results||jsonb_build_object('id',r.id,'lead_no',r.lead_no,'result','unchanged');
  elsif r.pending then
   n_kept=n_kept+1;results=results||jsonb_build_object('id',r.id,'lead_no',r.lead_no,'result','kept',
    'reason','Incoming social lead waiting for an administrator''s choice');
  elsif not r.fits then
   n_kept=n_kept+1;results=results||jsonb_build_object('id',r.id,'lead_no',r.lead_no,'result','kept',
    'reason','With an agent who is not in this team');
  else
   update public.leads set team_id=p_team where id=r.id;
   insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
    values(p_actor,'lead.team_allocated','leads',r.id::text,p_request,
     jsonb_build_object('team_id',p_team,'team',t.name,'previous_team_id',r.team_id,
      'previous_team',(select x.name from public.teams x where x.id=r.team_id)));
   n_done=n_done+1;results=results||jsonb_build_object('id',r.id,'lead_no',r.lead_no,'result','allocated');
  end if;
 end loop;
 select results||coalesce(jsonb_agg(jsonb_build_object('id',x,'result','kept','reason','Not found or in Deleted leads')),'[]'::jsonb),
  n_kept+count(*) into results,n_kept
 from unnest(p_leads) x where not exists(select 1 from public.leads l where l.id=x and l.deleted_at is null);
 return jsonb_build_object('allocated',n_done,'unchanged',n_same,'kept',n_kept,'results',results);
end $$;

-- ------------------------------------------------------------- Team Leads
-- The signed-in agent's team if they lead one now, else null (for the menu).
create or replace function public.team_context(p_actor uuid) returns jsonb
language sql security definer set search_path='' as $$
 select (select jsonb_build_object('id',t.id,'name',t.name,'lead',true) from public.teams t where t.id=public.team_led_by(p_actor))
$$;

-- My Team: the team the actor leads now, its current members and, for each,
-- their leads in the team: worked or not yet (update 090's Never Worked),
-- open follow-ups (overdue), scheduled site visits, open deals, Won, and
-- today's attendance. Names and UIDs only: no email, phone, account or HR
-- details. Leads a member has outside the team are not counted or shown.
create or replace function public.team_mine(p_actor uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_team uuid=public.team_led_by(p_actor);result jsonb;today date=(now() at time zone 'Asia/Karachi')::date;
begin
 if v_team is null then raise exception 'My Team is only for the current Team Lead of an active team.' using errcode='HA403';end if;
 with mem as (
  select p.id,p.name,p.uid,p.active and p.deleted_at is null active,m.joined_at,p.id=t.lead_id is_lead
  from public.team_members m join public.profiles p on p.id=m.agent_id join public.teams t on t.id=m.team_id
  where m.team_id=v_team and m.left_at is null),
 tl as (select l.id,l.assigned_agent,l.status,
   l.assigned_agent is not null and l.status not in ('won','lost') and public.lead_agent_uncalled(l.id) uncalled
  from public.leads l where l.team_id=v_team and l.deleted_at is null),
 st as (
  select mm.id,count(x.id) leads,count(x.id) filter (where x.uncalled) uncalled,count(x.id) filter (where x.status='won') won,
   (select count(*) from public.followups f join tl y on y.id=f.lead_id where f.status='pending' and f.agent_id=mm.id) followups,
   (select count(*) from public.followups f join tl y on y.id=f.lead_id where f.status='pending' and f.agent_id=mm.id and f.due_at<now()) overdue,
   (select count(*) from public.visits v join tl y on y.id=v.lead_id where v.status='scheduled' and v.agent_id=mm.id) visits,
   (select count(*) from public.deals d join tl y on y.id=d.lead_id where y.assigned_agent=mm.id and d.stage in ('discussion','negotiation')) deals,
   (select d.state from public.attendance_days(today,today,mm.id,now()) d limit 1) today_state
  from mem mm left join tl x on x.assigned_agent=mm.id group by mm.id)
 select jsonb_build_object('team',jsonb_build_object('id',t.id,'name',t.name),
  'lead',(select jsonb_build_object('name',p.name,'uid',p.uid) from public.profiles p where p.id=t.lead_id),
  'members',coalesce((select jsonb_agg(jsonb_build_object('agent_id',mm.id,'name',mm.name,'uid',mm.uid,'active',mm.active,
     'joined_at',mm.joined_at,'lead',mm.is_lead,'leads',s.leads,'worked',s.leads-s.uncalled,'uncalled',s.uncalled,'won',s.won,
     'followups',s.followups,'overdue',s.overdue,'visits',s.visits,'deals',s.deals,'today',s.today_state)
    order by mm.is_lead desc,lower(mm.name),mm.uid) from mem mm join st s on s.id=mm.id),'[]'::jsonb),
  'leads',(select jsonb_build_object('allocated',count(*),'waiting',count(*) filter (where y.assigned_agent is null),
    'assigned',count(*) filter (where y.assigned_agent is not null),'uncalled',count(*) filter (where y.uncalled),
    'won',count(*) filter (where y.status='won'),'lost',count(*) filter (where y.status='lost')) from tl y))
 into result from public.teams t where t.id=v_team;
 return result;
end $$;

-- A Team Lead gives their team's leads (1 to 500) to one active member of
-- the team, under the assignment lock, through handover_lead as an
-- administrator's Assign does (history, audit, fresh workspace, first-call
-- deadline). Each lead is checked again once locked; a lead the Team Lead
-- may not move is listed as not changed, with why. Never a lead outside
-- their team (said the same way whether it exists or not), Won or Lost, an
-- incoming social lead, Do Not Contact or protected: those stay for an
-- administrator. Returning a lead to the team's pool stays with
-- administrators.
create or replace function public.team_assign_leads(p_actor uuid,p_leads uuid[],p_agent uuid,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_team uuid;v_name text;r record;rows jsonb='[]';n integer=0;s integer=0;f integer=0;why text;
begin
 perform pg_advisory_xact_lock(873420);
 v_team=public.team_led_by(p_actor);
 if v_team is null then raise exception 'Only the current Team Lead of an active team can assign its leads.' using errcode='HA403';end if;
 if p_leads is null or cardinality(p_leads) not between 1 and 500 or array_position(p_leads,null) is not null
  or (select count(distinct x) from unnest(p_leads) x)<>cardinality(p_leads) then
  raise exception 'Choose 1 to 500 different leads.' using errcode='HA400';end if;
 select p.name into v_name from public.team_members m join public.profiles p on p.id=m.agent_id
  where m.team_id=v_team and m.agent_id=p_agent and m.left_at is null and p.active and p.deleted_at is null and p.role='agent';
 if v_name is null then raise exception 'Choose an active member of your team.' using errcode='HA400';end if;
 perform 1 from public.leads l where l.id=any(p_leads) order by l.id for update;
 for r in select x.id,l.lead_no,l.name,l.team_id,l.assigned_agent,l.status,l.meta_pending_assignment pending,l.deleted_at
  from unnest(p_leads) x(id) left join public.leads l on l.id=x.id order by x.id
 loop
  why=case when r.lead_no is null or r.deleted_at is not null or r.team_id is distinct from v_team then 'Not one of your team''s leads'
   when r.assigned_agent is not distinct from p_agent then null
   when r.status in ('won','lost') then 'Won or Lost: an administrator decides'
   when r.pending then 'Incoming social lead waiting for an administrator'
   when public.lead_contact_blocked(r.id) then 'Do Not Contact: an administrator decides'
   when exists(select 1 from crm_private.lead_protections pt where pt.lead_id=r.id and pt.ended_at is null)
    then 'Protected: an administrator decides'
  end;
  if why is not null then
   f=f+1;rows=rows||jsonb_build_object('id',r.id,'lead_no',case when why not like 'Not one%' then r.lead_no end,'result','failed','reason',why);
  elsif r.assigned_agent is not distinct from p_agent then
   s=s+1;rows=rows||jsonb_build_object('id',r.id,'lead_no',r.lead_no,'name',r.name,'result','skipped','reason','Already with '||v_name);
  else
   begin
    perform public.handover_lead(r.id,p_actor,p_agent,p_request);
    insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
     values(p_actor,'team.lead_assigned','leads',r.id::text,p_request,
      jsonb_build_object('team_id',v_team,'agent_id',p_agent,'previous_agent_id',r.assigned_agent));
    n=n+1;rows=rows||jsonb_build_object('id',r.id,'lead_no',r.lead_no,'name',r.name,
     'result',case when r.assigned_agent is null then 'assigned' else 'reassigned' end);
   exception when sqlstate '22023' or sqlstate 'P0002' or sqlstate '42501' then
    f=f+1;rows=rows||jsonb_build_object('id',r.id,'lead_no',r.lead_no,'result','failed','reason',sqlerrm);
   end;
  end if;
 end loop;
 insert into public.audit_log(actor_id,action,entity,request_id,metadata)
  values(p_actor,'team.leads_assigned','teams',p_request,jsonb_build_object('team_id',v_team,'agent_id',p_agent,'assigned',n,'skipped',s,'failed',f));
 return jsonb_build_object('assigned',n,'skipped',s,'failed',f,'results',rows);
end $$;

-- Team attendance, read-only: each current member's days and totals for up
-- to 31 days, from the same functions as Attendance management. No
-- corrections, approvals or edits here.
create or replace function public.team_attendance(p_actor uuid,p_from date,p_to date) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_team uuid=public.team_led_by(p_actor);result jsonb;
begin
 if v_team is null then raise exception 'Team attendance is only for the current Team Lead of an active team.' using errcode='HA403';end if;
 if p_from is null or p_to is null or p_from>p_to or p_to-p_from>30 then
  raise exception 'Choose a range of up to 31 days' using errcode='HA400';end if;
 with people as (
  select p.id,p.name,p.uid,(p.active and p.deleted_at is null) active from public.team_members m
  join public.profiles p on p.id=m.agent_id where m.team_id=v_team and m.left_at is null),
 days as (select d.* from public.attendance_days(p_from,p_to,null,now()) d join people pe on pe.id=d.user_id),
 totals as (select t.* from public.attendance_totals(p_from,p_to,null,now()) t join people pe on pe.id=t.user_id)
 select jsonb_build_object('from',p_from,'to',p_to,
  'employees',coalesce((select jsonb_agg(jsonb_build_object('user_id',pe.id,'name',pe.name,'uid',pe.uid,'active',pe.active)
    ||coalesce(to_jsonb(t)-'user_id','{}'::jsonb)
    ||jsonb_build_object('days',(select jsonb_agg(jsonb_build_object('date',d.day,'state',d.state,'punctuality',d.punctuality,
      'late_minutes',d.late_minutes,'worked_minutes',d.worked_minutes,'check_in_at',d.check_in_at,'check_out_at',d.check_out_at)
      order by d.day) from days d where d.user_id=pe.id))
    order by lower(pe.name),pe.id) from people pe left join totals t on t.user_id=pe.id),'[]'::jsonb))
 into result;
 return result;
end $$;

-- ------------------------------------------------------------ checked edits
-- As in updates 061 to 097: each text must appear exactly once, or the
-- update stops and changes nothing. On a rerun the edited text is found and
-- left alone.
do $patch$
declare item record;body text;n integer;
begin
 for item in select * from (values
  -- Automatic assignment (091) never takes a lead in a team.
  ('public.auto_assign_pool(timestamp with time zone)',
   $t$  and l.status not in ('won','lost')$t$,
   $t$  and l.status not in ('won','lost')
  -- Update 098: never a lead allocated to a team.
  and l.team_id is null$t$),
  -- All leads: one team's leads, or the company pool (none).
  ('public.admin_lead_list(uuid,jsonb)',
   $t$'never_assigned','reassignable','outcomes')$t$,
   $t$'never_assigned','reassignable','outcomes','team')$t$),
  ('public.admin_lead_list(uuid,jsonb)',
   $t$and (v_import is null or l.import_id=v_import)$t$,
   $t$and (v_import is null or l.import_id=v_import)
   -- Update 098: one team's leads, or none (the company pool).
   and (q->>'team' is null or (q->>'team'='none' and l.team_id is null) or l.team_id::text=q->>'team')$t$),
  -- Team Leads: their own team, through the same functions as administrators.
  ('public.handover_lead(uuid,uuid,uuid,text)',
   $t$  perform id from public.profiles where id=p_actor and active and role='admin' for share;
  if not found then raise exception 'Forbidden' using errcode='42501'; end if;$t$,
   $t$  perform id from public.profiles where id=p_actor and active and role='admin' for share;
  -- Update 098: or the current Team Lead, for a lead of their own team
  -- given to a current member of it (the team owner trigger checks the
  -- member; team_assign_leads checks everything else first).
  if not found and not (p_owner is not null and exists(select 1 from public.leads tl where tl.id=p_lead
    and tl.deleted_at is null and tl.team_id is not null and tl.team_id=public.team_led_by(p_actor))) then
    raise exception 'Forbidden' using errcode='42501'; end if;$t$),
  ('public.lead_contact_phones(uuid,uuid[],text)',
   $t$    and (actor.role='admin' or assigned_agent=p_actor) order by id for share;$t$,
   $t$    and (actor.role='admin' or assigned_agent=p_actor
      -- Update 098: a current Team Lead, for their own team's leads.
      or (actor.role='agent' and public.team_lead_can_view_lead(p_actor,id))) order by id for share;$t$),
  ('public.reveal_phone(uuid,uuid,text,integer)',
   $t$  perform 1 from public.active_leads where id=p_lead and (actor.role='admin' or assigned_agent=p_actor) for update;$t$,
   $t$  perform 1 from public.active_leads where id=p_lead and (actor.role='admin' or assigned_agent=p_actor
    -- Update 098: a current Team Lead, for their own team's leads.
    or (actor.role='agent' and public.team_lead_can_view_lead(p_actor,id))) for update;$t$),
  ('public.admin_lead_list(uuid,jsonb)',
   $t$ perform public.accounts_admin(p_actor);
 if jsonb_typeof(q)<>'object'$t$,
   $t$ -- Update 098: an administrator, or the current Team Lead of a team for
 -- that team's leads only, whatever team filter is sent.
 if public.team_led_by(p_actor) is null then perform public.accounts_admin(p_actor);
 elsif jsonb_typeof(q)='object' then q=(q-'team')||jsonb_build_object('team',public.team_led_by(p_actor)::text);
 end if;
 if jsonb_typeof(q)<>'object'$t$),
  ('public.admin_lead_agent_history(uuid,uuid)',
   $t$ perform public.accounts_admin(p_actor);
 select * into v_lead$t$,
   $t$ -- Update 098: or the current Team Lead, for a lead of their own team.
 if not public.team_lead_can_view_lead(p_actor,p_lead) then perform public.accounts_admin(p_actor);end if;
 select * into v_lead$t$),
  ('public.report_team(uuid,timestamp with time zone,timestamp with time zone)',
   $t$'followup_leads'];result jsonb;$t$,
   $t$'followup_leads'];result jsonb;v_team uuid;$t$),
  ('public.report_team(uuid,timestamp with time zone,timestamp with time zone)',
   $t$ perform public.accounts_admin(p_actor);
 if p_from is null$t$,
   $t$ -- Update 098: an administrator, or the current Team Lead of a team for
 -- the team's current members only.
 v_team=public.team_led_by(p_actor);
 if v_team is null then perform public.accounts_admin(p_actor);end if;
 if p_from is null$t$),
  ('public.report_team(uuid,timestamp with time zone,timestamp with time zone)',
   $t$  where p.role='agent' and ((p.active and p.deleted_at is null)$t$,
   $t$  where p.role='agent'
   and (v_team is null or exists(select 1 from public.team_members tm where tm.team_id=v_team and tm.agent_id=p.id and tm.left_at is null))
   and ((p.active and p.deleted_at is null)$t$),
  ('public.kpi_facts(uuid,date,date,uuid,timestamp with time zone)',
   $t$(actor.role='agent' and p_agent is distinct from p_actor)$t$,
   $t$(actor.role='agent' and p_agent is distinct from p_actor
  -- Update 098: the current Team Lead of a team reads a current member's.
  and not (p_agent is not null and exists(select 1 from public.team_members tm
   where tm.team_id=public.team_led_by(p_actor) and tm.agent_id=p_agent and tm.left_at is null)))$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer)',
   $t$b_day boolean;flags jsonb;$t$,
   $t$b_day boolean;flags jsonb;v_team uuid;v_members uuid[];$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer)',
   $t$   for ix in 1..coalesce(cardinality(r_ids),0) loop
    continue when r_ids[ix]=l.agent;$t$,
   $t$   -- Update 098: a team's lead only to a current member of the same team;
   -- with none, it is for review (no safe receiver).
   select tl.team_id,(select array_agg(m.agent_id) from public.team_members m where m.team_id=tl.team_id and m.left_at is null)
    into v_team,v_members from public.leads tl where tl.id=l.id;
   for ix in 1..coalesce(cardinality(r_ids),0) loop
    continue when r_ids[ix]=l.agent;
    continue when v_team is not null and not (r_ids[ix]=any(coalesce(v_members,'{}')));$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer)',
   $t$unnest(array[case when b_prev then 'earlier_agents' end,$t$,
   $t$unnest(array[case when v_team is not null then 'team_only' end,case when b_prev then 'earlier_agents' end,$t$)
 ) v(fn,old_text,new_text) loop
  body=pg_get_functiondef(item.fn::regprocedure);
  if position(item.new_text in body)>0 then continue;end if;
  n=(length(body)-length(replace(body,item.old_text,'')))/length(item.old_text);
  if n<>1 then
   raise exception 'Update 098 found an unexpected version of %: apply CRM updates up to 097 exactly.',item.fn;
  end if;
  execute replace(body,item.old_text,item.new_text);
 end loop;
end $patch$;

-- ------------------------------------------------------------------ access
-- Browsers reach none of this. Helpers only for the functions above.
revoke all on function public.guard_team_lead_owner(),public.team_led_by(uuid),
 public.team_lead_can_view_lead(uuid,uuid),public.team_lead_protection(uuid)
 from public,anon,authenticated,service_role;
-- The server's service role calls these for the signed-in person; each
-- checks the administrator, or the Team Lead, itself.
revoke all on function public.team_overview(uuid),public.team_create(uuid,text,uuid,text),
 public.team_update(uuid,uuid,text,boolean,text),public.team_set_lead(uuid,uuid,uuid,text),
 public.team_add_member(uuid,uuid,uuid,text),public.team_member_change(uuid,uuid,uuid,boolean,text,text),
 public.team_allocate_leads(uuid,uuid[],uuid,text),public.team_context(uuid),public.team_mine(uuid),
 public.team_assign_leads(uuid,uuid[],uuid,text),public.team_attendance(uuid,date,date)
 from public,anon,authenticated;
grant execute on function public.team_overview(uuid),public.team_create(uuid,text,uuid,text),
 public.team_update(uuid,uuid,text,boolean,text),public.team_set_lead(uuid,uuid,uuid,text),
 public.team_add_member(uuid,uuid,uuid,text),public.team_member_change(uuid,uuid,uuid,boolean,text,text),
 public.team_allocate_leads(uuid,uuid[],uuid,text),public.team_context(uuid),public.team_mine(uuid),
 public.team_assign_leads(uuid,uuid[],uuid,text),public.team_attendance(uuid,date,date)
 to service_role;
notify pgrst,'reload schema';
commit;
