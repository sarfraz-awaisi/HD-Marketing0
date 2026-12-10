import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import { resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 102 on a database at 101, as production is before the release: no
// lead, assignment or other row changes; the settings keep every value (one
// new, empty list); four functions are edited and one internal one added; a
// second run changes nothing; it refuses to run before 101; the previous app
// keeps working (blue/green switch).
const admin = "10210000-0000-4000-8000-000000000001",
  ali = "10210000-0000-4000-8000-000000000002",
  sara = "10210000-0000-4000-8000-000000000003";
const dir = new URL("../../supabase/migrations/", import.meta.url);
const sql = () => readFile(new URL("102_auto_shuffle_exclude_agents.sql", dir), "utf8");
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
  settings: await t.one("select to_jsonb(s)-'excluded_agents' s from crm_private.shuffle_settings s"),
});

describe("update 102 on a database at 101", () => {
  beforeAll(async () => {
    t = await startCrmDatabase({ before: "102" });
    await resetPeople(t.pg, [admin, ali, sara]);
    const { id } = await t.one(
      "select (create_lead(jsonb_build_object('name','Existing customer'),'+923070000002',$1,'fixture')).id",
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
    expect(await t.one("select excluded_agents e from crm_private.shuffle_settings")).toEqual({ e: [] });
    const changed = Object.keys({ ...before.functions, ...after.functions })
      .filter((f) => before.functions[f] !== after.functions[f])
      .sort();
    expect(changed).toEqual([
      "shuffle_handover(uuid,uuid,uuid,text,text)",
      "shuffle_left_alone(uuid)",
      "shuffle_preview(uuid,integer,integer,integer,integer,integer)",
      "shuffle_review_action(uuid,text,uuid[],jsonb,uuid,integer,text,text,text)",
      "shuffle_settings_save(uuid,jsonb,text)",
    ]);
    // Every checked edit made once; a second run changes nothing.
    await t.pg.exec(await sql());
    expect(await snapshot()).toEqual(after);
    const fn = async (sig) => (await t.one(`select pg_get_functiondef('${sig}'::regprocedure) d`)).d;
    const count = async (sig, text) => (await fn(sig)).split(text).length - 1;
    expect(await count("public.shuffle_settings_save(uuid,jsonb,text)", "excluded_agents")).toBe(8);
    expect(await count("public.shuffle_preview(uuid,integer,integer,integer,integer,integer)", "Update 102")).toBe(2);
    expect(await count("public.shuffle_preview(uuid,integer,integer,integer,integer,integer)", "'left_alone'")).toBe(1);
    expect(await count("public.shuffle_handover(uuid,uuid,uuid,text,text)", "Update 102")).toBe(1);
    expect(await count("public.shuffle_review_action(uuid,text,uuid[],jsonb,uuid,integer,text,text,text)", "Update 102")).toBe(2);
    // Internal: no API role reaches it; the API functions keep their grants.
    expect(
      await t.one(
        "select has_function_privilege('authenticated',p,'execute') a,has_function_privilege('anon',p,'execute') n,has_function_privilege('service_role',p,'execute') s from (select 'public.shuffle_left_alone(uuid)'::regprocedure p) x",
      ),
    ).toEqual({ a: false, n: false, s: false });
    expect(
      await t.one(
        "select bool_and(has_function_privilege('service_role',p.oid,'execute')) s,bool_or(has_function_privilege('anon',p.oid,'execute')) n from pg_proc p where p.pronamespace='public'::regnamespace and p.proname in ('shuffle_settings_save','shuffle_preview','shuffle_review_action')",
      ),
    ).toEqual({ s: true, n: false });
  });

  it("works with the previous app's calls (blue/green switch)", async () => {
    // The 101 app: settings without the new list, the dry run, a save.
    const app = createApp(trustedMfaFixture(t.db));
    const api = (method, path) =>
      request(app)[method]("/api" + path).set({ Authorization: "Bearer " + admin });
    expect((await api("get", "/auto-shuffle/settings").expect(200)).body).toMatchObject({
      mode: "shadow",
      excluded_agents: [],
    });
    const p = await t.one(
      "select public.shuffle_preview(p_actor=>$1,p_move_page=>1,p_excluded_page=>1,p_page_size=>50,p_review_page=>1,p_protected_page=>1) v",
      [admin],
    );
    expect(p.v).toMatchObject({ mode: "shadow", changes_made: false, totals: { left_alone: 0 } });
    await t.one(
      `select public.shuffle_settings_save($1,'{"mode":"shadow","daily_cap":21,"receivers":[{"agent_id":"${sara}"}]}'::jsonb,'old-app') v`,
      [admin],
    );
    expect(await t.one("select mode,daily_cap,excluded_agents e from crm_private.shuffle_settings")).toEqual({
      mode: "shadow",
      daily_cap: 21,
      e: [],
    });
  });

  it("refuses to run before update 101", async () => {
    const old = await startCrmDatabase({ before: "101" });
    try {
      await expect(old.pg.exec(await sql())).rejects.toThrow("Apply CRM updates up to 101 before update 102.");
      await old.pg.exec("rollback");
      expect(
        await old.one(
          "select not exists(select 1 from information_schema.columns where table_schema='crm_private' and table_name='shuffle_settings' and column_name='excluded_agents') gone",
        ),
      ).toEqual({ gone: true });
    } finally {
      await old.pg.close();
    }
  }, 240000);
});
