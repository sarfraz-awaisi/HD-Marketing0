import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import { activateReceivers, resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 099: Auto Shuffle without percentages (workload decides) and the
// protected pipeline's 15 completed working days. Shadow Mode only: the
// preview never moves a lead or ends a protection. Synthetic data only.
const admin = "99000000-0000-4000-8000-000000000001",
  ali = "99000000-0000-4000-8000-000000000002",
  sara = "99000000-0000-4000-8000-000000000003",
  omar = "99000000-0000-4000-8000-000000000004";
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
    [name, "+92307" + String(phone++).padStart(7, "0"), admin],
  );
  if (agent) await t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [[id], admin, agent]);
  return id;
}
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
// A call filed under Ali's lead; `recorder` is who logged it (audit log).
async function rawCall(id, agent, outcome, answered, recorder) {
  const { id: callId } = await t.one(
    "insert into calls(lead_id,agent_id,status,started_at,ended_at,duration_seconds,outcome,created_at,answered,method,outcome_submitted_at)" +
      " values($1,$2,$3,now(),now()+make_interval(secs=>$4::int),$4,$5,now(),$6,'manual',now()) returning id",
    [id, agent, answered ? "completed" : "failed", answered ? 60 : 0, outcome, answered],
  );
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
      `update crm_private.lead_protections set assigned_at=assigned_at-${s},created_at=created_at-${s} where lead_id=$1`,
      `update notes set created_at=created_at-${s} where lead_id=$1`,
    ])
      await t.pg.query(q, [id]);
  } finally {
    await t.pg.exec("set session_replication_role=origin");
  }
}
async function insertReplica(sql, args) {
  await t.pg.exec("set session_replication_role=replica"); // no property fixture needed
  try {
    await t.pg.query(sql, args);
  } finally {
    await t.pg.exec("set session_replication_role=origin");
  }
}
// Interested, with a follow-up as the next step, then added to Ali's pipeline.
async function protectedLead(name, followUpDays = 1) {
  const id = await lead(name);
  await call(id, "Interested", inDays(followUpDays));
  await api("post", `/leads/${id}/protect`, ali).send({}).expect(200);
  return id;
}
const preview = async (q = "") => (await api("get", "/auto-shuffle/preview" + q).expect(200)).body;
const byId = (list) => Object.fromEntries(list.map((x) => [x.lead_id, x]));
const md5 = (s) => createHash("md5").update(s).digest("hex");
const snapshot = async () =>
  (
    await t.pg.query(
      "select (select string_agg(id||':'||coalesce(assigned_agent::text,'-'),',' order by id) from leads) owners," +
        "(select count(*)::int from assignments) assignments," +
        "(select count(*)::int from crm_private.lead_protections where ended_at is null) open_protections," +
        "(select count(*)::int from crm_private.lead_protection_events) events",
    )
  ).rows[0];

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
    "update crm_settings set work_days='{1,2,3,4,5,6,7}';delete from attendance_holidays;delete from employee_shifts;" +
      "update crm_private.shuffle_settings set mode='shadow',never_worked_days=3,interested_days=5,missed_followup_days=6," +
      "low_priority_days=2,low_priority_outcomes=array['Busy','Number off','No answer'],max_rotations=2,cooldown_hours=48," +
      "allow_previous_agents=false,daily_cap=20,workload_cap=300,receivers='[]',contact_gap_hours=48," +
      "max_agents_contacted=3,uncalled_cap=150,agent_daily_shuffle_cap=10,total_daily_shuffle_cap=30,protected_inactive_days=15 where id",
  );
  await activateReceivers(t.pg, admin);
});

describe("Auto Shuffle settings without percentages (099)", () => {
  it("keeps receiving agents, refuses percentages and checks the protected days", async () => {
    const s = (await api("get", "/auto-shuffle/settings").expect(200)).body;
    expect(s.protected_inactive_days).toBe(15);
    const d = await t.one(
      "select column_default d from information_schema.columns where table_schema='crm_private' and table_name='shuffle_settings' and column_name='protected_inactive_days'",
    );
    expect(parseInt(d.d, 10)).toBe(15);
    // Percentages are refused with a clear message, through the API and in the database.
    const refused = await api("put", "/auto-shuffle/settings")
      .send({ receivers: [{ agent_id: sara, percent: 60 }, { agent_id: omar, percent: 40 }] })
      .expect(400);
    expect(refused.body.error).toBe(
      "Choose receiving agents only: Auto Shuffle no longer uses percentages (it follows each agent's workload).",
    );
    await expect(
      t.pg.query(`select shuffle_settings_save($1,'{"receivers":[{"agent_id":"${sara}","percent":7}]}'::jsonb)`, [admin]),
    ).rejects.toThrow(/no longer uses percentages/);
    expect((await t.one("select receivers from crm_private.shuffle_settings")).receivers).toEqual([]);
    const ok = (
      await api("put", "/auto-shuffle/settings").send({ receivers: [{ agent_id: sara }, { agent_id: omar }] }).expect(200)
    ).body;
    expect(ok.receivers).toEqual([{ agent_id: sara }, { agent_id: omar }]);
    // Agents only, each once, active agents.
    expect((await api("put", "/auto-shuffle/settings").send({ receivers: [{ agent_id: admin }] }).expect(400)).body.error).toMatch(
      /active agents, each once/,
    );
    await api("put", "/auto-shuffle/settings").send({ receivers: [{ agent_id: sara }, { agent_id: sara }] }).expect(400);
    await api("put", "/auto-shuffle/settings").send({ receivers: [{ agent_id: sara, share: 5 }] }).expect(400);
    // The protected days: 15 at least (the decided minimum), 60 at most.
    await api("put", "/auto-shuffle/settings").send({ protected_inactive_days: 14 }).expect(400);
    await api("put", "/auto-shuffle/settings").send({ protected_inactive_days: 61 }).expect(400);
    await expect(
      t.pg.query(`select shuffle_settings_save($1,'{"protected_inactive_days":10}'::jsonb)`, [admin]),
    ).rejects.toThrow(/protected_inactive_days/);
    expect((await api("put", "/auto-shuffle/settings").send({ protected_inactive_days: 20 }).expect(200)).body.protected_inactive_days).toBe(20);
    const log = await t.one("select metadata from audit_log where action='auto_shuffle.settings_saved' order by id desc limit 1");
    expect([log.metadata.before.protected_inactive_days, log.metadata.after.protected_inactive_days]).toEqual([15, 20]);
    // Auto Assignment's percentages are a separate setting and stay as they are.
    expect((await t.one("select to_regclass('crm_private.auto_assign_settings') is not null ok")).ok).toBe(true);
  }, 60000);
});

describe("Workload-aware receivers (099)", () => {
  it("prefers the fewest uncalled, then received today, then open leads, and explains each choice", async () => {
    const moving = [];
    for (const n of [1, 2, 3, 4]) {
      moving.push(await lead("Never worked " + n));
      await age(moving.at(-1), 10);
    }
    // Omar holds 2 uncalled leads received yesterday; Sara has none.
    for (const n of [1, 2]) await age(await lead("Omar's lead " + n, omar), 1);
    await t.pg.exec(`update crm_private.shuffle_settings set receivers='[{"agent_id":"${sara}"},{"agent_id":"${omar}"}]' where id`);
    const p = await preview();
    const to = Object.fromEntries(p.would_move.map((m) => [m.lead_id, m]));
    // Sara 0 uncalled, Sara 1, then tied at 2: Omar has received none today.
    expect(moving.map((id) => to[id].to.id)).toEqual([sara, sara, omar, sara]);
    expect(to[moving[2]].basis).toEqual({ uncalled: 2, received_today: 0, open_leads: 2 });
    expect(to[moving[0]].basis).toEqual({ uncalled: 0, received_today: 0, open_leads: 0 });
    expect(p.distribution.every((d) => !("percent" in d) && "day_off" in d)).toBe(true);
    expect(p.distribution.map((d) => d.agent_id).sort()).toEqual([omar, sara].sort());
  }, 60000);

  it("breaks a full tie by a fixed per-lead order, without favouring one agent", async () => {
    const ids = [];
    for (let n = 0; n < 10; n++) {
      ids.push(await lead("Tie " + n));
      await age(ids.at(-1), 10);
    }
    const p = await preview();
    const first = p.would_move[0];
    const expected = [sara, omar].sort((a, b) => (md5(first.lead_id + a) < md5(first.lead_id + b) ? -1 : 1))[0];
    expect(first.to.id).toBe(expected);
    const count = (id) => p.would_move.filter((m) => m.to.id === id).length;
    expect([count(sara), count(omar)]).toEqual([5, 5]);
    // The same data gives the same plan.
    expect((await preview()).would_move).toEqual(p.would_move);
  }, 60000);

  // Update 103 (owner, 2026-12-12): a receiver's own schedule no longer
  // stops Auto Shuffle; on a run day every ticked receiver can get leads.
  it("still offers leads to an agent who works only on Sundays (update 103)", async () => {
    const id = await lead("Never worked");
    await age(id, 10);
    await t.pg.query(
      "insert into employee_shifts(user_id,effective_from,follows_company,label,shift_start,shift_end,work_days,grace_minutes,created_by,reason)" +
        " values($1,current_date-30,false,'Sundays only','10:00','18:00','{7}',15,$2,'Weekend agent test')",
      [sara, admin],
    );
    await t.pg.exec(`update crm_private.shuffle_settings set receivers='[{"agent_id":"${sara}"}]' where id`);
    // Whatever today is: either today (a CRM work day here) or the next work day is not a Sunday.
    const p = await preview();
    expect(p.distribution.find((d) => d.agent_id === sara).day_off).toBe(true);
    expect(byId(p.would_move)[id].to.id).toBe(sara);
    expect(p.for_review.some((r) => r.lead_id === id)).toBe(false);
  }, 60000);

  it("no longer skips a receiver whose own schedule has the next work day off (update 103)", async () => {
    const id = await lead("Never worked");
    await age(id, 10);
    const next = (await t.one("select extract(isodow from (now() at time zone 'Asia/Karachi')::date+1)::int d")).d;
    const days = [1, 2, 3, 4, 5, 6, 7].filter((d) => d !== next);
    await t.pg.query(
      "insert into employee_shifts(user_id,effective_from,follows_company,label,shift_start,shift_end,work_days,grace_minutes,created_by,reason)" +
        " values($1,current_date-30,false,'Own days','10:00','18:00',$2,15,$3,'Weekly day off test')",
      [sara, days, admin],
    );
    await t.pg.exec(`update crm_private.shuffle_settings set receivers='[{"agent_id":"${sara}"}]' where id`);
    const p = await preview();
    expect(p.distribution.find((d) => d.agent_id === sara)).toMatchObject({ day_off: true, on_leave: false });
    expect(byId(p.would_move)[id].to.id).toBe(sara);
    expect(p.for_review.some((r) => r.lead_id === id)).toBe(false);
  }, 60000);
});

describe("Commitments the CRM cannot back (099)", () => {
  it("lists far-off, often-moved and unsupported commitments for review, cancelling nothing", async () => {
    // A customer callback 10 days ahead, agreed on an answered call: kept.
    const genuine = await lead("Callback in 10 days");
    await call(genuine, "Follow-up required", inDays(10));
    await age(genuine, 4);
    // The same, 45 days ahead: kept with its agent, but an administrator sees it.
    const distant = await lead("Callback in 45 days");
    await call(distant, "Follow-up required", inDays(45));
    // A visit booked with no answered call of this assignment.
    const unsupported = await lead("Visit, never spoken to");
    await age(unsupported, 10);
    await insertReplica(
      "insert into visits(lead_id,property_id,agent_id,scheduled_at,status) values($1,gen_random_uuid(),$2,now()+interval '3 days','scheduled')",
      [unsupported, ali],
    );
    // A visit after a real call, its date changed three times.
    const moved = await lead("Visit moved again and again");
    await call(moved, "Interested");
    await age(moved, 8);
    await t.pg.exec("set session_replication_role=replica"); // no property fixture needed
    let visitId;
    try {
      visitId = (
        await t.one(
          "insert into visits(lead_id,property_id,agent_id,scheduled_at,status) values($1,gen_random_uuid(),$2,now()+interval '5 days','scheduled') returning id",
          [moved, ali],
        )
      ).id;
    } finally {
      await t.pg.exec("set session_replication_role=origin");
    }
    for (let i = 0; i < 3; i++)
      await t.pg.query(
        "insert into audit_log(actor_id,action,entity,entity_id,request_id,metadata) values($1,'update','visits',$2,'t','{\"fields\":[\"scheduled_at\"]}')",
        [ali, visitId],
      );
    const pending = async () => (await t.one("select count(*)::int n from followups where status='pending'")).n;
    const before = [await pending(), (await t.one("select count(*)::int n from visits where status='scheduled'")).n];
    const p = await preview();
    const review = byId(p.for_review);
    expect(p.totals.commitments).toBe(1); // only the genuine callback
    expect(review[genuine]).toBeUndefined();
    expect(review[distant]).toMatchObject({ reason: "commitment_distant" });
    expect(review[unsupported]).toMatchObject({ reason: "commitment_unsupported" });
    expect(review[moved]).toMatchObject({ reason: "commitment_postponed" });
    for (const id of [genuine, distant, unsupported, moved]) expect(byId(p.would_move)[id]).toBeUndefined();
    // Nothing cancelled.
    expect([await pending(), (await t.one("select count(*)::int n from visits where status='scheduled'")).n]).toEqual(before);
  }, 60000);

  it("respects a protected lead's far-off callback until its protected days are reached", async () => {
    const early = await protectedLead("Protected, callback in 60 days", 60);
    await age(early, 10);
    const late = await protectedLead("Protected 19 days, callback in 60 days", 60);
    await age(late, 20);
    const p = await preview();
    const prot = byId(p.protected_leads);
    expect(prot[early]).toBeUndefined(); // in time: protected, not listed
    expect(prot[late]).toMatchObject({ state: "review", detail: "commitment_distant", working_days: 19 });
    expect(byId(p.for_review)[late]).toMatchObject({ reason: "commitment_distant", protected: true });
    expect(byId(p.would_move)[late]).toBeUndefined();
  }, 60000);
});

describe("Protected pipeline: 15 completed working days (099)", () => {
  it("shows each state and moves nothing", async () => {
    const active = await protectedLead("Protected 9 days");
    await age(active, 10); // 9 completed working days
    const approaching = await protectedLead("Protected 13 days");
    await age(approaching, 14);
    const reached = await protectedLead("Protected 15 days");
    await age(reached, 16);
    const noted = await protectedLead("Notes only");
    await age(noted, 16);
    await api("post", "/notes", ali).send({ lead_id: noted, body: "Customer still thinking about the corner plot near the park" }).expect(201);
    const tried = await protectedLead("Unanswered calls only");
    await age(tried, 16);
    await call(tried, "No answer");
    const spoke = await protectedLead("Agent spoke today");
    await age(spoke, 16);
    await call(spoke, "Interested");
    const adminSpoke = await protectedLead("Administrator spoke today");
    await age(adminSpoke, 16);
    await rawCall(adminSpoke, ali, "Interested", true, admin);
    const otherSpoke = await protectedLead("Another agent spoke today");
    await age(otherSpoke, 16);
    await rawCall(otherSpoke, sara, "Interested", true, sara);
    const before = await snapshot();
    const p = await preview();
    expect(await snapshot()).toEqual(before);
    expect(p.changes_made).toBe(false);
    const prot = byId(p.protected_leads);
    const moves = byId(p.would_move);
    expect(p.protected).toMatchObject({ after_days: 15, approaching_from: 12, total: 8 });
    // In time: kept out as "protected", exactly as before 099.
    expect(prot[active]).toBeUndefined();
    expect(byId(p.excluded)[active]).toMatchObject({ reason: "protected", rule: "missed_followup" });
    expect(prot[approaching]).toMatchObject({ state: "approaching", working_days: 13 });
    expect(moves[approaching]).toBeUndefined();
    // Reached: planned like any other lead, within every limit.
    expect(prot[reached]).toMatchObject({ state: "eligible", working_days: 15 });
    expect(moves[reached]).toMatchObject({ rule: "protected_inactive", working_days: 15, from: { id: ali } });
    expect(prot[reached].to.id).toBe(moves[reached].to.id);
    // A note or an unanswered call does not restart the clock.
    expect(prot[noted]).toMatchObject({ state: "eligible", working_days: 15 });
    expect(prot[tried]).toMatchObject({ state: "eligible", working_days: 15 });
    // An answered call by the agent or an administrator does.
    expect(prot[spoke]).toBeUndefined();
    expect(prot[adminSpoke]).toBeUndefined();
    // Another agent's call is not this assignment's contact, but the customer
    // was just spoken to: it waits.
    expect(prot[otherSpoke]).toMatchObject({ state: "waiting", detail: "recent_contact", working_days: 15 });
    expect(p.protected.states).toMatchObject({ active: 3, approaching: 1, eligible: 3, waiting: 1 });
    expect(p.rule_counts.protected_inactive).toBe(3);
  }, 60000);

  it("keeps commitments, deals and administrators' decisions; sends the rest for review", async () => {
    const promise = await protectedLead("Customer callback ahead", 30); // agreed on an answered call
    await age(promise, 20);
    const visit = await protectedLead("Visit booked");
    await age(visit, 20);
    await insertReplica(
      "insert into visits(lead_id,property_id,agent_id,scheduled_at,status) values($1,gen_random_uuid(),$2,now()+interval '2 days','scheduled')",
      [visit, ali],
    );
    const dealFresh = await protectedLead("Deal in time");
    await age(dealFresh, 10);
    await insertReplica("insert into deals(lead_id,property_id,agent_id,stage,expected_value) values($1,gen_random_uuid(),$2,'negotiation',5000000)", [dealFresh, ali]);
    const dealStale = await protectedLead("Deal gone quiet");
    await age(dealStale, 20);
    await insertReplica("insert into deals(lead_id,property_id,agent_id,stage,expected_value) values($1,gen_random_uuid(),$2,'discussion',5000000)", [dealStale, ali]);
    const kept = await protectedLead("Kept by the owner");
    await age(kept, 20);
    const pid = (await t.one("select id from crm_private.lead_protections where lead_id=$1 and ended_at is null", [kept])).id;
    await api("post", `/protections/${pid}/review`).send({ action: "keep", reason: "Customer is abroad until next month" }).expect(200);
    const unverified = await protectedLead("Follow-up the customer never agreed to");
    await age(unverified, 20);
    await api("post", "/followups", ali).send({ lead_id: unverified, due_at: inDays(3), status: "pending", notes: "Try again" }).expect(201);
    const notInterested = await protectedLead("Said not interested");
    await call(notInterested, "Not interested");
    await age(notInterested, 20);
    const before = await snapshot();
    const p = await preview();
    expect(await snapshot()).toEqual(before);
    const prot = byId(p.protected_leads);
    expect(prot[promise]).toMatchObject({ state: "blocked", detail: "commitment" });
    expect(prot[visit]).toMatchObject({ state: "blocked", detail: "commitment" });
    expect(prot[dealFresh]).toMatchObject({ state: "blocked", detail: "deal" });
    expect(prot[dealStale]).toMatchObject({ state: "review", detail: "deal_stale" });
    expect(prot[kept]).toMatchObject({ state: "kept" });
    expect(prot[kept].detail).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(prot[unverified]).toMatchObject({ state: "review", detail: "followup_unverified" });
    expect(prot[notInterested]).toMatchObject({ state: "review", detail: "Not interested", working_days: 19 });
    const review = byId(p.for_review);
    for (const id of [dealStale, unverified, notInterested])
      expect(review[id]).toMatchObject({ protected: true, rule: "protected_inactive" });
    for (const id of [promise, visit, dealFresh, dealStale, kept, unverified, notInterested]) {
      expect(byId(p.would_move)[id]).toBeUndefined();
    }
    expect(p.protected.states).toMatchObject({ blocked: 3, kept: 1, review: 3, eligible: 0 });
    // Paged like the other lists.
    const paged = await preview("?page_size=1&protected_page=2");
    expect(paged.protected_leads.map((x) => x.lead_id)).toEqual([p.protected_leads[1].lead_id]);
    expect(paged.protected.listed).toBe(p.protected.listed);
  }, 60000);

  it("respects Do Not Contact, an agent who has left, team boundaries and contact exposure", async () => {
    // Exposure: three agents have called the customer.
    const exposed = await protectedLead("Called by many");
    await rawCall(exposed, sara, "No answer", false, sara);
    await rawCall(exposed, omar, "No answer", false, omar);
    await age(exposed, 20);
    // Team: no other member to receive it.
    const team = await protectedLead("Team lead, no other member");
    await age(team, 20);
    const { id: teamId } = await t.one("insert into teams(name,created_by) values('Solo team',$1) returning id", [admin]);
    await t.pg.query("insert into team_members(team_id,agent_id,added_by) values($1,$2,$3)", [teamId, ali, admin]);
    await insertReplica("update leads set team_id=$1 where id=$2", [teamId, team]);
    let p = await preview();
    let prot = byId(p.protected_leads);
    expect(prot[exposed]).toMatchObject({ state: "review", detail: "high_exposure" });
    expect(prot[team]).toMatchObject({ state: "review", detail: "no_safe_receiver" });
    expect(byId(p.for_review)[team]).toMatchObject({ reason: "no_safe_receiver", detail: ["team_only"], protected: true });
    // Do Not Contact ends the protection (095) and comes first.
    await api("post", `/leads/${exposed}/do-not-contact`, ali).send({ reason: "Customer asked us to stop calling" }).expect(201);
    // An agent who has left: offboarding decides.
    await t.pg.query("update profiles set active=false where id=$1", [ali]);
    p = await preview();
    prot = byId(p.protected_leads);
    expect(prot[exposed]).toBeUndefined();
    expect(prot[team]).toMatchObject({ state: "excluded", detail: "agent_inactive" });
    expect(p.would_move).toEqual([]);
  }, 60000);
});
