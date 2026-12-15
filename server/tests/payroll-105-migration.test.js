import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 105 on a database at 104, as production is before the release: no
// existing row or function changes, no salary, rule or payroll is created,
// a second run changes nothing, and it refuses to run before 104. Nothing
// is reachable by browsers directly and no Storage bucket is used.
const admin = "10510000-0000-4000-8000-000000000001",
  ali = "10510000-0000-4000-8000-000000000002",
  sara = "10510000-0000-4000-8000-000000000003";
const dir = new URL("../../supabase/migrations/", import.meta.url);
const sql = () => readFile(new URL("105_salary_payroll.sql", dir), "utf8");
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
const PAYROLL_TABLES = [
  "payroll_policies",
  "salary_contracts",
  "payroll_recurring",
  "payroll_adjustments",
  "payroll_absence_reviews",
  "payroll_runs",
  "payroll_lines",
  "salary_slips",
  "payroll_amendments",
  "payroll_audit",
];

describe("update 105 on a database at 104", () => {
  beforeAll(async () => {
    t = await startCrmDatabase({ before: "105" });
    await resetPeople(t.pg, [admin, ali, sara]);
    await t.pg.exec(
      "insert into attendance_policies(name,shift_start,shift_end,work_days,grace_minutes,effective_from) values('Standard','10:00','18:00','{1,2,3,4,5,6}',15,'2026-10-01');update attendance_periods set starts_on='2026-10-01';",
    );
    await t.pg.query(
      "select public.attendance_check_in_at($1,'2026-10-05T10:40:00+05:00','t')",
      [ali],
    );
  }, 240000);
  afterAll(async () => {
    await t?.pg.close();
  });

  it("changes no existing row or function, creates empty payroll tables only, and reruns safely", async () => {
    const before = await snapshot();
    await t.pg.exec(await sql());
    const after = await snapshot();
    const kept = Object.fromEntries(
      Object.keys(before.rows).map((k) => [k, after.rows[k]]),
    );
    expect(kept).toEqual(before.rows);
    const added = Object.keys(after.rows)
      .filter((k) => !(k in before.rows))
      .sort();
    expect(added).toEqual(PAYROLL_TABLES.map((n) => "crm_private." + n).sort());
    for (const k of added) expect(after.rows[k]).toMatch(/^0:/);
    const changed = Object.keys(before.functions).filter(
      (f) => before.functions[f] !== after.functions[f],
    );
    expect(changed).toEqual([]);
    const fresh = Object.keys(after.functions).filter(
      (f) => !(f in before.functions),
    );
    expect(fresh.every((f) => f.startsWith("payroll_"))).toBe(true);
    // A second run changes nothing.
    await t.pg.exec(await sql());
    expect(await snapshot()).toEqual(after);
  });

  it("keeps everything server-only: no browser role reaches a payroll table or function", async () => {
    const grants = await t.one(
      `select count(*) filter (where has_table_privilege(r,c.oid,'select') or has_table_privilege(r,c.oid,'insert')
        or has_table_privilege(r,c.oid,'update') or has_table_privilege(r,c.oid,'delete'))::int tables
       from pg_class c cross join unnest(array['anon','authenticated','service_role']) r
       where c.relnamespace='crm_private'::regnamespace and c.relkind='r' and c.relname = any($1)`,
      [PAYROLL_TABLES],
    );
    expect(grants.tables).toBe(0);
    const fns = await t.all(
      `select p.oid::regprocedure::text f,n.nspname s,has_function_privilege('anon',p.oid,'execute') anon,
        has_function_privilege('authenticated',p.oid,'execute') auth,has_function_privilege('service_role',p.oid,'execute') service
       from pg_proc p join pg_namespace n on n.oid=p.pronamespace
       where n.nspname in ('public','crm_private') and p.proname like 'payroll%'`,
    );
    expect(fns.length).toBeGreaterThan(30);
    for (const f of fns) {
      expect([f.f, f.anon, f.auth]).toEqual([f.f, false, false]);
      expect([f.f, f.service]).toEqual([f.f, f.s === "public"]);
    }
    // Every public payroll function is security definer with an empty path.
    const loose = await t.all(
      "select p.proname from pg_proc p where p.pronamespace='public'::regnamespace and p.proname like 'payroll%' and not (p.prosecdef and p.proconfig @> array['search_path=\"\"'])",
    );
    expect(loose).toEqual([]);
    // Notifications accept the two new kinds and every earlier one.
    const def = (
      await t.one(
        "select pg_get_constraintdef(oid) d from pg_constraint where conname='notifications_type_check'",
      )
    ).d;
    for (const type of [
      "payroll_attendance",
      "payroll_slip",
      "lead_assigned",
      "attendance_summary",
      "ad_inquiry",
    ])
      expect(def).toContain(`'${type}'`);
    // No Storage: slips are drawn on request, never stored as files.
    expect(await sql()).not.toMatch(/storage\./i);
  });

  it("attendance keeps working with the warning triggers in place", async () => {
    await t.pg.query(
      "select public.attendance_check_in_at($1,'2026-10-06T10:40:00+05:00','t')",
      [ali],
    );
    expect(
      (
        await t.one(
          "select count(*)::int n from attendance_records where user_id=$1",
          [ali],
        )
      ).n,
    ).toBe(2);
    // No rules exist, so no payroll warning was sent.
    expect(
      (
        await t.one(
          "select count(*)::int n from notifications where type like 'payroll%'",
        )
      ).n,
    ).toBe(0);
  });

  it("refuses to run before update 104", async () => {
    const old = await startCrmDatabase({ before: "104" });
    try {
      await expect(old.pg.exec(await sql())).rejects.toThrow(
        "Apply CRM updates up to 104 before update 105.",
      );
      await old.pg.exec("rollback");
      expect(
        (await old.one("select to_regclass('crm_private.salary_contracts') r"))
          .r,
      ).toBeNull();
    } finally {
      await old.pg.close();
    }
  }, 240000);
});
