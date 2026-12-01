-- Read-only check for update 092 (saving Auto Assign Settings). Changes
-- nothing. Before: release_stage = 'at 091, ready for 092'. After: 'at 092'.
select
 case when to_regprocedure('public.auto_assign_save(uuid,integer,text,integer,text,jsonb,text)') is null
   then 'NOT READY: apply CRM update 091 first'
  when position('Update 092' in pg_get_functiondef('public.auto_assign_save(uuid,integer,text,integer,text,jsonb,text)'::regprocedure))>0
   then 'at 092'
  when position(' delete from crm_private.auto_assign_rules;' in pg_get_functiondef('public.auto_assign_save(uuid,integer,text,integer,text,jsonb,text)'::regprocedure))>0
   then 'at 091, ready for 092'
  else 'NOT READY: unexpected version of auto_assign_save' end release_stage,
 (select count(*) from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid()
  and xact_start<now()-interval '1 minute') transactions_open_over_1_min;
