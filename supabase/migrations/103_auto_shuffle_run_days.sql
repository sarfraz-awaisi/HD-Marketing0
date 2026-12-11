-- Update 103: Auto Shuffle run days. Apply after 102. Safe to rerun.
-- Applying it moves no lead. Every day starts chosen: in Live mode Auto
-- Shuffle would then run every day, the CRM's days off included, so choose
-- the days before switching Live on.
--
-- Owner requests, 2026-12-12. They affect Auto Shuffle only (not the CRM's
-- work days, attendance, Auto Assignment or anything else):
-- * An administrator chooses the days of the week Auto Shuffle runs. The
--   chosen days alone decide: the morning run and Run now happen on a chosen
--   day even when the CRM is closed that day or it is a holiday, and never on
--   a day not chosen (no run, nothing recorded as missed, Run now refused
--   with why). The dry run still works every day; the next automatic run
--   shown on the page is the next chosen day; one day at least stays chosen
--   (Off is the mode for no runs at all).
-- * The run window still closes at the CRM's closing time less the
--   first-call time (16:00 with 18:00 and 2 hours), on every run day.
-- * Receivers: no more checks of the agent's recent work (update 100's
--   receiving eligibility and its exceptions), their own scheduled day off
--   or their shift end (updates 099 and 101). On a run day every ticked
--   receiver can get leads. Still applied: the active account, Exclude
--   Agents, approved leave, teams, earlier agents and the limits.
begin;
set local lock_timeout='5s';
do $$ begin
 if to_regprocedure('public.shuffle_left_alone(uuid)') is null
  or to_regprocedure('public.shuffle_schedule_state(timestamptz)') is null
  or to_regprocedure('public.shuffle_runs_list(uuid,integer,integer)') is null then
  raise exception 'Apply CRM updates up to 102 before update 103.';
 end if;
end $$;

-- ---------------------------------------------------------------- settings
-- ISO days of the week: 1 Monday … 7 Sunday.
alter table crm_private.shuffle_settings
 add column if not exists run_days smallint[] not null default '{1,2,3,4,5,6,7}';
alter table crm_private.shuffle_settings drop constraint if exists shuffle_settings_run_days_check;
alter table crm_private.shuffle_settings add constraint shuffle_settings_run_days_check
 check(cardinality(run_days) between 1 and 7 and run_days<@'{1,2,3,4,5,6,7}'::smallint[]);

-- ------------------------------------------------------------ checked edits
-- As in updates 061 to 102: each text must appear exactly once, or the
-- update stops and changes nothing. On a rerun the edited text is found and
-- left alone.
do $patch$
declare item record;body text;n integer;
begin
 for item in select * from (values
  -- Settings: 1 to 7 days, each once.
  ('public.shuffle_settings_save(uuid,jsonb,text)',
   $t$ insert into crm_private.shuffle_settings(id) values(true) on conflict do nothing;
 select to_jsonb(s)-'id'-'updated_at'-'updated_by' into before$t$,
   $t$ -- Update 103: the Auto Shuffle run days (ISO: 1 Monday … 7 Sunday).
 if p_settings ? 'run_days' and (jsonb_typeof(p_settings->'run_days') is distinct from 'array'
   or jsonb_array_length(p_settings->'run_days') not between 1 and 7
   or exists(select 1 from jsonb_array_elements(p_settings->'run_days') d where d::text !~ '^[1-7]$')
   or (select count(distinct d) from jsonb_array_elements_text(p_settings->'run_days') d)<>jsonb_array_length(p_settings->'run_days')) then
  raise exception 'Choose 1 to 7 run days for Auto Shuffle, each once.' using errcode='22023';
 end if;
 insert into crm_private.shuffle_settings(id) values(true) on conflict do nothing;
 select to_jsonb(s)-'id'-'updated_at'-'updated_by' into before$t$),
  ('public.shuffle_settings_save(uuid,jsonb,text)',
   $t$   else excluded_agents end,$t$,
   $t$   else excluded_agents end,
  run_days=coalesce((select array_agg(distinct d::smallint order by d::smallint) from jsonb_array_elements_text(p_settings->'run_days') d),run_days),$t$),
  -- The morning run: on the chosen days only, whatever the CRM's work days
  -- (nothing recorded as missed on another day).
  ('public.shuffle_schedule_state(timestamptz)',
   $t$ if not coalesce(extract(isodow from v_day)::smallint=any(st.work_days),false)
  or exists(select 1 from public.attendance_holidays h where h.holiday_date=v_day) then
  return 'not_work_day';
 end if;$t$,
   $t$ -- Update 103: the Auto Shuffle run days alone decide (not the CRM's work
 -- days or holidays).
 if not (extract(isodow from v_day)::smallint=any(s.run_days)) then return 'not_run_day';end if;$t$),
  -- Its window: until the CRM's closing time less the first-call time, as
  -- before on a work day, and the same on a chosen day the CRM is closed.
  ('public.shuffle_schedule_state(timestamptz)',
   $t$ if v_time>=s.run_at+interval '2 hours' or (public.first_call_due(p_now) at time zone 'Asia/Karachi')::date<>v_day then$t$,
   $t$ -- Update 103: the same closing time on every run day.
 if v_time>=s.run_at+interval '2 hours' or v_time>=st.work_end-make_interval(mins=>st.first_call_grace_minutes) then$t$),
  -- Run now: refused on a day not chosen, allowed on any chosen day.
  ('public.shuffle_run(uuid,text,text,timestamptz)',
   $t$  if not coalesce(extract(isodow from v_day)::smallint=any(st.work_days),false)
   or exists(select 1 from public.attendance_holidays h where h.holiday_date=v_day) then
   raise exception 'Run now works on CRM work days only (not on days off or holidays).' using errcode='HS409';
  end if;$t$,
   $t$  -- Update 103: the Auto Shuffle run days alone decide (not the CRM's work
  -- days or holidays).
  if not (extract(isodow from v_day)::smallint=any(s.run_days)) then
   raise exception 'Run now works on the Auto Shuffle run days only, and today (%) is not one: choose it under Run days first.',
    trim(to_char(v_day,'FMDay')) using errcode='HS409';
  end if;$t$),
  ('public.shuffle_run(uuid,text,text,timestamptz)',
   $t$  if (public.first_call_due(v_now) at time zone 'Asia/Karachi')::date<>v_day then
   raise exception 'Run now works until % on work days, so that the receiving agents can make the first calls before the CRM closes. Try again on the next work day.',$t$,
   $t$  if (v_now at time zone 'Asia/Karachi')::time>=st.work_end-make_interval(mins=>st.first_call_grace_minutes) then
   raise exception 'Run now works until % on run days, so that the receiving agents can make the first calls before the CRM closes. Try again on the next run day.',$t$),
  ('public.shuffle_run(uuid,text,text,timestamptz)',
   $t$it runs again on the next work day.'$t$,
   $t$it runs again on the next run day.'$t$),
  -- The next automatic run: the next chosen day.
  ('public.shuffle_runs_list(uuid,integer,integer)',
   $t$    where extract(isodow from g.d)::smallint=any(st.work_days)
     and not exists(select 1 from public.attendance_holidays h where h.holiday_date=g.d::date);$t$,
   $t$    -- Update 103: the Auto Shuffle run days alone.
    where extract(isodow from g.d)::smallint=any(s.run_days);$t$),
  -- Receivers: approved leave, teams, earlier agents and the limits only.
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$    if r_off[ix] then b_off=true;continue;end if;
    if r_late[ix] then b_late=true;continue;end if;
    -- Update 100: not active enough, held, or no history yet.
    if not r_ok[ix] then b_inactive=true;continue;end if;
$t$,
   $t$    -- Update 103: no check of the agent's own day off, shift end or recent
    -- work (owner, 2026-12-12): on a run day every ticked receiver can get
    -- leads.
$t$)
 ) v(fn,old_text,new_text) loop
  body=pg_get_functiondef(item.fn::regprocedure);
  if position(item.new_text in body)>0 then continue;end if;
  n=(length(body)-length(replace(body,item.old_text,'')))/length(item.old_text);
  if n<>1 then
   raise exception 'Update 103 found an unexpected version of %: apply CRM updates up to 102 exactly.',item.fn;
  end if;
  execute replace(body,item.old_text,item.new_text);
 end loop;
end $patch$;

notify pgrst,'reload schema';
commit;
