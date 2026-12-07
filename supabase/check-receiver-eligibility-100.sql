-- Read-only check for update 100 (receiving eligibility, Auto Assignment
-- limits and the Auto Shuffle receiver check). Changes nothing.
-- Part 1, before and after: release_stage = 'at 099, ready for 100' before,
-- 'at 100' after. Before only: functions_update_100_edits = '6 of 6' (the
-- six functions update 100 edits are exactly as 099 left them). Less: stop
-- and compare first (update 100 would stop and change nothing).
select
 case when to_regprocedure('public.receiver_eligibility(text,uuid[],timestamp with time zone)') is not null
   and to_regprocedure('public.auto_assign_save(uuid,integer,text,integer,text,jsonb,text,jsonb)') is not null
   and to_regprocedure('public.auto_assign_save(uuid,integer,text,integer,text,jsonb,text)') is null
   then 'at 100'
  when coalesce(position('Update 099' in pg_get_functiondef(to_regprocedure('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)'))),0)>0
   and to_regprocedure('public.auto_assign_run(uuid,text)') is not null
   then 'at 099, ready for 100'
  else 'NOT READY: apply CRM updates up to 099 first' end release_stage,
 (select count(*)||' of 6' from pg_proc p join (values
   ('assign_lead_023','7d50e45a9a6dc86996b45c86c136845b'),('assign_leads_bulk','e713827e90c75d03465e025879e0549c'),
   ('handover_lead','217f55310b99455cc7e76d1799cbae18'),('import_leads','91f3cd64489d87cb48080dc73b24e03f'),
   ('offboard_agent','0fef9a1cc56c119565ba79795eddf092'),('shuffle_preview','2886307ce2c0ca622853cf0e19ecbea5')) v(f,h)
   on p.proname=v.f and md5(p.prosrc)=v.h where p.pronamespace='public'::regnamespace) functions_update_100_edits,
 (select count(*) from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid()
  and xact_start<now()-interval '1 minute') transactions_open_over_1_min;

-- Part 2, only when release_stage = 'at 100'. Run each query on its own.
-- 2a. The saved Auto Assignment settings and limits (percentages unchanged).
-- select state,batch_size,scope,protection,uncalled_cap,open_cap,daily_cap,held_reason,held_since
--  from crm_private.auto_assign_settings;
-- 2b. Each Auto Assignment agent now: can they receive, and why not (names and counts only, no customer information).
-- with s as (select * from crm_private.auto_assign_settings where id),
--  x as (select y.x from s,jsonb_array_elements(public.auto_assign_receivers(
--   (select jsonb_agg(jsonb_build_object('agent_id',r.agent_id,'percent',r.percent,'balance',r.balance) order by r.position)
--     from crm_private.auto_assign_rules r),s.protection,s.uncalled_cap,s.open_cap,s.daily_cap)) y(x))
-- select p.name agent,(x->>'percent')::numeric saved_percent,(x->>'effective_percent')::numeric share_now,
--  (x->>'can_receive')::boolean can_receive,x->'reasons' reasons,x->'room' room,x->'uncalled' not_called,
--  x->'open_leads' open_leads,x->'received_today' received_today,x->'active_days' active_days,
--  x->'window_days' window_days,x->'recent' recent,x->'exception' exception
--  from x join public.profiles p on p.id=(x->>'agent_id')::uuid order by 1;
-- 2c. Every active agent for Auto Shuffle: the receiver check its dry run uses (Auto Shuffle stays off).
-- select p.name agent,e.eligible,e.reasons,e.active_days,e.window_days,e.recent,e.schedule_conflict
--  from public.receiver_eligibility('shuffle') e join public.profiles p on p.id=e.agent_id order by 1;
-- 2d. Leads waiting for Auto Assignment.
-- select public.auto_assign_pending(coalesce((select active_since from crm_private.auto_assign_settings where id),now()));
-- 2e. Only the service role runs the new functions.
-- select p.proname,has_function_privilege('anon',p.oid,'execute') anon,
--  has_function_privilege('authenticated',p.oid,'execute') authenticated
--  from pg_proc p where p.pronamespace='public'::regnamespace
--  and (p.proname like 'receiver_%' or p.proname like 'auto_assign%') order by 1;
