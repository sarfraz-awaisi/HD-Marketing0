import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import { resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 093: an agent's own Lead pipeline shows every lead with a call
// outcome saved (any outcome) or an answered call, and No longer yours
// lists, read-only, the leads the agent called that now belong to someone
// else: only the agent's own calls, outcome, temperature and note.
const admin = "93000000-0000-4000-8000-000000000001",
  ali = "93000000-0000-4000-8000-000000000002",
  sara = "93000000-0000-4000-8000-000000000003";
const migration = new URL(
  "../../supabase/migrations/093_agent_pipeline_all_calls.sql",
  import.meta.url,
);
let t,
  phone = 0;
const app = () => createApp(trustedMfaFixture(t.db));
const as = (user) => ({ Authorization: "Bearer " + user });
const get = (path, user = ali) =>
  request(app())
    .get("/api" + path)
    .set(as(user));
async function lead(name, agent) {
  const { id } = await t.one(
    "select (create_lead(jsonb_build_object('name',$1::text),'+92307'||lpad($2::text,7,'0'),$3,'fixture')).id",
    [name, phone++, admin],
  );
  if (agent)
    await t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [
      [id],
      admin,
      agent,
    ]);
  return id;
}
// A call logged as the server logs it, by an agent or an administrator.
const call = (
  id,
  by,
  outcome,
  { minutes = 30, notes = "", tags = [] } = {},
) => {
  const answered = ![
    "No answer",
    "Busy",
    "Wrong number",
    "Number off",
  ].includes(outcome);
  return t.pg.query("select log_manual_call($1,$2,$3::jsonb,'t')", [
    id,
    by,
    JSON.stringify({
      answered,
      started_at: new Date(Date.now() - minutes * 60000).toISOString(),
      duration_seconds: answered ? 60 : 0,
      outcome,
      notes,
      deal_tags: tags,
    }),
  ]);
};

describe("an agent's Lead pipeline with every call (update 093)", () => {
  let l;
  beforeAll(async () => {
    t = await startCrmDatabase();
  }, 60000);
  afterAll(async () => {
    await t?.pg.close();
  });
  beforeEach(async () => {
    await resetPeople(t.pg, [admin, ali, sara]);
    l = {
      noAnswer: await lead("Nadeem Noanswer", ali),
      spoke: await lead("Sana Spoke", ali),
      dialled: await lead("Dawood Dialled", ali),
      moved: await lead("Mona Moved", ali),
      dropped: await lead("Rafi Removed", ali),
      byAdmin: await lead("Adil Admincall", ali),
      deleted: await lead("Dina Deleted", ali),
      saras: await lead("Saba Sara", sara),
    };
    await call(l.noAnswer, ali, "No answer", { minutes: 50 });
    await call(l.spoke, ali, "Interested", {
      minutes: 40,
      notes: "Wants a corner plot",
      tags: ["Hot lead"],
    });
    // A dial with no outcome saved.
    await t.pg.query(
      "insert into calls(lead_id,agent_id,started_at) values($1,$2,now()-interval '20 minutes')",
      [l.dialled, ali],
    );
    await call(l.moved, ali, "Busy", { minutes: 120 });
    await call(l.moved, ali, "Not interested", {
      minutes: 100,
      notes: "Budget too low",
      tags: ["Cold lead"],
    });
    await call(l.dropped, ali, "Wrong number", { minutes: 90 });
    await call(l.byAdmin, admin, "Follow-up required", { minutes: 10 });
    await call(l.deleted, ali, "No answer", { minutes: 80 });
    await call(l.saras, sara, "No answer", { minutes: 70 });
    // Mona moves to Sara, who calls and writes her own note; Rafi is left
    // with no agent; Dina is deleted.
    await t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [
      [l.moved],
      admin,
      sara,
    ]);
    await call(l.moved, sara, "Interested", {
      minutes: 5,
      notes: "Sara's private note",
      tags: ["Hot lead"],
    });
    await request(app())
      .post("/api/leads/assign-bulk")
      .set(as(admin))
      .send({ lead_ids: [l.dropped], mode: "unassign" })
      .expect(200);
    await t.pg.query("select delete_leads($1,$2,'Duplicate entry','t')", [
      [l.deleted],
      admin,
    ]);
  });

  it("puts every lead of the agent's with an outcome saved in the pipeline, latest call first; Assigned leads is unchanged", async () => {
    const res = await get("/my-leads?view=pipeline").expect(200);
    // No answer counts; a dial with no outcome does not; an
    // administrator's call on the agent's lead counts for My pipeline.
    expect(res.body.data.map((r) => r.name)).toEqual([
      "Adil Admincall",
      "Sana Spoke",
      "Nadeem Noanswer",
    ]);
    expect(res.body.pipeline_counts).toEqual({
      pipeline: 3,
      personally_contacted: 2,
    });
    const noAnswer = res.body.data.find((r) => r.id === l.noAnswer);
    expect(noAnswer).toMatchObject({
      contact: "attempted",
      last_contact_at: null,
      last_call_outcome: "No answer",
    });
    // Filters still apply.
    expect(
      (await get("/my-leads?view=pipeline&outcome=No+answer")).body.data.map(
        (r) => r.name,
      ),
    ).toEqual(["Nadeem Noanswer"]);
    // Assigned leads: every lead of Ali's, as before.
    expect((await get("/my-leads")).body.count).toBe(4);
  });

  it("lists the leads the agent called that are no longer theirs, with only the agent's own history", async () => {
    const res = await get("/my-leads/moved").expect(200);
    expect(res.body).toMatchObject({ total: 2, count: 2, page: 1 });
    expect(res.body.data.map((r) => r.name)).toEqual([
      "Rafi Removed",
      "Mona Moved",
    ]);
    const mona = res.body.data.find((r) => r.id === l.moved);
    // Ali's own latest call, temperature and note; nothing of Sara's.
    expect(mona).toMatchObject({
      calls: 2,
      last_call_outcome: "Not interested",
      temperature: "cold",
      note: "Budget too low",
    });
    for (const row of res.body.data)
      for (const key of [
        "phone",
        "masked_phone",
        "email",
        "assigned_agent",
        "owner",
        "status",
      ])
        expect(row).not.toHaveProperty(key);
    expect(JSON.stringify(res.body)).not.toContain("Sara's private note");
    // Search by name or HD number.
    expect(
      (await get("/my-leads/moved?search=rafi")).body.data.map((r) => r.name),
    ).toEqual(["Rafi Removed"]);
    const { lead_no } = await t.one("select lead_no from leads where id=$1", [
      l.moved,
    ]);
    expect(
      (await get(`/my-leads/moved?search=HD-${lead_no}`)).body.data.map(
        (r) => r.id,
      ),
    ).toEqual([l.moved]);
    // Sara has Mona now: not in her No longer yours; her own pipeline
    // shows Mona with Sara's own calls only.
    expect((await get("/my-leads/moved", sara)).body.total).toBe(0);
    const saras = (await get("/my-leads?view=pipeline", sara)).body;
    expect(saras.data.map((r) => r.name).sort()).toEqual([
      "Mona Moved",
      "Saba Sara",
    ]);
    // Refused filters, and for anyone but the agent.
    await get("/my-leads/moved?outcome=Busy").expect(400);
    await get("/my-leads/moved", admin).expect(403);
    await request(app()).get("/api/my-leads/moved").expect(401);
    await expect(
      t.pg.query("select agent_moved_leads($1,'{}'::jsonb)", [admin]),
    ).rejects.toThrow("Agent access required");
    expect(
      (
        await t.one(
          "select has_function_privilege('authenticated','public.agent_moved_leads(uuid,jsonb)','execute') a",
        )
      ).a,
    ).toBe(false);
  });
});

describe("update 093 on a database at 092, as production is", () => {
  beforeAll(async () => {
    t = await startCrmDatabase({ before: "093" });
    await resetPeople(t.pg, [admin, ali, sara]);
  }, 120000);
  afterAll(async () => {
    await t?.pg.close();
  });
  const fns = async () =>
    (
      await t.one(
        "select md5(pg_get_functiondef('public.agent_lead_list(uuid,jsonb)'::regprocedure))||md5(pg_get_functiondef('public.agent_pipeline_attribution(uuid,uuid[])'::regprocedure))||md5(pg_get_functiondef('public.agent_moved_leads(uuid,jsonb)'::regprocedure)) f",
      )
    ).f;

  it("asks for 093 first, applies once, reruns as a no-op and refuses before 092", async () => {
    expect((await get("/my-leads/moved").expect(503)).body.error).toBe(
      "This feature needs CRM database update 093 after 092.",
    );
    const sql = await readFile(migration, "utf8");
    await t.pg.exec(sql);
    expect((await get("/my-leads/moved").expect(200)).body.total).toBe(0);
    const after = await fns();
    await t.pg.exec(sql);
    expect(await fns()).toBe(after);
    const at091 = await startCrmDatabase({ before: "092" });
    try {
      await expect(at091.pg.exec(sql)).rejects.toThrow(
        "Apply CRM updates up to 092 before update 093.",
      );
    } finally {
      await at091.pg.close();
    }
  }, 180000);
});
