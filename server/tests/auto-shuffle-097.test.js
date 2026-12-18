import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import { activateReceivers, resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 097: Auto Shuffle Phase 4A rules, Shadow Mode only. The preview must
// never change a lead. Synthetic data only.
const admin = "97000000-0000-4000-8000-000000000001",
  ali = "97000000-0000-4000-8000-000000000002",
  sara = "97000000-0000-4000-8000-000000000003",
  omar = "97000000-0000-4000-8000-000000000004";
let t,
  phone = 0;
const app = () => createApp(trustedMfaFixture(t.db));
const api = (method, path, user = admin) =>
  request(app())
    [method]("/api" + path)
    .set({ Authorization: "Bearer " + user });
const unanswered = ["No answer", "Busy", "Wrong number", "Number off"];
async function lead(name, agent = ali) {
  const { id } = await t.one(
    "select (create_lead(jsonb_build_object('name',$1::text),$2,$3,'fixture')).id",
    [name, "+92309" + String(phone++).padStart(7, "0"), admin],
  );
  if (agent) await assign(id, agent);
  return id;
}
const assign = (id, agent) => t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [[id], admin, agent]);
// As Ali, through the API (recorded in the audit log as Ali's call).
async function call(id, outcome, followUp) {
  const res = await api("post", `/leads/${id}/calls/manual`, ali).send({
    answered: !unanswered.includes(outcome),
    started_at: new Date(Date.now() - 5 * 60000).toISOString(),
    duration_seconds: unanswered.includes(outcome) ? 0 : 95,
    outcome,
    ...(followUp && { follow_up_at: followUp }),
  });
  expect(res.status).toBe(201);
  if (followUp && !res.body.followup)
    await api("post", "/followups", ali)
      .send({ lead_id: id, due_at: followUp, status: "pending", notes: "Call outcome" })
      .expect(201);
}
// A call filed under `agent`; `recorder` adds the audit entry of who logged it.
async function rawCall(id, agent, outcome, answered, recorder) {
  const { id: callId } = await t.one(
    "insert into calls(lead_id,agent_id,status,started_at,ended_at,duration_seconds,outcome,created_at,answered,method,outcome_submitted_at)" +
      " values($1,$2,$3,now(),now()+make_interval(secs=>$4::int),$4,$5,now(),$6,'manual',now()) returning id",
    [id, agent, answered ? "completed" : "failed", answered ? 60 : 0, outcome, answered],
  );
  if (recorder)
    await t.pg.query(
      "insert into audit_log(actor_id,action,entity,entity_id,request_id,metadata) values($1,'call.manual_logged','calls',$2,'t','{}')",
      [recorder, callId],
    );
}
const inDays = (d) => new Date(Date.now() + d * 86400000).toISOString();
// Moves a lead's whole history back in time (triggers off).
async function age(id, days) {
  const s = `make_interval(days=>${Number(days)})`;
  await t.pg.exec("set session_replication_role=replica");
  try {
    for (const q of [
      `update leads set assigned_at=assigned_at-${s} where id=$1`,
      `update assignments set created_at=created_at-${s} where lead_id=$1`,
      `update calls set started_at=started_at-${s},ended_at=ended_at-${s},created_at=created_at-${s} where lead_id=$1`,
      `update followups set created_at=created_at-${s},due_at=due_at-${s} where lead_id=$1`,
      `update crm_private.followup_changes set old_due_at=old_due_at-${s},new_due_at=new_due_at-${s},created_at=created_at-${s} where lead_id=$1`,
    ])
      await t.pg.query(q, [id]);
  } finally {
    await t.pg.exec("set session_replication_role=origin");
  }
}
async function deal(id, stage) {
  await t.pg.exec("set session_replication_role=replica"); // no property fixture needed
  try {
    await t.pg.query(
      "insert into deals(lead_id,property_id,agent_id,stage,expected_value) values($1,gen_random_uuid(),$2,$3,5000000)",
      [id, ali, stage],
    );
  } finally {
    await t.pg.exec("set session_replication_role=origin");
  }
}
const preview = async (q = "") => (await api("get", "/auto-shuffle/preview" + q).expect(200)).body;
const rows = (p) => Object.fromEntries([...p.would_move, ...p.excluded].map((x) => [x.lead_id, x]));
const owners = async () => (await t.pg.query("select id,assigned_agent from leads order by id")).rows;

beforeAll(async () => {
  t = await startCrmDatabase();
}, 240000);
afterAll(async () => {
  await t?.pg.close();
});
beforeEach(async () => {
  await resetPeople(t.pg, [admin, ali, sara]);
  await t.pg.query("insert into auth.users(id,email,email_confirmed_at) values($1,'omar@gmail.com',now())", [omar]);
  await t.pg.query("update profiles set active=true,role='agent',name='Omar Agent' where id=$1", [omar]);
  await t.pg.exec(
    "update crm_settings set work_days='{1,2,3,4,5,6,7}';delete from attendance_holidays;" +
      "update crm_private.shuffle_settings set mode='shadow',never_worked_days=3,interested_days=5,missed_followup_days=6," +
      "low_priority_days=2,low_priority_outcomes=array['Busy','Number off','No answer'],max_rotations=2,cooldown_hours=48," +
      "allow_previous_agents=false,daily_cap=20,workload_cap=300,receivers='[]',contact_gap_hours=48," +
      "max_agents_contacted=3,uncalled_cap=150,agent_daily_shuffle_cap=10,total_daily_shuffle_cap=30 where id",
  );
  await activateReceivers(t.pg, admin);
});

describe("Auto Shuffle rules (097)", () => {
  it("adds the contact and workload settings, checked and recorded", async () => {
    const s = (await api("get", "/auto-shuffle/settings").expect(200)).body;
    expect(s).toMatchObject({
      contact_gap_hours: 48, max_agents_contacted: 3, uncalled_cap: 150, agent_daily_shuffle_cap: 10, total_daily_shuffle_cap: 30,
    });
    const defaults = await t.all(
      "select column_name c,column_default d from information_schema.columns where table_schema='crm_private' and table_name='shuffle_settings'" +
        " and column_name in ('uncalled_cap','agent_daily_shuffle_cap','total_daily_shuffle_cap','max_agents_contacted') order by 1",
    );
    // Update 107: agents per customer and uncalled leads have no limit by
    // default, and the API ignores them (auto-shuffle-107.test.js).
    expect(defaults.map((x) => [x.c, parseInt(x.d, 10)])).toEqual([
      ["agent_daily_shuffle_cap", 10], ["max_agents_contacted", 32767], ["total_daily_shuffle_cap", 30], ["uncalled_cap", 100000],
    ]);
    await api("put", "/auto-shuffle/settings").send({ total_daily_shuffle_cap: 5001 }).expect(400);
    await api("put", "/auto-shuffle/settings").send({ agent_daily_shuffle_cap: 0 }).expect(400);
    const ok = (await api("put", "/auto-shuffle/settings").send({ agent_daily_shuffle_cap: 7 }).expect(200)).body;
    expect(ok.agent_daily_shuffle_cap).toBe(7);
    const log = await t.one("select metadata from audit_log where action='auto_shuffle.settings_saved' and metadata->>'update' is null");
    expect([log.metadata.before.agent_daily_shuffle_cap, log.metadata.after.agent_daily_shuffle_cap]).toEqual([10, 7]);
  }, 30000);

  it("keeps an Interested standing through unanswered calls, without protecting a stale lead", async () => {
    const warm = await lead("Interested, then no answer");
    await call(warm, "Interested");
    await age(warm, 1);
    await call(warm, "No answer");
    await age(warm, 3); // Interested 3 completed days ago, No answer 2
    const stale = await lead("Interested long ago");
    await call(stale, "Interested");
    await age(stale, 10);
    await call(stale, "No answer");
    await call(stale, "Busy");
    const before = await owners();
    const p = await preview();
    const r = rows(p);
    expect(r[warm]).toBeUndefined(); // no longer "low priority" after 2 days
    expect(r[stale]).toMatchObject({ rule: "interested", working_days: 9 }); // attempts do not restart it
    expect(await owners()).toEqual(before);
  }, 60000);

  it("tells a resolved follow-up from unanswered attempts", async () => {
    const resolved = await lead("Spoke after the due date");
    await call(resolved, "Follow-up required", inDays(1));
    await age(resolved, 10);
    await call(resolved, "Interested"); // reached, follow-up left open
    const attempted = await lead("Tried after the due date");
    await call(attempted, "Follow-up required", inDays(1));
    await age(attempted, 10);
    await call(attempted, "No answer");
    const r = rows(await preview());
    expect(r[resolved]).toBeUndefined();
    expect(r[attempted]).toMatchObject({ rule: "missed_followup", working_days: 8, detail: "attempted" });
  }, 60000);

  it("counts completed working days only, less the agent's approved leave", async () => {
    const two = await lead("Two completed days");
    await age(two, 3);
    const three = await lead("Three completed days");
    await age(three, 4);
    let r = rows(await preview());
    expect(r[two]).toBeUndefined();
    expect(r[three]).toMatchObject({ rule: "never_worked", working_days: 3 });
    await t.pg.query(
      "insert into attendance_leave_requests(user_id,leave_type,start_date,end_date,reason,status,reviewer_id,reviewed_at) values($1,'casual',current_date-1,current_date-1,'Family event','approved',$2,now())",
      [ali, admin],
    );
    r = rows(await preview());
    expect(r[three]).toBeUndefined();
  }, 60000);

  it("respects active deals and commitments of this assignment only", async () => {
    const active = await lead("Active deal");
    await call(active, "Interested");
    await age(active, 2);
    await deal(active, "negotiation");
    const stale = await lead("Stale deal");
    await call(stale, "Interested");
    await age(stale, 10);
    await deal(stale, "discussion");
    // Sara spoke to the customer; Ali then booked a follow-up without a call.
    const inherited = await lead("Earlier agent's call", sara);
    await rawCall(inherited, sara, "Interested", true);
    await assign(inherited, ali);
    await api("post", "/followups", ali)
      .send({ lead_id: inherited, due_at: inDays(12), status: "pending", notes: "Call back" })
      .expect(201);
    await age(inherited, 10);
    const p = await preview();
    const r = rows(p);
    expect(p.totals.active_deals).toBe(1);
    expect(r[active]).toBeUndefined();
    expect(r[stale]).toBeUndefined();
    expect(p.for_review.find((x) => x.lead_id === stale).reason).toBe("deal_stale");
    expect(p.totals.commitments).toBe(0);
    expect(r[inherited]).toMatchObject({ rule: "never_worked", to: { id: omar } });
  }, 60000);

  it("lists leads without supporting records for review, never moved", async () => {
    const noFollowup = await lead("Follow-up done, nothing booked");
    await call(noFollowup, "Follow-up required", inDays(1));
    await t.pg.query("update followups set status='completed' where lead_id=$1", [noFollowup]);
    await age(noFollowup, 5);
    const noVisit = await lead("Visit never booked");
    await rawCall(noVisit, ali, "Site visit scheduled", true, ali);
    await age(noVisit, 5);
    const noDeal = await lead("Deal never opened");
    await rawCall(noDeal, ali, "Deal discussion", true, ali);
    await age(noDeal, 5);
    const p = await preview();
    expect(p.totals.review).toEqual({ followup_missing: 1, visit_missing: 1, deal_missing: 1 });
    expect(p.totals.for_review).toBe(3);
    expect(Object.fromEntries(p.for_review.map((x) => [x.lead_id, x.reason]))).toEqual({
      [noFollowup]: "followup_missing",
      [noVisit]: "visit_missing",
      [noDeal]: "deal_missing",
    });
    expect(p.would_move).toEqual([]);
    expect(p.excluded).toEqual([]);
    const paged = await preview("?page_size=1&review_page=2");
    expect(paged.for_review.map((x) => x.lead_id)).toEqual([p.for_review[1].lead_id]);
  }, 60000);

  it("credits calls to whoever recorded them and limits contact frequency", async () => {
    // An administrator's call filed under Ali is not Ali's work.
    const adminCalled = await lead("Administrator called");
    await rawCall(adminCalled, ali, "Interested", true, admin);
    await age(adminCalled, 10);
    // ... and the customer spoke to someone today: left out for now.
    const justSpoke = await lead("Spoke today");
    await age(justSpoke, 10);
    await rawCall(justSpoke, ali, "Interested", true, admin);
    // Called by Sara, Omar and Ali already.
    const many = await lead("Many agents", sara);
    await rawCall(many, sara, "No answer", false, sara);
    await assign(many, omar);
    await rawCall(many, omar, "No answer", false, omar);
    await assign(many, ali);
    await call(many, "No answer");
    await age(many, 10);
    const p = await preview();
    const r = rows(p);
    expect(r[adminCalled].rule).toBe("never_worked");
    expect(r[justSpoke]).toMatchObject({ rule: "never_worked", reason: "recent_contact" });
    // High contact exposure: review only, never moved, history kept.
    expect(r[many]).toBeUndefined();
    expect(p.for_review.find((x) => x.lead_id === many)).toMatchObject({ reason: "high_exposure", rule: "low_priority", detail: 3 });
  }, 60000);

  it("skips receivers on leave the next work day or with too many uncalled leads", async () => {
    const id = await lead("Never worked");
    await age(id, 10);
    await lead("Omar's fresh lead", omar);
    await t.pg.query(
      "insert into attendance_leave_requests(user_id,leave_type,start_date,end_date,reason,status,reviewer_id,reviewed_at) values($1,'casual',current_date+1,current_date+1,'Family event','approved',$2,now())",
      [sara, admin],
    );
    await t.pg.exec("update crm_private.shuffle_settings set uncalled_cap=1 where id");
    const assignments = (await t.one("select count(*)::int n from assignments")).n;
    let p = await preview();
    expect(rows(p)[id]).toBeUndefined();
    expect(p.for_review.find((x) => x.lead_id === id)).toMatchObject({ reason: "no_safe_receiver", detail: ["leave", "capacity"] });
    expect(p.distribution.find((d) => d.agent_id === sara).on_leave).toBe(true);
    expect(p.distribution.find((d) => d.agent_id === omar).uncalled).toBe(1);
    await t.pg.exec("update crm_private.shuffle_settings set uncalled_cap=50 where id");
    p = await preview();
    expect(rows(p)[id]).toMatchObject({ rule: "never_worked", to: { id: omar } });
    // An agent who has left: offboarding decides, not Auto Shuffle.
    await t.pg.query("update profiles set active=false where id=$1", [ali]);
    expect(rows(await preview())[id].reason).toBe("agent_inactive");
    expect((await t.one("select count(*)::int n from assignments")).n).toBe(assignments);
  }, 60000);

  it("does not let a note alone restart the inactivity clock", async () => {
    const id = await lead("Interested, notes only");
    await call(id, "Interested");
    await age(id, 10);
    await t.pg.query("insert into notes(lead_id,agent_id,body) values($1,$2,'Customer wants a corner plot near the park, budget 2 crore')", [id, ali]);
    expect(rows(await preview())[id]).toMatchObject({ rule: "interested", working_days: 9 });
  }, 60000);

  it("plans within the pilot caps, never the overload (update 099: no percentages)", async () => {
    const ids = [];
    for (const n of [1, 2, 3, 4, 5]) {
      ids.push(await lead("Never worked " + n));
      await age(ids.at(-1), 10);
    }
    await t.pg.exec(
      "update crm_private.shuffle_settings set agent_daily_shuffle_cap=2,total_daily_shuffle_cap=3," +
        `receivers='[{"agent_id":"${sara}"},{"agent_id":"${omar}"}]' where id`,
    );
    let p = await preview();
    const to = (q) => q.would_move.map((x) => x.to.id).sort();
    const per = (q, id) => q.would_move.filter((x) => x.to.id === id).length;
    expect(p.would_move).toHaveLength(3); // all agents: 3 a day
    expect([per(p, sara), per(p, omar)].sort()).toEqual([1, 2]); // 2 each at most
    expect(p.exclusion_counts).toEqual({ daily_limit: 2 });
    // Leads already shuffled today count against both caps.
    const earlier = await lead("Shuffled earlier today", sara);
    await t.pg.query("insert into assignments(lead_id,agent_id,reason) values($1,$2,'auto_shuffle')", [earlier, sara]);
    p = await preview();
    expect(p.totals.shuffled_today).toBe(1);
    expect(p.would_move).toHaveLength(2); // 3 a day, 1 already shuffled
    expect(to(p)[0]).toBeDefined();
    expect(per(p, omar)).toBeGreaterThanOrEqual(1); // Sara has 1 uncalled already, Omar none
    // Equal shares and nothing shuffled today: the tie goes to fewer uncalled leads.
    await t.pg.query("delete from assignments where lead_id=$1 and reason='auto_shuffle'", [earlier]);
    await t.pg.exec("update crm_private.shuffle_settings set agent_daily_shuffle_cap=10,total_daily_shuffle_cap=30,receivers='[]' where id");
    await lead("Omar's fresh lead 1", omar);
    await lead("Omar's fresh lead 2", omar);
    p = await preview();
    expect(p.would_move[0].to.id).toBe(sara); // Sara 1 uncalled, Omar 2
  }, 60000);
});
