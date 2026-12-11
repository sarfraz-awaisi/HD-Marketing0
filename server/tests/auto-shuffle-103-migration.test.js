import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import { resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 103 on a database at 102, as production is before the release: no
// row changes; the settings keep every value (one new setting, every day
// chosen); five functions are edited (the CRM's days off no longer stop the
// schedule; receivers keep only the leave check); a second run changes
// nothing; it refuses to run before 102; the previous app keeps working
// (blue/green).
const admin = "10310000-0000-4000-8000-000000000001",
  ali = "10310000-0000-4000-8000-000000000002",
  sara = "10310000-0000-4000-8000-000000000003";
const dir = new URL("../../supabase/migrations/", import.meta.url);
const sql = () => readFile(new URL("103_auto_shuffle_run_days.sql", dir), "utf8");
let t;
const snapshot = async () => ({
  rows: (
    await t.one(
      "select jsonb_object_agg(t,n||':'||h) s from (select format('%I.%I',schemaname,tablename) t,(xpath('/row/n/text()',query_to_xml(format('select count(*) n from %I.%I',schemaname,tablename),false,true,'')))[1]::text n,(xpath('/row/h/text()',query_to_xml(format('select md5(coalesce(string_agg(x::text,''|'' order by x::text),'''')) h from %I.%I x',schemaname,tablename),false,true,'')))[1]::text h from pg_tables where schemaname in ('public','auth','crm_private') and tablename<>'shuffle_settings') s",
    )
  ).s,
  functions: (
    await t.one(
      "select jsonb_object_agg(p.oid::regprocedure::text,md5(pg_get_functiondef(p.oid))) s from pg_proc p where p.pronamespace='public'::regnamespace and p.prokind='f'",
    )
  ).s,
  settings: await t.one("select to_jsonb(s)-'run_days' s from crm_private.shuffle_settings s"),
});

describe("update 103 on a database at 102", () => {
  beforeAll(async () => {
    t = await startCrmDatabase({ before: "103" });
    await resetPeople(t.pg, [admin, ali, sara]);
    const { id } = await t.one(
      "select (create_lead(jsonb_build_object('name','Existing customer'),'+923070000003',$1,'fixture')).id",
      [admin],
    );
    await t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [[id], admin, ali]);
    await t.pg.exec(
      `update crm_private.shuffle_settings set mode='live',run_at='10:00',excluded_agents='[{"agent_id":"${ali}"}]',receivers='[{"agent_id":"${sara}"}]',updated_by='${admin}' where id;` +
        "update crm_settings set work_days='{1,2,3,4,5,6}',work_end='18:00',first_call_grace_minutes=120 where id",
    );
  }, 240000);
  afterAll(async () => {
    await t?.pg.close();
  });

  it("moves nothing, keeps every row and setting, and reruns safely", async () => {
    const before = await snapshot();
    // Monday 14 and Sunday 13 December 2026, Pakistan time.
    const states = async () =>
      t.one(
        "select shuffle_schedule_state('2026-12-14 09:00+05') early,shuffle_schedule_state('2026-12-14 10:30+05') due," +
          "shuffle_schedule_state('2026-12-14 12:30+05') late,shuffle_schedule_state('2026-12-13 10:30+05') sunday",
      );
    expect(await states()).toEqual({ early: "not_due", due: "due", late: "missed", sunday: "not_work_day" });
    await t.pg.exec(await sql());
    const after = await snapshot();
    expect(after.rows).toEqual(before.rows);
    expect(after.settings).toEqual(before.settings);
    expect(await t.one("select run_days from crm_private.shuffle_settings")).toEqual({ run_days: [1, 2, 3, 4, 5, 6, 7] });
    // Every day chosen: the same on work days; a CRM day off is a run day too.
    expect(await states()).toEqual({ early: "not_due", due: "due", late: "missed", sunday: "due" });
    const changed = Object.keys({ ...before.functions, ...after.functions })
      .filter((f) => before.functions[f] !== after.functions[f])
      .sort();
    expect(changed).toEqual([
      "shuffle_preview(uuid,integer,integer,integer,integer,integer)",
      "shuffle_run(uuid,text,text,timestamp with time zone)",
      "shuffle_runs_list(uuid,integer,integer)",
      "shuffle_schedule_state(timestamp with time zone)",
      "shuffle_settings_save(uuid,jsonb,text)",
    ]);
    // A second run changes nothing; each edit made once.
    await t.pg.exec(await sql());
    expect(await snapshot()).toEqual(after);
    const count = async (sig, text) =>
      (await t.one(`select pg_get_functiondef('${sig}'::regprocedure) d`)).d.split(text).length - 1;
    const state = "public.shuffle_schedule_state(timestamptz)",
      run = "public.shuffle_run(uuid,text,text,timestamptz)",
      list = "public.shuffle_runs_list(uuid,integer,integer)",
      plan = "public.shuffle_preview(uuid,integer,integer,integer,integer,integer)";
    expect(await count("public.shuffle_settings_save(uuid,jsonb,text)", "run_days")).toBe(9);
    expect(await count(state, "not_run_day")).toBe(1);
    expect(await count(state, "not_work_day")).toBe(0);
    expect(await count(state, "first_call_due")).toBe(0);
    expect(await count(run, "Update 103")).toBe(1);
    expect(await count(run, "work_days")).toBe(0);
    expect(await count(run, "first_call_due")).toBe(0);
    expect(await count(run, "next run day")).toBe(2);
    expect(await count(list, "any(s.run_days)")).toBe(1);
    expect(await count(list, "work_days")).toBe(0);
    // Receivers: only approved leave of the agent's own checks is left.
    expect(await count(plan, "Update 103")).toBe(1);
    expect(await count(plan, "r_leave[ix]")).toBe(1);
    for (const gone of ["r_off[ix]", "r_late[ix]", "r_ok[ix]"]) expect(await count(plan, gone)).toBe(0);
    // The internal schedule function stays out of every API role's reach.
    expect(
      await t.one(
        "select has_function_privilege('anon',p,'execute') n,has_function_privilege('authenticated',p,'execute') a,has_function_privilege('service_role',p,'execute') s from (select 'public.shuffle_schedule_state(timestamptz)'::regprocedure p) x",
      ),
    ).toEqual({ n: false, a: false, s: false });
  });

  it("works with the previous app's calls (blue/green switch)", async () => {
    const app = createApp(trustedMfaFixture(t.db));
    const api = (method, path) =>
      request(app)[method]("/api" + path).set({ Authorization: "Bearer " + admin });
    expect((await api("get", "/auto-shuffle/settings").expect(200)).body).toMatchObject({
      mode: "live",
      run_days: [1, 2, 3, 4, 5, 6, 7],
      excluded_agents: [{ agent_id: ali }],
    });
    await t.one(`select public.shuffle_settings_save($1,'{"daily_cap":22,"excluded_agents":[{"agent_id":"${ali}"}]}'::jsonb,'old-app') v`, [admin]);
    expect(await t.one("select daily_cap,run_days from crm_private.shuffle_settings")).toEqual({
      daily_cap: 22,
      run_days: [1, 2, 3, 4, 5, 6, 7],
    });
    expect((await api("get", "/auto-shuffle/runs").expect(200)).body).toMatchObject({ mode: "live" });
  });

  it("refuses to run before update 102", async () => {
    const old = await startCrmDatabase({ before: "102" });
    try {
      await expect(old.pg.exec(await sql())).rejects.toThrow("Apply CRM updates up to 102 before update 103.");
      await old.pg.exec("rollback");
      expect(
        await old.one(
          "select not exists(select 1 from information_schema.columns where table_schema='crm_private' and table_name='shuffle_settings' and column_name='run_days') gone",
        ),
      ).toEqual({ gone: true });
    } finally {
      await old.pg.close();
    }
  }, 240000);
});
