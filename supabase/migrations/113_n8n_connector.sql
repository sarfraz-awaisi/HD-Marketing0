-- Update 113: n8n connector (read-only MCP server for n8n at /api/n8n/mcp).
-- Apply after 112. Safe to rerun. Applying it changes no lead, call,
-- employee, attendance, payroll, assignment or Auto Shuffle row, and
-- connects nothing: n8n stays off until the server is started with
-- N8N_ENABLED=true, an administrator switches n8n on and chooses what it
-- may read, and creates an access key. It is separate from the Claude
-- connector (update 106): its own settings, keys and activity log.
--
-- * crm_private.n8n_settings: one row. n8n on or off, the areas it may read
--   (all off at first) and whether payroll includes each employee.
--   Allowing payroll needs the administrator's Accounts PIN.
-- * crm_private.n8n_keys: access keys. Only the SHA-256 of a key is stored;
--   the key is shown once. A key reads as the administrator who created it,
--   expires, can be revoked or rotated and can be tied to addresses. A
--   disabled, deleted or re-roled administrator's keys stop at once.
-- * crm_private.n8n_activity: every report n8n asked for (area, report,
--   arguments, result, rows, time) and every settings and key change,
--   kept 180 days. Payroll reads are also written to payroll history.
-- Browsers reach none of this: the API's service role calls the public
-- functions below; the administrator functions check who is asking.
begin;
set local lock_timeout='5s';
do $$ begin
 if to_regprocedure('public.mcp_activity_add(jsonb)') is null
  or to_regprocedure('public.payroll_overview(uuid,date)') is null
  or to_regprocedure('public.accounts_gate(uuid,text,text)') is null then
  raise exception 'Apply CRM updates up to 112 before update 113.';
 end if;
end $$;

-- ------------------------------------------------------------------ tables
create table if not exists crm_private.n8n_settings(
 id boolean primary key default true check(id),
 enabled boolean not null default false,
 areas text[] not null default '{}'::text[]
  check(areas <@ array['business','agents','teams','leads','kpis','attendance','automation','payroll']::text[]),
 payroll_employees boolean not null default false,
 version integer not null default 1,
 updated_by uuid,
 updated_at timestamptz not null default now()
);
insert into crm_private.n8n_settings(id) values(true) on conflict(id) do nothing;

create table if not exists crm_private.n8n_keys(
 id uuid primary key default gen_random_uuid(),
 label text not null check(length(label) between 1 and 60),
 hint text not null check(hint ~ '^hdk_n8n_[A-Za-z0-9_-]{4}$'),
 key_hash text not null unique check(key_hash ~ '^[a-f0-9]{64}$'),
 allowed_ips cidr[] not null default '{}'::cidr[] check(cardinality(allowed_ips)<=10),
 created_by uuid not null,
 created_at timestamptz not null default now(),
 expires_at timestamptz not null,
 last_used_at timestamptz,
 last_used_ip text check(length(last_used_ip)<=64),
 revoked_at timestamptz,
 revoked_by uuid,
 revoked_reason text check(length(revoked_reason)<=120)
);
create index if not exists n8n_keys_creator on crm_private.n8n_keys(created_by) where revoked_at is null;

create table if not exists crm_private.n8n_activity(
 id bigint generated always as identity primary key,
 at timestamptz not null default now(),
 event text not null check(event in ('tool_call','key_refused','settings_changed','key_created','key_rotated','key_revoked')),
 key_id uuid,
 key_label text check(length(key_label)<=60),
 user_id uuid,
 area text check(length(area)<=20),
 tool text check(length(tool)<=60),
 args jsonb,
 outcome text not null check(outcome in ('ok','refused','error')),
 detail text check(length(detail)<=300),
 records integer,
 duration_ms integer,
 ip text check(length(ip)<=64),
 request_id text check(length(request_id)<=100)
);
create index if not exists n8n_activity_at on crm_private.n8n_activity(at desc);
create index if not exists n8n_activity_key on crm_private.n8n_activity(key_id,at desc) where key_id is not null;

revoke all on crm_private.n8n_settings,crm_private.n8n_keys,crm_private.n8n_activity
 from public,anon,authenticated,service_role;

-- One notification kind: n8n read payroll, or payroll was allowed for n8n.
do $$
declare def text;
begin
 select pg_get_constraintdef(oid) into def from pg_constraint
  where conrelid='public.notifications'::regclass and conname='notifications_type_check';
 if def is not null and position('n8n_payroll' in def)=0 then
  alter table public.notifications drop constraint notifications_type_check;
  execute 'alter table public.notifications add constraint notifications_type_check '||
   replace(def,'ARRAY[','ARRAY[''n8n_payroll''::text, ');
 end if;
end $$;

-- ----------------------------------------------------------------- helpers
create or replace function crm_private.n8n_admin(p_actor uuid) returns void
language plpgsql stable security definer set search_path='' as $$
begin
 if not exists(select 1 from public.profiles p where p.id=p_actor and p.role='admin' and p.active and p.deleted_at is null) then
  raise exception 'Administrator access required' using errcode='42501';
 end if;
end $$;

-- Every active administrator gets the same notice (one per group).
create or replace function crm_private.n8n_tell_admins(p_group text,p_title text,p_body text) returns void
language plpgsql volatile security definer set search_path='' as $$
declare a uuid;
begin
 for a in select p.id from public.profiles p where p.role='admin' and p.active and p.deleted_at is null loop
  perform public.push_notification(a,'n8n_payroll',left(p_group,120),left(p_title,200),left(p_body,500),'/claude-connector?tab=n8n',null);
 end loop;
end $$;

-- ------------------------------------------------------------- activity
create or replace function public.n8n_activity_add(p_entry jsonb) returns boolean
language plpgsql volatile security definer set search_path='' as $$
begin
 insert into crm_private.n8n_activity(event,key_id,key_label,user_id,area,tool,args,outcome,detail,records,duration_ms,ip,request_id)
 values(p_entry->>'event',nullif(p_entry->>'key_id','')::uuid,left(p_entry->>'key_label',60),
  nullif(p_entry->>'user_id','')::uuid,left(p_entry->>'area',20),left(p_entry->>'tool',60),
  case when jsonb_typeof(p_entry->'args')='object' and length((p_entry->'args')::text)<=2000 then p_entry->'args' end,
  p_entry->>'outcome',left(p_entry->>'detail',300),(p_entry->>'records')::integer,(p_entry->>'duration_ms')::integer,
  left(p_entry->>'ip',64),left(p_entry->>'request_id',100));
 -- Kept 180 days (a handful removed at a time).
 delete from crm_private.n8n_activity a where a.id in
  (select x.id from crm_private.n8n_activity x where x.at<now()-interval '180 days' order by x.at limit 50);
 return true;
end $$;

-- ------------------------------------------------- an n8n request's key
-- The key n8n sent (its SHA-256), the address it came from. Answers what
-- the key may read, or why it was refused. A refusal of a known key is
-- logged; unknown keys are only counted per address by the API.
create or replace function public.n8n_auth(p_key_hash text,p_ip text,p_request text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare k crm_private.n8n_keys;s crm_private.n8n_settings;who record;why text;addr inet;
begin
 if p_key_hash is null or p_key_hash !~ '^[a-f0-9]{64}$' then
  return jsonb_build_object('ok',false,'reason','unknown');
 end if;
 select * into k from crm_private.n8n_keys where key_hash=p_key_hash;
 if not found then return jsonb_build_object('ok',false,'reason','unknown'); end if;
 select p.id,p.name,p.role,coalesce(p.active,false) and p.deleted_at is null active into who
  from public.profiles p where p.id=k.created_by;
 begin
  addr:=nullif(p_ip,'')::inet;
 exception when others then addr:=null;
 end;
 if k.revoked_at is not null then why:='Key revoked';
 elsif k.expires_at<=now() then why:='Key expired';
 elsif who.id is null or not who.active then why:='The administrator who created the key is disabled or removed';
 elsif who.role<>'admin' then why:='The person who created the key is no longer an administrator';
 elsif cardinality(k.allowed_ips)>0 and (addr is null or not exists(select 1 from unnest(k.allowed_ips) c where addr<<=c)) then
  why:='Address not allowed for this key';
 end if;
 if why is not null then
  perform public.n8n_activity_add(jsonb_build_object('event','key_refused','key_id',k.id,'key_label',k.label,
   'user_id',k.created_by,'outcome','refused','detail',why,'ip',p_ip,'request_id',p_request));
  return jsonb_build_object('ok',false,'reason','refused','detail',why);
 end if;
 -- Written at most once a minute per key.
 update crm_private.n8n_keys set last_used_at=now(),last_used_ip=left(p_ip,64)
  where id=k.id and (last_used_at is null or last_used_at<now()-interval '1 minute');
 select * into s from crm_private.n8n_settings where id;
 return jsonb_build_object('ok',true,'key_id',k.id,'key_label',k.label,
  'user',jsonb_build_object('id',who.id,'name',who.name,'role',who.role),
  'enabled',coalesce(s.enabled,false),'areas',to_jsonb(coalesce(s.areas,'{}'::text[])),
  'payroll_employees',coalesce(s.payroll_employees,false));
end $$;

-- A payroll report n8n is about to receive: payroll history, and a notice
-- to administrators the first time each day. The API answers only if this
-- was written.
create or replace function public.n8n_payroll_read(p_key uuid,p_month date,p_employees boolean,p_request text) returns boolean
language plpgsql volatile security definer set search_path='' as $$
declare k crm_private.n8n_keys;day text=to_char(now() at time zone 'Asia/Karachi','YYYY-MM-DD');
begin
 select * into k from crm_private.n8n_keys where id=p_key and revoked_at is null and expires_at>now();
 if not found then raise exception 'n8n key not found' using errcode='P0002'; end if;
 insert into crm_private.payroll_audit(actor_id,action,month,after,reason,reference,request_id)
 values(k.created_by,'n8n_payroll_read',date_trunc('month',p_month)::date,
  jsonb_build_object('each_employee',coalesce(p_employees,false),'key',k.label),
  'Read by n8n (read-only)',left(k.hint,40),left(p_request,100));
 if not exists(select 1 from crm_private.payroll_audit a where a.action='n8n_payroll_read'
   and (a.created_at at time zone 'Asia/Karachi')::date=(now() at time zone 'Asia/Karachi')::date
   and a.request_id is distinct from left(p_request,100)) then
  perform crm_private.n8n_tell_admins('n8n_payroll_read:'||day,'n8n read payroll today',
   'n8n read Salary & payroll ('||to_char(p_month,'Mon YYYY')||') with the key "'||k.label||'". See Claude connector → n8n for the activity.');
 end if;
 return true;
end $$;

-- ------------------------------------------- administrators' n8n tab
create or replace function public.n8n_overview(p_actor uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare s crm_private.n8n_settings;v jsonb;
begin
 perform crm_private.n8n_admin(p_actor);
 select * into s from crm_private.n8n_settings where id;
 select coalesce(jsonb_agg(jsonb_build_object(
   'id',k.id,'label',k.label,'hint',k.hint,'created_by_name',p.name,'created_at',k.created_at,
   'expires_at',k.expires_at,'allowed_ips',to_jsonb(k.allowed_ips::text[]),'last_used_at',k.last_used_at,
   'last_used_ip',k.last_used_ip,
   'calls_7_days',(select count(*) from crm_private.n8n_activity a where a.key_id=k.id and a.event='tool_call' and a.at>now()-interval '7 days'),
   'status',case when k.revoked_at is not null then 'revoked' when k.expires_at<=now() then 'expired' else 'active' end,
   'revoked_at',k.revoked_at) order by (k.revoked_at is null and k.expires_at>now()) desc,k.created_at desc),'[]'::jsonb) into v
 from (select * from crm_private.n8n_keys x
       where x.revoked_at is null or x.revoked_at>now()-interval '30 days' order by x.created_at desc limit 20) k
 left join public.profiles p on p.id=k.created_by;
 return jsonb_build_object('enabled',coalesce(s.enabled,false),'areas',to_jsonb(coalesce(s.areas,'{}'::text[])),
  'payroll_employees',coalesce(s.payroll_employees,false),'version',coalesce(s.version,1),
  'updated_at',s.updated_at,'updated_by_name',(select p.name from public.profiles p where p.id=s.updated_by),
  'keys',v);
end $$;

-- Saves n8n's switches. Allowing payroll (or each employee's figures)
-- needs this administrator's Accounts PIN unlock (p_session, p_unlock: the
-- same digests the Accounts page uses).
create or replace function public.n8n_settings_save(p_actor uuid,p_enabled boolean,p_areas text[],
 p_payroll_employees boolean,p_version integer,p_session text,p_unlock text,p_request text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare s crm_private.n8n_settings;v_areas text[];v_employees boolean;
begin
 perform crm_private.n8n_admin(p_actor);
 select * into s from crm_private.n8n_settings where id for update;
 if p_version is distinct from s.version then
  raise exception 'Someone else changed the n8n settings. Reload the page and try again.' using errcode='40001';
 end if;
 select coalesce(array_agg(distinct a order by a),'{}'::text[]) into v_areas from unnest(coalesce(p_areas,'{}'::text[])) a;
 if not v_areas <@ array['business','agents','teams','leads','kpis','attendance','automation','payroll']::text[] then
  raise exception 'Unknown n8n area' using errcode='22023';
 end if;
 v_employees:=coalesce(p_payroll_employees,false) and 'payroll'=any(v_areas);
 if ('payroll'=any(v_areas) and not 'payroll'=any(s.areas)) or (v_employees and not s.payroll_employees) then
  perform public.accounts_gate(p_actor,p_session,p_unlock);
 end if;
 update crm_private.n8n_settings set enabled=coalesce(p_enabled,false),areas=v_areas,payroll_employees=v_employees,
  version=s.version+1,updated_by=p_actor,updated_at=now() where id;
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
 values(p_actor,'n8n_settings_changed','n8n_connector','settings',left(p_request,100),
  jsonb_build_object('before',jsonb_build_object('enabled',s.enabled,'areas',to_jsonb(s.areas),'payroll_employees',s.payroll_employees),
   'after',jsonb_build_object('enabled',coalesce(p_enabled,false),'areas',to_jsonb(v_areas),'payroll_employees',v_employees)));
 perform public.n8n_activity_add(jsonb_build_object('event','settings_changed','user_id',p_actor,'outcome','ok',
  'detail',case when coalesce(p_enabled,false) then 'On' else 'Off' end||'; areas: '||coalesce(nullif(array_to_string(v_areas,', '),''),'none')
   ||case when v_employees then '; payroll includes each employee' else '' end,'request_id',p_request));
 if 'payroll'=any(v_areas) and (not 'payroll'=any(s.areas) or (v_employees and not s.payroll_employees)) then
  perform crm_private.n8n_tell_admins('n8n_payroll_allowed:'||(s.version+1),'Payroll allowed for n8n',
   'An administrator allowed n8n to read Salary & payroll'||case when v_employees then ', including each employee''s figures' else ' totals' end||'.');
 end if;
 return public.n8n_overview(p_actor);
end $$;

-- A new key (generated by the API, which shows it once): its label, a
-- hint (its first characters), its SHA-256, days valid, addresses.
create or replace function public.n8n_key_create(p_actor uuid,p_label text,p_hint text,p_key_hash text,
 p_days integer,p_allowed_ips text[],p_request text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare k uuid;ips cidr[];
begin
 perform crm_private.n8n_admin(p_actor);
 if p_days is null or p_days<1 or p_days>180 then
  raise exception 'A key can be valid for 1 to 180 days' using errcode='22023';
 end if;
 if (select count(*) from crm_private.n8n_keys where revoked_at is null and expires_at>now())>=3 then
  raise exception 'n8n already has 3 active keys. Revoke one first.' using errcode='22023';
 end if;
 begin
  select coalesce(array_agg(x::cidr),'{}'::cidr[]) into ips from unnest(coalesce(p_allowed_ips,'{}'::text[])) x where btrim(x)<>'';
 exception when others then
  raise exception 'Enter addresses like 203.0.113.7 or 203.0.113.0/24' using errcode='22023';
 end;
 insert into crm_private.n8n_keys(label,hint,key_hash,allowed_ips,created_by,expires_at)
 values(btrim(p_label),p_hint,p_key_hash,ips,p_actor,now()+make_interval(days=>p_days)) returning id into k;
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
 values(p_actor,'n8n_key_created','n8n_connector',k::text,left(p_request,100),
  jsonb_build_object('label',btrim(p_label),'days',p_days,'addresses',cardinality(ips)));
 perform public.n8n_activity_add(jsonb_build_object('event','key_created','key_id',k,'key_label',btrim(p_label),
  'user_id',p_actor,'outcome','ok','detail','Valid '||p_days||' days'||case when cardinality(ips)>0 then '; addresses limited' else '' end,
  'request_id',p_request));
 return jsonb_build_object('id',k,'expires_at',now()+make_interval(days=>p_days));
end $$;

create or replace function public.n8n_key_revoke(p_actor uuid,p_key uuid,p_request text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare k crm_private.n8n_keys;
begin
 perform crm_private.n8n_admin(p_actor);
 select * into k from crm_private.n8n_keys where id=p_key for update;
 if not found or k.revoked_at is not null then raise exception 'This key was already revoked' using errcode='P0002'; end if;
 update crm_private.n8n_keys set revoked_at=now(),revoked_by=p_actor,revoked_reason='Revoked by an administrator' where id=p_key;
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
 values(p_actor,'n8n_key_revoked','n8n_connector',p_key::text,left(p_request,100),jsonb_build_object('label',k.label));
 perform public.n8n_activity_add(jsonb_build_object('event','key_revoked','key_id',k.id,'key_label',k.label,
  'user_id',p_actor,'outcome','ok','detail','Revoked by an administrator','request_id',p_request));
 return jsonb_build_object('revoked',true);
end $$;

-- A replacement key with the same label, addresses and length of validity;
-- the old one keeps working for 24 hours at most, so n8n can be updated.
create or replace function public.n8n_key_rotate(p_actor uuid,p_key uuid,p_hint text,p_key_hash text,p_request text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare k crm_private.n8n_keys;days integer;n uuid;
begin
 perform crm_private.n8n_admin(p_actor);
 select * into k from crm_private.n8n_keys where id=p_key for update;
 if not found or k.revoked_at is not null or k.expires_at<=now() then
  raise exception 'Only an active key can be rotated' using errcode='P0002';
 end if;
 days:=greatest(1,least(180,ceil(extract(epoch from (k.expires_at-k.created_at))/86400)::integer));
 insert into crm_private.n8n_keys(label,hint,key_hash,allowed_ips,created_by,expires_at)
 values(k.label,p_hint,p_key_hash,k.allowed_ips,p_actor,now()+make_interval(days=>days)) returning id into n;
 update crm_private.n8n_keys set expires_at=least(expires_at,now()+interval '24 hours') where id=p_key;
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
 values(p_actor,'n8n_key_rotated','n8n_connector',n::text,left(p_request,100),jsonb_build_object('label',k.label,'days',days));
 perform public.n8n_activity_add(jsonb_build_object('event','key_rotated','key_id',n,'key_label',k.label,
  'user_id',p_actor,'outcome','ok','detail','New key; the old one stops within 24 hours','request_id',p_request));
 return jsonb_build_object('id',n,'expires_at',now()+make_interval(days=>days),'old_key_until',least(k.expires_at,now()+interval '24 hours'));
end $$;

-- The latest n8n events (at most 200).
create or replace function public.n8n_activity_page(p_actor uuid,p_limit integer) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare v jsonb;
begin
 perform crm_private.n8n_admin(p_actor);
 select coalesce(jsonb_agg(jsonb_build_object('id',a.id,'at',a.at,'event',a.event,'key_label',a.key_label,'user_name',p.name,
   'area',a.area,'tool',a.tool,'args',a.args,'outcome',a.outcome,'detail',a.detail,'records',a.records,'duration_ms',a.duration_ms)
   order by a.at desc),'[]'::jsonb) into v
 from (select * from crm_private.n8n_activity x order by x.at desc limit least(greatest(coalesce(p_limit,50),1),200)) a
 left join public.profiles p on p.id=a.user_id;
 return v;
end $$;

-- ------------------------------------------- the API's record lists
-- A time as the n8n API gives it: ISO 8601 in Pakistan time.
create or replace function crm_private.n8n_pk(p timestamptz) returns text
language sql stable set search_path='' as $$
 select to_char(p at time zone 'Asia/Karachi','YYYY-MM-DD"T"HH24:MI:SS"+05:00"')
$$;
-- An employee as the n8n API names them: no internal id.
create or replace function crm_private.n8n_person(p_id uuid) returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object('name',p.name,'uid',p.uid,'role',p.role,'active',p.active and p.deleted_at is null)
 from public.profiles p where p.id=p_id
$$;

-- One page of records for the n8n API (GET /api/n8n/v1/calls, first-calls,
-- followups, site-visits and attendance), read as the administrator who
-- created the key. Calls, first calls and follow-ups are the Reports
-- drill-down's records (update 063), so they add up to the same totals.
-- Only the fields below leave the CRM: never customer names, phone numbers,
-- notes or other free text. At most 31 days and 200 records a page.
create or replace function public.n8n_records(p_actor uuid,p_query jsonb) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare q jsonb=coalesce(p_query,'{}'::jsonb);v_list text;v_status text;v_from timestamptz;v_to timestamptz;
 v_uid integer;v_role text;v_who uuid;v_page integer;v_size integer;v_metric text;v_total bigint;v_rows jsonb;
 v_lo integer;v_hi integer;
begin
 perform crm_private.n8n_admin(p_actor);
 if jsonb_typeof(q)<>'object' or exists(select 1 from jsonb_object_keys(q) k
   where k not in ('list','status','from','to','agent_uid','role','page','page_size')) then
  raise exception 'Unknown record list option' using errcode='22023';end if;
 begin
  v_list=q->>'list';v_status=nullif(q->>'status','');v_from=(q->>'from')::timestamptz;v_to=(q->>'to')::timestamptz;
  v_uid=(q->>'agent_uid')::integer;v_role=nullif(q->>'role','');
  v_page=coalesce((q->>'page')::integer,1);v_size=coalesce((q->>'page_size')::integer,100);
 exception when others then raise exception 'Choose a valid period, agent and page' using errcode='22023';
 end;
 if v_from is null or v_to is null or v_from>=v_to or v_to-v_from>interval '31 days'
  or v_page not between 1 and 100000 or v_size not between 1 and 200
  or (v_role is not null and v_role not in ('agent','staff','admin'))
  or (v_status is not null and v_status !~ '^[a-z_-]{1,30}$') then
  raise exception 'Choose a valid period, agent and page' using errcode='22023';end if;
 v_metric=case v_list
  when 'calls' then case coalesce(v_status,'all') when 'all' then 'calls' when 'answered' then 'answered'
   when 'not_answered' then 'not_answered' end
  when 'first_calls' then case coalesce(v_status,'all') when 'all' then 'first_calls' when 'on_time' then 'on_time'
   when 'deadline_missed' then 'deadlines_missed' end
  when 'followups' then case coalesce(v_status,'due') when 'due' then 'due' when 'overdue' then 'followups_overdue_now'
   when 'created' then 'followups_created' when 'completed' then 'followups_completed' end
  when 'site_visits' then case when v_status is null or v_status in ('scheduled','completed','cancelled','no-show')
   then 'visits' end
  when 'attendance' then 'attendance'
 end;
 if v_metric is null then raise exception 'Choose a valid list and status' using errcode='22023';end if;
 if v_uid is not null then
  select p.id into v_who from public.profiles p where p.uid=v_uid and (v_list='attendance' or p.role='agent');
  if v_who is null then
   raise exception 'No % has this CRM UID',case when v_list='attendance' then 'employee' else 'agent' end
    using errcode='P0002';
  end if;
 end if;
 v_lo=(v_page-1)*v_size;v_hi=v_page*v_size;

 if v_metric in ('calls','answered','not_answered') then
  -- Newest first. The agent is the one credited with the call, as in Reports.
  with r as (select x.*,row_number() over(order by x.o_at desc nulls last,x.o_record) rn
   from public.report_team_records(v_metric,v_who,v_from,v_to) x)
  select (select count(*) from r),coalesce((select jsonb_agg(jsonb_build_object(
    'id',c.id,'lead_no',public.format_lead_no(l.lead_no),'agent',crm_private.n8n_person(r.o_agent),
    'started_at',crm_private.n8n_pk(c.started_at),'ended_at',crm_private.n8n_pk(c.ended_at),
    'duration_seconds',c.duration_seconds,'status',c.status,'answered',c.status='completed','outcome',c.outcome,
    'method',c.method,'outcome_missing',coalesce(c.missing_outcome,false)) order by r.rn)
   from r join public.calls c on c.id=r.o_record left join public.leads l on l.id=r.o_lead
   where r.rn>v_lo and r.rn<=v_hi),'[]'::jsonb) into v_total,v_rows;

 elsif v_metric in ('first_calls','on_time','deadlines_missed') then
  with r as (select x.*,row_number() over(order by x.o_at desc nulls last,x.o_record) rn
   from public.report_team_records(v_metric,v_who,v_from,v_to) x)
  select (select count(*) from r),coalesce((select jsonb_agg(jsonb_build_object(
    'id',a.id,'lead_no',public.format_lead_no(l.lead_no),'agent',crm_private.n8n_person(a.agent_id),
    'assigned_at',crm_private.n8n_pk(a.created_at),'call_due_at',crm_private.n8n_pk(a.call_due_at),
    'first_call_at',crm_private.n8n_pk(a.first_call_at),
    'minutes_to_first_call',case when a.first_call_at is not null
     then round((extract(epoch from a.first_call_at-a.created_at)/60.0)::numeric,1) end,
    'on_time',case when a.call_due_at is null then null
     when a.first_call_at is not null and a.first_call_at<=a.call_due_at then true
     when a.call_due_at<now() then false end) order by r.rn)
   from r join public.assignments a on a.id=r.o_record left join public.leads l on l.id=r.o_lead
   where r.rn>v_lo and r.rn<=v_hi),'[]'::jsonb) into v_total,v_rows;

 elsif v_metric in ('due','followups_overdue_now','followups_created','followups_completed') then
  -- Due: open follow-ups due in the period, earliest first, with the lead's
  -- current agent. Overdue: open and past due now (live), most overdue first.
  -- Created and completed: newest first, as Reports counts them.
  with s as (
   select f.id o_record,f.lead_id o_lead,l.assigned_agent o_agent,f.due_at o_at
   from public.followups f join public.active_leads l on l.id=f.lead_id
   where v_metric='due' and l.assigned_agent is not null and (v_who is null or l.assigned_agent=v_who)
    and f.status='pending' and f.due_at>=v_from and f.due_at<v_to
  ), x as (
   select s.* from s
   union all
   select t.o_record,t.o_lead,t.o_agent,t.o_at
   from (select v_metric m where v_metric<>'due') g
   cross join lateral public.report_team_records(g.m,v_who,v_from,v_to) t
  ), r as (select x.*,row_number() over(order by
     case when v_metric in ('due','followups_overdue_now') then x.o_at end asc nulls last,
     x.o_at desc nulls last,x.o_record) rn from x)
  select (select count(*) from r),coalesce((select jsonb_agg(jsonb_build_object(
    'id',f.id,'lead_no',public.format_lead_no(l.lead_no),'agent',crm_private.n8n_person(r.o_agent),
    'due_at',crm_private.n8n_pk(f.due_at),'status',f.status,
    'overdue_minutes',case when f.status='pending' and f.due_at<now()
     then floor(extract(epoch from now()-f.due_at)/60)::integer end,
    'created_at',crm_private.n8n_pk(f.created_at),'completed_at',crm_private.n8n_pk(f.completed_at)) order by r.rn)
   from r join public.followups f on f.id=r.o_record left join public.leads l on l.id=r.o_lead
   where r.rn>v_lo and r.rn<=v_hi),'[]'::jsonb) into v_total,v_rows;

 elsif v_metric='visits' then
  -- Visits scheduled in the period, in calendar order.
  with r as (select v.*,row_number() over(order by v.scheduled_at,v.id) rn
   from public.visits v join public.active_leads l on l.id=v.lead_id
   where v.scheduled_at>=v_from and v.scheduled_at<v_to and (v_who is null or v.agent_id=v_who)
    and (v_status is null or v.status=v_status))
  select (select count(*) from r),coalesce((select jsonb_agg(jsonb_build_object(
    'id',r.id,'lead_no',public.format_lead_no(l.lead_no),'agent',crm_private.n8n_person(r.agent_id),
    'scheduled_at',crm_private.n8n_pk(r.scheduled_at),'status',r.status,
    'property',case when pr.id is not null then jsonb_build_object('title',left(pr.title,80),
     'location',left(pr.location,80),'city',left(pr.city,40)) end,
    'created_at',crm_private.n8n_pk(r.created_at),'updated_at',crm_private.n8n_pk(r.updated_at)) order by r.rn)
   from r left join public.leads l on l.id=r.lead_id left join public.properties pr on pr.id=r.property_id
   where r.rn>v_lo and r.rn<=v_hi),'[]'::jsonb) into v_total,v_rows;

 else
  -- Each employee's day as the attendance register shows it (absent, leave,
  -- day off and holidays included), newest day first, then by name.
  with r as (select d.*,p.name,row_number() over(order by d.day desc,p.name,p.id) rn
   from public.attendance_days((v_from at time zone 'Asia/Karachi')::date,
     ((v_to-interval '1 microsecond') at time zone 'Asia/Karachi')::date,v_who,now()) d
   join public.profiles p on p.id=d.user_id
   where (d.eligible or d.record_id is not null) and (v_role is null or p.role=v_role)
    and (v_status is null or d.state=v_status))
  select (select count(*) from r),coalesce((select jsonb_agg(jsonb_build_object(
    'employee',crm_private.n8n_person(r.user_id),'date',r.day,'state',r.state,'punctuality',r.punctuality,
    'check_in_at',crm_private.n8n_pk(r.check_in_at),'check_out_at',crm_private.n8n_pk(r.check_out_at),
    'late_minutes',r.late_minutes,'worked_minutes',r.worked_minutes,
    'early_departure_minutes',r.early_departure_minutes,'overtime_minutes',r.overtime_minutes,
    'shift_start',to_char(r.shift_start,'HH24:MI'),'shift_end',to_char(r.shift_end,'HH24:MI'),
    'holiday',left(r.holiday,80),'leave_type',r.leave_type,'corrected',coalesce(r.corrected,false),
    'correction_pending',coalesce(r.pending_correction,false)) order by r.rn)
   from r where r.rn>v_lo and r.rn<=v_hi),'[]'::jsonb) into v_total,v_rows;
 end if;
 return jsonb_build_object('total',v_total,'rows',v_rows);
end $$;

-- ------------------------- disabled or re-roled administrators' keys stop
create or replace function crm_private.n8n_account_changed() returns trigger
language plpgsql security definer set search_path='' as $$
declare why text;
begin
 if tg_op='DELETE' then why:='Account deleted';
 elsif coalesce(old.active,false) and not coalesce(new.active,false) then why:='Account disabled';
 elsif new.deleted_at is not null and old.deleted_at is null then why:='Account deleted';
 elsif new.role is distinct from old.role then why:='Role changed';
 else return null;
 end if;
 if exists(select 1 from crm_private.n8n_keys k where k.created_by=old.id and k.revoked_at is null) then
  update crm_private.n8n_keys set revoked_at=now(),revoked_reason=left(why||': keys of this account stopped',120)
   where created_by=old.id and revoked_at is null;
  insert into crm_private.n8n_activity(event,user_id,outcome,detail)
  values('key_revoked',old.id,'ok',why||': every n8n key this account created was revoked');
 end if;
 return null;
end $$;
do $$ begin
 if not exists(select 1 from pg_trigger where tgname='n8n_account_changed') then
  create trigger n8n_account_changed after update of active,role,deleted_at or delete on public.profiles
   for each row execute function crm_private.n8n_account_changed();
 end if;
end $$;

-- ------------------------------------------------------------------ access
do $$
declare f regprocedure;
begin
 for f in select p.oid::regprocedure from pg_proc p where p.pronamespace='crm_private'::regnamespace and p.proname like 'n8n%' loop
  execute format('revoke all on function %s from public,anon,authenticated,service_role',f);
 end loop;
 for f in select p.oid::regprocedure from pg_proc p where p.pronamespace='public'::regnamespace and p.proname like 'n8n%' loop
  execute format('revoke all on function %s from public,anon,authenticated',f);
  execute format('grant execute on function %s to service_role',f);
 end loop;
end $$;

notify pgrst,'reload schema';
commit;
