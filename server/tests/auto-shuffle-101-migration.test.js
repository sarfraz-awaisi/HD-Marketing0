import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import { resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 101 on a database at 100, as production is before the release: no
// lead, assignment, protection or setting row changes (the mode stays as
// saved; one new setting, the run time); three functions are edited and
// eight added (two internal); a second run changes nothing; it refuses to run before 100;
// the previous app keeps working (blue/green switch).
const admin = "10110000-0000-4000-8000-000000000001",
  ali = "10110000-0000-4000-8000-000000000002",
  sara = "10110000-0000-4000-8000-000000000003";
const dir = new URL("../../supabase/migrations/", import.meta.url);
const sql = () => readFile(new URL("101_auto_shuffle_live.sql", dir), "utf8");
let t;
const snapshot = async () => ({
  rows: (
    await t.one(
      "select jsonb_object_agg(t,n||':'||h) s from (select format('%I.%I',schemaname,tablename) t,(xpath('/row/n/text()',query_to_xml(format('select count(*) n from %I.%I',schemaname,tablename),false,true,'')))[1]::text n,(xpath('/row/h/text()',query_to_xml(format('select md5(coalesce(string_agg(x::text,''|'' order by x::text),'''')) h from %I.%I x',schemaname,tablename),false,true,'')))[1]::text h from pg_tables where schemaname in ('public','auth','crm_private') and tablename not in ('shuffle_settings','shuffle_runs','shuffle_moves','shuffle_keeps')) s",
    )
  ).s,
  functions: (
    await t.one(
      "select jsonb_object_agg(p.oid::regprocedure::text,md5(pg_get_functiondef(p.oid))) s from pg_proc p where p.pronamespace='public'::regnamespace and p.prokind='f'",
    )
  ).s,
  settings: await t.one(
    "select to_jsonb(s)-'run_at' s from crm_private.shuffle_settings s",
  ),
});

describe("update 101 on a database at 100", () => {
  beforeAll(async () => {
    t = await startCrmDatabase({ before: "101" });
    await resetPeople(t.pg, [admin, ali, sara]);
    const { id } = await t.one(
      "select (create_lead(jsonb_build_object('name','Existing customer'),'+923070000001',$1,'fixture')).id",
      [admin],
    );
    await t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [[id], admin, ali]);
    await t.pg.exec(
      `update crm_private.shuffle_settings set mode='shadow',total_daily_shuffle_cap=500,receivers='[{"agent_id":"${sara}"}]',updated_by='${admin}' where id`,
    );
  }, 240000);
  afterAll(async () => {
    await t?.pg.close();
  });

  it("moves nothing, keeps every row and setting, and reruns safely", async () => {
    const before = await snapshot();
    await t.pg.exec(await sql());
    const after = await snapshot();
    expect(after.rows).toEqual(before.rows);
    expect(after.settings).toEqual(before.settings);
    const changed = Object.keys({ ...before.functions, ...after.functions })
      .filter((f) => before.functions[f] !== after.functions[f])
      .sort();
    expect(changed).toEqual([
      "notify_lead_owner()",
      "shuffle_handover(uuid,uuid,uuid,text,text)",
      "shuffle_preview(uuid,integer,integer,integer,integer,integer)",
      "shuffle_review_action(uuid,text,uuid[],jsonb,uuid,integer,text,text,text)",
      "shuffle_run(uuid,text,text,timestamp with time zone)",
      "shuffle_run_failed(text,text,timestamp with time zone)",
      "shuffle_run_moves(uuid,uuid)",
      "shuffle_run_undo(uuid,uuid,text)",
      "shuffle_runs_list(uuid,integer,integer)",
      "shuffle_schedule_state(timestamp with time zone)",
      "shuffle_settings_save(uuid,jsonb,text)",
    ]);
    expect(await t.one("select mode,run_at from crm_private.shuffle_settings")).toEqual({
      mode: "shadow",
      run_at: "10:00:00",
    });
    for (const table of ["shuffle_runs", "shuffle_moves", "shuffle_keeps"])
      expect(await t.one(`select count(*)::int n from crm_private.${table}`)).toEqual({ n: 0 });
    // Every checked edit made once; a second run changes nothing.
    await t.pg.exec(await sql());
    expect(await snapshot()).toEqual(after);
    const fn = async (sig) => (await t.one(`select pg_get_functiondef('${sig}'::regprocedure) d`)).d;
    expect((await fn("public.shuffle_settings_save(uuid,jsonb,text)")).split("Update 101").length - 1).toBe(1);
    expect((await fn("public.shuffle_preview(uuid,integer,integer,integer,integer,integer)")).split("Update 101").length - 1).toBe(4);
    expect((await fn("public.notify_lead_owner()")).split("shuffle_undo").length - 1).toBe(6);
    expect((await fn("public.notify_lead_owner()")).split("Auto Shuffle moved").length - 1).toBe(2);
    // Browsers reach none of it; the server's service role reaches the API.
    const grants = await t.all(
      "select p.proname,has_function_privilege('authenticated',p.oid,'execute') a,has_function_privilege('anon',p.oid,'execute') n,has_function_privilege('service_role',p.oid,'execute') s from pg_proc p where p.pronamespace='public'::regnamespace and p.proname like 'shuffle_r%' order by 1",
    );
    expect(grants.every((g) => !g.a && !g.n && g.s)).toBe(true);
    expect(grants).toHaveLength(6);
    // The handover and the schedule are internal: no API role reaches them.
    const internal = await t.all(
      "select p.proname,has_function_privilege('authenticated',p.oid,'execute') a,has_function_privilege('anon',p.oid,'execute') n,has_function_privilege('service_role',p.oid,'execute') s from pg_proc p where p.pronamespace='public'::regnamespace and p.proname in ('shuffle_handover','shuffle_schedule_state') order by 1",
    );
    expect(internal).toEqual([
      { proname: "shuffle_handover", a: false, n: false, s: false },
      { proname: "shuffle_schedule_state", a: false, n: false, s: false },
    ]);
    // The worker can record the new job's heartbeat (and every earlier one).
    await t.pg.query("select record_job_heartbeat('autoShuffleLeads',true)");
    await t.pg.query("select record_job_heartbeat('autoAssignLeads',true)");
    expect(await t.one("select last_status from job_heartbeats where job='autoShuffleLeads'")).toEqual({ last_status: "success" });
    await t.pg.query("delete from job_heartbeats where job in ('autoShuffleLeads','autoAssignLeads')");
    // RLS on the new tables.
    expect(
      await t.all(
        "select relname,relrowsecurity from pg_class where relnamespace='crm_private'::regnamespace and relname in ('shuffle_runs','shuffle_moves','shuffle_keeps') order by 1",
      ),
    ).toEqual([
      { relname: "shuffle_keeps", relrowsecurity: true },
      { relname: "shuffle_moves", relrowsecurity: true },
      { relname: "shuffle_runs", relrowsecurity: true },
    ]);
  });

  it("works with the previous app's calls (blue/green switch)", async () => {
    // The 100 app: settings, the 6-argument dry run, a Shadow save.
    const app = createApp(trustedMfaFixture(t.db));
    const api = (method, path) =>
      request(app)[method]("/api" + path).set({ Authorization: "Bearer " + admin });
    expect((await api("get", "/auto-shuffle/settings").expect(200)).body).toMatchObject({ mode: "shadow" });
    const p = await t.one(
      "select public.shuffle_preview(p_actor=>$1,p_move_page=>1,p_excluded_page=>1,p_page_size=>50,p_review_page=>1,p_protected_page=>1) v",
      [admin],
    );
    expect(p.v).toMatchObject({ mode: "shadow", changes_made: false });
    await t.one("select public.shuffle_settings_save($1,'{\"mode\":\"shadow\",\"daily_cap\":21}'::jsonb,'old-app') v", [admin]);
    expect(await t.one("select mode,daily_cap from crm_private.shuffle_settings")).toEqual({ mode: "shadow", daily_cap: 21 });
    // A scheduled tick while not Live moves nothing.
    expect(await t.one("select public.shuffle_run(null,'schedule','job') v")).toEqual({ v: { status: "off", more: false } });
  });

  it("refuses to run before update 100", async () => {
    const old = await startCrmDatabase({ before: "100" });
    try {
      await expect(old.pg.exec(await sql())).rejects.toThrow("Apply CRM updates up to 100 before update 101.");
      await old.pg.exec("rollback");
      expect(
        await old.one("select to_regclass('crm_private.shuffle_runs') is null gone"),
      ).toEqual({ gone: true });
    } finally {
      await old.pg.close();
    }
  }, 240000);
});
