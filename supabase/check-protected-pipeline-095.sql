-- Read-only check for updates 094 (All my leads by temperature) and 095
-- (protected Lead pipeline, Do Not Contact, follow-up history). Run it in
-- the CRM's Supabase SQL Editor before 094 and right after 095. It is one
-- SELECT: it changes nothing and returns flags and counts only, no customer
-- or account details.
-- Before: release_stage = 'at 093, ready for 094 and 095' and
-- transactions_open_over_1_min = 0. Note the existing_* counts.
-- After: release_stage = 'at 095', every *_must_be_0 column 0,
-- server_functions = 12, new_tables_with_rls = 4, new_triggers = 3, the
-- existing_* counts unchanged (apart from new activity), and
-- protected_leads, contact_blocks and followup_changes 0 until people use
-- the new features (the update protects, blocks and records nothing itself).
select
 case
  when to_regclass('crm_private.lead_protections') is not null
   and to_regprocedure('public.lead_safeguards(uuid,uuid)') is not null then 'at 095'
  when to_regprocedure('public.agent_lead_list(uuid,jsonb)') is not null
   and position('Update 094' in pg_get_functiondef('public.agent_lead_list(uuid,jsonb)'::regprocedure))>0
   then 'at 094, ready for 095'
  when to_regprocedure('public.agent_moved_leads(uuid,jsonb)') is not null then 'at 093, ready for 094 and 095'
  else 'NOT READY: apply update 093 first'
 end as release_stage,
 -- Existing records, compared before and after.
 (select count(*) from public.leads) as existing_leads,
 (select count(*) from public.leads where assigned_agent is not null) as existing_assigned_leads,
 (select count(*) from public.calls) as existing_calls,
 (select count(*) from public.followups) as existing_followups,
 (select count(*) from public.followups where status='pending') as existing_pending_followups,
 (select count(*) from public.assignments) as existing_assignments,
 -- 095's records: none until agents and administrators use the features.
 case when to_regclass('crm_private.lead_protections') is not null then
  (xpath('/row/n/text()',query_to_xml('select count(*) n from crm_private.lead_protections where ended_at is null',false,true,'')))[1]::text::bigint
 end as protected_leads,
 case when to_regclass('crm_private.contact_blocks') is not null then
  (xpath('/row/n/text()',query_to_xml('select count(*) n from crm_private.contact_blocks where cleared_at is null',false,true,'')))[1]::text::bigint
 end as contact_blocks,
 case when to_regclass('crm_private.followup_changes') is not null then
  (xpath('/row/n/text()',query_to_xml('select count(*) n from crm_private.followup_changes',false,true,'')))[1]::text::bigint
 end as followup_changes,
 -- The four new tables: row level security on, no browser access.
 (select count(*) from pg_class c where c.oid in (to_regclass('crm_private.lead_protections'),
   to_regclass('crm_private.lead_protection_events'),to_regclass('crm_private.contact_blocks'),
   to_regclass('crm_private.followup_changes')) and c.relrowsecurity) as new_tables_with_rls,
 (select count(*) from pg_class c cross join (values ('anon'),('authenticated')) r(role)
  where c.oid in (to_regclass('crm_private.lead_protections'),to_regclass('crm_private.lead_protection_events'),
   to_regclass('crm_private.contact_blocks'),to_regclass('crm_private.followup_changes'))
   and has_table_privilege(r.role,c.oid,'select,insert,update,delete')) as browser_table_access_must_be_0,
 -- The server's twelve functions: service role only, never browsers, and
 -- never stable (PostgREST would run them read-only).
 (select count(*) from pg_proc f where f.pronamespace='public'::regnamespace
  and f.proname in ('followup_change','followup_history','lead_protect','lead_unprotect','protection_review',
   'protection_history','protection_overview','protection_list','contact_block_record','contact_block_clear',
   'contact_blocks_page','lead_safeguards')
  and has_function_privilege('service_role',f.oid,'execute')) as server_functions,
 (select count(*) from pg_proc f where f.pronamespace='public'::regnamespace
  and f.proname in ('followup_change','followup_history','lead_protect','lead_unprotect','protection_review',
   'protection_history','protection_overview','protection_list','contact_block_record','contact_block_clear',
   'contact_blocks_page','lead_safeguards','working_days_between','meaningful_note','lead_contact_blocked',
   'crm_known_actor','followup_effective_due','lead_protection_evidence','protection_status','end_protection',
   'record_followup_change','end_lead_protection','guard_contact_block_owner')
  and (has_function_privilege('anon',f.oid,'execute') or has_function_privilege('authenticated',f.oid,'execute'))) as browser_function_access_must_be_0,
 (select count(*) from pg_proc f where f.pronamespace='public'::regnamespace
  and f.proname in ('working_days_between','meaningful_note','lead_contact_blocked','crm_known_actor',
   'followup_effective_due','lead_protection_evidence','protection_status','end_protection',
   'record_followup_change','end_lead_protection','guard_contact_block_owner')
  and has_function_privilege('service_role',f.oid,'execute')) as server_helper_access_must_be_0,
 (select count(*) from pg_proc f where f.pronamespace='public'::regnamespace
  and f.proname in ('followup_change','followup_history','lead_protect','lead_unprotect','protection_review',
   'protection_history','protection_overview','protection_list','contact_block_record','contact_block_clear',
   'contact_blocks_page','lead_safeguards','agent_lead_list')
  and f.provolatile<>'v') as stable_api_functions_must_be_0,
 (select count(*) from pg_trigger where not tgisinternal and tgname in
  ('record_followup_change','end_lead_protection','guard_contact_block_owner')) as new_triggers,
 -- Do Not Contact reaches every number and assignment path (095's edits
 -- are in place): must be 0.
 (select count(*) from (values ('public.reveal_phone(uuid,uuid,text,integer)'),('public.lead_contact_phones(uuid,uuid[],text)'),
   ('public.private_phone(uuid)'),('public.log_manual_call(uuid,uuid,jsonb,text)'),('public.auto_assign_pool(timestamp with time zone)'),
   ('public.assign_lead_import(uuid,uuid,uuid,text)'),('public.run_crm_job_037(text,jsonb)')) v(fn)
  where to_regprocedure(v.fn) is null
   or position('lead_contact_blocked' in pg_get_functiondef(to_regprocedure(v.fn)))=0) as dnc_paths_missing_must_be_0,
 (select count(*) from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid()
  and state<>'idle' and xact_start<now()-interval '1 minute') as transactions_open_over_1_min;
