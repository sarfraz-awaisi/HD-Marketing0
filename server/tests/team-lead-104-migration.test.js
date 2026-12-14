import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 104 on a database at 103, as production is before the release: no
// row changes; four functions are edited (offboarding and its preview, Team
// Lead Assign, restore); a second run changes nothing; it refuses to run
// before 103. The previous app's calls get the same answers, with one more
// count from offboarding and its preview (blue/green).
const admin = "10410000-0000-4000-8000-000000000001",
  ali = "10410000-0000-4000-8000-000000000002",
  sara = "10410000-0000-4000-8000-000000000003";
const dir = new URL("../../supabase/migrations/", import.meta.url);
const sql = () => readFile(new URL("104_team_lead_fixes.sql", dir), "utf8");
let t;
const snapshot = async () => ({
  rows: (
    await t.one(
      "select jsonb_object_agg(t,n||':'||h) s from (select format('%I.%I',schemaname,tablename) t,(xpath('/row/n/text()',query_to_xml(format('select count(*) n from %I.%I',schemaname,tablename),false,true,'')))[1]::text n,(xpath('/row/h/text()',query_to_xml(format('select md5(coalesce(string_agg(x::text,''|'' order by x::text),'''')) h from %I.%I x',schemaname,tablename),false,true,'')))[1]::text h from pg_tables where schemaname in ('public','auth','crm_private')) s",
    )
  ).s,
  functions: (
    await t.one(
      "select jsonb_object_agg(p.oid::regprocedure::text,md5(pg_get_functiondef(p.oid))) s from pg_proc p where p.pronamespace='public'::regnamespace and p.prokind='f'",
    )
  ).s,
});

describe("update 104 on a database at 103", () => {
  beforeAll(async () => {
    t = await startCrmDatabase({ before: "104" });
    await resetPeople(t.pg, [admin, ali, sara]);
    const { id } = await t.one(
      "select (create_lead(jsonb_build_object('name','Existing customer'),'+923070000104',$1,'fixture')).id",
      [admin],
    );
    await t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [
      [id],
      admin,
      ali,
    ]);
  }, 240000);
  afterAll(async () => {
    await t?.pg.close();
  });

  it("moves nothing, edits four functions once, and reruns safely", async () => {
    const before = await snapshot();
    await t.pg.exec(await sql());
    const after = await snapshot();
    expect(after.rows).toEqual(before.rows);
    const changed = Object.keys({ ...before.functions, ...after.functions })
      .filter((f) => before.functions[f] !== after.functions[f])
      .sort();
    expect(changed).toEqual([
      "offboard_agent(uuid,text,text,uuid,text,uuid,text,jsonb)",
      "offboard_preview(uuid,text,text,uuid)",
      "restore_leads(uuid[],uuid,text)",
      "team_assign_leads(uuid,uuid[],uuid,text)",
    ]);
    // A second run changes nothing; each edit made once.
    await t.pg.exec(await sql());
    expect(await snapshot()).toEqual(after);
    const count = async (sig, text) =>
      (
        await t.one(`select pg_get_functiondef('${sig}'::regprocedure) d`)
      ).d.split(text).length - 1;
    const off =
      "public.offboard_agent(uuid,text,text,uuid,text,uuid,text,jsonb)";
    expect(await count(off, "Update 104")).toBe(4);
    expect(await count(off, "'team_pool',tp")).toBe(1);
    expect(await count(off, "tp=tp+1")).toBe(1);
    expect(
      await count(
        "public.offboard_preview(uuid,text,text,uuid)",
        "'team_leads'",
      ),
    ).toBe(1);
    const assign = "public.team_assign_leads(uuid,uuid[],uuid,text)";
    expect(await count(assign, "team_lead_protection(r.id)")).toBe(2);
    expect(await count(assign, "an administrator decides")).toBe(6);
    expect(
      await count("public.restore_leads(uuid[],uuid,text)", "not t.active"),
    ).toBe(1);
    // The edited functions keep their access: none for API roles directly.
    for (const sig of [
      off,
      "public.offboard_preview(uuid,text,text,uuid)",
      assign,
      "public.restore_leads(uuid[],uuid,text)",
    ])
      expect(
        await t.one(
          `select has_function_privilege('anon',p,'execute') n,has_function_privilege('authenticated',p,'execute') a from (select '${sig}'::regprocedure p) x`,
        ),
      ).toEqual({ n: false, a: false });
  });

  it("refuses to run before update 103", async () => {
    const old = await startCrmDatabase({ before: "103" });
    try {
      await expect(old.pg.exec(await sql())).rejects.toThrow(
        "Apply CRM updates up to 103 before update 104.",
      );
      await old.pg.exec("rollback");
      expect(
        (
          await old.one(
            "select pg_get_functiondef('public.restore_leads(uuid[],uuid,text)'::regprocedure) d",
          )
        ).d,
      ).not.toContain("Update 104");
    } finally {
      await old.pg.close();
    }
  }, 240000);
});
