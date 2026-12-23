import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 112: Delete instantly erases large selections again. Erasing a lead
// removes its "number shown" records and then checks nothing still points at
// it; without an index on lead_id each erased lead read the whole table
// twice, so a part of 250 leads passed the API's 8 s limit in production.
const admin = "11200000-0000-4000-8000-000000000001",
  ali = "11200000-0000-4000-8000-000000000002",
  sara = "11200000-0000-4000-8000-000000000003";
let pg, one, all;
beforeAll(async () => {
  ({ pg, one, all } = await startCrmDatabase());
}, 60000);
afterAll(async () => {
  await pg?.close();
});
beforeEach(async () => {
  await resetPeople(pg, [admin, ali, sara]);
});

describe("erasing leads quickly (update 112)", () => {
  it("has an index on every column that points at a lead", async () => {
    const missing = await all(`
      select c.conrelid::regclass::text||'.'||a.attname as fk
      from pg_constraint c
      join pg_attribute a on a.attrelid=c.conrelid and a.attnum=c.conkey[1]
      where c.contype='f' and c.confrelid='public.leads'::regclass
        and not exists(select 1 from pg_index i where i.indrelid=c.conrelid and i.indkey[0]=c.conkey[1])
      order by 1`);
    expect(missing).toEqual([]);
    // Finding a lead's "number shown" records uses the new index.
    await pg.exec("set enable_seqscan=off");
    try {
      const plan = await all(
        "explain select 1 from crm_private.phone_reveals where lead_id=gen_random_uuid()",
      );
      expect(JSON.stringify(plan)).toContain("phone_reveals_lead");
      // The "more than 50 erased today" alert reads only erasure entries.
      const alert = await all(
        "explain select coalesce(sum((metadata->>'erased')::int),0) from public.audit_log where action in ('lead.erased','lead.file_erased') and created_at>=now()-interval '1 day'",
      );
      expect(JSON.stringify(alert)).toContain("audit_log_erasures");
    } finally {
      await pg.exec("reset enable_seqscan");
    }
  });

  it("can be applied again without changes", async () => {
    await pg.exec(
      readFileSync(
        new URL(
          "../../supabase/migrations/112_erase_leads_faster.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const indexes = await all(
      "select indexname from pg_indexes where indexname in ('phone_reveals_lead','notifications_lead','lead_protection_events_lead','audit_log_erasures') order by 1",
    );
    expect(indexes.map((i) => i.indexname)).toEqual([
      "audit_log_erasures",
      "lead_protection_events_lead",
      "notifications_lead",
      "phone_reveals_lead",
    ]);
  });

  it("erases 250 deleted leads with their number-shown records in one part", async () => {
    await pg.query(
      `with made as (
         insert into public.leads(name,masked_phone,deleted_at,deleted_by,delete_reason,deleted_batch)
         select 'Old lead '||n,'+92******'||lpad(n::text,3,'0'),now(),$1,'Cleaning up',gen_random_uuid()
         from generate_series(1,250) n returning id)
       insert into crm_private.phone_reveals(user_id,lead_id)
       select $2,made.id from made,generate_series(1,10)`,
      [admin, ali],
    );
    const ids = (
      await all("select id from public.leads where deleted_at is not null")
    ).map((r) => r.id);
    expect(ids).toHaveLength(250);
    const result = await one(
      "select public.erase_deleted_leads($1::uuid[],$2,'test') r",
      [ids, admin],
    );
    expect(result.r).toMatchObject({ erased: 250, failed: 0 });
    expect(
      await one(
        "select (select count(*)::int from public.leads) leads,(select count(*)::int from crm_private.phone_reveals) reveals",
      ),
    ).toEqual({ leads: 0, reveals: 0 });
  });
});
