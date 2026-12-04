import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import { resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Updates 094 and 095 on a database at 093, as production is before the
// release: no existing row changes, only the listed functions change, a
// second run changes nothing, 095 refuses to run before 094, and the new
// server on the old database refuses the new features cleanly.
const admin = "95100000-0000-4000-8000-000000000001",
  ali = "95100000-0000-4000-8000-000000000002",
  sara = "95100000-0000-4000-8000-000000000003";
const dir = new URL("../../supabase/migrations/", import.meta.url);
const sql = (name) => readFile(new URL(name, dir), "utf8");
const edited = [
  "agent_lead_list",
  "reveal_phone",
  "lead_contact_phones",
  "private_phone",
  "log_manual_call",
  "auto_assign_pool",
  "run_crm_job_037",
  "assign_lead_import",
];
let t;
// The read-only release check, as it is run in the SQL Editor.
const check = async () =>
  t.one(
    await readFile(
      new URL(
        "../../supabase/check-protected-pipeline-095.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
const app = () => createApp(trustedMfaFixture(t.db));
const as = (user) => ({ Authorization: "Bearer " + user });
// Each existing table's row count and a hash of its rows; every function's
// definition; every trigger.
const snapshot = async () => ({
  rows: (
    await t.one(
      "select jsonb_object_agg(t,n||':'||h) s from (select format('%I.%I',schemaname,tablename) t,(xpath('/row/n/text()',query_to_xml(format('select count(*) n from %I.%I',schemaname,tablename),false,true,'')))[1]::text n,(xpath('/row/h/text()',query_to_xml(format('select md5(coalesce(string_agg(x::text,''|'' order by x::text),'''')) h from %I.%I x',schemaname,tablename),false,true,'')))[1]::text h from pg_tables where schemaname in ('public','auth','crm_private') and tablename not in ('lead_protections','lead_protection_events','contact_blocks','followup_changes')) s",
    )
  ).s,
  functions: (
    await t.one(
      "select jsonb_object_agg(p.oid::regprocedure::text,md5(pg_get_functiondef(p.oid))) s from pg_proc p where p.pronamespace='public'::regnamespace and p.prokind='f'",
    )
  ).s,
  triggers: (
    await t.one(
      "select jsonb_agg(tgrelid::regclass::text||'.'||tgname order by 1) s from pg_trigger where not tgisinternal",
    )
  ).s,
});

describe("updates 094 and 095 on a database at 093", () => {
  beforeAll(async () => {
    t = await startCrmDatabase({ before: "094" });
    await resetPeople(t.pg, [admin, ali, sara]);
    // Leads, calls, follow-ups, a visit and a deal, as production has them.
    const property = (
      await t.one(
        "insert into properties(title,location,price,type,area,area_unit) values('Fixture','Lahore',100,'House',5,'marla') returning id",
      )
    ).id;
    const outcomes = [
      "Interested",
      "Follow-up required",
      "Deal discussion",
      "Site visit scheduled",
      "Not interested",
      "No answer",
    ];
    for (let i = 0; i < 12; i++) {
      const agent = i % 2 ? sara : ali;
      const { id } = await t.one(
        "select (create_lead(jsonb_build_object('name',$1::text),$2,$3,'fixture')).id",
        ["Lead " + i, "+92309" + String(i).padStart(7, "0"), admin],
      );
      if (i >= 10) continue;
      await t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [
        [id],
        admin,
        agent,
      ]);
      const outcome = outcomes[Math.floor(i / 2) % outcomes.length];
      const followUp =
        outcome === "Follow-up required" &&
        new Date(Date.now() + 86400000).toISOString();
      const logged = await request(app())
        .post(`/api/leads/${id}/calls/manual`)
        .set(as(agent))
        .send({
          answered: outcome !== "No answer",
          started_at: new Date(Date.now() - 5 * 60000).toISOString(),
          duration_seconds: outcome === "No answer" ? 0 : 90,
          outcome,
          notes: "Customer wants a plot on installments",
          deal_tags: outcome === "No answer" ? [] : ["Hot lead"],
          ...(followUp && { follow_up_at: followUp }),
        })
        .expect(201);
      // The test adapter cannot schedule it from the call (no .limit()).
      if (followUp && !logged.body.followup)
        await request(app())
          .post("/api/followups")
          .set(as(agent))
          .send({
            lead_id: id,
            due_at: followUp,
            status: "pending",
            notes: "Call outcome: Follow-up required",
          })
          .expect(201);
      if (outcome === "Site visit scheduled")
        await t.pg.query(
          "insert into visits(lead_id,property_id,agent_id,scheduled_at,status) values($1,$2,$3,now()+interval '2 days','scheduled')",
          [id, property, agent],
        );
      if (outcome === "Deal discussion")
        await t.pg.query(
          "insert into deals(lead_id,property_id,agent_id,stage,expected_value) values($1,$2,$3,'negotiation',5000000)",
          [id, property, agent],
        );
    }
  }, 240000);
  afterAll(async () => {
    await t?.pg.close();
  });

  it("lets the new server refuse the new features cleanly before the update", async () => {
    const agent = (path) =>
      request(app())
        .get("/api" + path)
        .set(as(ali));
    await agent("/my-leads?view=assigned").expect(200);
    await agent("/my-leads?view=pipeline").expect(200);
    const temp = await agent("/my-leads?temperature=hot").expect(400);
    expect(temp.body.error).toMatch(/Choose valid lead filters/);
    await agent("/my-leads?view=pipeline&focus=pipeline").expect(400);
    const overview = await request(app())
      .get("/api/protections/overview")
      .set(as(admin))
      .expect(503);
    expect(overview.body.error).toMatch(/update 095/);
  });

  it("refuses 095 before 094", async () => {
    await expect(
      t.pg.exec(await sql("095_protected_pipeline.sql")),
    ).rejects.toThrow(/Apply CRM updates up to 094 before update 095/);
    await t.pg.exec("rollback");
  });

  it("changes no existing row, only the listed functions, and nothing on a second run", async () => {
    const before = await snapshot();
    const ready = await check();
    expect(ready).toMatchObject({
      release_stage: "at 093, ready for 094 and 095",
      transactions_open_over_1_min: 0,
    });
    await t.pg.exec(await sql("094_agent_leads_temperature.sql"));
    await t.pg.exec(await sql("095_protected_pipeline.sql"));
    const after = await snapshot();
    expect(after.rows).toEqual(before.rows);
    const changed = Object.keys(after.functions).filter(
      (fn) =>
        before.functions[fn] && before.functions[fn] !== after.functions[fn],
    );
    expect(changed.map((fn) => fn.split("(")[0]).sort()).toEqual(
      [...edited].sort(),
    );
    expect(
      after.triggers.filter((tg) => !before.triggers.includes(tg)).sort(),
    ).toEqual([
      "followups.record_followup_change",
      "leads.end_lead_protection",
      "leads.guard_contact_block_owner",
    ]);
    // No lead is protected or blocked, and no follow-up history is invented.
    const counts = await t.one(
      "select (select count(*) from crm_private.lead_protections)::int p,(select count(*) from crm_private.contact_blocks)::int b,(select count(*) from crm_private.followup_changes)::int f",
    );
    expect(counts).toEqual({ p: 0, b: 0, f: 0 });
    const done = await check();
    expect(done).toMatchObject({
      release_stage: "at 095",
      protected_leads: 0,
      contact_blocks: 0,
      followup_changes: 0,
      new_tables_with_rls: 4,
      server_functions: 12,
      new_triggers: 3,
    });
    for (const [key, value] of Object.entries(done))
      if (key.endsWith("_must_be_0")) expect([key, value]).toEqual([key, 0]);
    for (const key of Object.keys(ready).filter((k) =>
      k.startsWith("existing_"),
    ))
      expect([key, done[key]]).toEqual([key, ready[key]]);
    await t.pg.exec(await sql("094_agent_leads_temperature.sql"));
    await t.pg.exec(await sql("095_protected_pipeline.sql"));
    expect(await snapshot()).toEqual(after);
    // Existing leads with a qualifying outcome show in the focused pipeline,
    // unprotected.
    const focus = await request(app())
      .get("/api/my-leads?view=pipeline&focus=pipeline")
      .set(as(ali))
      .expect(200);
    expect(focus.body.count).toBe(4);
    expect(focus.body.data.every((r) => r.protection === null)).toBe(true);
  });
});
