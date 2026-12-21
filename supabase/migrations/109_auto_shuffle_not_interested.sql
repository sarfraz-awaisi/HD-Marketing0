-- Update 109: Auto Shuffle gives "Not interested" leads to other agents,
-- until 3 different agents have heard it. Apply after 108. Safe to rerun.
-- Changes two functions; no row changes and applying it moves no lead.
--
-- Owner's decision, 2026-12-19:
-- * A lead whose latest result with its agent is Not interested is planned
--   like any other lead, for an agent who has not heard Not interested from
--   this customer yet. Until now it only went to administrators' review.
-- * Once 3 different agents have heard Not interested from the customer it is
--   never moved again: it stays on the review list. Counted over the lead's
--   whole history, answered calls only, credited to whoever recorded them.
-- * It waits the same working days as Busy / Number off / No answer, and is
--   planned after every other lead, so it never takes their place in the
--   daily limits. No new setting.
-- Still only for review: Not interested leads that are protected, have an
-- open deal, or have a visit or a follow-up the customer agreed to. Wrong
-- number and Closed lost are unchanged.
-- The notification to the earlier agent no longer says there was no customer
-- contact: with these leads there was.
begin;
set local lock_timeout='5s';
do $$ begin
 if to_regprocedure('public.notify_lead_owner()') is null
  or coalesce(position('Update 108' in pg_get_functiondef(to_regprocedure('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)'))),0)=0 then
  raise exception 'Apply CRM updates up to 108 before update 109.';
 end if;
end $$;

-- As in updates 061 to 108: each text must appear exactly once, or the
-- update stops and changes nothing. On a rerun the edited text is found and
-- left alone.
do $patch$
declare item record;body text;n integer;
begin
 for item in select * from (values
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$b_worked boolean;b_prev boolean;$t$,
   $t$b_worked boolean;b_heard boolean;b_prev boolean;$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$     group by c.lead_id,c.who having count(*)>=3) x group by x.lead_id),
$t$,
   $t$     group by c.lead_id,c.who having count(*)>=3) x group by x.lead_id),
  -- Update 109: the agents who heard Not interested from the customer.
  nh as (
   select c.lead_id,count(distinct c.who) n,array_agg(distinct c.who) heard
   from cc c join public.profiles p on p.id=c.who and p.role='agent'
   where c.status='completed' and c.outcome='Not interested' group by c.lead_id),
$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$   select f.*,kd.kind,kd.review_key,kd.detail,
$t$,
   $t$   select f.*,nh.heard,kd.kind,kd.review_key,kd.detail,
$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$     when 'low_priority' then coalesce(greatest(f.last_contact,f.last_outcome_at),f.since)
$t$,
   $t$     when 'low_priority' then coalesce(greatest(f.last_contact,f.last_outcome_at),f.since)
     when 'not_interested' then coalesce(greatest(f.last_contact,f.last_outcome_at),f.since)
$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$   from facts f cross join lateral (select case
$t$,
   $t$   from facts f left join nh on nh.lead_id=f.id cross join lateral (select case
     -- Update 109: to another agent, until 3 have heard it.
     when f.standing='Not interested' and coalesce(nh.n,0)<3 and not f.protected and not f.commitment
      and not f.open_deal and not f.visit_past then 'not_interested'
$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$t.days,t.prev,wk.worked,t.callers,
$t$,
   $t$t.days,t.prev,wk.worked,t.heard,t.callers,
$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$   case when t.kind in ('missed_followup','interested','never_worked','low_priority')
$t$,
   $t$   case when t.kind in ('missed_followup','interested','never_worked','low_priority','not_interested')
$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$ left join wk on wk.lead_id=t.id order by t.since,t.lead_no$t$,
   $t$ left join wk on wk.lead_id=t.id
  -- Update 109: Not interested leads after every other lead.
  order by t.kind is not distinct from 'not_interested',t.since,t.lead_no$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$flags=null;b_worked=false;b_prev=false;$t$,
   $t$flags=null;b_worked=false;b_heard=false;b_prev=false;$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$    if r_ids[ix]=any(l.worked) then b_worked=true;continue;end if;
$t$,
   $t$    if r_ids[ix]=any(l.worked) then b_worked=true;continue;end if;
    -- Update 109: a Not interested lead only to an agent who has not heard it.
    if l.kind='not_interested' and r_ids[ix]=any(l.heard) then b_heard=true;continue;end if;
$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$case when b_worked then 'worked_3_times' end,$t$,
   $t$case when b_worked then 'worked_3_times' end,case when b_heard then 'heard_not_interested' end,$t$),
  ('public.notify_lead_owner()',
   $t$'Auto Shuffle moved '||new.name||' to another agent (no customer contact within the shuffle rules).'$t$,
   $t$'Auto Shuffle moved '||new.name||' to another agent by the shuffle rules.'$t$),
  ('public.notify_lead_owner()',
   $t$'Auto Shuffle moved them out of your list (no customer contact within the shuffle rules).'$t$,
   $t$'Auto Shuffle moved them out of your list by the shuffle rules.'$t$)
 ) v(fn,old_text,new_text) loop
  body=pg_get_functiondef(item.fn::regprocedure);
  if position(item.new_text in body)>0 then continue;end if;
  n=(length(body)-length(replace(body,item.old_text,'')))/length(item.old_text);
  if n<>1 then
   raise exception 'Update 109 found an unexpected version of %: apply CRM updates up to 108 exactly. (%)',item.fn,left(item.old_text,60);
  end if;
  execute replace(body,item.old_text,item.new_text);
 end loop;
end $patch$;

notify pgrst,'reload schema';
commit;
