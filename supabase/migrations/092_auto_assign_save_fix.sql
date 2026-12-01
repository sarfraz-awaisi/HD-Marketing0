-- Update 092: saving Auto Assign Settings works. Supabase runs every API
-- call with pg-safeupdate, which refuses an UPDATE or DELETE with no WHERE
-- clause, even inside a function; update 091's auto_assign_save cleared the
-- agents' percentages that way, so every save failed ("The request could not
-- be completed"). Apply after 091. Safe to rerun. One function is edited;
-- no table, row or permission changes, and automatic assignment stays as it
-- is (Off).
begin;
set local lock_timeout='5s';
do $$ begin
 if to_regprocedure('public.auto_assign_save(uuid,integer,text,integer,text,jsonb,text)') is null then
  raise exception 'Apply CRM updates up to 091 before update 092.';
 end if;
end $$;
-- A checked edit, as in updates 061 to 091: the text must appear exactly
-- once, or the update stops and changes nothing. On a rerun the edited text
-- is found and left alone.
do $patch$
declare body text;n integer;
 old_text constant text=$t$ delete from crm_private.auto_assign_rules;$t$;
 new_text constant text=$t$ -- Update 092: with a WHERE clause, as pg-safeupdate requires.
 delete from crm_private.auto_assign_rules where agent_id is not null;$t$;
begin
 body=pg_get_functiondef('public.auto_assign_save(uuid,integer,text,integer,text,jsonb,text)'::regprocedure);
 if position(new_text in body)>0 then return;end if;
 n=(length(body)-length(replace(body,old_text,'')))/length(old_text);
 if n<>1 then
  raise exception 'Update 092 found an unexpected version of auto_assign_save: apply CRM updates up to 091 exactly.';
 end if;
 execute replace(body,old_text,new_text);
end $patch$;
notify pgrst,'reload schema';
commit;
