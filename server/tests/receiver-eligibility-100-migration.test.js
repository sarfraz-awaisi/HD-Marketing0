import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { autoAssignLeads } from "../src/jobs/autoAssignLeads.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import { resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 100 on a database at 099, as production is before the release:
// Auto Assignment is switched on with saved percentages. Only the new
// tables, the five new columns (with their defaults) and the functions
// listed change; no lead, assignment, employee, setting or percentage
// changes; a second run changes nothing; it refuses to run before 099.
const admin = "10100000-0000-4000-8000-000000000001",
  ali = "10100000-0000-4000-8000-000000000002",
  sara = "10100000-0000-4000-8000-000000000003";
const dir = new URL("../../supabase/migrations/", import.meta.url);
const sql = () =>
  readFile(new URL("100_receiver_eligibility.sql", dir), "utf8");
// Part 1 of the read-only release check (supabase/), as run before and after.
const releaseCheck = async () => {
  const text = await readFile(
    new URL("../check-receiver-eligibility-100.sql", dir),
    "utf8",
  );
  const from = text.indexOf("select");
  return t.one(
    text.slice(from, text.indexOf("transactions_open_over_1_min;", from) + 28),
  );
};
let t;
// As update 092's test: a statement that updates or deletes with no WHERE.
const unguarded = (body) =>
  body
    .replace(/--[^\n]*/g, "")
    .split(";")
    .filter(
      (s) =>
        !/on\s+conflict/i.test(s) &&
        /\b(delete\s+from\s+[\w."]+|update\s+[\w."]+(\s+\w+)?\s+set)\b/i.test(
          s,
        ) &&
        !/\bwhere\b/i.test(s),
    )
    .map((s) => s.replace(/\s+/g, " ").trim());
const snapshot = async () => ({
  rows: (
    await t.one(
      "select jsonb_object_agg(t,n||':'||h) s from (select format('%I.%I',schemaname,tablename) t,(xpath('/row/n/text()',query_to_xml(format('select count(*) n from %I.%I',schemaname,tablename),false,true,'')))[1]::text n,(xpath('/row/h/text()',query_to_xml(format('select md5(coalesce(string_agg(x::text,''|'' order by x::text),'''')) h from %I.%I x',schemaname,tablename),false,true,'')))[1]::text h from pg_tables where schemaname in ('public','auth','crm_private') and tablename not in ('auto_assign_settings','auto_assign_batches','receiver_policy','receiver_exceptions')) s",
    )
  ).s,
  functions: (
    await t.one(
      "select jsonb_object_agg(p.oid::regprocedure::text,md5(pg_get_functiondef(p.oid))) s from pg_proc p where p.pronamespace='public'::regnamespace and p.prokind='f'",
    )
  ).s,
});

describe("update 100 on a database at 099", () => {
  beforeAll(async () => {
    t = await startCrmDatabase({ before: "100" });
    await resetPeople(t.pg, [admin, ali, sara]);
    await t.pg.query(
      "insert into crm_private.auto_assign_settings(id) values(true) on conflict do nothing",
    );
    await t.pg.query(
      "update crm_private.auto_assign_settings set version=4,state='on',batch_size=10,scope='new',active_since=now()-interval '3 days',updated_by=$1 where id",
      [admin],
    );
    await t.pg.query(
      "insert into crm_private.auto_assign_rules(agent_id,percent,position,balance) values($1,60,1,0.4),($2,40,2,-0.4)",
      [ali, sara],
    );
    await t.pg.query(
      "select create_lead(jsonb_build_object('name','Existing customer'),'+923080000001',$1,'fixture')",
      [admin],
    );
  }, 240000);
  afterAll(async () => {
    await t?.pg.close();
  });

  it("adds the policy and the limits, keeps every setting, percentage and row, and reruns safely", async () => {
    const settingsBefore = await t.one(
      "select * from crm_private.auto_assign_settings",
    );
    const batchesBefore = await t.one(
      "select count(*)::int n from crm_private.auto_assign_batches",
    );
    expect(await releaseCheck()).toMatchObject({
      release_stage: "at 099, ready for 100",
      functions_update_100_edits: "6 of 6",
    });
    const before = await snapshot();
    await t.pg.exec(await sql());
    const after = await snapshot();
    expect(await releaseCheck()).toMatchObject({
      release_stage: "at 100",
      functions_update_100_edits: "0 of 6",
    });
    expect(after.rows).toEqual(before.rows);
    const changed = Object.keys({ ...before.functions, ...after.functions })
      .filter((f) => before.functions[f] !== after.functions[f])
      .sort();
    expect(changed).toEqual([
      "assign_lead_023(uuid,uuid,uuid,text)",
      "assign_leads_bulk(uuid[],uuid,text,uuid,text)",
      "auto_assign_capacity_problem(jsonb)",
      "auto_assign_next(integer,jsonb)",
      "auto_assign_pending(timestamp with time zone)",
      "auto_assign_plan(integer,jsonb)",
      "auto_assign_preview(uuid,integer,jsonb,text)",
      "auto_assign_preview(uuid,integer,jsonb,text,jsonb)",
      "auto_assign_receivers(jsonb,boolean,integer,integer,integer)",
      "auto_assign_run(uuid,text)",
      "auto_assign_runs_despite(boolean,text)",
      "auto_assign_save(uuid,integer,text,integer,text,jsonb,text)",
      "auto_assign_save(uuid,integer,text,integer,text,jsonb,text,jsonb)",
      "auto_assign_status(uuid)",
      "handover_lead(uuid,uuid,uuid,text)",
      "import_leads(text,text,text,jsonb,uuid,text)",
      "offboard_agent(uuid,text,text,uuid,text,uuid,text,jsonb)",
      "receiver_active_on(uuid,date)",
      "receiver_assign_check(uuid,jsonb)",
      "receiver_eligibility(text,uuid[],timestamp with time zone)",
      "receiver_eligibility_list(uuid)",
      "receiver_exception_end(uuid,uuid,text)",
      "receiver_exception_save(uuid,uuid,text,text,integer,text,text)",
      "receiver_had_work(uuid,date)",
      "receiver_load(uuid[],timestamp with time zone)",
      "receiver_room(uuid)",
      "receiver_take(uuid,uuid)",
      "receiver_works_on(uuid,date)",
      "shuffle_preview(uuid,integer,integer,integer,integer,integer)",
    ]);
    // The two replaced signatures are gone; the new ones take the old calls.
    expect(
      after.functions[
        "auto_assign_save(uuid,integer,text,integer,text,jsonb,text)"
      ],
    ).toBeUndefined();
    expect(
      after.functions["auto_assign_preview(uuid,integer,jsonb,text)"],
    ).toBeUndefined();
    const s = await t.one("select * from crm_private.auto_assign_settings");
    expect(s).toEqual({
      ...settingsBefore,
      // Owner decision: the receiving limits are off when 100 is applied.
      protection: false,
      uncalled_cap: 150,
      open_cap: 300,
      daily_cap: 50,
      held_reason: null,
      held_since: null,
    });
    expect(
      await t.all(
        "select agent_id,percent::float p,balance::float b from crm_private.auto_assign_rules order by position",
      ),
    ).toEqual([
      { agent_id: ali, p: 60, b: 0.4 },
      { agent_id: sara, p: 40, b: -0.4 },
    ]);
    expect(
      await t.one(
        "select count(*)::int n from crm_private.auto_assign_batches",
      ),
    ).toEqual({ n: batchesBefore.n });
    expect(
      await t.all(
        "select purpose,window_days,min_active_days,require_recent,reduced_history,new_hire_days,lookback_days from crm_private.receiver_policy order by 1",
      ),
    ).toEqual([
      {
        purpose: "assign",
        window_days: 5,
        min_active_days: 3,
        require_recent: true,
        reduced_history: true,
        new_hire_days: 14,
        lookback_days: 60,
      },
      {
        purpose: "shuffle",
        window_days: 5,
        min_active_days: 3,
        require_recent: true,
        reduced_history: false,
        new_hire_days: 0,
        lookback_days: 60,
      },
    ]);
    expect(
      await t.one(
        "select count(*)::int n from crm_private.receiver_exceptions",
      ),
    ).toEqual({ n: 0 });
    expect(
      await t.one(
        "select count(*)::int n from audit_log where action like 'receiver.%' or action like 'lead.auto_assign%'",
      ),
    ).toEqual({ n: 0 });
    // No profile was deactivated or changed.
    expect(await t.all("select id,active from profiles order by id")).toEqual(
      (await t.all("select id,active from profiles order by id")).map((p) => ({
        ...p,
        active: true,
      })),
    );
    // A second run changes nothing.
    const again = await snapshot();
    await t.pg.exec(await sql());
    expect(await snapshot()).toEqual(again);
    expect(
      await t.one("select count(*)::int n from crm_private.receiver_policy"),
    ).toEqual({ n: 2 });
  }, 120000);

  it("every UPDATE and DELETE in the new and changed functions has a WHERE clause (pg-safeupdate)", async () => {
    const fns = await t.all(
      "select p.proname,pg_get_functiondef(p.oid) body from pg_proc p where p.pronamespace='public'::regnamespace and (p.proname like 'auto_assign%' or p.proname like 'receiver_%' or p.proname in ('shuffle_preview','handover_lead','assign_lead_023','assign_leads_bulk','import_leads','offboard_agent'))",
    );
    expect(
      fns.flatMap((f) => unguarded(f.body).map((s) => `${f.proname}: ${s}`)),
    ).toEqual([]);
  }, 60000);

  it("Auto Shuffle receives the policy check through five edits of 099's dry run, and nothing else in it changes", async () => {
    const body = (
      await t.one(
        "select pg_get_functiondef('public.shuffle_preview(uuid,integer,integer,integer,integer,integer)'::regprocedure) b",
      )
    ).b;
    expect(body).toContain("public.receiver_eligibility('shuffle',r_ids)");
    expect(body).toContain(
      "if not r_ok[ix] then b_inactive=true;continue;end if;",
    );
    expect(body).toContain("case when b_inactive then 'not_eligible' end");
    expect(body).toContain("'eligible',r_ok[g.n],'reasons',r_why[g.n]");
    expect((body.match(/Update 100/g) || []).length).toBe(2);
  }, 60000);

  it("applied with the receiving limits off, every assignment works as before: one lead, bulk, round-robin, an import's agent and Auto Assignment's batches", async () => {
    // Sara has no call history at all: with the limits on she could not
    // receive; off, as applied, nothing about assigning changes.
    const lead = async (name, phone) =>
      (
        await t.one(
          "select (create_lead(jsonb_build_object('name',$1::text),$2,$3,'fixture')).id",
          [name, phone, admin],
        )
      ).id;
    const one = await lead("Applied A", "+923080000011");
    await t.pg.query("select assign_lead($1,$2,$3,'t')", [one, admin, sara]);
    const [bulk1, bulk2] = [
      await lead("Applied B", "+923080000012"),
      await lead("Applied C", "+923080000013"),
    ];
    const r = await t.one(
      "select assign_leads_bulk($1,$2,'round_robin',null,'t') r",
      [[bulk1, bulk2], admin],
    );
    expect(r.r.assigned).toBe(2);
    const imported = await t.one(
      "select import_leads('applied.csv','csv',null,$1::jsonb,$2,'t') r",
      [
        JSON.stringify([
          {
            row: 2,
            phone: "+923080000014",
            data: { name: "Applied D", assigned_agent: sara },
          },
        ]),
        admin,
      ],
    );
    expect(imported.r.rows[0]).toMatchObject({ success: true });
    expect(imported.r.rows[0].warnings).toBeUndefined();
    expect(
      await t.all(
        "select name,assigned_agent from leads where name in ('Applied A','Applied D') order by name",
      ),
    ).toEqual([
      { name: "Applied A", assigned_agent: sara },
      { name: "Applied D", assigned_agent: sara },
    ]);
    // Auto Assignment as 091: with two batches waiting, a run assigns one
    // full batch and says more wait, so the worker carries on at once.
    for (let i = 20; i < 40; i++)
      await lead(`Applied waiting ${i}`, `+9230800001${i}`);
    const run = await t.one("select auto_assign_run($1,'t') r", [admin]);
    expect(run.r).toMatchObject({
      status: "assigned",
      assigned: 10,
      capped: false,
      more: true,
    });
    // The checked edits are in place, each once.
    const body = async (fn) =>
      (await t.one("select pg_get_functiondef($1::regprocedure) b", [fn])).b;
    expect(await body("public.handover_lead(uuid,uuid,uuid,text)")).toContain(
      "if p_owner is not null then perform public.receiver_take(p_owner,p_lead);end if;",
    );
    expect(await body("public.assign_lead_023(uuid,uuid,uuid,text)")).toContain(
      "having public.receiver_room(p.id) is distinct from 0",
    );
    expect(
      await body("public.assign_leads_bulk(uuid[],uuid,text,uuid,text)"),
    ).toContain("exit when public.receiver_room(chosen) is distinct from 0;");
    expect(
      await body("public.import_leads(text,text,text,jsonb,uuid,text)"),
    ).toContain("exception when sqlstate 'HC409' then");
  }, 60000);

  it("refuses to run before 099", async () => {
    const at098 = await startCrmDatabase({ before: "099" });
    try {
      await expect(at098.pg.exec(await sql())).rejects.toThrow(
        "Apply CRM updates up to 099 before update 100.",
      );
    } finally {
      await at098.pg.close();
    }
  }, 240000);
});

// The release order is update 100 first, then the new app. The new app
// also copes with a database still at 099: everything of 099 works as it
// did, and only the new parts say update 100 is needed. Then, once 100 is
// applied (limits off), the same calls give the same results.
describe("the new app on a database at 099, then at 100", () => {
  let d,
    phone = 100;
  const api = (method, path) =>
    request(createApp(trustedMfaFixture(d.db)))
      [method]("/api" + path)
      .set({ Authorization: "Bearer " + admin });
  const leads = async (n) => {
    const ids = [];
    for (let i = 0; i < n; i++)
      ids.push(
        (
          await d.one(
            "select (create_lead(jsonb_build_object('name','Release '||$1::text),'+92308000'||lpad($1::text,4,'0'),$2,'fixture')).id",
            [phone++, admin],
          )
        ).id,
      );
    return ids;
  };
  const owners = async (ids) =>
    (
      await d.all(
        "select assigned_agent a,count(*)::int n from leads where id=any($1) group by 1 order by 1",
        [ids],
      )
    ).map((r) => [r.a, r.n]);
  beforeAll(async () => {
    d = await startCrmDatabase({ before: "100" });
    await resetPeople(d.pg, [admin, ali, sara]);
    await d.pg.query(
      "insert into crm_private.auto_assign_settings(id) values(true) on conflict do nothing",
    );
  }, 240000);
  afterAll(async () => {
    await d?.pg.close();
  });

  it("Auto Assignment (two batches in one run), one lead and Assign to agents work the same at 099 and at 100; at 099 only the new parts ask for update 100", async () => {
    const needs = "This feature needs CRM database update 100 after 099.";
    const agents = [
      { agent_id: ali, percent: 60 },
      { agent_id: sara, percent: 40 },
    ];
    const results = [];
    for (const at of ["099", "100"]) {
      if (at === "100") await d.pg.exec(await sql());
      let s = (await api("get", "/leads/auto-assign").expect(200)).body;
      if (at === "099") expect(s.capacity).toBeUndefined();
      else expect(s.capacity).toMatchObject({ protection: false });
      // Saved as the dialog does: the limits only when the database has them.
      await api("put", "/leads/auto-assign")
        .send({
          version: s.version,
          state: "on",
          batch_size: 10,
          scope: "backlog",
          agents,
        })
        .expect(200);
      if (at === "099") {
        s = (await api("get", "/leads/auto-assign").expect(200)).body;
        const limits = await api("put", "/leads/auto-assign")
          .send({
            version: s.version,
            state: "on",
            batch_size: 10,
            scope: "backlog",
            agents,
            capacity: {
              protection: false,
              uncalled_cap: 150,
              open_cap: 300,
              daily_cap: 50,
            },
          })
          .expect(503);
        expect(limits.body.error).toBe(needs);
        expect(
          (await api("get", "/leads/receiving").expect(503)).body.error,
        ).toBe(needs);
      }
      // The worker: 20 waiting, two batches of 10 in one run, 60/40.
      const pool = await leads(20);
      const run = await autoAssignLeads(d.db);
      // One lead to Sara, who has no call history at all.
      const [one] = await leads(1);
      await api("post", `/leads/${one}/assign`)
        .send({ agent_id: sara })
        .expect(200);
      // Assign to agents, preview then confirm.
      const two = await leads(2);
      const preview = (
        await api("post", "/leads/distribute/preview")
          .send({ lead_ids: two, agent_ids: [sara, ali] })
          .expect(200)
      ).body;
      await api("post", "/leads/distribute")
        .send({ lead_ids: two, agent_ids: [sara, ali], token: preview.token })
        .expect(200);
      results.push({
        run: { status: run.status, assigned: run.assigned },
        pool: await owners(pool),
        one: await owners([one]),
        two: await owners(two),
        receiving: preview.receiving ?? null,
      });
    }
    expect(results[0]).toEqual({
      run: { status: "assigned", assigned: 20 },
      pool: [ali, sara].map((a) => [a, a === ali ? 12 : 8]).sort(),
      one: [[sara, 1]],
      two: [ali, sara].map((a) => [a, 1]).sort(),
      receiving: null,
    });
    expect(results[1]).toEqual({
      ...results[0],
      receiving: { protection: false, refused: [] },
    });
  }, 120000);
});
