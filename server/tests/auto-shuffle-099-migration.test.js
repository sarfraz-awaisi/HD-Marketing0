import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import { resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 099 on a database at 098, as production is before the release: only
// the Auto Shuffle settings row (percentages dropped, with an audit entry) and
// two functions change; no lead, assignment, protection or team row changes;
// a second run changes nothing; it refuses to run before 098; the 097 call
// shape keeps working (the previous app during a blue/green switch).
const admin = "99100000-0000-4000-8000-000000000001",
  ali = "99100000-0000-4000-8000-000000000002",
  sara = "99100000-0000-4000-8000-000000000003";
const dir = new URL("../../supabase/migrations/", import.meta.url);
const sql = () => readFile(new URL("099_auto_shuffle_workload.sql", dir), "utf8");
let t;
const snapshot = async () => ({
  rows: (
    await t.one(
      "select jsonb_object_agg(t,n||':'||h) s from (select format('%I.%I',schemaname,tablename) t,(xpath('/row/n/text()',query_to_xml(format('select count(*) n from %I.%I',schemaname,tablename),false,true,'')))[1]::text n,(xpath('/row/h/text()',query_to_xml(format('select md5(coalesce(string_agg(x::text,''|'' order by x::text),'''')) h from %I.%I x',schemaname,tablename),false,true,'')))[1]::text h from pg_tables where schemaname in ('public','auth','crm_private') and tablename not in ('shuffle_settings','audit_log')) s",
    )
  ).s,
  functions: (
    await t.one(
      "select jsonb_object_agg(p.oid::regprocedure::text,md5(pg_get_functiondef(p.oid))) s from pg_proc p where p.pronamespace='public'::regnamespace and p.prokind='f'",
    )
  ).s,
});

describe("update 099 on a database at 098", () => {
  beforeAll(async () => {
    t = await startCrmDatabase({ before: "099" });
    await resetPeople(t.pg, [admin, ali, sara]);
    await t.pg.query("select create_lead(jsonb_build_object('name','Existing customer'),'+923060000001',$1,'fixture')", [admin]);
    await t.pg.exec(
      `update crm_private.shuffle_settings set mode='shadow',total_daily_shuffle_cap=500,receivers='[{"agent_id":"${ali}","percent":70},{"agent_id":"${sara}","percent":30}]' where id`,
    );
  }, 240000);
  afterAll(async () => {
    await t?.pg.close();
  });

  it("drops the percentages, keeps every other setting and row, and reruns safely", async () => {
    const before = await snapshot();
    await t.pg.exec(await sql());
    const after = await snapshot();
    expect(after.rows).toEqual(before.rows);
    const changed = Object.keys({ ...before.functions, ...after.functions })
      .filter((f) => before.functions[f] !== after.functions[f])
      .sort();
    expect(changed).toEqual([
      "shuffle_preview(uuid,integer,integer,integer,integer)",
      "shuffle_preview(uuid,integer,integer,integer,integer,integer)",
      "shuffle_settings_save(uuid,jsonb,text)",
    ]);
    const s = await t.one("select * from crm_private.shuffle_settings");
    expect(s).toMatchObject({ mode: "shadow", total_daily_shuffle_cap: 500, protected_inactive_days: 15 });
    expect(s.receivers).toEqual([{ agent_id: ali }, { agent_id: sara }]);
    const audit = await t.all("select actor_id,metadata from audit_log where action='auto_shuffle.settings_saved'");
    expect(audit).toHaveLength(1);
    expect(audit[0].actor_id).toBeNull();
    expect(audit[0].metadata.before.receivers[0].percent).toBe(70);
    expect(audit[0].metadata.after.receivers).toEqual([{ agent_id: ali }, { agent_id: sara }]);
    // Second run: nothing changes, no second audit entry.
    await t.pg.exec(await sql());
    expect(await snapshot()).toEqual(after);
    expect((await t.one("select count(*)::int n from audit_log where action='auto_shuffle.settings_saved'")).n).toBe(1);
  }, 60000);

  it("still answers the 097 call shape and the API", async () => {
    const p = (
      await t.one(
        "select shuffle_preview(p_actor=>$1,p_move_page=>1,p_excluded_page=>1,p_page_size=>50,p_review_page=>1) p",
        [admin],
      )
    ).p;
    expect(p).toMatchObject({ changes_made: false, protected: { after_days: 15 } });
    const res = await request(createApp(trustedMfaFixture(t.db)))
      .get("/api/auto-shuffle/preview?page_size=10")
      .set({ Authorization: "Bearer " + admin })
      .expect(200);
    expect(res.body.protected_page).toBe(1);
  }, 60000);
});

describe("update 099 before 098", () => {
  it("refuses to run", async () => {
    const old = await startCrmDatabase({ before: "098" });
    try {
      await expect(old.pg.exec(await sql())).rejects.toThrow(/Apply CRM updates up to 098 before update 099/);
    } finally {
      await old.pg.close();
    }
  }, 240000);
});
