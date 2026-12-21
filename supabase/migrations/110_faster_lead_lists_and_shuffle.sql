-- Update 110: the agents' lead lists and Auto Shuffle's plan, faster. Apply
-- after 109. Safe to rerun. Changes three functions; no row, rule, setting or
-- result changes.
--
-- * agent_lead_list worked out each lead's assignment history (lead_workspace)
--   once for every use of it, eight times per lead: PostgreSQL merges a
--   plain "lateral (select f(x) v)" into the query and repeats the function
--   wherever v is used. "offset 0" keeps it to one time per lead. The same in
--   lead_workspace itself.
-- * shuffle_preview read every call of every lead for each pending follow-up
--   and visit. It now looks up that lead's calls by their index, once.
-- * Its receiver counts looked at every lead; now at the receivers' leads only.
begin;
set local lock_timeout='5s';
do $$ begin
 if to_regprocedure('public.agent_lead_list(uuid,jsonb)') is null or to_regprocedure('public.lead_workspace(uuid)') is null
  or coalesce(position('Update 109' in pg_get_functiondef(to_regprocedure('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)'))),0)=0 then
  raise exception 'Apply CRM updates up to 109 before update 110.';
 end if;
end $$;

-- As in updates 061 to 109: each text must appear exactly once, or the
-- update stops and changes nothing. On a rerun the edited text is found and
-- left alone.
do $patch$
declare item record;body text;n integer;
begin
 for item in select * from (values
  ('public.lead_workspace(uuid)',
   $t$(select public.workspace_since(l.id) since) w$t$,
   $t$(select public.workspace_since(l.id) since offset 0) w$t$),
  ('public.agent_lead_list(uuid,jsonb)',
   $t$  cross join lateral (select public.lead_workspace(l.id) ws) w
$t$,
   $t$  -- Update 110: offset 0 works it out once per lead, not once per use.
  cross join lateral (select public.lead_workspace(l.id) ws offset 0) w
$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$   from public.leads le where le.assigned_agent is not null and le.deleted_at is null and le.status not in ('won','lost')
    and not public.lead_contact_blocked(le.id) group by 1) o on o.a=p.id$t$,
   $t$   from public.leads le where le.assigned_agent is not null and le.deleted_at is null and le.status not in ('won','lost')
    -- Update 110: only the receivers' leads.
    and (jsonb_array_length(s.receivers)=0 or exists(select 1 from jsonb_array_elements(s.receivers) e where e->>'agent_id'=le.assigned_agent::text))
    and not public.lead_contact_blocked(le.id) group by 1) o on o.a=p.id$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$and not exists(select 1 from cc c where c.lead_id=v.lead_id
     and c.status='completed'$t$,
   $t$and not exists(select 1 from public.calls c where c.lead_id=v.lead_id
     and c.status='completed'$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$   select f.id,f.lead_id,f.due_at,f.created_at
   from public.followups f join base b$t$,
   $t$   select f.id,f.lead_id,f.due_at,f.created_at,b.since
   from public.followups f join base b$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$  eff as (
   select fu.lead_id,$t$,
   $t$  -- Update 110: by the calls' index, once per follow-up.
  eff as materialized (
   select fu.lead_id,$t$),
  ('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)',
   $t$exists(select 1 from cc c join base b on b.id=c.lead_id
     where c.lead_id=fu.lead_id and c.status='completed' and c.created_at>=b.since
$t$,
   $t$exists(select 1 from public.calls c
     where c.lead_id=fu.lead_id and c.status='completed' and c.created_at>=fu.since
$t$)
 ) v(fn,old_text,new_text) loop
  body=pg_get_functiondef(item.fn::regprocedure);
  if position(item.new_text in body)>0 then continue;end if;
  n=(length(body)-length(replace(body,item.old_text,'')))/length(item.old_text);
  if n<>1 then
   raise exception 'Update 110 found an unexpected version of %: apply CRM updates up to 109 exactly. (%)',item.fn,left(item.old_text,60);
  end if;
  execute replace(body,item.old_text,item.new_text);
 end loop;
end $patch$;

notify pgrst,'reload schema';
commit;
