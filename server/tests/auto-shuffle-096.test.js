import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import { activateReceivers, resetPeople, startCrmDatabase } from "./crm-fixture.js";
import { salesRpc } from "../src/routes/sales.routes.js";
import { metaRpc } from "../src/services/meta/rpc.js";
// Update 096: Auto Shuffle settings and the Shadow Mode preview. The preview
// must never change a lead. Synthetic data only.
const admin = "96000000-0000-4000-8000-000000000001",
  ali = "96000000-0000-4000-8000-000000000002",
  sara = "96000000-0000-4000-8000-000000000003";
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
    [name, "+92308" + String(phone++).padStart(7, "0"), admin],
  );
  if (agent) await t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [[id], admin, agent]);
  return id;
}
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
    ])
      await t.pg.query(q, [id]);
  } finally {
    await t.pg.exec("set session_replication_role=origin");
  }
}
// As the agent, through the database function the follow-up route calls
// (the agent route needs PostgREST, which the test adapter is not).
async function reschedule(id, due, reason) {
  const { error } = await t.db.rpc("followup_change", {
    p_actor: ali, p_followup: id, p_data: { due_at: due }, p_reason: reason, p_note: null, p_request: "t",
  });
  expect(error).toBeFalsy();
}
const preview = async (q = "") =>
  (await api("get", "/auto-shuffle/preview" + q).expect(200)).body;
const byId = (list) => Object.fromEntries(list.map((x) => [x.lead_id, x]));
const owners = async () =>
  (await t.pg.query("select id,assigned_agent from leads order by id")).rows;

beforeAll(async () => {
  t = await startCrmDatabase();
}, 240000);
afterAll(async () => {
  await t?.pg.close();
});
beforeEach(async () => {
  await resetPeople(t.pg, [admin, ali, sara]);
  await t.pg.exec(
    "update crm_settings set work_days='{1,2,3,4,5,6,7}';delete from attendance_holidays;" +
      "update crm_private.shuffle_settings set mode='off',never_worked_days=3,interested_days=5,missed_followup_days=6," +
      "low_priority_days=2,low_priority_outcomes=array['Busy','Number off','No answer'],max_rotations=2,cooldown_hours=48," +
      "allow_previous_agents=false,daily_cap=20,workload_cap=300,receivers='[]'," +
      "contact_gap_hours=48,max_agents_contacted=3,uncalled_cap=150,agent_daily_shuffle_cap=10,total_daily_shuffle_cap=30 where id",
  );
  await activateReceivers(t.pg, admin);
});

describe("Auto Shuffle settings (096)", () => {
  it("are for administrators, have safe defaults and refuse Live unless LIVE is typed (101)", async () => {
    await api("get", "/auto-shuffle/settings", ali).expect(403);
    await api("get", "/auto-shuffle/preview", ali).expect(403);
    const s = (await api("get", "/auto-shuffle/settings").expect(200)).body;
    expect(s).toMatchObject({
      mode: "off", never_worked_days: 3, interested_days: 5, missed_followup_days: 6,
      low_priority_days: 2, max_rotations: 2, cooldown_hours: 48, allow_previous_agents: false,
    });
    expect(s.agents.map((a) => a.id).sort()).toEqual([ali, sara].sort());
    await api("put", "/auto-shuffle/settings").send({ mode: "live" }).expect(400);
    await expect(
      t.pg.query("select shuffle_settings_save($1,'{\"mode\":\"live\"}'::jsonb)", [admin]),
    ).rejects.toThrow(/^Choose Live by typing LIVE/);
  });

  it("checks receiving agents and records every change", async () => {
    // Update 099: no percentages; one sent is refused with a clear message.
    const bad = await api("put", "/auto-shuffle/settings")
      .send({ receivers: [{ agent_id: ali, percent: 60 }, { agent_id: sara, percent: 40 }] })
      .expect(400);
    expect(bad.body.error).toMatch(/no longer uses percentages/);
    await api("put", "/auto-shuffle/settings").send({ receivers: [{ agent_id: admin }] }).expect(400);
    const ok = (
      await api("put", "/auto-shuffle/settings")
        .send({ mode: "shadow", daily_cap: 5, receivers: [{ agent_id: sara }] })
        .expect(200)
    ).body;
    expect(ok).toMatchObject({ mode: "shadow", daily_cap: 5, receivers: [{ agent_id: sara }] });
    const log = await t.one("select metadata from audit_log where action='auto_shuffle.settings_saved' order by id desc limit 1");
    expect(log.metadata.before.mode).toBe("off");
    expect(log.metadata.after.mode).toBe("shadow");
  }, 30000);
});

describe("Shadow Mode preview (096)", () => {
  it("applies the four rules and every exclusion, and never changes a lead", async () => {
    const never = await lead("Never worked");
    await age(never, 10);
    const interested = await lead("Interested quiet");
    await call(interested, "Interested");
    await age(interested, 10);
    const missed = await lead("Missed follow-up");
    await call(missed, "Follow-up required", inDays(1));
    await age(missed, 10);
    const busy = await lead("Busy twice");
    await call(busy, "Busy");
    await age(busy, 5);
    const upcoming = await lead("Callback promised");
    await call(upcoming, "Follow-up required", inDays(3));
    await age(upcoming, 2); // follow-up still ahead: a customer commitment
    const wrong = await lead("Wrong number");
    await call(wrong, "Wrong number");
    await age(wrong, 10);
    const notInterested = await lead("Not interested");
    await call(notInterested, "Not interested");
    await age(notInterested, 10);
    const protectedLead = await lead("Protected");
    await call(protectedLead, "Interested", inDays(1));
    await api("post", `/leads/${protectedLead}/protect`, ali).send({}).expect(200);
    await age(protectedLead, 10);
    const blocked = await lead("Do not contact");
    await api("post", `/leads/${blocked}/do-not-contact`, ali).send({ reason: "Customer asked us to stop calling" }).expect(201);
    await age(blocked, 10);
    const cooling = await lead("Recently reassigned");
    await age(cooling, 10);
    await t.pg.query("update assignments set created_at=now() where lead_id=$1", [cooling]);
    const fresh = await lead("Fresh"); // assigned today: nothing applies

    const before = await owners();
    const assignments = (await t.one("select count(*)::int n from assignments")).n;
    const p = await preview();
    expect(p.changes_made).toBe(false);
    const moves = byId(p.would_move), excluded = byId(p.excluded);
    expect(moves[never]).toMatchObject({ rule: "never_worked", from: { id: ali }, to: { id: sara } });
    expect(moves[interested].rule).toBe("interested");
    expect(moves[missed].rule).toBe("missed_followup");
    expect(moves[busy].rule).toBe("low_priority");
    // Update 109: to another agent, until 3 have heard it.
    expect(moves[notInterested].rule).toBe("not_interested");
    expect(excluded[protectedLead]).toMatchObject({ rule: "missed_followup", reason: "protected" });
    expect(excluded[blocked]).toMatchObject({ rule: "never_worked", reason: "do_not_contact" });
    expect(excluded[cooling]).toMatchObject({ rule: "never_worked", reason: "cooldown" });
    for (const id of [upcoming, wrong, fresh]) {
      expect(moves[id]).toBeUndefined();
      expect(excluded[id]).toBeUndefined();
    }
    expect(p.totals.review).toEqual({ "Wrong number": 1 });
    expect(p.distribution.find((d) => d.agent_id === sara).projected).toBe(5);
    // Shadow Mode: nothing moved, nothing recorded.
    expect(await owners()).toEqual(before);
    expect((await t.one("select count(*)::int n from assignments")).n).toBe(assignments);
    expect(p.totals.commitments).toBe(1); // the callback promised
    // Paged lists; totals cover every lead.
    const paged = await preview("?page_size=1&move_page=2&excluded_page=3");
    expect(paged.totals).toEqual(p.totals);
    expect(paged.would_move.map((x) => x.lead_id)).toEqual([p.would_move[1].lead_id]);
    expect(paged.excluded.map((x) => x.lead_id)).toEqual([p.excluded[2].lead_id]);
    await api("get", "/auto-shuffle/preview?page_size=500").expect(400);
  }, 60000);

  it("keeps verified customer callbacks, not internal postponements", async () => {
    // An overdue follow-up postponed by the agent: the clock keeps running.
    const postponed = await lead("Postponed");
    await call(postponed, "Follow-up required", inDays(1));
    await age(postponed, 10);
    const fp = (await t.one("select id from followups where lead_id=$1", [postponed])).id;
    await reschedule(fp, inDays(5), "internal");
    // The customer asked for a later call, right after an answered call.
    const callback = await lead("Customer callback");
    await call(callback, "Follow-up required", inDays(1));
    await age(callback, 10);
    await t.pg.query(
      "insert into calls(lead_id,agent_id,status,started_at,ended_at,duration_seconds,outcome,created_at,answered,method,outcome_submitted_at)" +
        " values($1,$2,'completed',now()-interval '10 min',now()-interval '8 min',120,'Follow-up required',now()-interval '10 min',true,'manual',now())",
      [callback, ali],
    );
    const fc = (await t.one("select id from followups where lead_id=$1", [callback])).id;
    await reschedule(fc, inDays(4), "customer_requested");
    // A retry date set after an unanswered call is not a customer commitment.
    const retry = await lead("Retry later");
    await call(retry, "No answer", inDays(8));
    await age(retry, 5);
    const p = await preview();
    const moves = byId(p.would_move);
    expect(moves[postponed]).toMatchObject({ rule: "missed_followup", working_days: 8 }); // completed days (097)
    expect(moves[callback]).toBeUndefined();
    expect(byId(p.excluded)[callback]).toBeUndefined();
    expect(p.totals.commitments).toBe(1);
    expect(moves[retry].rule).toBe("low_priority");
  }, 60000);

  it("counts completed working days, with holidays and approved leave", async () => {
    const id = await lead("Calendar");
    await age(id, 12);
    await t.pg.exec(
      "update crm_settings set work_days='{1,2,3,4,5,6}';insert into attendance_holidays(holiday_date,name) values(current_date-3,'Test holiday')",
    );
    await t.pg.query(
      "insert into attendance_leave_requests(user_id,leave_type,start_date,end_date,reason,status,reviewer_id,reviewed_at) values($1,'casual',current_date-7,current_date-5,'Family event','approved',$2,now())",
      [ali, admin],
    );
    const p = await preview();
    const row = [...p.would_move, ...p.excluded].find((x) => x.lead_id === id);
    const { n } = await t.one(
      // 097: completed days only, so up to the end of yesterday.
      "select working_days_between(assigned_at,(date_trunc('day',now() at time zone 'Asia/Karachi') at time zone 'Asia/Karachi')-interval '1 second',assigned_agent) n from leads where id=$1",
      [id],
    );
    expect(n).toBeLessThan(12);
    expect(row.working_days).toBe(n);
  }, 30000);

  it("reads 1,500 synthetic leads in one pass and changes none", async () => {
    await t.pg.exec("set session_replication_role=replica");
    try {
      await t.pg.query(
        "insert into leads(name,masked_phone,source,assigned_agent,status,created_at,updated_at,assigned_at)" +
          " select 'Synthetic '||g,'+92******000','CSV',case when g%2=0 then $1::uuid else $2::uuid end,'new'," +
          "now()-make_interval(days=>g%20+1),now(),now()-make_interval(days=>g%20+1) from generate_series(1,1500) g",
        [ali, sara],
      );
      await t.pg.exec(
        "insert into assignments(lead_id,agent_id,created_at) select id,assigned_agent,assigned_at from leads where name like 'Synthetic %'",
      );
    } finally {
      await t.pg.exec("set session_replication_role=origin");
    }
    await t.pg.exec("update crm_private.shuffle_settings set workload_cap=100000,uncalled_cap=100000 where id");
    const before = await owners();
    const started = Date.now();
    const p = await preview();
    const ms = Date.now() - started;
    expect(p.totals.scanned).toBe(1500);
    expect(p.totals.would_move + p.totals.excluded).toBeLessThanOrEqual(1500);
    expect(p.totals.would_move).toBe(20); // 10 shuffled a day for each of the two agents (097)
    expect(p.would_move).toHaveLength(20);
    expect(p.excluded).toHaveLength(50);
    expect(await owners()).toEqual(before);
    expect(ms).toBeLessThan(30000);
  }, 120000);

  it("respects previous agents, leave, the daily cap and rotation limits", async () => {
    const a = await lead("A", sara);
    await t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [[a], admin, ali]); // sara had it before
    await age(a, 10);
    const b = await lead("B");
    await age(b, 10);
    const c = await lead("C");
    await age(c, 10);
    let p = await preview();
    // 097: no safe receiver goes to administrators' review.
    expect(p.for_review.find((x) => x.lead_id === a)).toMatchObject({ reason: "no_safe_receiver", detail: ["earlier_agents"] });
    await t.pg.exec("update crm_private.shuffle_settings set daily_cap=1 where id");
    p = await preview();
    expect(p.totals.would_move).toBe(1);
    expect(p.exclusion_counts).toEqual({ daily_limit: 1 }); // one over the cap waits (097)
    expect(p.totals.review).toEqual({ no_safe_receiver: 1 }); // A: only an earlier agent left
    await t.pg.exec("update crm_private.shuffle_settings set daily_cap=20,max_rotations=0 where id");
    p = await preview();
    expect(p.exclusion_counts).toEqual({ max_rotations: 3 });
    await t.pg.exec("update crm_private.shuffle_settings set max_rotations=2 where id");
    await t.pg.query(
      "insert into attendance_leave_requests(user_id,leave_type,start_date,end_date,reason,status,reviewer_id,reviewed_at) values($1,'casual',current_date-1,current_date+1,'Family event','approved',$2,now())",
      [sara, admin],
    );
    p = await preview();
    expect(p.totals.would_move).toBe(0);
    expect(p.distribution.find((d) => d.agent_id === sara).on_leave).toBe(true);
  }, 60000);
});

describe("Do Not Contact assignment refusals (096)", () => {
  it("refuses moving a blocked lead between agents, with the lead named", async () => {
    const id = await lead("Blocked");
    await api("post", `/leads/${id}/do-not-contact`, ali).send({ reason: "Customer asked us to stop calling" }).expect(201);
    const res = await api("post", "/leads/assign-selected").send({ lead_ids: [id], agent_id: sara });
    expect(res.status).toBe(200);
    expect(res.body.results[0]).toMatchObject({ result: "failed", reason: expect.stringMatching(/^HD-\d+: this customer asked not to be contacted/) });
    const direct = await t.one("select admin_assign_leads($1,$2,$3,'t') r", [[id], admin, sara]);
    expect(direct.r.results[0].reason).toMatch(/^HD-\d+: this customer asked not to be contacted/);
    expect((await t.one("select assigned_agent from leads where id=$1", [id])).assigned_agent).toBe(ali);
  }, 30000);

  it("refuses a new lead given straight to an agent with a blocked number", async () => {
    const first = await lead("First");
    const { phone: blockedPhone } = await t.one("select phone from crm_private.lead_phones where lead_id=$1", [first]);
    await api("post", `/leads/${first}/do-not-contact`, ali).send({ reason: "Customer asked us to stop calling" }).expect(201);
    await t.pg.query("update crm_private.lead_phones set phone='+923339999998' where lead_id=$1", [first]);
    await expect(
      t.pg.query("select create_lead(jsonb_build_object('name','Again','assigned_agent',$1::text),$2,$3,'fixture')", [
        sara,
        blockedPhone,
        admin,
      ]),
    ).rejects.toThrow(/asked not to be contacted/);
    expect((await t.one("select count(*)::int n from leads where name='Again'")).n).toBe(0);
  }, 30000);
});

describe("Do Not Contact records of a former employee (096)", () => {
  it("moves only those records, by an administrator, with a reason and TRANSFER, and keeps the block", async () => {
    const blocked = await lead("Blocked record");
    await api("post", `/leads/${blocked}/do-not-contact`, ali).send({ reason: "Customer asked us to stop calling" }).expect(201);
    const normal = await lead("Normal lead");
    const body = { from_agent: ali, to_agent: sara, reason: "Ali left the company on Friday", confirm: "TRANSFER" };
    // Ali still works here.
    const active = await api("post", "/dnc-custody/transfer").send(body).expect(400);
    expect(active.body.error).toMatch(/left or been disabled/);
    await t.pg.query("update profiles set active=false where id=$1", [ali]);
    await api("post", "/dnc-custody/transfer", sara).send(body).expect(403);
    await api("get", "/dnc-custody", sara).expect(403);
    await api("post", "/dnc-custody/transfer").send({ ...body, confirm: "yes" }).expect(400);
    await api("post", "/dnc-custody/transfer").send({ ...body, reason: "left" }).expect(400);
    await expect(
      t.pg.query("select dnc_custody_transfer($1,$2,$3,'Ali left the company','yes')", [admin, ali, sara]),
    ).rejects.toThrow(/Type TRANSFER/);
    await expect(
      t.pg.query("select dnc_custody_transfer($1,$2,$3,'Ali left the company','TRANSFER')", [sara, ali, sara]),
    ).rejects.toThrow();
    const overview = (await api("get", "/dnc-custody").expect(200)).body;
    expect(overview.former).toEqual([{ id: ali, name: "Ali Agent", records: 1 }]);
    expect(overview.receivers.map((r) => r.id)).toEqual([sara]);
    expect((await api("post", "/dnc-custody/transfer").send(body).expect(200)).body.transferred).toBe(1);
    // Records only: the block stays, no first-call deadline, no message to call.
    expect(
      await t.one("select assigned_agent,call_due_at,lead_contact_blocked(id) blocked from leads where id=$1", [blocked]),
    ).toEqual({ assigned_agent: sara, call_due_at: null, blocked: true });
    expect((await t.one("select assigned_agent from leads where id=$1", [normal])).assigned_agent).toBe(ali);
    expect(
      (await t.one("select reason from assignments where lead_id=$1 order by created_at desc,id desc limit 1", [blocked])).reason,
    ).toBe("dnc_custody");
    expect(
      (await t.one("select count(*)::int n from notifications where user_id=$1 and lead_id=$2", [sara, blocked])).n,
    ).toBe(0);
    expect((await t.one("select metadata from audit_log where action='dnc.custody_transferred'")).metadata).toMatchObject({
      from_agent: ali,
      to_agent: sara,
      records: 1,
      reason: "Ali left the company on Friday",
    });
    const called = await api("post", `/leads/${blocked}/calls/manual`, sara).send({
      answered: true,
      started_at: new Date(Date.now() - 5 * 60000).toISOString(),
      duration_seconds: 95,
      outcome: "Interested",
    });
    expect(called.status).toBe(409);
    // No general bypass: ordinary assignment still refuses the lead.
    await t.pg.query("update profiles set active=true where id=$1", [ali]);
    const again = (await t.one("select admin_assign_leads($1,$2,$3,'t') r", [[blocked], admin, ali])).r;
    expect(again.results[0].reason).toMatch(/^HD-\d+: this customer asked not to be contacted/);
    expect((await t.one("select assigned_agent from leads where id=$1", [blocked])).assigned_agent).toBe(sara);
  }, 60000);

  it("names every blocked lead in a Meta selection and assigns none of it", async () => {
    const [x, y, clean] = [await lead("Meta X", null), await lead("Meta Y", null), await lead("Meta clean", null)];
    for (const id of [x, y])
      await api("post", `/leads/${id}/do-not-contact`).send({ reason: "Customer asked us to stop calling" }).expect(201);
    await t.pg.exec("set session_replication_role=replica");
    try {
      await t.pg.query("update leads set meta_pending_assignment=true where id=any($1)", [[x, y, clean]]);
    } finally {
      await t.pg.exec("set session_replication_role=origin");
    }
    await expect(
      t.pg.query("select meta_assign($1,$2,$3,'t')", [admin, [x, y, clean], sara]),
    ).rejects.toThrow(/^HD-\d+: this customer asked not to be contacted \(Do Not Contact\)\. Also blocked: HD-\d+\. Remove blocked leads/);
    const left = await t.all("select assigned_agent from leads where id=any($1)", [[x, y, clean]]);
    expect(left.every((r) => r.assigned_agent === null)).toBe(true);
  }, 30000);

  it("passes the refusal through the sales and Meta wrappers instead of a generic error", async () => {
    const db = { rpc: async () => ({ error: { code: "22023", message: "HD-000042: this customer asked not to be contacted (Do Not Contact). Clear the block before giving the lead to an agent." } }) };
    for (const wrapper of [salesRpc, metaRpc])
      await expect(wrapper(db, "x", {})).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/^HD-000042: this customer asked/) });
  });
});
