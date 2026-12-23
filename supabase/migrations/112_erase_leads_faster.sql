-- Update 112: Delete instantly works again for large selections. Apply after
-- 111. Safe to rerun. Adds four indexes; changes no row and no function.
--
-- Found 2026-12-23: Deleted leads → Select all → Delete instantly failed with
-- "The lead operation could not be completed." Erasing a lead removes its
-- "number shown" records (crm_private.phone_reveals, 266,023 rows / 59 MB in
-- production) and then checks nothing still points at the lead. That table
-- had no index on lead_id, so each erased lead read the whole table twice
-- (about 70 ms); a part of 250 leads took about 18 s and the API stops every
-- database call after 8 s. Parts of 20 still worked, which is why it failed
-- only for big selections, and more each day as the table grows.
--
-- Every table pointing at a lead now has an index on that column; a test
-- keeps it so.
--
-- Erasing 180 of the 998 leads directly showed a second slow step: after
-- each part, the "more than 50 erased today" alert sums today's erasures
-- from Audit history (330,000 rows / 113 MB, no index for it). It usually
-- took about a second and once over 30 s. A small index holds only the
-- erasure entries.
--
-- On the live database the same indexes are built one by one with
-- CREATE INDEX CONCURRENTLY (outside a transaction), so saving records never
-- waits for them; this file then changes nothing.
begin;
set local lock_timeout='5s';
create index if not exists phone_reveals_lead on crm_private.phone_reveals(lead_id);
create index if not exists notifications_lead on public.notifications(lead_id);
create index if not exists lead_protection_events_lead on crm_private.lead_protection_events(lead_id);
create index if not exists audit_log_erasures on public.audit_log(created_at)
 where action in ('lead.erased','lead.file_erased');
commit;
