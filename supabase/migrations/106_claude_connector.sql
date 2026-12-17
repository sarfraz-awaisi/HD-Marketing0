-- Update 106: Claude connector (remote MCP server, read-only). Apply after
-- 105. Safe to rerun. Applying it changes no lead, call, employee,
-- attendance, payroll, assignment or Auto Shuffle row, and connects nothing:
-- the connector stays off until the server is started with MCP_ENABLED=true
-- and an administrator approves a connection from Claude.
--
-- * crm_private.mcp_oauth: the records of the connector's OAuth
--   authorization server (the oidc-provider library in the API): the
--   clients Claude registered, sign-in interactions, approved connections
--   (grants), authorization codes, access and refresh tokens. A bearer value
--   is never stored: every row is keyed by the SHA-256 of its value, and the
--   value itself is left out of the stored payload (sign-in sessions keep
--   theirs: they only remember who approved, never grant access).
-- * crm_private.mcp_secrets: keys generated once per database (cookie
--   signing, the token service's signing key), so the connector needs no new
--   server secret.
-- * crm_private.mcp_activity: every connector event (connections,
--   disconnections, refusals and each tool Claude called, with its validated
--   arguments and how many records it returned), kept 180 days.
-- * A disabled, deleted or re-roled account loses its Claude connections at
--   once (trigger on profiles); the API also checks the account on every
--   request.
-- Browsers reach none of this: the API's service role calls the public
-- functions below; the administrator functions check who is asking.
begin;
set local lock_timeout='5s';
do $$ begin
 if to_regprocedure('public.payroll_overview(uuid,date)') is null then
  raise exception 'Apply CRM updates up to 105 before update 106.';
 end if;
end $$;

-- ------------------------------------------------------------------ tables
create table if not exists crm_private.mcp_oauth(
 model text not null check(model in ('Client','Interaction','Session','Grant','AuthorizationCode',
  'AccessToken','RefreshToken','ReplayDetection','PushedAuthorizationRequest','RegistrationAccessToken')),
 id_hash text not null check(id_hash ~ '^[0-9a-f]{64}$'),
 payload jsonb not null,
 grant_id text check(length(grant_id)<=200),
 uid_hash text check(uid_hash ~ '^[0-9a-f]{64}$'),
 account_id uuid,
 consumed_at timestamptz,
 expires_at timestamptz,
 created_at timestamptz not null default now(),
 primary key(model,id_hash)
);
create index if not exists mcp_oauth_grant on crm_private.mcp_oauth(grant_id) where grant_id is not null;
create index if not exists mcp_oauth_uid on crm_private.mcp_oauth(model,uid_hash) where uid_hash is not null;
create index if not exists mcp_oauth_account on crm_private.mcp_oauth(account_id) where account_id is not null;
create index if not exists mcp_oauth_expiry on crm_private.mcp_oauth(expires_at) where expires_at is not null;

create table if not exists crm_private.mcp_secrets(
 name text primary key check(name in ('cookie_keys','jwks')),
 value jsonb not null,
 created_at timestamptz not null default now()
);

create table if not exists crm_private.mcp_activity(
 id bigint generated always as identity primary key,
 at timestamptz not null default now(),
 event text not null check(event in ('connected','disconnected','consent_refused','tool_call','tool_refused','token_refused')),
 user_id uuid,
 client_id text check(length(client_id)<=200),
 client_name text check(length(client_name)<=120),
 grant_id text check(length(grant_id)<=200),
 tool text check(length(tool)<=60),
 args jsonb,
 outcome text not null check(outcome in ('ok','refused','error')),
 detail text check(length(detail)<=300),
 records integer,
 duration_ms integer,
 request_id text check(length(request_id)<=100)
);
create index if not exists mcp_activity_at on crm_private.mcp_activity(at desc);
create index if not exists mcp_activity_grant on crm_private.mcp_activity(grant_id,at desc) where grant_id is not null;

revoke all on crm_private.mcp_oauth,crm_private.mcp_secrets,crm_private.mcp_activity
 from public,anon,authenticated,service_role;

-- --------------------------------------------- OAuth storage (server only)
-- The oidc-provider adapter. p_id_hash and p_uid_hash are SHA-256 (hex) of
-- the record's value; the API never sends the value itself.
create or replace function public.mcp_oauth_upsert(p_model text,p_id_hash text,p_payload jsonb,
 p_grant_id text,p_uid_hash text,p_account uuid,p_expires_in integer) returns boolean
language plpgsql volatile security definer set search_path='' as $$
begin
 insert into crm_private.mcp_oauth(model,id_hash,payload,grant_id,uid_hash,account_id,expires_at)
 values(p_model,p_id_hash,p_payload,p_grant_id,p_uid_hash,p_account,
  case when p_expires_in is null then null else now()+make_interval(secs=>greatest(p_expires_in,0)) end)
 on conflict(model,id_hash) do update set payload=excluded.payload,grant_id=excluded.grant_id,
  uid_hash=excluded.uid_hash,account_id=excluded.account_id,expires_at=excluded.expires_at;
 -- Expired records go a day after expiry (a handful at a time).
 delete from crm_private.mcp_oauth o where (o.model,o.id_hash) in
  (select x.model,x.id_hash from crm_private.mcp_oauth x
    where x.expires_at<now()-interval '1 day' order by x.expires_at limit 50);
 return true;
end $$;

-- The stored payload, with consumed (epoch seconds) once consumed; nothing
-- once expired.
create or replace function public.mcp_oauth_find(p_model text,p_id_hash text) returns jsonb
language sql stable security definer set search_path='' as $$
 select o.payload||case when o.consumed_at is null then '{}'::jsonb
   else jsonb_build_object('consumed',floor(extract(epoch from o.consumed_at))::bigint) end
 from crm_private.mcp_oauth o
 where o.model=p_model and o.id_hash=p_id_hash and (o.expires_at is null or o.expires_at>now())
$$;

create or replace function public.mcp_oauth_find_uid(p_model text,p_uid_hash text) returns jsonb
language sql stable security definer set search_path='' as $$
 select o.payload from crm_private.mcp_oauth o
 where o.model=p_model and o.uid_hash=p_uid_hash and (o.expires_at is null or o.expires_at>now())
 order by o.created_at desc limit 1
$$;

create or replace function public.mcp_oauth_consume(p_model text,p_id_hash text) returns boolean
language sql volatile security definer set search_path='' as $$
 update crm_private.mcp_oauth o set consumed_at=coalesce(o.consumed_at,now())
 where o.model=p_model and o.id_hash=p_id_hash returning true
$$;

create or replace function public.mcp_oauth_destroy(p_model text,p_id_hash text) returns boolean
language sql volatile security definer set search_path='' as $$
 with gone as (delete from crm_private.mcp_oauth o where o.model=p_model and o.id_hash=p_id_hash returning 1)
 select exists(select 1 from gone)
$$;

-- A whole connection: the grant and every code and token issued under it.
create or replace function public.mcp_oauth_revoke_grant(p_grant_id text) returns integer
language sql volatile security definer set search_path='' as $$
 with gone as (delete from crm_private.mcp_oauth o where o.grant_id=p_grant_id returning 1)
 select count(*)::integer from gone
$$;

-- A key generated once: the first value stored wins (two API processes may
-- start together), and every process uses the stored one.
create or replace function public.mcp_secret(p_name text,p_value jsonb) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare v jsonb;
begin
 insert into crm_private.mcp_secrets(name,value) values(p_name,p_value) on conflict(name) do nothing;
 select s.value into v from crm_private.mcp_secrets s where s.name=p_name;
 return v;
end $$;

-- ------------------------------------------------- who may use the connector
-- The account behind a token, checked on every request: active, not
-- deleted, and its current role. The API decides which roles may connect.
create or replace function public.mcp_account(p_user uuid) returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object('id',p.id,'name',p.name,'role',p.role,'uid',p.uid,
  'active',coalesce(p.active,false) and p.deleted_at is null)
 from public.profiles p where p.id=p_user
$$;

-- ------------------------------------------------------------- activity
create or replace function public.mcp_activity_add(p_entry jsonb) returns boolean
language plpgsql volatile security definer set search_path='' as $$
begin
 insert into crm_private.mcp_activity(event,user_id,client_id,client_name,grant_id,tool,args,outcome,detail,records,duration_ms,request_id)
 values(p_entry->>'event',nullif(p_entry->>'user_id','')::uuid,left(p_entry->>'client_id',200),left(p_entry->>'client_name',120),
  left(p_entry->>'grant_id',200),left(p_entry->>'tool',60),
  case when jsonb_typeof(p_entry->'args')='object' and length((p_entry->'args')::text)<=2000 then p_entry->'args' end,
  p_entry->>'outcome',left(p_entry->>'detail',300),(p_entry->>'records')::integer,(p_entry->>'duration_ms')::integer,
  left(p_entry->>'request_id',100));
 -- Kept 180 days (a handful removed at a time).
 delete from crm_private.mcp_activity a where a.id in
  (select x.id from crm_private.mcp_activity x where x.at<now()-interval '180 days' order by x.at limit 50);
 return true;
end $$;

-- An approved connection: Audit history and the connector's activity.
create or replace function public.mcp_connected(p_actor uuid,p_grant_id text,p_client_id text,
 p_client_name text,p_scopes text[],p_request text) returns boolean
language plpgsql volatile security definer set search_path='' as $$
begin
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
 values(p_actor,'claude_connected','claude_connection',left(p_grant_id,200),left(p_request,100),
  jsonb_build_object('client',left(p_client_name,120),'scopes',to_jsonb(p_scopes)));
 perform public.mcp_activity_add(jsonb_build_object('event','connected','user_id',p_actor,'client_id',p_client_id,
  'client_name',p_client_name,'grant_id',p_grant_id,'outcome','ok','detail','Access: '||array_to_string(p_scopes,', '),
  'request_id',p_request));
 return true;
end $$;

-- ------------------------------------------- administrators' Claude page
create or replace function crm_private.mcp_admin(p_actor uuid) returns void
language plpgsql stable security definer set search_path='' as $$
begin
 if not exists(select 1 from public.profiles p where p.id=p_actor and p.role='admin' and p.active and p.deleted_at is null) then
  raise exception 'Administrator access required' using errcode='42501';
 end if;
end $$;

-- Every live connection (all administrators'), newest first, with its use.
create or replace function public.mcp_connections(p_actor uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare v jsonb;
begin
 perform crm_private.mcp_admin(p_actor);
 select coalesce(jsonb_agg(c order by c->>'connected_at' desc),'[]'::jsonb) into v from (
  select jsonb_build_object(
   'grant_id',g.grant_id,
   'user_id',g.account_id,
   'user_name',p.name,
   'client_name',coalesce(cl.payload->>'client_name','Unnamed client'),
   'scopes',coalesce((select jsonb_agg(s order by s) from jsonb_object_keys(coalesce(g.payload->'resources','{}'::jsonb)) r,
     regexp_split_to_table(g.payload->'resources'->>r,' ') s where s<>''),'[]'::jsonb),
   'connected_at',to_timestamp((g.payload->>'iat')::bigint),
   'expires_at',g.expires_at,
   'last_used_at',(select max(a.at) from crm_private.mcp_activity a where a.grant_id=g.grant_id and a.event='tool_call'),
   'calls_7_days',(select count(*) from crm_private.mcp_activity a where a.grant_id=g.grant_id and a.event='tool_call' and a.at>now()-interval '7 days')
  ) c
  from crm_private.mcp_oauth g
  left join public.profiles p on p.id=g.account_id
  left join crm_private.mcp_oauth cl on cl.model='Client' and cl.id_hash=encode(sha256(convert_to(g.payload->>'clientId','UTF8')),'hex')
  where g.model='Grant' and (g.expires_at is null or g.expires_at>now())
 ) x;
 return v;
end $$;

create or replace function public.mcp_connection_revoke(p_actor uuid,p_grant_id text,p_request text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare g record;n integer;
begin
 perform crm_private.mcp_admin(p_actor);
 select o.account_id,o.payload->>'clientId' client_id,
  (select cl.payload->>'client_name' from crm_private.mcp_oauth cl where cl.model='Client'
    and cl.id_hash=encode(sha256(convert_to(o.payload->>'clientId','UTF8')),'hex')) client_name into g from crm_private.mcp_oauth o
  where o.model='Grant' and o.grant_id=p_grant_id;
 if not found then raise exception 'Connection not found' using errcode='P0002'; end if;
 n:=public.mcp_oauth_revoke_grant(p_grant_id);
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
 values(p_actor,'claude_disconnected','claude_connection',left(p_grant_id,200),left(p_request,100),
  jsonb_build_object('user_id',g.account_id,'client',g.client_name,'records',n));
 perform public.mcp_activity_add(jsonb_build_object('event','disconnected','user_id',g.account_id,'client_id',g.client_id,
  'grant_id',p_grant_id,'outcome','ok','detail','Disconnected by an administrator','request_id',p_request));
 return jsonb_build_object('revoked',true);
end $$;

-- The latest connector events (at most 200), with the person's name.
create or replace function public.mcp_activity_page(p_actor uuid,p_limit integer) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare v jsonb;
begin
 perform crm_private.mcp_admin(p_actor);
 select coalesce(jsonb_agg(jsonb_build_object('id',a.id,'at',a.at,'event',a.event,'user_name',p.name,'client_name',a.client_name,
   'tool',a.tool,'args',a.args,'outcome',a.outcome,'detail',a.detail,'records',a.records,'duration_ms',a.duration_ms)
   order by a.at desc),'[]'::jsonb) into v
 from (select * from crm_private.mcp_activity x order by x.at desc limit least(greatest(coalesce(p_limit,50),1),200)) a
 left join public.profiles p on p.id=a.user_id;
 return v;
end $$;

-- ---------------------------- disabled or re-roled accounts lose access
create or replace function crm_private.mcp_account_changed() returns trigger
language plpgsql security definer set search_path='' as $$
declare why text;
begin
 if tg_op='DELETE' then why:='Account deleted';
 elsif coalesce(old.active,false) and not coalesce(new.active,false) then why:='Account disabled';
 elsif new.deleted_at is not null and old.deleted_at is null then why:='Account deleted';
 elsif new.role is distinct from old.role then why:='Role changed';
 else return null;
 end if;
 if exists(select 1 from crm_private.mcp_oauth o where o.account_id=old.id) then
  delete from crm_private.mcp_oauth o where o.account_id=old.id;
  insert into crm_private.mcp_activity(event,user_id,outcome,detail)
  values('disconnected',old.id,'ok',why||': every Claude connection of this account was removed');
 end if;
 return null;
end $$;
do $$ begin
 if not exists(select 1 from pg_trigger where tgname='mcp_account_changed') then
  create trigger mcp_account_changed after update of active,role,deleted_at or delete on public.profiles
   for each row execute function crm_private.mcp_account_changed();
 end if;
end $$;

-- ------------------------------------------------------------------ access
do $$
declare f regprocedure;
begin
 for f in select p.oid::regprocedure from pg_proc p where p.pronamespace='crm_private'::regnamespace and p.proname like 'mcp%' loop
  execute format('revoke all on function %s from public,anon,authenticated,service_role',f);
 end loop;
 for f in select p.oid::regprocedure from pg_proc p where p.pronamespace='public'::regnamespace and p.proname like 'mcp%' loop
  execute format('revoke all on function %s from public,anon,authenticated',f);
  execute format('grant execute on function %s to service_role',f);
 end loop;
end $$;

notify pgrst,'reload schema';
commit;
