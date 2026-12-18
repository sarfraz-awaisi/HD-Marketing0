-- Update 107: Auto Shuffle without the limits that held leads back. Apply
-- after 106 (needs 103). Safe to rerun. Applying it moves no lead and changes
-- no lead, call, follow-up or assignment: it changes six Auto Shuffle
-- settings only.
--
-- Owner request, 2026-12-18: shuffled leads should keep reaching the
-- receiving agents every run day. Only the daily limits (Daily receiving
-- limit, Daily Shuffle limit per agent, Total Shuffle moves per day) and
-- "Allow moving a lead back to an agent who had it before" stay. These
-- settings leave the page, the API ignores them, and here they are set so
-- they never hold a lead back:
-- * Maximum automatic moves per lead (max_rotations): no limit.
-- * Cooldown after a move (cooldown_hours): 0 hours.
-- * Customer contact gap (contact_gap_hours): 0 hours.
-- * Maximum agents per customer (max_agents_contacted): no limit, so no lead
--   goes to review as "High contact exposure".
-- * Maximum open leads (workload_cap) and Maximum uncalled leads
--   (uncalled_cap): no limit, so a lead is no longer listed for review as
--   "No safe receiving agent" because every receiver holds too many leads.
-- "No limit" is the column's highest value. The Auto Shuffle rules
-- themselves are unchanged. Auto Assignment and its own limits are separate
-- and unchanged.
--
-- Rollback: set the six settings back to the values saved in the audit log
-- entry this update writes (metadata.before).
begin;
set local lock_timeout='5s';
do $$ begin
 if to_regprocedure('public.shuffle_schedule_state(timestamptz)') is null
  or to_regclass('crm_private.shuffle_settings') is null then
  raise exception 'Apply CRM updates up to 103 before update 107.';
 end if;
end $$;
-- The two limits whose checks stopped at 5 moves and 20 agents accept "no
-- limit" (the smallint maximum).
do $$ declare c record; begin
 for c in select con.conname from pg_constraint con
  where con.conrelid='crm_private.shuffle_settings'::regclass and con.contype='c'
   and pg_get_constraintdef(con.oid) ~ '\m(max_rotations|max_agents_contacted)\M' loop
  execute format('alter table crm_private.shuffle_settings drop constraint %I',c.conname);
 end loop;
end $$;
alter table crm_private.shuffle_settings
 add constraint shuffle_settings_max_rotations_check check(max_rotations>=0),
 add constraint shuffle_settings_max_agents_contacted_check check(max_agents_contacted>=1),
 alter column max_rotations set default 32767,
 alter column cooldown_hours set default 0,
 alter column contact_gap_hours set default 0,
 alter column max_agents_contacted set default 32767,
 alter column workload_cap set default 100000,
 alter column uncalled_cap set default 100000;
-- The saved settings, with what they were before in the audit log. A new
-- database whose settings no administrator ever saved has nothing to record.
do $$ declare before jsonb;saved boolean; begin
 select jsonb_build_object('max_rotations',s.max_rotations,'cooldown_hours',s.cooldown_hours,
  'contact_gap_hours',s.contact_gap_hours,'max_agents_contacted',s.max_agents_contacted,
  'workload_cap',s.workload_cap,'uncalled_cap',s.uncalled_cap),s.updated_by is not null
  into before,saved from crm_private.shuffle_settings s where s.id;
 if before is null then return;end if;
 if before=jsonb_build_object('max_rotations',32767,'cooldown_hours',0,'contact_gap_hours',0,
  'max_agents_contacted',32767,'workload_cap',100000,'uncalled_cap',100000) then return;end if;
 update crm_private.shuffle_settings set max_rotations=32767,cooldown_hours=0,contact_gap_hours=0,
  max_agents_contacted=32767,workload_cap=100000,uncalled_cap=100000 where id;
 if not saved then return;end if;
 insert into public.audit_log(action,entity,entity_id,metadata)
 values('auto_shuffle.settings_saved','auto_shuffle','settings',
  jsonb_build_object('update','107','reason','Limits that held leads back turned off (owner, 2026-12-18)','before',before,
   'after',(select to_jsonb(s)-'id'-'updated_at'-'updated_by' from crm_private.shuffle_settings s where s.id)));
end $$;
notify pgrst,'reload schema';
commit;
