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
