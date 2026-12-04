-- Update 094: an agent's Assigned leads (All my leads) filters by temperature.
-- Apply after 093. Safe to rerun. No table, row or permission changes: one
-- function is edited.
--
-- * agent_lead_list, Assigned view: the Hot, Warm or Cold filter (and "no
--   temperature") the Lead pipeline already has. The temperature is the one
--   the list already works out for every lead: the latest Hot/Warm/Cold tag
--   saved with a call in the lead's current assignment (updates 050 and
--   061). Nothing stored changes. Every other filter, sort and view is as
--   before.
begin;
set local lock_timeout='5s';
do $$ begin
 if to_regprocedure('public.agent_lead_list(uuid,jsonb)') is null
  or to_regprocedure('public.agent_moved_leads(uuid,jsonb)') is null then
  raise exception 'Apply CRM updates up to 093 before update 094.';
 end if;
end $$;

-- Checked edit, as in updates 061 to 093: the text must appear exactly once,
-- or the update stops and changes nothing. On a rerun the edited text is
-- found and left alone.
do $patch$
declare item record;body text;n integer;
begin
 for item in select * from (values
  ('public.agent_lead_list(uuid,jsonb)',
   $t$  or (v_view='assigned' and (v_status is not null or v_temperature is not null
   or v_sort not in ('file','activity','added','call_due'))) then$t$,
   $t$  -- Update 094: Assigned leads filters by temperature too.
  or (v_view='assigned' and (v_status is not null
   or v_sort not in ('file','activity','added','call_due'))) then$t$)
 ) v(fn,old_text,new_text) loop
  body=pg_get_functiondef(item.fn::regprocedure);
  if position(item.new_text in body)>0 then continue;end if;
  n=(length(body)-length(replace(body,item.old_text,'')))/length(item.old_text);
  if n<>1 then
   raise exception 'Update 094 found an unexpected version of %: apply CRM updates up to 093 exactly.',item.fn;
  end if;
  execute replace(body,item.old_text,item.new_text);
 end loop;
end $patch$;

notify pgrst,'reload schema';
commit;
