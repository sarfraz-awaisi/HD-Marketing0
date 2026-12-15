-- Update 105: Salary & payroll from attendance. Apply after 104. Safe to
-- rerun. Applying it changes no attendance, employee, leave, shift, KPI or
-- team row, creates no salary, no rule and no payroll: nothing is deducted
-- from anyone until an administrator enters salaries, adds an attendance
-- rule version with an effective month, and finalizes a payroll.
--
-- Built on the existing attendance engine (update 040 onwards):
-- public.attendance_days gives each employee's day (present, late, leave,
-- holiday, day off, absent, missed checkout, not employed), from their own
-- shift and work days, holidays, approved leave and employment periods, in
-- Pakistan time. Nothing here keeps a second attendance record.
--
-- Money is numeric (PKR, 2 decimals), never floating point. Every amount
-- is explained line by line (which day, which rule version, why).
--
-- Undecided policy, left OFF until an administrator chooses it (owner
-- decisions to take): the daily-rate divisor (30 days, calendar days or
-- scheduled days) used for leave and absence deductions and for part-month
-- salary; the unauthorized-absence deduction; the missed-checkout fine;
-- early-departure fines; showing salary estimates to employees.
begin;
set local lock_timeout='5s';
do $$ begin
 if to_regprocedure('public.restore_leads(uuid[],uuid,text)') is null
  or position('Update 104' in pg_get_functiondef('public.restore_leads(uuid[],uuid,text)'::regprocedure))=0
  or to_regprocedure('public.attendance_days(date,date,uuid,timestamptz)') is null then
  raise exception 'Apply CRM updates up to 104 before update 105.';
 end if;
end $$;

-- ------------------------------------------------------------------ tables
-- Attendance rule versions. A version applies from the first day of a
-- month, to everyone, a role, a department or one employee (the most
-- specific wins), until a later version of the same scope. Versions are
-- never edited: a change is a new version; a version no finalized payroll
-- used yet can be withdrawn.
create table if not exists crm_private.payroll_policies(
 id uuid primary key default gen_random_uuid(),
 scope text not null check(scope in ('all','role','department','employee')),
 role text check(role in ('admin','agent','staff')),
 department_id uuid references public.departments(id),
 employee_id uuid references public.profiles(id),
 effective_from date not null check(extract(day from effective_from)=1),
 rules jsonb not null,
 note text check(length(note)<=300),
 created_by uuid not null references public.profiles(id),
 created_at timestamptz not null default now(),
 withdrawn_at timestamptz,
 withdrawn_by uuid references public.profiles(id),
 check((scope='all' and role is null and department_id is null and employee_id is null)
  or (scope='role' and role is not null and department_id is null and employee_id is null)
  or (scope='department' and department_id is not null and role is null and employee_id is null)
  or (scope='employee' and employee_id is not null and role is null and department_id is null))
);
create unique index if not exists payroll_policies_one on crm_private.payroll_policies
 (scope,coalesce(role,''),coalesce(department_id::text,''),coalesce(employee_id::text,''),effective_from)
 where withdrawn_at is null;

-- Salary contracts: one row per change, from its effective date.
create table if not exists crm_private.salary_contracts(
 id uuid primary key default gen_random_uuid(),
 employee_id uuid not null references public.profiles(id),
 effective_from date not null,
 base_salary numeric(12,2) not null check(base_salary between 0 and 10000000),
 salary_type text not null default 'monthly' check(salary_type in ('monthly','fixed','commission')),
 payroll_included boolean not null default true,
 remarks text check(length(remarks)<=300),
 created_by uuid not null references public.profiles(id),
 created_at timestamptz not null default now(),
 withdrawn_at timestamptz,
 withdrawn_by uuid references public.profiles(id)
);
create unique index if not exists salary_contracts_one on crm_private.salary_contracts(employee_id,effective_from)
 where withdrawn_at is null;

-- Recurring allowances and deductions, in full for each month from
-- start_month to end_month (or open-ended).
create table if not exists crm_private.payroll_recurring(
 id uuid primary key default gen_random_uuid(),
 employee_id uuid not null references public.profiles(id),
 kind text not null check(kind in ('allowance','deduction')),
 label text not null check(length(btrim(label)) between 2 and 60),
 amount numeric(12,2) not null check(amount>0 and amount<=10000000),
 start_month date not null check(extract(day from start_month)=1),
 end_month date check(extract(day from end_month)=1),
 created_by uuid not null references public.profiles(id),
 created_at timestamptz not null default now(),
 ended_by uuid references public.profiles(id),
 ended_at timestamptz,
 check(end_month is null or end_month>=start_month)
);

-- One-time items for one payroll month. A waiver cancels one charged
-- attendance occurrence (rule and day) with a reason.
create table if not exists crm_private.payroll_adjustments(
 id uuid primary key default gen_random_uuid(),
 employee_id uuid not null references public.profiles(id),
 month date not null check(extract(day from month)=1),
 kind text not null check(kind in ('bonus','allowance','advance','deduction','recovery','waiver')),
 amount numeric(12,2) not null default 0 check(amount between 0 and 10000000),
 waiver_rule text check(waiver_rule in ('late','leave','absence','missed_checkout','early_departure')),
 waiver_day date,
 reason text not null check(length(btrim(reason)) between 3 and 300),
 reference text check(length(reference)<=80),
 created_by uuid not null references public.profiles(id),
 created_at timestamptz not null default now(),
 voided_at timestamptz,
 voided_by uuid references public.profiles(id),
 void_reason text check(length(void_reason)<=300),
 check((kind='waiver' and waiver_rule is not null and waiver_day is not null and amount=0)
  or (kind<>'waiver' and waiver_rule is null and waiver_day is null and amount>0))
);
create index if not exists payroll_adjustments_month on crm_private.payroll_adjustments(employee_id,month);

-- An administrator's decision on one absent day (no check-in, no leave).
create table if not exists crm_private.payroll_absence_reviews(
 employee_id uuid not null references public.profiles(id),
 day date not null,
 decision text not null check(decision in ('unauthorized','excused')),
 reason text not null check(length(btrim(reason)) between 3 and 300),
 decided_by uuid not null references public.profiles(id),
 decided_at timestamptz not null default now(),
 primary key(employee_id,day)
);

-- Monthly payroll: Draft → Attendance review → Ready for approval →
-- Finalized (salary slips issued) → Locked. One open payroll per month.
create table if not exists crm_private.payroll_runs(
 id uuid primary key default gen_random_uuid(),
 month date not null check(extract(day from month)=1),
 status text not null default 'draft' check(status in ('draft','review','ready','finalized','locked','cancelled')),
 version integer not null default 1,
 created_by uuid not null references public.profiles(id),
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 finalized_by uuid references public.profiles(id),
 finalized_at timestamptz,
 locked_by uuid references public.profiles(id),
 locked_at timestamptz
);
create unique index if not exists payroll_runs_month on crm_private.payroll_runs(month) where status<>'cancelled';

create table if not exists crm_private.payroll_lines(
 run_id uuid not null references crm_private.payroll_runs(id),
 employee_id uuid not null references public.profiles(id),
 calc jsonb not null,
 gross numeric(12,2),
 deductions numeric(12,2),
 net numeric(12,2),
 blocking integer not null default 0,
 computed_at timestamptz not null default now(),
 primary key(run_id,employee_id)
);

-- Issued salary slips: an immutable copy of the finalized calculation.
-- An amendment issues a new version and marks the earlier one superseded.
create table if not exists crm_private.salary_slips(
 id uuid primary key default gen_random_uuid(),
 run_id uuid not null references crm_private.payroll_runs(id),
 employee_id uuid not null references public.profiles(id),
 month date not null,
 version integer not null default 1,
 reference text not null unique,
 calc jsonb not null,
 gross numeric(12,2),
 deductions numeric(12,2),
 net numeric(12,2),
 status text not null default 'issued' check(status in ('issued','superseded')),
 issued_by uuid not null references public.profiles(id),
 issued_at timestamptz not null default now(),
 superseded_at timestamptz,
 unique(run_id,employee_id,version)
);
create unique index if not exists salary_slips_issued on crm_private.salary_slips(run_id,employee_id) where status='issued';

create table if not exists crm_private.payroll_amendments(
 id uuid primary key default gen_random_uuid(),
 run_id uuid not null references crm_private.payroll_runs(id),
 employee_id uuid not null references public.profiles(id),
 slip_before uuid not null references crm_private.salary_slips(id),
 slip_after uuid not null references crm_private.salary_slips(id),
 reason text not null check(length(btrim(reason)) between 3 and 300),
 reference text check(length(reference)<=80),
 created_by uuid not null references public.profiles(id),
 created_at timestamptz not null default now()
);

-- Payroll's own history, with previous and new values. Administrators
-- only; the CRM's general audit log gets the action without amounts.
create table if not exists crm_private.payroll_audit(
 id bigint generated always as identity primary key,
 actor_id uuid not null,
 action text not null,
 employee_id uuid,
 month date,
 before jsonb,
 after jsonb,
 reason text,
 reference text,
 request_id text,
 created_at timestamptz not null default now()
);

revoke all on crm_private.payroll_policies,crm_private.salary_contracts,crm_private.payroll_recurring,
 crm_private.payroll_adjustments,crm_private.payroll_absence_reviews,crm_private.payroll_runs,
 crm_private.payroll_lines,crm_private.salary_slips,crm_private.payroll_amendments,crm_private.payroll_audit
 from public,anon,authenticated,service_role;

-- Finalized pay cannot be changed in place: slips only ever move from
-- issued to superseded; lines of a finalized payroll stay as they were;
-- payroll history is append-only.
create or replace function crm_private.payroll_guard() returns trigger
language plpgsql set search_path='' as $$
begin
 if tg_table_name='payroll_audit' then
  raise exception 'Payroll history cannot be changed.' using errcode='HA409';
 elsif tg_table_name='salary_slips' then
  if tg_op='UPDATE' and old.status='issued' and new.status='superseded'
   and (to_jsonb(new)-'status'-'superseded_at')=(to_jsonb(old)-'status'-'superseded_at') then return new;end if;
  raise exception 'An issued salary slip cannot be changed: issue an amendment.' using errcode='HA409';
 elsif tg_table_name='payroll_lines' then
  if exists(select 1 from crm_private.payroll_runs r where r.id=old.run_id and r.status in ('finalized','locked')) then
   raise exception 'A finalized payroll cannot be changed: issue an amendment.' using errcode='HA409';end if;
  return case when tg_op='DELETE' then old else new end;
 end if;
 return null;
end $$;
do $$ begin
 if not exists(select 1 from pg_trigger where tgname='payroll_audit_guard') then
  create trigger payroll_audit_guard before update or delete on crm_private.payroll_audit
   for each row execute function crm_private.payroll_guard();end if;
 if not exists(select 1 from pg_trigger where tgname='salary_slips_guard') then
  create trigger salary_slips_guard before update or delete on crm_private.salary_slips
   for each row execute function crm_private.payroll_guard();end if;
 if not exists(select 1 from pg_trigger where tgname='payroll_lines_guard') then
  create trigger payroll_lines_guard before update or delete on crm_private.payroll_lines
   for each row execute function crm_private.payroll_guard();end if;
end $$;

-- Two notification kinds: attendance allowance warnings and salary slips.
do $$
declare def text;
begin
 select pg_get_constraintdef(oid) into def from pg_constraint
  where conrelid='public.notifications'::regclass and conname='notifications_type_check';
 if def is not null and position('payroll_slip' in def)=0 then
  alter table public.notifications drop constraint notifications_type_check;
  execute 'alter table public.notifications add constraint notifications_type_check '||
   replace(def,'ARRAY[','ARRAY[''payroll_attendance''::text, ''payroll_slip''::text, ');
 end if;
end $$;

-- ----------------------------------------------------------------- helpers
create or replace function crm_private.payroll_admin(p_actor uuid) returns void
language plpgsql stable security definer set search_path='' as $$
begin
 if not exists(select 1 from public.profiles where id=p_actor and active and deleted_at is null and role='admin') then
  raise exception 'Only an administrator can manage salaries and payroll.' using errcode='HA403';end if;
end $$;

create or replace function crm_private.payroll_month(p_month date) returns date
language plpgsql immutable set search_path='' as $$
begin
 if p_month is null then raise exception 'Choose a payroll month.' using errcode='HA400';end if;
 return date_trunc('month',p_month)::date;
end $$;

create or replace function crm_private.payroll_month_name(p_month date) returns text
language sql immutable set search_path='' as $$ select trim(to_char(p_month,'FMMonth YYYY')) $$;

-- The latest finalized (or locked) payroll month, or null.
create or replace function crm_private.payroll_closed_through() returns date
language sql stable security definer set search_path='' as $$
 select max(month) from crm_private.payroll_runs where status in ('finalized','locked')
$$;

-- Attendance rules: defaults filled in, every value checked. Structured
-- rule types only; no formula or code is ever taken from the browser.
create or replace function crm_private.payroll_rules_check(p_rules jsonb) returns jsonb
language plpgsql immutable set search_path='' as $$
declare r jsonb; d jsonb=jsonb_build_object(
  'late',jsonb_build_object('enabled',true,'free_per_month',3,'extra_grace_minutes',0,'fine',500,'exclude_corrected',false),
  'leave',jsonb_build_object('enabled',true,'free_per_month',1,'free_paid',true,'extra_multiplier',1,
    'types',jsonb_build_array('casual','sick','emergency','other'),'unpaid_deducts',true),
  'absence',jsonb_build_object('enabled',false,'multiplier',null),
  'missed_checkout',jsonb_build_object('enabled',false,'fine',null,'serious_after',3),
  'early_departure',jsonb_build_object('enabled',false,'min_minutes',30,'free_per_month',0,'fine',null),
  'divisor',null,'rounding','paisa','show_estimate_to_employee',false);
 k text; s text; v jsonb;
begin
 if p_rules is null or jsonb_typeof(p_rules)<>'object' then
  raise exception 'Send the attendance rules as an object.' using errcode='HA400';end if;
 for k in select jsonb_object_keys(p_rules) loop
  if not d ? k then raise exception 'Unknown attendance rule "%".',k using errcode='HA400';end if;
 end loop;
 r=d;
 foreach s in array array['late','leave','absence','missed_checkout','early_departure'] loop
  if p_rules ? s then
   if jsonb_typeof(p_rules->s)<>'object' then raise exception 'Rule "%" must be an object.',s using errcode='HA400';end if;
   for k in select jsonb_object_keys(p_rules->s) loop
    if not (d->s) ? k then raise exception 'Unknown setting "%" in rule "%".',k,s using errcode='HA400';end if;
   end loop;
   r=jsonb_set(r,array[s],(d->s)||(p_rules->s));
  end if;
 end loop;
 foreach k in array array['divisor','rounding','show_estimate_to_employee'] loop
  if p_rules ? k then r=jsonb_set(r,array[k],p_rules->k);end if;
 end loop;
 -- Types and ranges.
 foreach s in array array['late','leave','absence','missed_checkout','early_departure'] loop
  if jsonb_typeof(r->s->'enabled')<>'boolean' then raise exception 'Choose on or off for rule "%".',s using errcode='HA400';end if;
 end loop;
 for s,k,v in select * from (values
   ('late','free_per_month','[0,31]'::jsonb),('late','extra_grace_minutes','[0,240]'::jsonb),('late','fine','[0,100000]'::jsonb),
   ('leave','free_per_month','[0,31]'::jsonb),('leave','extra_multiplier','[0,5]'::jsonb),
   ('absence','multiplier','[0,5]'::jsonb),('missed_checkout','fine','[0,100000]'::jsonb),('missed_checkout','serious_after','[1,31]'::jsonb),
   ('early_departure','min_minutes','[1,480]'::jsonb),('early_departure','free_per_month','[0,31]'::jsonb),('early_departure','fine','[0,100000]'::jsonb)
  ) x(a,b,c)
 loop
  if jsonb_typeof(r->s->k) not in ('number','null') then
   raise exception 'Setting "%" of rule "%" must be a number.',k,s using errcode='HA400';end if;
  if jsonb_typeof(r->s->k)='number' and ((r->s->>k)::numeric<(v->>0)::numeric or (r->s->>k)::numeric>(v->>1)::numeric) then
   raise exception 'Setting "%" of rule "%" must be between % and %.',k,s,v->>0,v->>1 using errcode='HA400';end if;
 end loop;
 foreach k in array array['late.free_per_month','leave.free_per_month','missed_checkout.serious_after','early_departure.free_per_month',
   'early_departure.min_minutes','late.extra_grace_minutes'] loop
  if jsonb_typeof(r->split_part(k,'.',1)->split_part(k,'.',2))='number'
   and (r->split_part(k,'.',1)->>split_part(k,'.',2))::numeric<>trunc((r->split_part(k,'.',1)->>split_part(k,'.',2))::numeric) then
   raise exception 'Setting "%" must be a whole number.',k using errcode='HA400';end if;
 end loop;
 if (r->'late'->>'enabled')::boolean and jsonb_typeof(r->'late'->'fine')<>'number' then
  raise exception 'Set the late fine, or turn the late rule off.' using errcode='HA400';end if;
 if (r->'leave'->>'enabled')::boolean and jsonb_typeof(r->'leave'->'extra_multiplier')<>'number' then
  raise exception 'Set how many days'' pay each extra leave day costs, or turn the leave rule off.' using errcode='HA400';end if;
 if (r->'absence'->>'enabled')::boolean and jsonb_typeof(r->'absence'->'multiplier')<>'number' then
  raise exception 'Set how many days'' pay an unauthorized absence costs, or turn the absence rule off.' using errcode='HA400';end if;
 if (r->'missed_checkout'->>'enabled')::boolean and jsonb_typeof(r->'missed_checkout'->'fine')<>'number' then
  raise exception 'Set the missed checkout fine, or turn that rule off.' using errcode='HA400';end if;
 if (r->'early_departure'->>'enabled')::boolean and jsonb_typeof(r->'early_departure'->'fine')<>'number' then
  raise exception 'Set the early departure fine, or turn that rule off.' using errcode='HA400';end if;
 if jsonb_typeof(r->'late'->'exclude_corrected')<>'boolean' or jsonb_typeof(r->'leave'->'free_paid')<>'boolean'
  or jsonb_typeof(r->'leave'->'unpaid_deducts')<>'boolean' or jsonb_typeof(r->'show_estimate_to_employee')<>'boolean' then
  raise exception 'Choose yes or no for each switch.' using errcode='HA400';end if;
 if jsonb_typeof(r->'leave'->'types')<>'array' or exists(select 1 from jsonb_array_elements_text(r->'leave'->'types') t
   where t not in ('casual','sick','emergency','other')) then
  raise exception 'Choose leave types from casual, sick, emergency and other.' using errcode='HA400';end if;
 if jsonb_typeof(r->'divisor')<>'null' and (jsonb_typeof(r->'divisor')<>'string'
   or (r->>'divisor') not in ('fixed_30','calendar_days','scheduled_days')) then
  raise exception 'Choose the daily-rate divisor: 30 days, calendar days or scheduled days.' using errcode='HA400';end if;
 if (r->>'rounding') is null or (r->>'rounding') not in ('paisa','rupee') then
  raise exception 'Choose rounding to the paisa or to the rupee.' using errcode='HA400';end if;
 return r;
end $$;

-- The rule version for an employee and month: the employee's own, else
-- their department's, else their role's, else everyone's.
create or replace function crm_private.payroll_policy_for(p_employee uuid,p_month date) returns crm_private.payroll_policies
language sql stable security definer set search_path='' as $$
 select p.* from crm_private.payroll_policies p, public.profiles e
 where e.id=p_employee and p.withdrawn_at is null and p.effective_from<=p_month
  and ((p.scope='employee' and p.employee_id=e.id) or (p.scope='department' and p.department_id=e.department_id)
   or (p.scope='role' and p.role=e.role) or p.scope='all')
 order by case p.scope when 'employee' then 1 when 'department' then 2 when 'role' then 3 else 4 end,p.effective_from desc
 limit 1
$$;

-- A day counts as a late arrival for payroll: worked, late past the
-- shift's grace (and any extra payroll grace), on a scheduled work day
-- that is not a holiday or approved leave. One attendance record per day,
-- so a repeated check-in is never a second late arrival.
create or replace function crm_private.payroll_is_late(p_state text,p_punctuality text,p_scheduled boolean,p_holiday text,
 p_leave text,p_beyond integer,p_corrected boolean,p_rules jsonb) returns boolean
language sql immutable set search_path='' as $$
 select p_state in ('checked_in','checked_out','incomplete') and p_punctuality='late' and coalesce(p_scheduled,false)
  and p_holiday is null and p_leave is null
  and coalesce(p_beyond,0)>coalesce((p_rules->'late'->>'extra_grace_minutes')::integer,0)
  and not (coalesce((p_rules->'late'->>'exclude_corrected')::boolean,false) and coalesce(p_corrected,false))
$$;

-- ------------------------------------------------------- the calculation
-- One employee's pay for one month, every amount explained. Read-only.
create or replace function crm_private.payroll_calc(p_employee uuid,p_month date,p_now timestamptz default now()) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare
 m0 date=crm_private.payroll_month(p_month);
 m1 date=(crm_private.payroll_month(p_month)+interval '1 month -1 day')::date;
 dim integer; today date=public.attendance_local_date(p_now);
 e record; pol crm_private.payroll_policies; r jsonb; div text; rnd integer;
 d record; x record; c_end record;
 items jsonb='[]'; issues jsonb='[]'; contracts jsonb='[]';
 waived text[]; reviews jsonb;
 n_emp integer=0; last_sal numeric; last_day date; n_sched_month integer=0; n_sched integer=0; n_present integer=0; n_hol integer=0;
 n_off integer=0; n_up integer=0; n_notemp integer=0; n_untracked integer=0; n_corr integer=0;
 late_n integer=0; late_ch integer=0; late_wv integer=0; late_amt numeric=0;
 lv_n integer=0; lv_extra integer=0; lv_unpaid integer=0; lv_amt numeric=0;
 ab_n integer=0; ab_pending integer=0; ab_un integer=0; ab_ex integer=0; ab_amt numeric=0;
 mc_n integer=0; mc_amt numeric=0; ed_n integer=0; ed_ch integer=0; ed_amt numeric=0;
 base numeric=0; base_known boolean=true; first_k uuid; same_k boolean=true; any_k boolean=false;
 rate numeric; amt numeric; st text; basis numeric; earn numeric=0; ded numeric=0; rate_needed integer=0;
 included boolean;
begin
 dim=(m1-m0)+1;
 select p.id,p.name,p.uid,p.role,p.active,p.job_title,p.joined_on,public.department_name(p.department_id) department
  into e from public.profiles p where p.id=p_employee;
 if not found then raise exception 'Employee not found.' using errcode='HA404';end if;
 pol=crm_private.payroll_policy_for(p_employee,m0);
 r=case when pol.id is null then null else pol.rules end;
 div=r->>'divisor';
 rnd=case when r->>'rounding'='rupee' then 0 else 2 end;
 select coalesce(array_agg(a.waiver_rule||':'||a.waiver_day),'{}') into waived from crm_private.payroll_adjustments a
  where a.employee_id=p_employee and a.month=m0 and a.kind='waiver' and a.voided_at is null;
 select coalesce(jsonb_object_agg(v.day::text,jsonb_build_object('decision',v.decision,'reason',v.reason)),'{}') into reviews
  from crm_private.payroll_absence_reviews v where v.employee_id=p_employee and v.day between m0 and m1;
 -- Scheduled work days of the whole month (the scheduled-days divisor).
 select count(*) into n_sched_month from generate_series(m0::timestamp,m1::timestamp,interval '1 day') g
  left join lateral public.attendance_policy_for(p_employee,g::date) ap on true
  where ap.id is not null and extract(isodow from g)::smallint=any(ap.work_days);
 for x in select k.* from crm_private.salary_contracts k where k.employee_id=p_employee and k.withdrawn_at is null
   and k.effective_from<=m1 order by k.effective_from loop
  contracts=contracts||jsonb_build_object('id',x.id,'effective_from',x.effective_from,'base_salary',x.base_salary,
   'salary_type',x.salary_type,'payroll_included',x.payroll_included);
 end loop;
 select k.* into c_end from crm_private.salary_contracts k where k.employee_id=p_employee and k.withdrawn_at is null
  and k.effective_from<=m1 order by k.effective_from desc limit 1;
 included=coalesce(c_end.payroll_included,false);
 if c_end.id is null then
  issues=issues||jsonb_build_object('code','no_salary','blocking',false,'label','No salary entered for this month');end if;
 if pol.id is null then
  issues=issues||jsonb_build_object('code','no_rules','blocking',false,'label','No attendance rules apply: no attendance deductions');end if;
 for d in
  select a.*,k.id kid,k.base_salary sal from public.attendance_days(m0,m1,p_employee,p_now) a
  left join lateral (select k.id,k.base_salary from crm_private.salary_contracts k where k.employee_id=p_employee
   and k.withdrawn_at is null and k.effective_from<=a.day order by k.effective_from desc limit 1) k on true
  order by a.day
 loop
  if d.pending_correction then n_corr=n_corr+1;end if;
  if not d.eligible then n_notemp=n_notemp+1;continue;end if;
  n_emp=n_emp+1;last_sal=d.sal;last_day=d.day;
  if d.kid is not null then
   any_k=true;
   if first_k is null then first_k=d.kid;elsif first_k<>d.kid then same_k=false;end if;
  else same_k=false;
  end if;
  if d.scheduled then n_sched=n_sched+1;end if;
  -- This day's rate: the salary in force that day over the divisor.
  basis=case div when 'fixed_30' then 30 when 'calendar_days' then dim when 'scheduled_days' then nullif(n_sched_month,0) end;
  rate=case when d.sal is null or basis is null then null else d.sal/basis end;
  -- Part-month salary accrues day by day (only used when not a full month on one salary).
  if d.sal is not null then
   if div='fixed_30' then base=base+d.sal/30;
   elsif div='calendar_days' then base=base+d.sal/dim;
   elsif div='scheduled_days' and d.scheduled and n_sched_month>0 then base=base+d.sal/n_sched_month;
   end if;
  end if;
  -- Employed, but before attendance tracking began: paid, not analysed.
  if d.state='not_tracked' then n_untracked=n_untracked+1;continue;end if;
  case
   when d.state in ('checked_in','checked_out','incomplete') then
    n_present=n_present+1;
    if r is not null and crm_private.payroll_is_late(d.state,d.punctuality,d.scheduled,d.holiday,d.leave_type,d.beyond_grace_minutes,d.corrected,r) then
     late_n=late_n+1;
     if not (r->'late'->>'enabled')::boolean then st='recorded';amt=0;
     elsif late_n<=(r->'late'->>'free_per_month')::integer then st='free';amt=0;
     elsif ('late:'||d.day)=any(waived) then st='waived';amt=0;late_wv=late_wv+1;
     else st='charged';amt=round((r->'late'->>'fine')::numeric,rnd);late_ch=late_ch+1;late_amt=late_amt+amt;
     end if;
     items=items||jsonb_build_object('kind','deduction','rule','late','day',d.day,'status',st,'amount',amt,
      'label',format('Late arrival %s',late_n),'detail',format('%s minutes past the shift''s grace',coalesce(d.beyond_grace_minutes,0)));
    end if;
    if d.state='incomplete' then
     mc_n=mc_n+1;
     if r is null or not (r->'missed_checkout'->>'enabled')::boolean then st='recorded';amt=0;
     elsif ('missed_checkout:'||d.day)=any(waived) then st='waived';amt=0;
     else st='charged';amt=round((r->'missed_checkout'->>'fine')::numeric,rnd);mc_amt=mc_amt+amt;
     end if;
     items=items||jsonb_build_object('kind','deduction','rule','missed_checkout','day',d.day,'status',st,'amount',amt,
      'label',format('Missed checkout %s',mc_n),'detail','Checked in, never checked out (worked time not assumed)');
    end if;
    if d.state='checked_out' and r is not null and d.scheduled and d.holiday is null and d.leave_type is null
     and coalesce(d.early_departure_minutes,0)>=(r->'early_departure'->>'min_minutes')::integer then
     ed_n=ed_n+1;
     if not (r->'early_departure'->>'enabled')::boolean then st='recorded';amt=0;
     elsif ed_n<=(r->'early_departure'->>'free_per_month')::integer then st='free';amt=0;
     elsif ('early_departure:'||d.day)=any(waived) then st='waived';amt=0;
     else st='charged';amt=round((r->'early_departure'->>'fine')::numeric,rnd);ed_ch=ed_ch+1;ed_amt=ed_amt+amt;
     end if;
     items=items||jsonb_build_object('kind','deduction','rule','early_departure','day',d.day,'status',st,'amount',amt,
      'label',format('Early departure %s',ed_n),'detail',format('Left %s minutes before the shift ended',d.early_departure_minutes));
    end if;
   when d.state='leave' then
    if d.leave_type='unpaid' then
     lv_unpaid=lv_unpaid+1;
     if r is null or not (r->'leave'->>'enabled')::boolean or not (r->'leave'->>'unpaid_deducts')::boolean then st='recorded';amt=0;
     elsif ('leave:'||d.day)=any(waived) then st='waived';amt=0;
     elsif rate is null then st='needs_divisor';amt=null;rate_needed=rate_needed+1;
     else st='charged';amt=round(rate,rnd);lv_amt=lv_amt+amt;
     end if;
     items=items||jsonb_build_object('kind','deduction','rule','leave','day',d.day,'status',st,'amount',amt,
      'label','Unpaid leave','detail','Approved unpaid leave: one day''s pay','rate_based',true);
    elsif r is not null and (r->'leave'->'types') ? d.leave_type then
     lv_n=lv_n+1;
     if not (r->'leave'->>'enabled')::boolean then st='recorded';amt=0;
     elsif lv_n<=(r->'leave'->>'free_per_month')::integer and (r->'leave'->>'free_paid')::boolean then st='free';amt=0;
     elsif ('leave:'||d.day)=any(waived) then st='waived';amt=0;
     elsif rate is null then st='needs_divisor';amt=null;rate_needed=rate_needed+1;
     else
      st='charged';
      amt=round(rate*case when lv_n<=(r->'leave'->>'free_per_month')::integer then 1 else (r->'leave'->>'extra_multiplier')::numeric end,rnd);
      lv_amt=lv_amt+amt;
     end if;
     if lv_n>(r->'leave'->>'free_per_month')::integer then lv_extra=lv_extra+1;end if;
     items=items||jsonb_build_object('kind','deduction','rule','leave','day',d.day,'status',st,'amount',amt,
      'label',format('Approved off %s (%s)',lv_n,d.leave_type),'rate_based',true,
      'detail',case when lv_n<=(r->'leave'->>'free_per_month')::integer then 'Within the monthly allowance'
       else 'Beyond the monthly allowance' end);
    else
     items=items||jsonb_build_object('kind','info','rule','leave','day',d.day,'status','recorded','amount',0,
      'label',format('Approved leave (%s)',d.leave_type),'detail','Not counted by the attendance rules');
    end if;
   when d.state='absent' then
    ab_n=ab_n+1;
    if reviews ? d.day::text then
     if reviews->d.day::text->>'decision'='excused' then ab_ex=ab_ex+1;st='excused';amt=0;
     else
      ab_un=ab_un+1;
      if r is null or not (r->'absence'->>'enabled')::boolean then st='recorded';amt=0;
      elsif ('absence:'||d.day)=any(waived) then st='waived';amt=0;
      elsif rate is null then st='needs_divisor';amt=null;rate_needed=rate_needed+1;
      else st='charged';amt=round(rate*(r->'absence'->>'multiplier')::numeric,rnd);ab_amt=ab_amt+amt;
      end if;
     end if;
    else
     ab_pending=ab_pending+1;st='pending_review';amt=0;
    end if;
    items=items||jsonb_build_object('kind','deduction','rule','absence','day',d.day,'status',st,'amount',amt,
     'label','Absent (no check-in, no approved leave)','rate_based',true,
     'detail',coalesce(reviews->d.day::text->>'reason','Waiting for an administrator''s review'));
   when d.state='holiday' then n_hol=n_hol+1;
   when d.state='day_off' then n_off=n_off+1;
   when d.state in ('upcoming','not_checked_in') then n_up=n_up+1;
   else null;
  end case;
 end loop;
 -- Salary for the month.
 if not any_k then base=0;
 elsif n_emp=dim and same_k and first_k is not null then
  select k.base_salary into base from crm_private.salary_contracts k where k.id=first_k;
 elsif div is null then
  base=null;base_known=false;
  issues=issues||jsonb_build_object('code','divisor_needed','blocking',true,
   'label','Part-month salary (joining, leaving or a salary change) needs the daily-rate divisor in the attendance rules');
 elsif div='fixed_30' and last_day=m1 and last_sal is not null then
  -- A 30-day month: employed to the month's end counts as day 30, so a
  -- 28-day February adds 2 days and a 31st day is not paid separately.
  base=greatest(base+(30-dim)*last_sal/30,0);
 end if;
 if c_end.id is not null and n_emp=0 then
  issues=issues||jsonb_build_object('code','not_employed','blocking',false,
   'label','Not employed on any day of this month (attendance employment dates): no basic salary');end if;
 if base is not null then base=round(base,rnd);end if;
 items=jsonb_build_array(jsonb_build_object('kind','earning','rule','base','status','charged','amount',base,'label','Basic salary',
  'detail',case when not any_k and n_emp=0 then 'Not employed this month' when not any_k then 'No salary entered for the days employed'
   when n_emp=dim and same_k then 'Full month'
   else format('%s of %s days employed; %s',n_emp,dim,coalesce(case div when 'fixed_30' then '30-day month' when 'calendar_days' then 'calendar days'
    when 'scheduled_days' then 'scheduled days' end,'divisor not chosen')) end))||items;
 earn=coalesce(base,0);
 -- Recurring allowances and deductions in force this month.
 for x in select * from crm_private.payroll_recurring q where q.employee_id=p_employee and q.start_month<=m0
   and (q.end_month is null or q.end_month>=m0) order by q.kind,q.created_at loop
  amt=round(x.amount,rnd);
  items=items||jsonb_build_object('kind',case when x.kind='allowance' then 'earning' else 'deduction' end,'rule','recurring',
   'id',x.id,'status','charged','amount',amt,'label',x.label,'detail','Every month');
  if x.kind='allowance' then earn=earn+amt;else ded=ded+amt;end if;
 end loop;
 -- One-time items for this month.
 for x in select * from crm_private.payroll_adjustments a where a.employee_id=p_employee and a.month=m0 and a.voided_at is null
   and a.kind<>'waiver' order by a.created_at loop
  amt=round(x.amount,rnd);
  items=items||jsonb_build_object('kind',case when x.kind in ('bonus','allowance','advance') then 'earning' else 'deduction' end,
   'rule','adjustment','id',x.id,'status','charged','amount',amt,'label',initcap(x.kind),'detail',x.reason,'reference',x.reference);
  if x.kind in ('bonus','allowance','advance') then earn=earn+amt;else ded=ded+amt;end if;
 end loop;
 ded=ded+late_amt+lv_amt+ab_amt+mc_amt+ed_amt;
 if rate_needed>0 then
  issues=issues||jsonb_build_object('code','divisor_needed_deductions','blocking',true,
   'label',format('%s leave or absence day(s) need the daily-rate divisor before they can be charged',rate_needed));end if;
 if ab_pending>0 and r is not null and (r->'absence'->>'enabled')::boolean then
  issues=issues||jsonb_build_object('code','absence_review','blocking',true,
   'label',format('%s absent day(s) waiting for review',ab_pending));
 elsif ab_pending>0 then
  issues=issues||jsonb_build_object('code','absence_review','blocking',false,
   'label',format('%s absent day(s) not reviewed (the absence rule is off: no deduction)',ab_pending));
 end if;
 if n_corr>0 then
  issues=issues||jsonb_build_object('code','corrections_pending','blocking',true,
   'label',format('%s attendance correction request(s) waiting for a decision',n_corr));end if;
 if r is not null and mc_n>(r->'missed_checkout'->>'serious_after')::integer then
  issues=issues||jsonb_build_object('code','missed_checkout_serious','blocking',false,
   'label',format('%s missed checkouts: a serious attendance violation (more than %s)',mc_n,r->'missed_checkout'->>'serious_after'));end if;
 if m1>=today then
  issues=issues||jsonb_build_object('code','provisional','blocking',false,'label','The month is not over: figures are provisional');end if;
 if base_known and earn-ded<0 then
  issues=issues||jsonb_build_object('code','negative_net','blocking',true,'label','Deductions are more than the pay: review the adjustments');end if;
 return jsonb_build_object(
  'employee',jsonb_build_object('id',e.id,'name',e.name,'uid',e.uid,'role',e.role,'department',e.department,'job_title',e.job_title,'active',e.active),
  'month',m0,'month_name',crm_private.payroll_month_name(m0),'month_end',m1,'computed_at',p_now,'included',included,
  'policy',case when pol.id is null then null else jsonb_build_object('id',pol.id,'scope',pol.scope,'effective_from',pol.effective_from,'rules',pol.rules) end,
  'contracts',contracts,
  'attendance',jsonb_build_object('days',dim,'employed',n_emp,'scheduled',n_sched,'present',n_present,'holidays',n_hol,'days_off',n_off,
   'upcoming',n_up,'not_employed',n_notemp,'not_tracked',n_untracked,'pending_corrections',n_corr,
   'late',late_n,'late_free',least(late_n,coalesce((r->'late'->>'free_per_month')::integer,0)),'late_charged',late_ch,'late_waived',late_wv,
   'leave',lv_n,'leave_allowed',coalesce((r->'leave'->>'free_per_month')::integer,0),'leave_extra',lv_extra,'unpaid_leave',lv_unpaid,
   'absent',ab_n,'absent_pending',ab_pending,'absent_unauthorized',ab_un,'absent_excused',ab_ex,
   'missed_checkout',mc_n,'early_departure',ed_n),
  'deductions',jsonb_build_object('late',late_amt,'leave',lv_amt,'absence',ab_amt,'missed_checkout',mc_amt,'early_departure',ed_amt),
  'items',items,'issues',issues,
  'totals',jsonb_build_object('gross',case when base_known then earn end,'deductions',ded,
   'net',case when base_known then earn-ded end),
  'blocking',(select count(*) from jsonb_array_elements(issues) i where (i->>'blocking')::boolean));
end $$;

-- Payroll-eligible employees for a month: a salary in force by the end of
-- the month with payroll on, and employed some day of the month (or with
-- an item for that month). Each person once, whatever teams they are in.
create or replace function crm_private.payroll_people(p_month date) returns setof uuid
language sql stable security definer set search_path='' as $$
 select k.employee_id from (
  select distinct on (k.employee_id) k.employee_id,k.payroll_included from crm_private.salary_contracts k
  where k.withdrawn_at is null and k.effective_from<=(p_month+interval '1 month -1 day')::date
  order by k.employee_id,k.effective_from desc) k
 join public.profiles p on p.id=k.employee_id and p.deleted_at is null
 where k.payroll_included and (
  exists(select 1 from public.attendance_periods e where e.user_id=k.employee_id and e.starts_on<=(p_month+interval '1 month -1 day')::date
   and (e.ends_on is null or e.ends_on>=p_month))
  or exists(select 1 from crm_private.payroll_adjustments a where a.employee_id=k.employee_id and a.month=p_month and a.voided_at is null))
$$;

create or replace function crm_private.payroll_log(p_actor uuid,p_action text,p_employee uuid,p_month date,p_before jsonb,
 p_after jsonb,p_reason text,p_reference text,p_request text) returns void
language plpgsql security definer set search_path='' as $$
begin
 insert into crm_private.payroll_audit(actor_id,action,employee_id,month,before,after,reason,reference,request_id)
  values(p_actor,p_action,p_employee,p_month,p_before,p_after,p_reason,p_reference,p_request);
 -- The general audit log: who did what for whom and which month, no amounts.
 insert into public.audit_log(actor_id,action,entity,entity_id,request_id,metadata)
  values(p_actor,p_action,'payroll',coalesce(p_employee::text,to_char(p_month,'YYYY-MM')),p_request,
   jsonb_strip_nulls(jsonb_build_object('user_id',p_employee,'month',to_char(p_month,'YYYY-MM'))));
end $$;

-- ---------------------------------------------- administrators: overview
create or replace function public.payroll_overview(p_actor uuid,p_month date) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare m0 date=crm_private.payroll_month(p_month);run crm_private.payroll_runs;rows jsonb;
begin
 perform crm_private.payroll_admin(p_actor);
 select * into run from crm_private.payroll_runs where month=m0 and status<>'cancelled';
 if run.id is not null then
  select coalesce(jsonb_agg(l.calc order by lower(l.calc->'employee'->>'name')),'[]') into rows
   from crm_private.payroll_lines l where l.run_id=run.id;
  if run.status in ('finalized','locked') then
   -- After an amendment, the issued slip is the figure that stands.
   select coalesce(jsonb_agg(coalesce((select s.calc||jsonb_build_object('slip',jsonb_build_object('id',s.id,'reference',s.reference,'version',s.version))
     from crm_private.salary_slips s where s.run_id=run.id and s.employee_id=l.employee_id and s.status='issued'),l.calc)
     order by lower(l.calc->'employee'->>'name')),'[]') into rows
    from crm_private.payroll_lines l where l.run_id=run.id;
  end if;
 else
  select coalesce(jsonb_agg(crm_private.payroll_calc(x,m0) order by lower(p.name)),'[]') into rows
   from crm_private.payroll_people(m0) x join public.profiles p on p.id=x;
 end if;
 return jsonb_build_object('month',m0,'month_name',crm_private.payroll_month_name(m0),
  'today',public.attendance_local_date(now()),
  'run',case when run.id is null then null else jsonb_build_object('id',run.id,'status',run.status,'version',run.version,
   'created_at',run.created_at,'finalized_at',run.finalized_at,'locked_at',run.locked_at,'updated_at',run.updated_at) end,
  'rows',rows,
  'totals',(select jsonb_build_object('employees',count(*),'gross',sum((x->'totals'->>'gross')::numeric),
    'deductions',sum((x->'totals'->>'deductions')::numeric),'net',sum((x->'totals'->>'net')::numeric),
    'over_late',count(*) filter (where (x->'attendance'->>'late_charged')::integer>0),
    'over_leave',count(*) filter (where (x->'attendance'->>'leave_extra')::integer>0),
    'blocking',count(*) filter (where (x->>'blocking')::integer>0),
    'pending_corrections',count(*) filter (where (x->'attendance'->>'pending_corrections')::integer>0),
    'absent_pending',count(*) filter (where (x->'attendance'->>'absent_pending')::integer>0))
   from jsonb_array_elements(rows) x),
  'slips',(select count(*) from crm_private.salary_slips s where s.month=m0 and s.status='issued'));
end $$;

-- Everyone who can be paid: active and past employees, with their current
-- salary, for the salary setup list. One row per person.
create or replace function public.payroll_staff(p_actor uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
 perform crm_private.payroll_admin(p_actor);
 return coalesce((select jsonb_agg(jsonb_build_object('id',p.id,'name',p.name,'uid',p.uid,'role',p.role,'active',p.active,
   'department',public.department_name(p.department_id),'job_title',p.job_title,
   'salary',(select jsonb_build_object('id',k.id,'effective_from',k.effective_from,'base_salary',k.base_salary,
     'salary_type',k.salary_type,'payroll_included',k.payroll_included)
    from crm_private.salary_contracts k where k.employee_id=p.id and k.withdrawn_at is null
     and k.effective_from<=public.attendance_local_date(now()) order by k.effective_from desc limit 1),
   'next_salary',(select jsonb_build_object('effective_from',k.effective_from,'base_salary',k.base_salary)
    from crm_private.salary_contracts k where k.employee_id=p.id and k.withdrawn_at is null
     and k.effective_from>public.attendance_local_date(now()) order by k.effective_from limit 1))
  order by p.active desc,lower(p.name)) from public.profiles p
  where p.role in ('admin','agent','staff') and p.deleted_at is null),'[]');
end $$;

-- One employee's salary file for a month.
create or replace function public.payroll_employee(p_actor uuid,p_employee uuid,p_month date) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare m0 date=crm_private.payroll_month(p_month);
begin
 perform crm_private.payroll_admin(p_actor);
 if not exists(select 1 from public.profiles where id=p_employee and role in ('admin','agent','staff')) then
  raise exception 'Employee not found.' using errcode='HA404';end if;
 return jsonb_build_object(
  'calc',crm_private.payroll_calc(p_employee,m0),
  'contracts',coalesce((select jsonb_agg(to_jsonb(k)-'employee_id' order by k.effective_from desc,k.created_at desc)
   from crm_private.salary_contracts k where k.employee_id=p_employee),'[]'),
  'recurring',coalesce((select jsonb_agg(to_jsonb(q)-'employee_id' order by q.start_month desc,q.created_at desc)
   from crm_private.payroll_recurring q where q.employee_id=p_employee),'[]'),
  'adjustments',coalesce((select jsonb_agg(to_jsonb(a)-'employee_id' order by a.created_at desc)
   from crm_private.payroll_adjustments a where a.employee_id=p_employee and a.month=m0),'[]'),
  'slips',coalesce((select jsonb_agg(jsonb_build_object('id',s.id,'month',s.month,'version',s.version,'reference',s.reference,
    'net',s.net,'status',s.status,'issued_at',s.issued_at) order by s.month desc,s.version desc)
   from crm_private.salary_slips s where s.employee_id=p_employee),'[]'),
  'history',coalesce((select jsonb_agg(jsonb_build_object('action',h.action,'month',h.month,'reason',h.reason,
    'reference',h.reference,'before',h.before,'after',h.after,'at',h.created_at,
    'by',(select x.name from public.profiles x where x.id=h.actor_id)) order by h.id desc)
   from (select * from crm_private.payroll_audit h where h.employee_id=p_employee order by h.id desc limit 100) h),'[]'),
  'closed_through',crm_private.payroll_closed_through());
end $$;

-- ------------------------------------------- administrators: salaries
create or replace function public.payroll_contract_save(p_actor uuid,p_employee uuid,p_input jsonb,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_from date;v_amount numeric;v_type text;v_inc boolean;v_rem text;v_id uuid;closed date;
begin
 perform crm_private.payroll_admin(p_actor);
 perform pg_advisory_xact_lock(873500);
 if not exists(select 1 from public.profiles where id=p_employee and role in ('admin','agent','staff') and deleted_at is null) then
  raise exception 'Employee not found.' using errcode='HA404';end if;
 begin
  v_from=(p_input->>'effective_from')::date;v_amount=(p_input->>'base_salary')::numeric;
 exception when others then raise exception 'Enter the salary and its effective date.' using errcode='HA400';end;
 v_type=coalesce(p_input->>'salary_type','monthly');v_inc=coalesce((p_input->>'payroll_included')::boolean,true);
 v_rem=nullif(btrim(coalesce(p_input->>'remarks','')),'');
 if v_from is null or v_amount is null or v_amount<0 or v_amount>10000000 or v_amount<>round(v_amount,2) then
  raise exception 'Enter a monthly salary from Rs 0 to Rs 10,000,000 (at most 2 decimals) and its effective date.' using errcode='HA400';end if;
 if v_type not in ('monthly','fixed','commission') then raise exception 'Choose the salary type.' using errcode='HA400';end if;
 closed=crm_private.payroll_closed_through();
 if closed is not null and v_from<=(closed+interval '1 month -1 day')::date then
  raise exception 'Payroll is finalized through %: a salary change must start after that (use an amendment for a closed month).',
   crm_private.payroll_month_name(closed) using errcode='HA409';end if;
 if exists(select 1 from crm_private.salary_contracts where employee_id=p_employee and effective_from=v_from and withdrawn_at is null) then
  raise exception 'A salary already starts on that date: withdraw it first or choose another date.' using errcode='HA409';end if;
 insert into crm_private.salary_contracts(employee_id,effective_from,base_salary,salary_type,payroll_included,remarks,created_by)
  values(p_employee,v_from,v_amount,v_type,v_inc,v_rem,p_actor) returning id into v_id;
 perform crm_private.payroll_log(p_actor,'payroll.salary_set',p_employee,date_trunc('month',v_from)::date,
  (select to_jsonb(k)-'employee_id' from crm_private.salary_contracts k where k.employee_id=p_employee and k.withdrawn_at is null
   and k.effective_from<v_from order by k.effective_from desc limit 1),
  jsonb_build_object('effective_from',v_from,'base_salary',v_amount,'salary_type',v_type,'payroll_included',v_inc,'remarks',v_rem),
  v_rem,null,p_request);
 return jsonb_build_object('id',v_id);
end $$;

create or replace function public.payroll_contract_withdraw(p_actor uuid,p_id uuid,p_reason text,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare k crm_private.salary_contracts;closed date;
begin
 perform crm_private.payroll_admin(p_actor);
 perform pg_advisory_xact_lock(873500);
 if length(btrim(coalesce(p_reason,''))) not between 3 and 300 then raise exception 'Give a reason (3 to 300 characters).' using errcode='HA400';end if;
 select * into k from crm_private.salary_contracts where id=p_id and withdrawn_at is null for update;
 if not found then raise exception 'Salary entry not found.' using errcode='HA404';end if;
 closed=crm_private.payroll_closed_through();
 if closed is not null and k.effective_from<=(closed+interval '1 month -1 day')::date then
  raise exception 'A finalized payroll used this salary: it cannot be withdrawn.' using errcode='HA409';end if;
 update crm_private.salary_contracts set withdrawn_at=now(),withdrawn_by=p_actor where id=p_id;
 perform crm_private.payroll_log(p_actor,'payroll.salary_withdrawn',k.employee_id,date_trunc('month',k.effective_from)::date,
  to_jsonb(k)-'employee_id',null,p_reason,null,p_request);
 return jsonb_build_object('withdrawn',true);
end $$;

create or replace function public.payroll_recurring_save(p_actor uuid,p_employee uuid,p_input jsonb,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_kind text=p_input->>'kind';v_label text=btrim(coalesce(p_input->>'label',''));v_amount numeric;v_start date;v_end date;v_id uuid;closed date;
begin
 perform crm_private.payroll_admin(p_actor);
 perform pg_advisory_xact_lock(873500);
 if not exists(select 1 from public.profiles where id=p_employee and role in ('admin','agent','staff') and deleted_at is null) then
  raise exception 'Employee not found.' using errcode='HA404';end if;
 begin
  v_amount=(p_input->>'amount')::numeric;v_start=crm_private.payroll_month((p_input->>'start_month')::date);
  v_end=case when nullif(p_input->>'end_month','') is null then null else crm_private.payroll_month((p_input->>'end_month')::date) end;
 exception when others then raise exception 'Enter the amount and the first month.' using errcode='HA400';end;
 if v_kind not in ('allowance','deduction') then raise exception 'Choose allowance or deduction.' using errcode='HA400';end if;
 if length(v_label) not between 2 and 60 then raise exception 'Name it in 2 to 60 characters.' using errcode='HA400';end if;
 if v_amount is null or v_amount<=0 or v_amount>10000000 or v_amount<>round(v_amount,2) then
  raise exception 'Enter an amount above Rs 0 (at most 2 decimals).' using errcode='HA400';end if;
 if v_end is not null and v_end<v_start then raise exception 'The last month must not be before the first.' using errcode='HA400';end if;
 closed=crm_private.payroll_closed_through();
 if closed is not null and v_start<=closed then
  raise exception 'Payroll is finalized through %: start after that.',crm_private.payroll_month_name(closed) using errcode='HA409';end if;
 insert into crm_private.payroll_recurring(employee_id,kind,label,amount,start_month,end_month,created_by)
  values(p_employee,v_kind,v_label,v_amount,v_start,v_end,p_actor) returning id into v_id;
 perform crm_private.payroll_log(p_actor,'payroll.recurring_added',p_employee,v_start,null,
  jsonb_build_object('kind',v_kind,'label',v_label,'amount',v_amount,'start_month',v_start,'end_month',v_end),null,null,p_request);
 return jsonb_build_object('id',v_id);
end $$;

create or replace function public.payroll_recurring_end(p_actor uuid,p_id uuid,p_end_month date,p_reason text,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare q crm_private.payroll_recurring;v_end date=crm_private.payroll_month(p_end_month);closed date;
begin
 perform crm_private.payroll_admin(p_actor);
 perform pg_advisory_xact_lock(873500);
 if length(btrim(coalesce(p_reason,''))) not between 3 and 300 then raise exception 'Give a reason (3 to 300 characters).' using errcode='HA400';end if;
 select * into q from crm_private.payroll_recurring where id=p_id for update;
 if not found then raise exception 'Item not found.' using errcode='HA404';end if;
 closed=crm_private.payroll_closed_through();
 if q.ended_at is not null and q.end_month is null then raise exception 'Item not found.' using errcode='HA404';end if;
 if v_end<(q.start_month-interval '1 month')::date or (closed is not null and v_end<closed) then
  raise exception 'Choose a last month that is not before the first month or a finalized month.' using errcode='HA409';end if;
 if v_end<q.start_month then
  -- Cancelled before its first month: it applies to no month.
  delete from crm_private.payroll_recurring where id=p_id;
 else
  update crm_private.payroll_recurring set end_month=v_end,ended_at=now(),ended_by=p_actor where id=p_id;
 end if;
 perform crm_private.payroll_log(p_actor,'payroll.recurring_ended',q.employee_id,v_end,to_jsonb(q)-'employee_id',
  jsonb_build_object('end_month',v_end),p_reason,null,p_request);
 return jsonb_build_object('ended',true);
end $$;

create or replace function public.payroll_adjustment_add(p_actor uuid,p_employee uuid,p_input jsonb,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_month date;v_kind text=p_input->>'kind';v_amount numeric;v_rule text;v_day date;v_reason text=btrim(coalesce(p_input->>'reason',''));
 v_ref text=nullif(btrim(coalesce(p_input->>'reference','')),'');v_id uuid;
begin
 perform crm_private.payroll_admin(p_actor);
 perform pg_advisory_xact_lock(873500);
 if not exists(select 1 from public.profiles where id=p_employee and role in ('admin','agent','staff') and deleted_at is null) then
  raise exception 'Employee not found.' using errcode='HA404';end if;
 begin
  v_month=crm_private.payroll_month((p_input->>'month')::date);
  v_amount=coalesce((p_input->>'amount')::numeric,0);v_rule=nullif(p_input->>'waiver_rule','');v_day=(nullif(p_input->>'waiver_day',''))::date;
 exception when others then raise exception 'Check the month, amount and day.' using errcode='HA400';end;
 if v_kind not in ('bonus','allowance','advance','deduction','recovery','waiver') then raise exception 'Choose the kind of item.' using errcode='HA400';end if;
 if length(v_reason) not between 3 and 300 then raise exception 'Give a reason (3 to 300 characters).' using errcode='HA400';end if;
 if v_ref is not null and length(v_ref)>80 then raise exception 'Keep the reference to 80 characters.' using errcode='HA400';end if;
 if v_kind='waiver' then
  if v_rule not in ('late','leave','absence','missed_checkout','early_departure') or v_day is null or date_trunc('month',v_day)::date<>v_month then
   raise exception 'Choose the rule and the day in that month to waive.' using errcode='HA400';end if;
  if exists(select 1 from crm_private.payroll_adjustments where employee_id=p_employee and kind='waiver' and waiver_rule=v_rule
    and waiver_day=v_day and voided_at is null) then raise exception 'That day is already waived.' using errcode='HA409';end if;
  v_amount=0;
 elsif v_amount<=0 or v_amount>10000000 or v_amount<>round(v_amount,2) then
  raise exception 'Enter an amount above Rs 0 (at most 2 decimals).' using errcode='HA400';
 else v_rule=null;v_day=null;
 end if;
 insert into crm_private.payroll_adjustments(employee_id,month,kind,amount,waiver_rule,waiver_day,reason,reference,created_by)
  values(p_employee,v_month,v_kind,v_amount,v_rule,v_day,v_reason,v_ref,p_actor) returning id into v_id;
 perform crm_private.payroll_log(p_actor,'payroll.adjustment_added',p_employee,v_month,null,
  jsonb_build_object('kind',v_kind,'amount',v_amount,'waiver_rule',v_rule,'waiver_day',v_day),v_reason,v_ref,p_request);
 return jsonb_build_object('id',v_id,'applies',case when exists(select 1 from crm_private.payroll_runs r where r.month=v_month
  and r.status in ('finalized','locked')) then 'amendment' else 'payroll' end);
end $$;

create or replace function public.payroll_adjustment_void(p_actor uuid,p_id uuid,p_reason text,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare a crm_private.payroll_adjustments;
begin
 perform crm_private.payroll_admin(p_actor);
 perform pg_advisory_xact_lock(873500);
 if length(btrim(coalesce(p_reason,''))) not between 3 and 300 then raise exception 'Give a reason (3 to 300 characters).' using errcode='HA400';end if;
 select * into a from crm_private.payroll_adjustments where id=p_id and voided_at is null for update;
 if not found then raise exception 'Item not found.' using errcode='HA404';end if;
 update crm_private.payroll_adjustments set voided_at=now(),voided_by=p_actor,void_reason=btrim(p_reason) where id=p_id;
 perform crm_private.payroll_log(p_actor,'payroll.adjustment_voided',a.employee_id,a.month,to_jsonb(a)-'employee_id',null,p_reason,null,p_request);
 return jsonb_build_object('voided',true);
end $$;

-- An absent day: unauthorized (the absence rule may then charge it) or
-- excused. The attendance record itself is never changed here.
create or replace function public.payroll_absence_review(p_actor uuid,p_employee uuid,p_day date,p_decision text,p_reason text,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare before jsonb;st text;
begin
 perform crm_private.payroll_admin(p_actor);
 perform pg_advisory_xact_lock(873500);
 if p_decision not in ('unauthorized','excused') then raise exception 'Choose unauthorized or excused.' using errcode='HA400';end if;
 if length(btrim(coalesce(p_reason,''))) not between 3 and 300 then raise exception 'Give a reason (3 to 300 characters).' using errcode='HA400';end if;
 select a.state into st from public.attendance_days(p_day,p_day,p_employee,now()) a;
 if st is distinct from 'absent' then raise exception 'That day is not an absence (check-in, leave, holiday or day off).' using errcode='HA409';end if;
 select to_jsonb(v)-'employee_id' into before from crm_private.payroll_absence_reviews v where v.employee_id=p_employee and v.day=p_day;
 insert into crm_private.payroll_absence_reviews(employee_id,day,decision,reason,decided_by)
  values(p_employee,p_day,p_decision,btrim(p_reason),p_actor)
  on conflict(employee_id,day) do update set decision=excluded.decision,reason=excluded.reason,decided_by=excluded.decided_by,decided_at=now();
 perform crm_private.payroll_log(p_actor,'payroll.absence_reviewed',p_employee,date_trunc('month',p_day)::date,before,
  jsonb_build_object('day',p_day,'decision',p_decision),p_reason,null,p_request);
 return jsonb_build_object('decision',p_decision);
end $$;

-- -------------------------------------------- administrators: the rules
create or replace function public.payroll_policies(p_actor uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
 perform crm_private.payroll_admin(p_actor);
 return jsonb_build_object(
  'defaults',crm_private.payroll_rules_check('{}'),
  'closed_through',crm_private.payroll_closed_through(),
  'versions',coalesce((select jsonb_agg(jsonb_build_object('id',p.id,'scope',p.scope,'role',p.role,'department_id',p.department_id,
    'department',public.department_name(p.department_id),'employee_id',p.employee_id,
    'employee',(select x.name from public.profiles x where x.id=p.employee_id),'effective_from',p.effective_from,'rules',p.rules,
    'note',p.note,'created_at',p.created_at,'created_by',(select x.name from public.profiles x where x.id=p.created_by),
    'withdrawn_at',p.withdrawn_at,
    'used',exists(select 1 from crm_private.payroll_runs r where r.status in ('finalized','locked') and r.month>=p.effective_from))
   order by p.withdrawn_at is not null,p.effective_from desc,p.created_at desc) from crm_private.payroll_policies p),'[]'));
end $$;

create or replace function public.payroll_policy_save(p_actor uuid,p_input jsonb,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_scope text=coalesce(p_input->>'scope','all');v_role text;v_dep uuid;v_emp uuid;v_from date;v_rules jsonb;v_note text;v_id uuid;closed date;
begin
 perform crm_private.payroll_admin(p_actor);
 perform pg_advisory_xact_lock(873500);
 begin
  v_from=(p_input->>'effective_from')::date;
  v_role=case when v_scope='role' then p_input->>'role' end;
  v_dep=case when v_scope='department' then (p_input->>'department_id')::uuid end;
  v_emp=case when v_scope='employee' then (p_input->>'employee_id')::uuid end;
 exception when others then raise exception 'Check who the rules apply to and from which month.' using errcode='HA400';end;
 if v_scope not in ('all','role','department','employee') then raise exception 'Choose who the rules apply to.' using errcode='HA400';end if;
 if v_from is null or extract(day from v_from)<>1 then
  raise exception 'Rules start on the first day of a payroll month.' using errcode='HA400';end if;
 if v_scope='role' and v_role not in ('admin','agent','staff') then raise exception 'Choose the role.' using errcode='HA400';end if;
 if v_scope='department' and not exists(select 1 from public.departments where id=v_dep) then raise exception 'Choose the department.' using errcode='HA400';end if;
 if v_scope='employee' and not exists(select 1 from public.profiles where id=v_emp and role in ('admin','agent','staff')) then
  raise exception 'Choose the employee.' using errcode='HA400';end if;
 v_rules=crm_private.payroll_rules_check(coalesce(p_input->'rules','{}'));
 v_note=nullif(btrim(coalesce(p_input->>'note','')),'');
 if length(v_note)>300 then raise exception 'Keep the note to 300 characters.' using errcode='HA400';end if;
 -- Never after the fact: a past month is refused, and a month already
 -- under way only with the administrator's explicit confirmation.
 if v_from<date_trunc('month',public.attendance_local_date(now()))::date then
  raise exception 'Rules start from this month or a later one: never for a past month (no deductions after the fact).' using errcode='HA400';end if;
 if v_from=date_trunc('month',public.attendance_local_date(now()))::date
  and coalesce(p_input->>'confirm_started_month','')<>'true' then
  raise exception '% has already started: confirm that attendance since the 1st counts under these rules, or start next month.',
   crm_private.payroll_month_name(v_from) using errcode='HA409';end if;
 closed=crm_private.payroll_closed_through();
 if closed is not null and v_from<=closed then
  raise exception 'Payroll is finalized through %: new rules start after that, never for a closed month.',
   crm_private.payroll_month_name(closed) using errcode='HA409';end if;
 if exists(select 1 from crm_private.payroll_policies p where p.withdrawn_at is null and p.scope=v_scope and p.effective_from=v_from
   and p.role is not distinct from v_role and p.department_id is not distinct from v_dep and p.employee_id is not distinct from v_emp) then
  raise exception 'A version for the same people already starts that month: withdraw it first.' using errcode='HA409';end if;
 insert into crm_private.payroll_policies(scope,role,department_id,employee_id,effective_from,rules,note,created_by)
  values(v_scope,v_role,v_dep,v_emp,v_from,v_rules,v_note,p_actor) returning id into v_id;
 perform crm_private.payroll_log(p_actor,'payroll.rules_added',v_emp,v_from,null,
  jsonb_build_object('scope',v_scope,'role',v_role,'department_id',v_dep,'rules',v_rules),v_note,null,p_request);
 return jsonb_build_object('id',v_id,'rules',v_rules);
end $$;

create or replace function public.payroll_policy_withdraw(p_actor uuid,p_id uuid,p_reason text,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare p crm_private.payroll_policies;closed date;
begin
 perform crm_private.payroll_admin(p_actor);
 perform pg_advisory_xact_lock(873500);
 if length(btrim(coalesce(p_reason,''))) not between 3 and 300 then raise exception 'Give a reason (3 to 300 characters).' using errcode='HA400';end if;
 select * into p from crm_private.payroll_policies where id=p_id and withdrawn_at is null for update;
 if not found then raise exception 'Rule version not found.' using errcode='HA404';end if;
 closed=crm_private.payroll_closed_through();
 if closed is not null and p.effective_from<=closed then
  raise exception 'A finalized payroll used this version: it cannot be withdrawn. Add a new version from a later month.' using errcode='HA409';end if;
 update crm_private.payroll_policies set withdrawn_at=now(),withdrawn_by=p_actor where id=p_id;
 perform crm_private.payroll_log(p_actor,'payroll.rules_withdrawn',p.employee_id,p.effective_from,
  jsonb_build_object('scope',p.scope,'rules',p.rules),null,p_reason,null,p_request);
 return jsonb_build_object('withdrawn',true);
end $$;

-- ----------------------------------------- administrators: payroll runs
create or replace function crm_private.payroll_fill(p_run uuid,p_month date) returns integer
language plpgsql security definer set search_path='' as $$
declare n integer;
begin
 delete from crm_private.payroll_lines where run_id=p_run;
 insert into crm_private.payroll_lines(run_id,employee_id,calc,gross,deductions,net,blocking)
  select p_run,x,c,(c->'totals'->>'gross')::numeric,(c->'totals'->>'deductions')::numeric,(c->'totals'->>'net')::numeric,(c->>'blocking')::integer
  from crm_private.payroll_people(p_month) x,lateral crm_private.payroll_calc(x,p_month) c;
 get diagnostics n=row_count;
 return n;
end $$;

create or replace function public.payroll_runs(p_actor uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
 perform crm_private.payroll_admin(p_actor);
 return coalesce((select jsonb_agg(jsonb_build_object('id',r.id,'month',r.month,'month_name',crm_private.payroll_month_name(r.month),
   'status',r.status,'version',r.version,'created_at',r.created_at,'finalized_at',r.finalized_at,'locked_at',r.locked_at,
   'finalized_by',(select x.name from public.profiles x where x.id=r.finalized_by),
   'employees',(select count(*) from crm_private.payroll_lines l where l.run_id=r.id),
   'net',(select sum(coalesce(s.net,l.net)) from crm_private.payroll_lines l left join crm_private.salary_slips s
     on s.run_id=r.id and s.employee_id=l.employee_id and s.status='issued' where l.run_id=r.id),
   'amendments',(select count(*) from crm_private.payroll_amendments a where a.run_id=r.id))
  order by r.month desc,r.created_at desc) from crm_private.payroll_runs r),'[]');
end $$;

create or replace function public.payroll_run_create(p_actor uuid,p_month date,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare m0 date=crm_private.payroll_month(p_month);v_id uuid;n integer;
begin
 perform crm_private.payroll_admin(p_actor);
 perform pg_advisory_xact_lock(873500);
 if m0>date_trunc('month',public.attendance_local_date(now()))::date then
  raise exception 'Payroll can start for the current or an earlier month only.' using errcode='HA400';end if;
 if exists(select 1 from crm_private.payroll_runs where month=m0 and status<>'cancelled') then
  raise exception 'A payroll for % already exists.',crm_private.payroll_month_name(m0) using errcode='HA409';end if;
 insert into crm_private.payroll_runs(month,created_by) values(m0,p_actor) returning id into v_id;
 n=crm_private.payroll_fill(v_id,m0);
 perform crm_private.payroll_log(p_actor,'payroll.run_created',null,m0,null,jsonb_build_object('employees',n),null,null,p_request);
 return jsonb_build_object('id',v_id,'employees',n,'status','draft','version',1);
end $$;

create or replace function public.payroll_run_recalc(p_actor uuid,p_run uuid,p_version integer,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r crm_private.payroll_runs;n integer;
begin
 perform crm_private.payroll_admin(p_actor);
 perform pg_advisory_xact_lock(873500);
 select * into r from crm_private.payroll_runs where id=p_run for update;
 if not found then raise exception 'Payroll not found.' using errcode='HA404';end if;
 if r.version<>p_version then raise exception 'This payroll changed since you opened it. Refresh and try again.' using errcode='HA409';end if;
 if r.status not in ('draft','review') then
  raise exception 'Recalculate in Draft or Attendance review only.' using errcode='HA409';end if;
 n=crm_private.payroll_fill(r.id,r.month);
 update crm_private.payroll_runs set version=version+1,updated_at=now() where id=r.id;
 perform crm_private.payroll_log(p_actor,'payroll.run_recalculated',null,r.month,null,jsonb_build_object('employees',n),null,null,p_request);
 return jsonb_build_object('employees',n,'version',r.version+1);
end $$;

-- Moves along the lifecycle. Ready needs no blocking issue; Finalized
-- needs the month over and exactly the figures that were made ready; it
-- issues the salary slips. Locked closes the month for good (amendments
-- then need an approval reference).
create or replace function public.payroll_run_move(p_actor uuid,p_run uuid,p_to text,p_version integer,p_reason text,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r crm_private.payroll_runs;n_block integer;n_diff integer;ln record;ref text;n integer=0;
begin
 perform crm_private.payroll_admin(p_actor);
 perform pg_advisory_xact_lock(873500);
 select * into r from crm_private.payroll_runs where id=p_run for update;
 if not found then raise exception 'Payroll not found.' using errcode='HA404';end if;
 if r.version<>p_version then raise exception 'This payroll changed since you opened it. Refresh and try again.' using errcode='HA409';end if;
 if not ((r.status,p_to) in (('draft','review'),('review','draft'),('review','ready'),('ready','review'),('ready','finalized'),
   ('finalized','locked'),('draft','cancelled'),('review','cancelled'))) then
  raise exception 'A payroll in % cannot move to %.',r.status,p_to using errcode='HA409';end if;
 if p_to in ('cancelled','locked') and length(btrim(coalesce(p_reason,''))) not between 3 and 300 then
  raise exception 'Give a reason (3 to 300 characters).' using errcode='HA400';end if;
 if p_to='ready' then
  perform crm_private.payroll_fill(r.id,r.month);
  select count(*) into n_block from crm_private.payroll_lines where run_id=r.id and blocking>0;
  if n_block>0 then
   raise exception '% employee(s) still have issues to resolve before approval (see each one''s issues).',n_block using errcode='HA409';end if;
 elsif p_to='finalized' then
  if (r.month+interval '1 month -1 day')::date>=public.attendance_local_date(now()) then
   raise exception 'Finalize after the month is over.' using errcode='HA409';end if;
  select count(*) into n_diff from crm_private.payroll_lines l
   where l.run_id=r.id and (crm_private.payroll_calc(l.employee_id,r.month)-'computed_at')<>(l.calc-'computed_at');
  if n_diff>0 or exists(select 1 from crm_private.payroll_people(r.month) x where not exists(
    select 1 from crm_private.payroll_lines l where l.run_id=r.id and l.employee_id=x)) then
   raise exception 'Attendance, salaries or rules changed since this payroll was made ready: move it back to review and recalculate.'
    using errcode='HA409';end if;
  for ln in select l.*,p.uid from crm_private.payroll_lines l join public.profiles p on p.id=l.employee_id where l.run_id=r.id loop
   ref='HDM-'||to_char(r.month,'YYYYMM')||'-'||coalesce(lpad(ln.uid::text,greatest(4,length(ln.uid::text)),'0'),left(ln.employee_id::text,8))||'-V1';
   insert into crm_private.salary_slips(run_id,employee_id,month,version,reference,calc,gross,deductions,net,issued_by)
    values(r.id,ln.employee_id,r.month,1,ref,ln.calc,ln.gross,ln.deductions,ln.net,p_actor);
   perform public.push_notification(ln.employee_id,'payroll_slip','payroll-slip-'||ref,
    format('Your salary slip for %s is ready',crm_private.payroll_month_name(r.month)),
    'Open My attendance to view or download it.','/attendance?section=salary',null);
   n=n+1;
  end loop;
  update crm_private.payroll_runs set finalized_at=now(),finalized_by=p_actor where id=r.id;
 elsif p_to='locked' then
  update crm_private.payroll_runs set locked_at=now(),locked_by=p_actor where id=r.id;
 end if;
 update crm_private.payroll_runs set status=p_to,version=version+1,updated_at=now() where id=r.id;
 perform crm_private.payroll_log(p_actor,'payroll.run_'||p_to,null,r.month,jsonb_build_object('status',r.status),
  jsonb_build_object('status',p_to,'slips',n),nullif(btrim(coalesce(p_reason,'')),''),null,p_request);
 return jsonb_build_object('status',p_to,'version',r.version+1,'slips',n);
end $$;

-- A controlled change to finalized pay: recalculates one employee from
-- today's data (late corrections, new items for that month), issues a new
-- slip version and keeps the earlier one, with the reason and who decided.
create or replace function public.payroll_amend(p_actor uuid,p_run uuid,p_employee uuid,p_reason text,p_reference text,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r crm_private.payroll_runs;s crm_private.salary_slips;c jsonb;v_id uuid;v_ref text;
begin
 perform crm_private.payroll_admin(p_actor);
 perform pg_advisory_xact_lock(873500);
 if length(btrim(coalesce(p_reason,''))) not between 3 and 300 then raise exception 'Give a reason (3 to 300 characters).' using errcode='HA400';end if;
 select * into r from crm_private.payroll_runs where id=p_run for update;
 if not found then raise exception 'Payroll not found.' using errcode='HA404';end if;
 if r.status not in ('finalized','locked') then raise exception 'Only a finalized payroll is amended; recalculate a draft instead.' using errcode='HA409';end if;
 if r.status='locked' and length(btrim(coalesce(p_reference,''))) not between 2 and 80 then
  raise exception 'A locked payroll is amended only with an approval reference.' using errcode='HA400';end if;
 select * into s from crm_private.salary_slips where run_id=r.id and employee_id=p_employee and status='issued' for update;
 if not found then raise exception 'This employee has no salary slip in this payroll.' using errcode='HA404';end if;
 c=crm_private.payroll_calc(p_employee,r.month);
 if (c->>'blocking')::integer>0 then raise exception 'Resolve this employee''s issues first.' using errcode='HA409';end if;
 if (c-'computed_at')=(s.calc-'computed_at') then raise exception 'Nothing changed for this employee: no amendment needed.' using errcode='HA409';end if;
 update crm_private.salary_slips set status='superseded',superseded_at=now() where id=s.id;
 v_ref=regexp_replace(s.reference,'-V[0-9]+$','')||'-V'||(s.version+1);
 insert into crm_private.salary_slips(run_id,employee_id,month,version,reference,calc,gross,deductions,net,issued_by)
  values(r.id,p_employee,r.month,s.version+1,v_ref,c,(c->'totals'->>'gross')::numeric,(c->'totals'->>'deductions')::numeric,
   (c->'totals'->>'net')::numeric,p_actor) returning id into v_id;
 insert into crm_private.payroll_amendments(run_id,employee_id,slip_before,slip_after,reason,reference,created_by)
  values(r.id,p_employee,s.id,v_id,btrim(p_reason),nullif(btrim(coalesce(p_reference,'')),''),p_actor);
 perform crm_private.payroll_log(p_actor,'payroll.amended',p_employee,r.month,
  jsonb_build_object('reference',s.reference,'gross',s.gross,'deductions',s.deductions,'net',s.net),
  jsonb_build_object('reference',v_ref,'gross',c->'totals'->'gross','deductions',c->'totals'->'deductions','net',c->'totals'->'net'),
  p_reason,p_reference,p_request);
 perform public.push_notification(p_employee,'payroll_slip','payroll-slip-'||v_ref,
  format('Your salary slip for %s was amended',crm_private.payroll_month_name(r.month)),
  'Open My attendance to view the amended slip.','/attendance?section=salary',null);
 return jsonb_build_object('id',v_id,'reference',v_ref,'version',s.version+1);
end $$;

-- -------------------------------------------------------- salary slips
create or replace function public.payroll_slips(p_actor uuid,p_month date) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
 perform crm_private.payroll_admin(p_actor);
 return coalesce((select jsonb_agg(jsonb_build_object('id',s.id,'month',s.month,'version',s.version,'reference',s.reference,
   'status',s.status,'net',s.net,'issued_at',s.issued_at,'employee',s.calc->'employee')
  order by lower(s.calc->'employee'->>'name'),s.version desc) from crm_private.salary_slips s
  where p_month is null or s.month=crm_private.payroll_month(p_month)),'[]');
end $$;

-- A slip for its employee or an administrator; anyone else is told it does
-- not exist (never whether it does).
create or replace function public.payroll_slip(p_actor uuid,p_slip uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare s crm_private.salary_slips;r crm_private.payroll_runs;
begin
 select * into s from crm_private.salary_slips where id=p_slip;
 if not found or not exists(select 1 from public.profiles p where p.id=p_actor and p.active and p.deleted_at is null
   and (p.id=s.employee_id or p.role='admin')) then
  raise exception 'Salary slip not found.' using errcode='HA404';end if;
 select * into r from crm_private.payroll_runs where id=s.run_id;
 return jsonb_build_object('id',s.id,'reference',s.reference,'version',s.version,'status',s.status,'month',s.month,
  'issued_at',s.issued_at,'calc',s.calc,'gross',s.gross,'deductions',s.deductions,'net',s.net,
  'payroll_status',r.status,'finalized_at',r.finalized_at,
  'amendment',(select jsonb_build_object('reason',a.reason,'reference',a.reference,'at',a.created_at)
   from crm_private.payroll_amendments a where a.slip_after=s.id));
end $$;

-- ------------------------------------------------- employees: their own
-- Attendance allowances and, when the rules allow it, an estimate. Amounts
-- based on the salary are left out unless estimates are shown.
create or replace function public.payroll_my(p_actor uuid,p_month date) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare m0 date=crm_private.payroll_month(p_month);c jsonb;show boolean;s crm_private.salary_slips;
begin
 if not exists(select 1 from public.profiles where id=p_actor and active and deleted_at is null and role in ('admin','agent','staff')) then
  raise exception 'Not available.' using errcode='HA403';end if;
 c=crm_private.payroll_calc(p_actor,m0);
 select * into s from crm_private.salary_slips where employee_id=p_actor and month=m0 and status='issued';
 show=coalesce((c->'policy'->'rules'->>'show_estimate_to_employee')::boolean,false);
 return jsonb_build_object('month',m0,'month_name',c->>'month_name','attendance',c->'attendance',
  'rules',case when jsonb_typeof(c->'policy')='object' then (c->'policy'->'rules')-'show_estimate_to_employee' end,
  'rules_from',c->'policy'->'effective_from',
  'late_fine_total',c->'deductions'->'late','missed_checkout_fine_total',c->'deductions'->'missed_checkout',
  'early_departure_fine_total',c->'deductions'->'early_departure',
  'items',coalesce((select jsonb_agg(case when show or not coalesce((i->>'rate_based')::boolean,false) then i
     else i-'amount'||jsonb_build_object('amount',null) end)
    from jsonb_array_elements(c->'items') i where i->>'rule' in ('late','leave','absence','missed_checkout','early_departure')),'[]'),
  'estimate',case when show then jsonb_build_object('totals',c->'totals','items',c->'items','issues',c->'issues') end,
  'estimate_shown',show,
  'provisional',exists(select 1 from jsonb_array_elements(c->'issues') i where i->>'code'='provisional'),
  'slip',case when s.id is null then null else jsonb_build_object('id',s.id,'reference',s.reference,'version',s.version) end);
end $$;

create or replace function public.payroll_my_slips(p_actor uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
 if not exists(select 1 from public.profiles where id=p_actor and active and deleted_at is null) then
  raise exception 'Not available.' using errcode='HA403';end if;
 return coalesce((select jsonb_agg(jsonb_build_object('id',s.id,'month',s.month,'month_name',crm_private.payroll_month_name(s.month),
   'version',s.version,'reference',s.reference,'status',s.status,'net',s.net,'issued_at',s.issued_at)
  order by s.month desc,s.version desc) from crm_private.salary_slips s where s.employee_id=p_actor),'[]');
end $$;

-- ------------------------------------------- attendance warnings (notify)
-- Late arrivals against the monthly allowance, from the attendance record
-- itself, for the current month only (an administrator entering an earlier
-- month's attendance sends nothing). A warning never blocks a check-in;
-- each one is sent once.
create or replace function crm_private.payroll_late_notice() returns trigger
language plpgsql security definer set search_path='' as $$
declare m0 date;pol crm_private.payroll_policies;n integer;free integer;fine numeric;
begin
 begin
  if new.punctuality is distinct from 'late' then return null;end if;
  m0=date_trunc('month',new.attendance_date)::date;
  if m0<>date_trunc('month',public.attendance_local_date(now()))::date then return null;end if;
  pol=crm_private.payroll_policy_for(new.user_id,m0);
  if pol.id is null or not (pol.rules->'late'->>'enabled')::boolean then return null;end if;
  select count(*) into n from public.attendance_days(m0,new.attendance_date,new.user_id,now()) a
   where crm_private.payroll_is_late(a.state,a.punctuality,a.scheduled,a.holiday,a.leave_type,a.beyond_grace_minutes,a.corrected,pol.rules);
  free=(pol.rules->'late'->>'free_per_month')::integer;fine=(pol.rules->'late'->>'fine')::numeric;
  if n=0 then return null;end if;
  perform public.push_notification(new.user_id,'payroll_attendance','payroll-late-'||to_char(m0,'YYYY-MM')||'-'||n,
   case when n<free then format('Late arrivals this month: %s of %s free used',n,free)
    when n=free then format('All %s free late arrivals used this month',free)
    else format('Late arrival %s this month',n) end,
   case when n<free then format('%s free late arrival(s) left in %s.',free-n,crm_private.payroll_month_name(m0))
    when n=free then format('From the next late arrival, Rs %s is deducted for each (provisional until payroll is finalized).',to_char(fine,'FM999,999,990'))
    else format('A late deduction of Rs %s applies (provisional until payroll is finalized).',to_char(fine,'FM999,999,990')) end,
   '/attendance?section=salary',null);
 exception when others then
  -- Never let a warning stop attendance.
  return null;
 end;
 return null;
end $$;
do $$ begin
 if not exists(select 1 from pg_trigger where tgname='payroll_late_notice') then
  create trigger payroll_late_notice after insert or update of punctuality,check_in_at on public.attendance_records
   for each row execute function crm_private.payroll_late_notice();end if;
end $$;

-- Approved leave against the monthly allowance, for this month or later.
create or replace function crm_private.payroll_leave_notice() returns trigger
language plpgsql security definer set search_path='' as $$
declare m0 date;pol crm_private.payroll_policies;n integer;free integer;
begin
 begin
  if new.status<>'approved' or (tg_op='UPDATE' and old.status='approved') or new.leave_type='unpaid' then return null;end if;
  m0=date_trunc('month',new.start_date)::date;
  if m0<date_trunc('month',public.attendance_local_date(now()))::date then return null;end if;
  pol=crm_private.payroll_policy_for(new.user_id,m0);
  if pol.id is null or not (pol.rules->'leave'->>'enabled')::boolean or not (pol.rules->'leave'->'types') ? new.leave_type then return null;end if;
  select count(*) into n from public.attendance_days(m0,(m0+interval '1 month -1 day')::date,new.user_id,now()) a
   where a.state='leave' and (pol.rules->'leave'->'types') ? a.leave_type;
  free=(pol.rules->'leave'->>'free_per_month')::integer;
  if n<free then return null;end if;
  perform public.push_notification(new.user_id,'payroll_attendance','payroll-leave-'||to_char(m0,'YYYY-MM')||'-'||n,
   case when n=free then format('Approved off: %s of %s used in %s',n,free,crm_private.payroll_month_name(m0))
    else format('Leave beyond the allowance in %s: %s day(s)',crm_private.payroll_month_name(m0),n-free) end,
   case when n=free then format('No approved off left in %s.',crm_private.payroll_month_name(m0))
    else 'Each extra day may be deducted from salary under the attendance rules (provisional until payroll is finalized).' end,
   '/attendance?section=salary',null);
 exception when others then return null;
 end;
 return null;
end $$;
do $$ begin
 if not exists(select 1 from pg_trigger where tgname='payroll_leave_notice') then
  create trigger payroll_leave_notice after insert or update of status on public.attendance_leave_requests
   for each row execute function crm_private.payroll_leave_notice();end if;
end $$;

-- ------------------------------------------------------------------ access
-- Browsers reach none of this directly. The server's service role calls the
-- public functions for the signed-in person; each checks who that is.
do $$
declare f regprocedure;
begin
 for f in select p.oid::regprocedure from pg_proc p where p.pronamespace='crm_private'::regnamespace and p.proname like 'payroll%' loop
  execute format('revoke all on function %s from public,anon,authenticated,service_role',f);
 end loop;
 for f in select p.oid::regprocedure from pg_proc p where p.pronamespace='public'::regnamespace and p.proname like 'payroll%' loop
  execute format('revoke all on function %s from public,anon,authenticated',f);
  execute format('grant execute on function %s to service_role',f);
 end loop;
end $$;

notify pgrst,'reload schema';
commit;
