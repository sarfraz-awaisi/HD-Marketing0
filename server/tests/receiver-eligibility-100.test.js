import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { autoAssignLeads } from "../src/jobs/autoAssignLeads.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import { digest } from "../src/services/accountsSecurity.js";
import { resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 100: who may receive leads automatically (one policy, each
// system's thresholds), administrators' exceptions, Auto Assignment's
// limits and waiting leads, and Auto Shuffle's receivers. Synthetic data
// only; Pakistan days throughout.
const admin = "10000000-0000-4000-8000-000000000001",
  ali = "10000000-0000-4000-8000-000000000002",
  sara = "10000000-0000-4000-8000-000000000003",
  omar = "10000000-0000-4000-8000-000000000004",
  zara = "10000000-0000-4000-8000-000000000005";
let t,
  phone = 0;
const app = () => createApp(trustedMfaFixture(t.db));
const api = (method, path, user = admin) =>
  request(app())
    [method]("/api" + path)
    .set({ Authorization: "Bearer " + user });
const PK = 5 * 3600000;
const pkToday = () => new Date(Date.now() + PK).toISOString().slice(0, 10);
// The time `h` o'clock Pakistan, `n` days before the Pakistan day `base`.
const pkAt = (n, h = 12, base = pkToday()) => {
  const d = new Date(base + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() - n);
  return new Date(d.getTime() + h * 3600000 - PK).toISOString();
};
const pkDate = (n, base = pkToday()) => pkAt(n, 12, base).slice(0, 10);
async function replica(fn) {
  await t.pg.exec("set session_replication_role=replica");
  try {
    return await fn();
  } finally {
    await t.pg.exec("set session_replication_role=origin");
  }
}
// fn with the receiving limits switched off, then as they were.
async function withoutLimits(fn) {
  const { protection } = await t.one(
    "select protection from crm_private.auto_assign_settings where id",
  );
  await t.pg.query(
    "update crm_private.auto_assign_settings set protection=false where id",
  );
  try {
    return await fn();
  } finally {
    await t.pg.query(
      "update crm_private.auto_assign_settings set protection=$1 where id",
      [protection],
    );
  }
}
// n unassigned leads, oldest first, made `ago` before now; or given to
// `agent` at `at` (an ISO time), as their history.
async function leads(n, { agent = null, at = null, ago = "1 hour" } = {}) {
  const ids = (
    await t.all(
      "select (create_lead(jsonb_build_object('name','Buyer '||($3::int+i)),'+92308'||lpad(($3::int+i)::text,7,'0'),$1,'fixture')).id from generate_series(1,$2::int) i order by i",
      [admin, n, phone],
    )
  ).map((r) => r.id);
  phone += n;
  await t.pg.query(
    "update leads l set created_at=now()-$2::interval-((cardinality($1::uuid[])-x.n)*interval '1 microsecond') from unnest($1::uuid[]) with ordinality x(id,n) where l.id=x.id",
    [ids, ago],
  );
  if (agent) {
    // The past being set up: given with the receiving limits off (they
    // decide who may receive now, not what an agent already had).
    await withoutLimits(() =>
      t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [
        ids,
        admin,
        agent,
      ]),
    );
    if (at)
      await replica(async () => {
        await t.pg.query(
          "update leads set created_at=$2::timestamptz-interval '1 hour',assigned_at=$2 where id=any($1)",
          [ids, at],
        );
        await t.pg.query(
          "update assignments set created_at=$2 where lead_id=any($1)",
          [ids, at],
        );
      });
  }
  return ids;
}
// A call outcome saved at `at`, logged by `recorder` (audit log).
async function outcome(
  agent,
  at,
  lead,
  { recorder = agent, text = "No answer" } = {},
) {
  await replica(async () => {
    const { id } = await t.one(
      "insert into calls(lead_id,agent_id,status,started_at,ended_at,duration_seconds,outcome,created_at,answered,method,outcome_submitted_at)" +
        " values($1,$2,'failed',$3,$3,0,$4,$3,false,'manual',$3) returning id",
      [lead, agent, at, text],
    );
    await t.pg.query(
      "insert into audit_log(actor_id,action,entity,entity_id,request_id,metadata,created_at) values($1,'call.manual_logged','calls',$2,'t','{}',$3)",
      [recorder, id, at],
    );
  });
}
// Leads since `since` days ago, and a saved outcome on each of `days`
// (days before `base`, at noon).
async function history(agent, { since = 20, days = [], base, recorder } = {}) {
  const [id] = await leads(1, { agent, at: pkAt(since, 10, base) });
  for (const d of days)
    await outcome(agent, pkAt(d, 12, base), id, { recorder });
  return id;
}
async function checkIn(user, day) {
  await replica(() =>
    t.pg.query(
      "insert into attendance_records(user_id,attendance_date,policy_id,shift_start,shift_end,grace_minutes,check_in_at,state,punctuality) values($1,$2::date,gen_random_uuid(),'10:00','18:00',15,($2::date+time '10:00') at time zone 'Asia/Karachi','checked_in','on_time')",
      [user, day],
    ),
  );
}
async function leave(user, from, to) {
  await t.pg.query(
    "insert into attendance_leave_requests(user_id,leave_type,start_date,end_date,reason,status,reviewer_id,reviewed_at) values($1,'casual',$2,$3,'Family event','approved',$4,now())",
    [user, from, to, admin],
  );
}
// Days as YYYY-MM-DD (the in-memory database gives dates as Date objects).
const days = (r) =>
  Object.fromEntries(
    Object.entries(r).map(([k, v]) => [
      k,
      v instanceof Date && !k.endsWith("_until")
        ? v.toISOString().slice(0, 10)
        : v,
    ]),
  );
const elig = async (purpose, agents, now = null) =>
  Object.fromEntries(
    (
      await t.all("select * from receiver_eligibility($1,$2::uuid[],$3)", [
        purpose,
        agents,
        now,
      ])
    ).map((r) => [r.agent_id, days(r)]),
  );
// Auto Assignment, as 091's tests.
const status = async () =>
  (await api("get", "/leads/auto-assign").expect(200)).body;
const shares = (list) =>
  list.map(([agent_id, percent]) => ({ agent_id, percent }));
async function save(values, capacity) {
  const s = await status();
  return (
    await api("put", "/leads/auto-assign")
      .send({
        version: s.version,
        state: "on",
        batch_size: 10,
        scope: "backlog",
        agents: shares([
          [ali, 50],
          [sara, 50],
        ]),
        ...values,
        ...(capacity && {
          capacity: {
            protection: true,
            uncalled_cap: 150,
            open_cap: 300,
            daily_cap: 50,
            ...capacity,
          },
        }),
      })
      .expect(200)
  ).body;
}
const job = () => autoAssignLeads(t.db);
const owners = async (ids) =>
  (
    await t.all("select assigned_agent a from leads where id=any($1)", [ids])
  ).reduce(
    (m, r) => ({ ...m, [r.a ?? "none"]: (m[r.a ?? "none"] || 0) + 1 }),
    {},
  );
// Everyone below has worked on 3 of their last 5 days (and yesterday):
// eligible for both systems, unless a test changes it.
async function activeAgents(...ids) {
  for (const id of ids) await history(id, { days: [1, 2, 3] });
}

beforeAll(async () => {
  t = await startCrmDatabase();
}, 240000);
afterAll(async () => {
  await t?.pg.close();
});
beforeEach(async () => {
  await resetPeople(t.pg, [admin, ali, sara]);
  for (const [id, email, name] of [
    [omar, "omar@gmail.com", "Omar Agent"],
    [zara, "zara@gmail.com", "Zara Agent"],
  ]) {
    await t.pg.query(
      "insert into auth.users(id,email,email_confirmed_at) values($1,$2,now())",
      [id, email],
    );
    await t.pg.query(
      "update profiles set active=true,role='agent',name=$2 where id=$1",
      [id, name],
    );
  }
  // Every day a CRM work day (no Sunday surprises) unless a test says so;
  // everyone joined long ago unless a test says so.
  await t.pg.exec(
    "update crm_settings set work_days='{1,2,3,4,5,6,7}';delete from attendance_holidays;delete from employee_shifts;" +
      "delete from attendance_leave_requests;delete from attendance_records;" +
      "update profiles set created_at=now()-interval '90 days',joined_on=null where id is not null;" +
      "insert into crm_private.auto_assign_settings(id) values(true) on conflict do nothing;" +
      "update crm_private.auto_assign_settings set version=0,state='off',batch_size=10,scope='new',active_since=null,updated_by=null,failures=0," +
      "last_error=null,last_error_at=null,last_batch_at=null,protection=true,uncalled_cap=150,open_cap=300,daily_cap=50,held_reason=null,held_since=null where id;" +
      "delete from crm_private.auto_assign_rules where agent_id is not null;delete from crm_private.auto_assign_batches where id is not null;" +
      "update crm_private.shuffle_settings set mode='shadow',never_worked_days=3,interested_days=5,missed_followup_days=6," +
      "low_priority_days=2,low_priority_outcomes=array['Busy','Number off','No answer'],max_rotations=2,cooldown_hours=48," +
      "allow_previous_agents=false,daily_cap=20,workload_cap=300,receivers='[]',contact_gap_hours=48," +
      "max_agents_contacted=3,uncalled_cap=150,agent_daily_shuffle_cap=10,total_daily_shuffle_cap=30,protected_inactive_days=15 where id",
  );
  await t.pg.query(
    "update leads set deleted_at=now(),deleted_by=$1,delete_reason='Earlier test',deleted_batch=gen_random_uuid() where deleted_at is null",
    [admin],
  );
});

describe("The receiving policy (100)", () => {
  it("3 of the last 5 working days and yesterday: eligible for both; fewer or not yesterday: not, with the reason", async () => {
    await history(ali, { days: [1, 2, 3] });
    await history(sara, { days: [1, 3, 5] });
    await history(omar, { days: [1, 2] });
    await history(zara, { days: [2, 3, 4] });
    const a = await elig("assign", [ali, sara, omar, zara]);
    const s = await elig("shuffle", [ali, sara, omar, zara]);
    expect(a[ali]).toMatchObject({
      eligible: true,
      reasons: [],
      window_days: 5,
      active_days: 3,
      required_days: 3,
      recent: true,
    });
    expect(s[ali]).toMatchObject({ eligible: true, reasons: [] });
    expect(a[sara].eligible && s[sara].eligible).toBe(true);
    expect(a[omar]).toMatchObject({
      eligible: false,
      reasons: ["inactive"],
      active_days: 2,
    });
    expect(s[omar].reasons).toEqual(["inactive"]);
    // Missed yesterday: not recent, until a saved outcome today or a check-in.
    expect(a[zara]).toMatchObject({
      eligible: false,
      reasons: ["not_recent"],
      previous_day: pkDate(1),
    });
    await checkIn(zara, pkDate(1));
    expect((await elig("assign", [zara]))[zara]).toMatchObject({
      eligible: true,
      recent: true,
    });
  }, 60000);

  it("an agent inactive for 7 working days receives nothing and is never deactivated", async () => {
    await history(ali, { since: 30, days: [8, 9, 10, 11, 12] });
    const a = await elig("assign", [ali]);
    expect(a[ali]).toMatchObject({
      eligible: false,
      reasons: ["inactive", "not_recent"],
      active_days: 0,
      window_days: 5,
    });
    expect((await elig("shuffle", [ali]))[ali].reasons).toEqual([
      "inactive",
      "not_recent",
    ]);
    await save({ agents: shares([[ali, 100]]) });
    const ids = await leads(10);
    expect(await job()).toMatchObject({ status: "held", assigned: 0 });
    expect(await owners(ids)).toEqual({ none: 10 });
    expect(
      await t.one("select active,deleted_at from profiles where id=$1", [ali]),
    ).toEqual({ active: true, deleted_at: null });
  }, 60000);

  it("a new hire with no leads can receive first leads (Auto Assignment only); an old account with no history cannot", async () => {
    await t.pg.query(
      "update profiles set created_at=now(),joined_on=null where id=$1",
      [zara],
    );
    await t.pg.query("update profiles set joined_on=$2 where id=$1", [
      omar,
      pkDate(20),
    ]);
    const a = await elig("assign", [zara, omar]);
    expect(a[zara]).toMatchObject({
      eligible: true,
      reasons: [],
      new_hire: true,
      window_days: 0,
    });
    expect(a[omar]).toMatchObject({
      eligible: false,
      reasons: ["no_history", "not_recent"],
      new_hire: false,
    });
    expect((await elig("shuffle", [zara]))[zara]).toMatchObject({
      eligible: false,
      reasons: ["no_history", "not_recent"],
      new_hire: false,
    });
  }, 60000);

  it("a new hire becomes eligible as they work: at most 2 missed days of those they had leads, then 3 of 5 for Auto Shuffle", async () => {
    await t.pg.query(
      "update profiles set created_at=now()-interval '5 days' where id=$1",
      [zara],
    );
    const [id] = await leads(1, { agent: zara, at: pkAt(2, 10) });
    // Leads from 2 days ago: yesterday counts, missed; nothing today.
    expect((await elig("assign", [zara]))[zara]).toMatchObject({
      reasons: ["not_recent"],
      window_days: 1,
      required_days: 0,
    });
    await outcome(zara, new Date().toISOString(), id);
    expect((await elig("assign", [zara]))[zara]).toMatchObject({
      eligible: true,
      active_today: true,
    });
    expect((await elig("shuffle", [zara]))[zara]).toMatchObject({
      eligible: false,
      reasons: ["inactive"],
      required_days: 3,
    });
    // Three more working days with leads, worked on each.
    await t.pg.query("update assignments set created_at=$2 where lead_id=$1", [
      id,
      pkAt(6, 10),
    ]);
    await t.pg.query("update leads set assigned_at=$2 where id=$1", [
      id,
      pkAt(6, 10),
    ]);
    for (const d of [1, 2, 3]) await outcome(zara, pkAt(d), id);
    expect((await elig("shuffle", [zara]))[zara]).toMatchObject({
      eligible: true,
      active_days: 3,
      window_days: 5,
    });
  }, 60000);

  it("approved leave: nothing during it, and the leave days never count against the agent coming back", async () => {
    await history(ali, { since: 30, days: [9, 10, 11, 12, 13] });
    await leave(ali, pkDate(8), pkDate(1));
    await history(sara, { days: [1, 2, 3] });
    await leave(sara, pkDate(0), pkDate(0));
    const a = await elig("assign", [ali, sara]);
    expect(a[ali]).toMatchObject({
      eligible: true,
      active_days: 5,
      previous_day: pkDate(9),
    });
    expect(a[sara]).toMatchObject({ eligible: false, reasons: ["leave"] });
    expect((await elig("shuffle", [sara]))[sara].reasons).toEqual(["leave"]);
  }, 60000);

  it("a wrong Sunday-only shift: not receiving, and flagged as probably wrong when the agent works other days", async () => {
    await t.pg.exec("update crm_settings set work_days='{1,2,3,4,5,6}'");
    await history(ali, { days: [1, 2, 3, 4, 5, 6] });
    await t.pg.query(
      "insert into employee_shifts(user_id,effective_from,follows_company,label,shift_start,shift_end,work_days,grace_minutes,created_by,reason)" +
        " values($1,current_date-40,false,'Sundays only','10:00','18:00','{7}',15,$2,'Wrong shift test')",
      [ali, admin],
    );
    const a = (await elig("assign", [ali]))[ali];
    expect(a.reasons).toContain("day_off");
    expect(a.schedule_conflict).toBe(true);
    // Never deactivated or changed: the administrator corrects the shift.
    expect(
      (await t.one("select active from profiles where id=$1", [ali])).active,
    ).toBe(true);
    await t.pg.exec("delete from employee_shifts");
    expect((await elig("assign", [ali]))[ali]).toMatchObject({
      eligible: true,
      schedule_conflict: false,
    });
  }, 60000);

  it("notes alone and an administrator's calls on the agent's leads are not the agent's activity", async () => {
    const id = await history(ali, { days: [] });
    for (const d of [1, 2, 3, 4, 5])
      await t.pg.query(
        "insert into notes(lead_id,agent_id,body,created_at) values($1,$2,'Spoke briefly',$3)",
        [id, ali, pkAt(d)],
      );
    await history(sara, { days: [1, 2, 3, 4, 5], recorder: admin });
    const a = await elig("assign", [ali, sara]);
    expect(a[ali]).toMatchObject({ eligible: false, active_days: 0 });
    expect(a[sara]).toMatchObject({ eligible: false, active_days: 0 });
  }, 60000);

  it("days with no leads are not held against anyone; presence is still needed (a check-in counts, never its absence)", async () => {
    const id = await history(ali, { since: 20, days: [5, 6, 7] });
    // All Ali's leads moved to Sara on day 5, after that day's work.
    await withoutLimits(() =>
      t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [
        [id],
        admin,
        sara,
      ]),
    );
    await replica(() =>
      t.pg.query(
        "update assignments set created_at=$2 where lead_id=$1 and agent_id=$3",
        [id, pkAt(5, 18), sara],
      ),
    );
    let a = (await elig("assign", [ali]))[ali];
    expect(a).toMatchObject({
      window_days: 5,
      active_days: 3,
      reasons: ["not_recent"],
    });
    await checkIn(ali, pkDate(0));
    a = (await elig("assign", [ali]))[ali];
    expect(a).toMatchObject({ eligible: true, checked_in_today: true });
  }, 60000);

  it("Pakistan days: 23:30 counts for that day and 00:30 for the next; Sunday and holidays are skipped", async () => {
    const monday = "2026-11-30";
    const now = pkAt(0, 12, monday);
    await t.pg.exec("update crm_settings set work_days='{1,2,3,4,5,6}'");
    // Ali: Thursday and Friday at noon, Saturday 23:30 (Sunday 00:30 is not a work day).
    const id = await history(ali, { since: 20, days: [3, 4], base: monday });
    await outcome(ali, pkAt(2, 23.5, monday), id);
    // Sara: Wed–Fri, then Monday 00:30 only.
    const id2 = await history(sara, {
      since: 20,
      days: [3, 4, 5],
      base: monday,
    });
    await outcome(sara, pkAt(0, 0.5, monday), id2);
    let a = await elig("assign", [ali, sara], now);
    expect(a[ali]).toMatchObject({
      eligible: true,
      previous_day: "2026-11-28",
      active_days: 3,
      last_active_day: "2026-11-28",
    });
    expect(a[sara]).toMatchObject({
      eligible: true,
      active_today: true,
      previous_day: "2026-11-28",
    });
    // Saturday a holiday: Friday is the previous working day.
    await t.pg.query(
      "insert into attendance_holidays(holiday_date,name) values('2026-11-28','Test holiday')",
    );
    a = await elig("assign", [ali], now);
    expect(a[ali]).toMatchObject({
      previous_day: "2026-11-27",
      active_days: 2,
      eligible: false,
      reasons: ["inactive"],
    });
  }, 60000);
});

describe("Administrators' exceptions (100)", () => {
  it("Activate for one system, Hold for both, time-limited, audited, and never past leave or a disabled account", async () => {
    await activeAgents(sara);
    // Omar: an old account with no history.
    let r = await api("post", "/leads/receiving/exceptions")
      .send({
        agent_id: omar,
        kind: "activate",
        purpose: "assign",
        days: 3,
        reason: "Back from training",
      })
      .expect(200);
    expect(r.body.exceptions).toMatchObject([
      {
        agent_id: omar,
        kind: "activate",
        purpose: "assign",
        reason: "Back from training",
      },
    ]);
    expect((await elig("assign", [omar]))[omar]).toMatchObject({
      eligible: true,
      exception_kind: "activate",
    });
    expect((await elig("shuffle", [omar]))[omar].reasons).toEqual([
      "no_history",
      "not_recent",
    ]);
    // A second Activate replaces the first.
    r = await api("post", "/leads/receiving/exceptions")
      .send({
        agent_id: omar,
        kind: "activate",
        purpose: "both",
        days: 7,
        reason: "New hire onboarding",
      })
      .expect(200);
    expect(r.body.exceptions.filter((e) => e.agent_id === omar)).toHaveLength(
      1,
    );
    expect((await elig("shuffle", [omar]))[omar].eligible).toBe(true);
    // Hold both: Sara is active but receives nothing.
    r = await api("post", "/leads/receiving/exceptions")
      .send({
        agent_id: sara,
        kind: "hold",
        purpose: "both",
        days: 2,
        reason: "Serving notice period",
      })
      .expect(200);
    const hold = r.body.exceptions.find((e) => e.agent_id === sara);
    expect((await elig("assign", [sara]))[sara].reasons).toEqual(["hold"]);
    expect((await elig("shuffle", [sara]))[sara].reasons).toEqual(["hold"]);
    await api("post", `/leads/receiving/exceptions/${hold.id}/end`)
      .send({})
      .expect(200);
    await api("post", `/leads/receiving/exceptions/${hold.id}/end`)
      .send({})
      .expect(404);
    expect((await elig("assign", [sara]))[sara].eligible).toBe(true);
    // Activate never passes leave.
    await leave(omar, pkDate(0), pkDate(0));
    expect((await elig("assign", [omar]))[omar].reasons).toEqual(["leave"]);
    // Expired: no longer applies.
    await t.pg.query(
      "update crm_private.receiver_exceptions set starts_at=now()-interval '10 days',expires_at=now()-interval '1 day' where agent_id=$1 and revoked_at is null",
      [omar],
    );
    expect((await elig("assign", [omar]))[omar].exception_kind).toBe(null);
    const audit = await t.all(
      "select action,entity_id,metadata from audit_log where action like 'receiver.%' order by id",
    );
    expect(audit.map((a) => a.action)).toEqual([
      "receiver.exception_saved",
      "receiver.exception_saved",
      "receiver.exception_saved",
      "receiver.exception_ended",
    ]);
    expect(audit[1].metadata.replaced).toHaveLength(1);
    expect(audit[0].metadata).toMatchObject({
      kind: "activate",
      purpose: "assign",
      days: 3,
      reason: "Back from training",
    });
  }, 60000);

  it("checks every request, in the server and the database; only administrators", async () => {
    const bad = [
      {
        agent_id: omar,
        kind: "activate",
        purpose: "assign",
        days: 15,
        reason: "Too long",
      },
      {
        agent_id: omar,
        kind: "activate",
        purpose: "assign",
        days: 0,
        reason: "Too short",
      },
      {
        agent_id: omar,
        kind: "activate",
        purpose: "assign",
        days: 3,
        reason: "ok",
      },
      {
        agent_id: omar,
        kind: "promote",
        purpose: "assign",
        days: 3,
        reason: "Unknown kind",
      },
      {
        agent_id: omar,
        kind: "activate",
        purpose: "assign",
        days: 3,
        reason: "Extra field",
        note: 1,
      },
    ];
    for (const body of bad)
      await api("post", "/leads/receiving/exceptions").send(body).expect(400);
    await t.pg.query("update profiles set active=false where id=$1", [omar]);
    const off = await api("post", "/leads/receiving/exceptions")
      .send({
        agent_id: omar,
        kind: "activate",
        purpose: "both",
        days: 3,
        reason: "Disabled account",
      })
      .expect(400);
    expect(off.body.error).toMatch(/disabled account cannot receive/);
    await api("post", "/leads/receiving/exceptions")
      .send({
        agent_id: admin,
        kind: "activate",
        purpose: "both",
        days: 3,
        reason: "Not an agent",
      })
      .expect(400);
    await api("get", "/leads/receiving", ali).expect(403);
    await api("post", "/leads/receiving/exceptions", ali)
      .send({
        agent_id: ali,
        kind: "activate",
        purpose: "both",
        days: 3,
        reason: "Myself please",
      })
      .expect(403);
    await expect(
      t.pg.query(
        "select receiver_exception_save($1,$2,'activate','both',3,'Direct call','t')",
        [ali, ali],
      ),
    ).rejects.toThrow("Administrator access required");
    const grants = await t.all(
      "select p.proname,has_function_privilege('authenticated',p.oid,'execute') auth,has_function_privilege('anon',p.oid,'execute') anon,has_function_privilege('service_role',p.oid,'execute') svc from pg_proc p where p.pronamespace='public'::regnamespace and (p.proname like 'receiver_%' or p.proname like 'auto_assign_%') order by 1",
    );
    expect(grants.filter((g) => g.auth || g.anon)).toEqual([]);
    expect(
      grants
        .filter((g) => g.svc)
        .map((g) => g.proname)
        .sort(),
    ).toEqual([
      "auto_assign_preview",
      "auto_assign_run",
      "auto_assign_save",
      "auto_assign_state",
      "auto_assign_status",
      // Assign to agents' preview (owner decision: every assignment).
      "receiver_assign_check",
      "receiver_eligibility_list",
      "receiver_exception_end",
      "receiver_exception_save",
    ]);
    expect(
      await t.one(
        "select count(*)::int n from audit_log where action like 'receiver.%'",
      ),
    ).toEqual({ n: 0 });
  }, 60000);

  it("lists every active agent for both systems with the reasons, the limits and the exceptions", async () => {
    await activeAgents(ali);
    await save({ agents: shares([[ali, 100]]) });
    const l = (await api("get", "/leads/receiving").expect(200)).body;
    expect(l.policy).toMatchObject({
      assign: {
        window_days: 5,
        min_active_days: 3,
        new_hire_days: 14,
        reduced_history: true,
      },
      shuffle: {
        window_days: 5,
        min_active_days: 3,
        new_hire_days: 0,
        reduced_history: false,
      },
    });
    expect(l.capacity).toEqual({
      protection: true,
      uncalled_cap: 150,
      open_cap: 300,
      daily_cap: 50,
    });
    const byAgent = Object.fromEntries(l.agents.map((a) => [a.agent_id, a]));
    expect(byAgent[ali]).toMatchObject({
      in_auto_assign: true,
      in_shuffle: true,
      assign: { eligible: true },
      shuffle: { eligible: true },
    });
    expect(byAgent[omar]).toMatchObject({
      in_auto_assign: false,
      assign: { eligible: false, reasons: ["no_history", "not_recent"] },
    });
    expect(Object.keys(byAgent).sort()).toEqual([ali, omar, sara, zara].sort());
  }, 60000);
});

describe("Auto Assignment with receiving limits (100)", () => {
  it("rescales the saved percentages among those who can receive; the saved ones never change; no burst when someone returns", async () => {
    await activeAgents(ali, sara, omar);
    await save({
      batch_size: 20,
      agents: shares([
        [ali, 20],
        [sara, 30],
        [omar, 50],
      ]),
    });
    // Omar (50%) on leave today: Ali and Sara share 20/30 → 8 and 12.
    await leave(omar, pkDate(0), pkDate(0));
    const first = await leads(20);
    const r = await job();
    expect(r).toMatchObject({ status: "assigned", assigned: 20 });
    expect(await owners(first)).toEqual({ [ali]: 8, [sara]: 12 });
    const batch = await t.one(
      "select allocation,receivers from crm_private.auto_assign_batches where status='assigned'",
    );
    expect(batch.allocation).toEqual([
      { agent_id: ali, count: 8, percent: 20 },
      { agent_id: sara, count: 12, percent: 30 },
      { agent_id: omar, count: 0, percent: 50 },
    ]);
    expect(batch.receivers.find((x) => x.agent_id === omar)).toMatchObject({
      can_receive: false,
      reasons: ["leave"],
    });
    expect(
      batch.receivers.find((x) => x.agent_id === ali).effective_percent,
    ).toBe(40);
    expect(
      (
        await t.all(
          "select percent::float p from crm_private.auto_assign_rules order by position",
        )
      ).map((x) => x.p),
    ).toEqual([20, 30, 50]);
    // Omar back: shares as saved; his balance was kept, so no burst.
    await t.pg.exec("delete from attendance_leave_requests");
    const second = await leads(20, { ago: "30 minutes" });
    await job();
    expect(await owners(second)).toEqual({ [ali]: 4, [sara]: 6, [omar]: 10 });
    const balances = await t.all(
      "select balance::float b from crm_private.auto_assign_rules",
    );
    expect(balances.every((x) => x.b >= -1 && x.b <= 1)).toBe(true);
    const audit = await t.all(
      "select metadata from audit_log where action='lead.auto_assigned' order by id",
    );
    expect(
      audit[0].metadata.receivers.find((x) => x.agent_id === omar).reasons,
    ).toEqual(["leave"]);
    expect(JSON.stringify(audit)).not.toMatch(/Buyer|\+92308/);
  }, 60000);

  it("the day's limit and the uncalled limit: each takes only their room; a part batch when they are nearly full, then the leads wait", async () => {
    await activeAgents(ali, sara);
    await save({}, { daily_cap: 12, uncalled_cap: 9 });
    // Sara already has 6 leads not called yet: room 3. Ali: room 9 (uncalled) – 1 (history lead received earlier).
    await leads(6, { agent: sara });
    const ids = await leads(30);
    const r1 = await job();
    expect(r1).toMatchObject({ status: "assigned" });
    // Ali's room: min(9-0 uncalled... the history lead is called) = 9; Sara: min(9-6, 12-6) = 3 → 10, then 2 more.
    expect(r1.assigned).toBe(12);
    expect(r1.batches.map((b) => b.assigned)).toEqual([10, 2]);
    expect(await owners(ids)).toEqual({ [ali]: 9, [sara]: 3, none: 18 });
    const r2 = await job();
    expect(r2).toMatchObject({ status: "held", assigned: 0 });
    const s = await status();
    expect(s.pending).toMatchObject({
      waiting: 18,
      held_reason: "receivers_full",
      next_batch: 0,
      can_receive: 0,
    });
    expect(s.receivers.find((x) => x.agent_id === sara).reasons).toEqual([
      "uncalled_cap",
    ]);
    // The oldest leads went first.
    const assigned = await t.all(
      "select id from leads where id=any($1) and assigned_agent is not null",
      [ids],
    );
    expect(assigned.map((x) => x.id).sort()).toEqual(ids.slice(0, 12).sort());
    // Ali calls 4 leads: room again, the oldest waiting lead goes first.
    const mine = await t.all(
      "select id from leads where assigned_agent=$1 and id=any($2) order by id limit 4",
      [ali, ids],
    );
    for (const m of mine) await outcome(ali, new Date().toISOString(), m.id);
    // A batch of 10 is waiting, Ali can take 3 (daily limit 12 − 9).
    const r3 = await job();
    expect(r3).toMatchObject({ status: "assigned", assigned: 3 });
    expect(await owners(ids.slice(12, 15))).toEqual({ [ali]: 3 });
    expect((await status()).pending.held_reason).toBe(null);
  }, 60000);

  it("150 not called yet and 300 open leads at the real limits: nothing more for that agent", async () => {
    await activeAgents(ali, sara, omar);
    await save({
      agents: shares([
        [ali, 34],
        [sara, 33],
        [omar, 33],
      ]),
    });
    await leads(150, { agent: ali, at: pkAt(1, 10) });
    const open = await leads(300, { agent: sara, at: pkAt(1, 10) });
    await replica(() =>
      t.pg.query(
        "insert into calls(lead_id,agent_id,status,started_at,ended_at,duration_seconds,outcome,created_at,answered,method,outcome_submitted_at) select id,$2,'completed',now(),now()+interval '60 seconds',60,'Interested',now(),true,'manual',now() from unnest($1::uuid[]) id",
        [open, sara],
      ),
    );
    const s = await status();
    expect(s.receivers.find((x) => x.agent_id === ali)).toMatchObject({
      can_receive: false,
      reasons: ["uncalled_cap"],
      uncalled: 151 - 1,
    });
    expect(s.receivers.find((x) => x.agent_id === sara)).toMatchObject({
      can_receive: false,
      reasons: ["open_cap"],
    });
    const ids = await leads(10);
    await job();
    expect(await owners(ids)).toEqual({ [omar]: 10 });
  }, 120000);

  it("a 900-lead import with 2 of 4 agents able to receive: 50 each today, the rest wait oldest first, nothing lost or doubled, then the next day continues", async () => {
    await activeAgents(ali, sara);
    await history(omar, { since: 30, days: [9, 10, 11] });
    await save({
      agents: shares([
        [ali, 25],
        [sara, 25],
        [omar, 25],
        [zara, 25],
      ]),
    });
    await leave(zara, pkDate(0), pkDate(0));
    const ids = await leads(900, { ago: "2 hours" });
    const started = Date.now();
    const r1 = await job();
    const took = Date.now() - started;
    expect(r1).toMatchObject({ status: "assigned", assigned: 100 });
    expect(r1.batches).toHaveLength(10);
    const r2 = await job();
    expect(r2).toMatchObject({ status: "held", assigned: 0 });
    expect(await owners(ids)).toEqual({ [ali]: 50, [sara]: 50, none: 800 });
    expect(
      await t.one(
        "select count(*)::int n,count(distinct lead_id)::int d from assignments where lead_id=any($1)",
        [ids],
      ),
    ).toEqual({ n: 100, d: 100 });
    const s = await status();
    expect(s.pending).toMatchObject({
      waiting: 800,
      held_reason: "receivers_full",
    });
    const why = Object.fromEntries(
      s.receivers.map((x) => [x.agent_id, x.reasons]),
    );
    expect(why).toEqual({
      [ali]: ["daily_cap"],
      [sara]: ["daily_cap"],
      [omar]: ["inactive", "not_recent"],
      [zara]: ["leave", "no_history", "not_recent"],
    });
    // The next day: today's receipts become yesterday's, and both called theirs.
    await replica(async () => {
      await t.pg.query(
        "update assignments set created_at=created_at-interval '1 day' where lead_id=any($1)",
        [ids],
      );
      await t.pg.query(
        "update leads set assigned_at=assigned_at-interval '1 day' where id=any($1) and assigned_agent is not null",
        [ids],
      );
    });
    for (const a of [ali, sara]) {
      const mine = (
        await t.all(
          "select id from leads where assigned_agent=$1 and id=any($2)",
          [a, ids],
        )
      ).map((x) => x.id);
      await replica(() =>
        t.pg.query(
          "insert into calls(lead_id,agent_id,status,started_at,ended_at,duration_seconds,outcome,created_at,answered,method,outcome_submitted_at) select id,$2,'failed',now(),now(),0,'No answer',now(),false,'manual',now() from unnest($1::uuid[]) id",
          [mine, a],
        ),
      );
    }
    await job();
    expect(await owners(ids)).toEqual({ [ali]: 100, [sara]: 100, none: 700 });
    // Strictly oldest first: the first 200 made are the ones assigned.
    const unassigned = (
      await t.all(
        "select id from leads where id=any($1) and assigned_agent is null",
        [ids],
      )
    ).map((x) => x.id);
    expect(new Set(unassigned)).toEqual(new Set(ids.slice(200)));
    expect(took).toBeLessThan(30000);
  }, 180000);

  it("no agent can receive: a safe hold, no failure or error, and it resumes by itself once someone can", async () => {
    await save({});
    const ids = await leads(10);
    const r = await job();
    expect(r).toMatchObject({ status: "held", assigned: 0 });
    expect(r.reason).toMatch(/No agent in the settings can receive now/);
    const s = await status();
    expect(s).toMatchObject({ state: "on", failures: 0, last_error: null });
    expect(s.pending).toMatchObject({
      waiting: 10,
      held_reason: "no_eligible_receiver",
      can_receive: 0,
    });
    expect(s.pending.held_since).toBeTruthy();
    expect(
      await t.one(
        "select count(*)::int n from crm_private.auto_assign_batches",
      ),
    ).toEqual({ n: 0 });
    // Activated (a new hire's first leads): assigned on the next run.
    await api("post", "/leads/receiving/exceptions")
      .send({
        agent_id: ali,
        kind: "activate",
        purpose: "assign",
        days: 3,
        reason: "New hire first leads",
      })
      .expect(200);
    expect(await job()).toMatchObject({ status: "assigned", assigned: 10 });
    expect(await owners(ids)).toEqual({ [ali]: 10 });
    expect((await status()).pending).toMatchObject({
      held_reason: null,
      held_since: null,
      waiting: 0,
    });
  }, 60000);

  it("an administrator may switch the limits off: 091's distribution exactly", async () => {
    await save({}, { protection: false });
    const ids = await leads(10);
    expect(await job()).toMatchObject({ status: "assigned", assigned: 10 });
    expect(await owners(ids)).toEqual({ [ali]: 5, [sara]: 5 });
    const s = await status();
    expect(s.capacity.protection).toBe(false);
    expect(s.receivers.every((x) => x.can_receive && x.room === null)).toBe(
      true,
    );
    // The audit entry names the limits saved.
    const audit = await t.one(
      "select metadata from audit_log where action='lead.auto_assign_settings' order by id desc limit 1",
    );
    expect(audit.metadata.capacity).toEqual({
      protection: false,
      uncalled_cap: 150,
      open_cap: 300,
      daily_cap: 50,
    });
  }, 60000);

  it("percentages changed while leads wait: the next batch uses them, the waiting leads stay, nothing is rewritten by a run", async () => {
    await activeAgents(ali, sara);
    await save({}, { daily_cap: 5 });
    const ids = await leads(20);
    await job();
    expect(await owners(ids)).toEqual({ [ali]: 5, [sara]: 5, none: 10 });
    const s = await status();
    await api("put", "/leads/auto-assign")
      .send({
        version: s.version,
        state: "on",
        batch_size: 10,
        scope: "backlog",
        agents: shares([
          [ali, 70],
          [sara, 30],
        ]),
        capacity: {
          protection: true,
          uncalled_cap: 150,
          open_cap: 300,
          daily_cap: 12,
        },
      })
      .expect(200);
    await job();
    // Room 7 each; 10 leads at 70/30 → 7 and 3.
    expect(await owners(ids)).toEqual({ [ali]: 12, [sara]: 8 });
    expect(
      (
        await t.all(
          "select percent::float p from crm_private.auto_assign_rules order by position",
        )
      ).map((x) => x.p),
    ).toEqual([70, 30]);
    // A stale version is refused, as in 091.
    await api("put", "/leads/auto-assign")
      .send({
        version: s.version,
        state: "on",
        batch_size: 10,
        scope: "backlog",
        agents: shares([[ali, 100]]),
      })
      .expect(409);
  }, 60000);

  it("a disabled agent or a team change never sends a lead astray; team leads never enter the pool; a disabled agent is skipped with the limits on and stops it as in 091 with them off", async () => {
    await activeAgents(ali, sara);
    await save({});
    // A team with Sara; a team lead waiting unassigned.
    const { id: team } = await t.one(
      "insert into teams(name,lead_id,created_by) values('North',null,$1) returning id",
      [admin],
    );
    await t.pg.query(
      "insert into team_members(team_id,agent_id,joined_at) values($1,$2,now())",
      [team, sara],
    );
    const [teamLead] = await leads(1);
    await t.pg.query("update leads set team_id=$2 where id=$1", [
      teamLead,
      team,
    ]);
    const ids = await leads(10, { ago: "30 minutes" });
    await job();
    expect(await owners(ids)).toEqual({ [ali]: 5, [sara]: 5 });
    expect(await owners([teamLead])).toEqual({ none: 1 });
    // Sara disabled, the limits on: update 114 takes her off Auto Assign and
    // gives her percentage to Ali, so his batches go on.
    await t.pg.query("update profiles set active=false where id=$1", [sara]);
    expect(
      await t.all(
        "select agent_id,percent::float p from crm_private.auto_assign_rules order by position",
      ),
    ).toEqual([{ agent_id: ali, p: 100 }]);
    const more = await leads(10, { ago: "20 minutes" });
    await job();
    expect(await owners(more)).toEqual({ [ali]: 10 });
    const now = await status();
    expect(now).toMatchObject({ state: "on", problem: null });
    expect(now.receivers.map((r) => r.agent_id)).toEqual([ali]);
    // The limits off: Ali alone still receives (before 114 the setting
    // stopped until an administrator saved it again).
    await t.pg.query(
      "update crm_private.auto_assign_settings set protection=false where id",
    );
    const after = await leads(10, { ago: "15 minutes" });
    await job();
    expect(await owners(after)).toEqual({ [ali]: 10 });
    // A disabled agent's row put back by hand still stops it, as in 091.
    await t.pg.query(
      "update crm_private.auto_assign_rules set percent=50 where agent_id=$1",
      [ali],
    );
    await t.pg.query(
      "insert into crm_private.auto_assign_rules(agent_id,percent,position,balance) values($1,50,2,0)",
      [sara],
    );
    const last = await leads(10, { ago: "10 minutes" });
    // The worker reports a failed batch as an error (091).
    await expect(job()).rejects.toThrow("Automatic batch failed");
    expect(await owners(last)).toEqual({ none: 10 });
    expect(
      (
        await t.one(
          "select reason from crm_private.auto_assign_batches where status='failed'",
        )
      ).reason,
    ).toMatch(/Not an active agent/);
    expect((await status()).state).toBe("error");
  }, 60000);

  it("a batch that fails part way assigns nothing; the retry takes the same oldest leads once", async () => {
    await activeAgents(ali, sara);
    await save({});
    const ids = await leads(10);
    await t.pg.exec(
      "create function pg_temp.fail_fifth() returns trigger language plpgsql as $f$ begin if (select count(*) from assignments where request_id like 'job:auto-assign:%')>=4 then raise exception 'Injected failure'; end if; return new; end $f$;",
    );
    const col = await t.one(
      "select count(*)::int n from information_schema.columns where table_name='assignments' and column_name='request_id'",
    );
    if (!col.n) {
      // No request id on assignments: fail on the fifth assignment by reason instead.
      await t.pg.exec(
        "create or replace function pg_temp.fail_fifth() returns trigger language plpgsql as $f$ begin if (select count(*) from assignments where created_at>=now()-interval '1 second' and agent_id is not null)>=4 then raise exception 'Injected failure'; end if; return new; end $f$;",
      );
    }
    await t.pg.exec(
      "create trigger fail_fifth before insert on assignments for each row execute function pg_temp.fail_fifth()",
    );
    const r = await job().catch((e) => e);
    expect(r).toBeInstanceOf(Error);
    expect(await owners(ids)).toEqual({ none: 10 });
    expect(
      await t.one(
        "select status,assigned from crm_private.auto_assign_batches",
      ),
    ).toEqual({ status: "failed", assigned: 0 });
    await t.pg.exec("drop trigger fail_fifth on assignments");
    expect(await job()).toMatchObject({ status: "assigned", assigned: 10 });
    expect(await owners(ids)).toEqual({ [ali]: 5, [sara]: 5 });
    expect(
      await t.one(
        "select count(*)::int n from assignments where lead_id=any($1)",
        [ids],
      ),
    ).toEqual({ n: 10 });
  }, 60000);

  it("the previous app's calls keep working (save without limits, preview with four values)", async () => {
    await activeAgents(ali, sara);
    await t.pg.query(
      "update crm_private.auto_assign_settings set daily_cap=7 where id",
    );
    const s = await t.one(
      "select version from crm_private.auto_assign_settings",
    );
    await t.one(
      "select auto_assign_save(p_actor=>$1,p_version=>$2,p_state=>'on',p_batch=>10,p_scope=>'backlog',p_rules=>$3,p_request=>'old') x",
      [admin, s.version, JSON.stringify(shares([[ali, 100]]))],
    );
    expect(
      await t.one(
        "select daily_cap,protection from crm_private.auto_assign_settings",
      ),
    ).toEqual({ daily_cap: 7, protection: true });
    const p = await t.one(
      "select auto_assign_preview(p_actor=>$1,p_batch=>10,p_rules=>$2,p_scope=>'new') x",
      [admin, JSON.stringify(shares([[ali, 100]]))],
    );
    expect(p.x.agents).toEqual([{ agent_id: ali, count: 10, balance: 0 }]);
    expect(p.x.now).toEqual([{ agent_id: ali, count: 7, balance: 0 }]);
    // The new limits are checked in the server and the database.
    const st = await status();
    for (const capacity of [
      { protection: true, uncalled_cap: 0, open_cap: 300, daily_cap: 50 },
      { protection: true, uncalled_cap: 150, open_cap: 300, daily_cap: 501 },
      { protection: "yes", uncalled_cap: 150, open_cap: 300, daily_cap: 50 },
    ])
      await api("put", "/leads/auto-assign")
        .send({
          version: st.version,
          state: "on",
          batch_size: 10,
          scope: "backlog",
          agents: shares([[ali, 100]]),
          capacity,
        })
        .expect(400);
    await expect(
      t.pg.query(
        "select auto_assign_save($1,$2,'on',10,'backlog',$3,'t','{\"daily_cap\":0}')",
        [admin, st.version, JSON.stringify(shares([[ali, 100]]))],
      ),
    ).rejects.toThrow(/Choose valid settings: Choose whole-number limits/);
  }, 60000);
});

describe("Auto Assignment and Auto Shuffle on the same day (100)", () => {
  it("both count every lead received today; Auto Shuffle reports its policy but no longer applies it (update 103)", async () => {
    // Ali: proven record. Sara: activated for Auto Assignment only. Zara: new hire.
    await activeAgents(ali, omar);
    await t.pg.query("update profiles set created_at=now() where id=$1", [
      zara,
    ]);
    await t.pg.query(
      "insert into crm_private.receiver_exceptions(agent_id,kind,purpose,reason,expires_at,created_by) values($1,'activate','assign','Assign only test',now()+interval '3 days',$2)",
      [sara, admin],
    );
    await save({ agents: shares([[omar, 100]]) });
    // Omar receives 20 today through Auto Assignment: Auto Shuffle's day limit (20) then excludes him.
    await leads(20);
    await job();
    await job();
    const [old] = await leads(1, { agent: zara, at: pkAt(10, 10) });
    const p = (await api("get", "/auto-shuffle/preview").expect(200)).body;
    const d = Object.fromEntries(p.distribution.map((x) => [x.agent_id, x]));
    expect(d[omar]).toMatchObject({ eligible: true, today_received: 20 });
    expect(d[sara]).toMatchObject({
      eligible: false,
      reasons: ["no_history", "not_recent"],
    });
    // Zara has had a lead for 10 days and never called it.
    expect(d[zara]).toMatchObject({
      eligible: false,
      reasons: ["inactive", "not_recent"],
    });
    expect(d[ali]).toMatchObject({ eligible: true, reasons: [] });
    // Update 103 (owner, 2026-12-12): Auto Shuffle no longer checks recent
    // work, so Sara (no history) can receive too; Omar is full for today.
    const to = (x) => x.would_move.find((m) => m.lead_id === old)?.to?.id;
    expect([ali, sara]).toContain(to(p));
    // Its holds no longer count either: Ali and Sara held, the lead still moves.
    const hold = (id) =>
      t.pg.query(
        "insert into crm_private.receiver_exceptions(agent_id,kind,purpose,reason,expires_at,created_by) values($1,'hold','shuffle','Hold test',now()+interval '3 days',$2)",
        [id, admin],
      );
    await hold(ali);
    await hold(sara);
    const q = (await api("get", "/auto-shuffle/preview").expect(200)).body;
    expect([ali, sara]).toContain(to(q));
    expect(q.would_move.some((m) => m.to.id === omar)).toBe(false);
    expect(q.for_review.some((x) => x.lead_id === old)).toBe(false);
  }, 60000);
});

// Owner decision (update 100): with the receiving limits on, every
// assignment respects the policy, not only Auto Assignment's: the lead
// page, bulk, round-robin, Assign to agents, imports, Team Leads and the
// CRM's own choices. A refusal names the agent and why; removing an agent,
// or a lead staying with its agent, is never refused. (Off, as applied,
// nothing changes: the migration test.)
describe("Every assignment with the receiving limits on (100)", () => {
  it("an administrator's assignment: the lead page, bulk and Assign to agents refuse an agent who cannot receive, with why; nothing is half-moved", async () => {
    await activeAgents(ali, sara);
    await leave(sara, pkDate(0), pkDate(0));
    const [one] = await leads(1);
    const page = await api("post", `/leads/${one}/assign`)
      .send({ agent_id: sara })
      .expect(409);
    expect(page.body.error).toMatch(
      /^Choose another agent: Sara Agent cannot receive leads now \(on approved leave/,
    );
    expect(await owners([one])).toEqual({ none: 1 });
    // Bulk to one agent: each lead reported with why, none moved.
    const three = await leads(3);
    const bulk = (
      await api("post", "/leads/assign-unassigned")
        .send({ lead_ids: three, mode: "agent", agent_id: sara })
        .expect(200)
    ).body;
    expect(bulk).toMatchObject({ assigned: 0, failed: 3 });
    expect(bulk.results[0].reason).toMatch(
      /Sara Agent cannot receive leads now \(on approved leave/,
    );
    // Ali can take 2 more today: those 2 are assigned, the rest say why.
    await t.pg.query(
      "update crm_private.auto_assign_settings set daily_cap=2 where id",
    );
    const five = await leads(5);
    const room = (
      await api("post", "/leads/assign-unassigned")
        .send({ lead_ids: five, mode: "agent", agent_id: ali })
        .expect(200)
    ).body;
    expect(room).toMatchObject({ assigned: 2, failed: 3 });
    expect(room.results.find((r) => r.result === "failed").reason).toBe(
      "Choose another agent or fewer leads: Ali Agent can take 2 more leads now (receiving limits).",
    );
    // Assign to agents: the preview names who cannot take their share and
    // why; carrying it out anyway is refused and moves nothing.
    const two = await leads(2);
    const preview = (
      await api("post", "/leads/distribute/preview")
        .send({ lead_ids: two, agent_ids: [sara, ali] })
        .expect(200)
    ).body;
    expect(
      preview.receiving.refused.map((r) => [r.agent_id, r.count, r.reasons]),
    ).toEqual([
      [ali, 1, ["daily_cap"]],
      [sara, 1, ["leave"]],
    ]);
    expect(preview.receiving.caps).toEqual({
      uncalled_cap: 150,
      open_cap: 300,
      daily_cap: 2,
    });
    const carried = await api("post", "/leads/distribute")
      .send({ lead_ids: two, agent_ids: [sara, ali], token: preview.token })
      .expect(409);
    expect(carried.body.error).toMatch(/cannot receive leads now/);
    expect(await owners(two)).toEqual({ none: 2 });
    // The limits off: the same request works as before.
    await t.pg.query(
      "update crm_private.auto_assign_settings set protection=false where id",
    );
    const off = (
      await api("post", "/leads/distribute/preview")
        .send({ lead_ids: two, agent_ids: [sara, ali] })
        .expect(200)
    ).body;
    expect(off.receiving).toEqual({ protection: false, refused: [] });
    await api("post", "/leads/distribute")
      .send({ lead_ids: two, agent_ids: [sara, ali], token: off.token })
      .expect(200);
    expect(await owners(two)).toEqual({ [ali]: 1, [sara]: 1 });
  }, 60000);

  it("round-robin and the CRM's own choice (stale-lead job, offboarding's turns) take only agents who can receive; with no room left each lead says why", async () => {
    // Omar and Zara: active accounts with no lead work to judge.
    await activeAgents(ali, sara);
    const four = await leads(4);
    const rr = (
      await api("post", "/leads/assign-unassigned")
        .send({ lead_ids: four, mode: "round_robin" })
        .expect(200)
    ).body;
    expect(rr).toMatchObject({ assigned: 4, failed: 0 });
    expect(await owners(four)).toEqual({ [ali]: 2, [sara]: 2 });
    const [x] = await leads(1);
    const { a } = await t.one("select assign_lead($1,$2,null,'t') a", [
      x,
      admin,
    ]);
    expect([ali, sara]).toContain(a);
    // Both full for today.
    await t.pg.query(
      "update crm_private.auto_assign_settings set daily_cap=2 where id",
    );
    const more = await leads(2);
    const full = (
      await api("post", "/leads/assign-unassigned")
        .send({ lead_ids: more, mode: "round_robin" })
        .expect(200)
    ).body;
    expect(full).toMatchObject({ assigned: 0, failed: 2 });
    expect(full.results[0].reason).toBe(
      "Choose fewer leads: no agent who can receive has room now (receiving limits).",
    );
    await expect(
      t.pg.query("select assign_lead($1,$2,null,'t')", [more[0], admin]),
    ).rejects.toThrow("No active agent can receive leads now");
    expect(await owners(more)).toEqual({ none: 2 });
  }, 60000);

  it("Activate lets an administrator assign to an agent with no record yet; Hold stops it; removing an agent and a lead staying put are never refused", async () => {
    await activeAgents(ali);
    const [l1, l2, l3] = await leads(3);
    let r = await api("post", `/leads/${l1}/assign`)
      .send({ agent_id: omar })
      .expect(409);
    expect(r.body.error).toBe(
      "Choose another agent: Omar Agent cannot receive leads now (no lead work to judge yet; no saved call outcome or check-in today or on their previous working day). An administrator can activate them in Auto Assign Settings, Receiving eligibility.",
    );
    await api("post", "/leads/receiving/exceptions")
      .send({
        agent_id: omar,
        kind: "activate",
        purpose: "assign",
        days: 3,
        reason: "Back from a long break",
      })
      .expect(200);
    await api("post", `/leads/${l1}/assign`)
      .send({ agent_id: omar })
      .expect(200);
    await api("post", `/leads/${l2}/assign`)
      .send({ agent_id: ali })
      .expect(200);
    await api("post", "/leads/receiving/exceptions")
      .send({
        agent_id: ali,
        kind: "hold",
        purpose: "assign",
        days: 2,
        reason: "Training this week",
      })
      .expect(200);
    r = await api("post", `/leads/${l3}/assign`)
      .send({ agent_id: ali })
      .expect(409);
    expect(r.body.error).toMatch(
      /^Choose another agent: Ali Agent cannot receive leads now \(held by an administrator\)\.$/,
    );
    // Already his: not changed, not refused.
    const same = (
      await api("post", "/leads/assign-bulk")
        .send({ lead_ids: [l2], mode: "agent", agent_id: ali })
        .expect(200)
    ).body;
    expect(same.results[0]).toMatchObject({ result: "skipped" });
    // Taking his lead away is never refused.
    const away = (
      await api("post", "/leads/assign-bulk")
        .send({ lead_ids: [l2], mode: "unassign" })
        .expect(200)
    ).body;
    expect(away).toMatchObject({ assigned: 1, failed: 0 });
    expect(await owners([l1, l2, l3])).toEqual({ [omar]: 1, none: 2 });
  }, 60000);

  it("an import's agent column naming someone who cannot receive: the lead is imported without an agent, with a warning; the others as usual", async () => {
    await activeAgents(ali, sara);
    await leave(sara, pkDate(0), pkDate(0));
    const { r } = await t.one(
      "select import_leads('agents.csv','csv',null,$1::jsonb,$2,'t') r",
      [
        JSON.stringify([
          {
            row: 2,
            phone: "+923090000001",
            data: { name: "Import One", assigned_agent: sara },
          },
          {
            row: 3,
            phone: "+923090000002",
            data: { name: "Import Two", assigned_agent: ali },
          },
        ]),
        admin,
      ],
    );
    expect(r.rows.map((x) => x.success)).toEqual([true, true]);
    expect(r.rows[0].warnings).toEqual([
      expect.stringMatching(
        /^Imported without an agent: Sara Agent cannot receive leads now \(on approved leave/,
      ),
    ]);
    expect(r.rows[1].warnings).toBeUndefined();
    expect(
      await t.all(
        "select name,assigned_agent from leads where name like 'Import %' and deleted_at is null order by name",
      ),
    ).toEqual([
      { name: "Import One", assigned_agent: null },
      { name: "Import Two", assigned_agent: ali },
    ]);
  }, 60000);

  it("a Team Lead's assignment to a member who cannot receive is refused with why, until an administrator activates them", async () => {
    await activeAgents(ali);
    const team = (
      await api("post", "/teams")
        .send({ name: "Receiving team", lead_id: ali })
        .expect(201)
    ).body.id;
    await api("post", `/teams/${team}/members`)
      .send({ agent_id: omar })
      .expect(200);
    const [lead] = await leads(1);
    await api("post", "/teams/allocate")
      .send({ lead_ids: [lead], team_id: team })
      .expect(200);
    const refused = await api("post", "/my-team/assign", ali)
      .send({ lead_ids: [lead], agent_id: omar })
      .expect(409);
    expect(refused.body.error).toMatch(
      /^Choose another agent: Omar Agent cannot receive leads now/,
    );
    expect(await owners([lead])).toEqual({ none: 1 });
    await api("post", "/leads/receiving/exceptions")
      .send({
        agent_id: omar,
        kind: "activate",
        purpose: "assign",
        days: 3,
        reason: "New team member",
      })
      .expect(200);
    await api("post", "/my-team/assign", ali)
      .send({ lead_ids: [lead], agent_id: omar })
      .expect(200);
    expect(await owners([lead])).toEqual({ [omar]: 1 });
  }, 60000);
});

describe("Offboarding, parts and settings: the final checks (100)", () => {
  // Accounts (016, 022): an unlocked Accounts session for the administrator.
  const unlock = "receiver-100-accounts-unlock";
  async function unlockAccounts() {
    const { version } = await t.one(
      "insert into account_security(admin_id,pin_hash) values($1,$2) on conflict(admin_id) do update set pin_hash=excluded.pin_hash returning version",
      [admin, "x".repeat(60)],
    );
    await t.pg.query("delete from account_unlocks where admin_id=$1", [admin]);
    await t.pg.query(
      "insert into account_unlocks(token_hash,admin_id,session_hash,pin_version,expires_at) values($1,$2,$3,$4,now()+interval '1 hour')",
      [digest(unlock), admin, digest("Bearer " + admin), version],
    );
  }
  const offboard = (agent, body) =>
    api("post", `/accounts/${agent}/offboard`)
      .set("X-Accounts-Unlock", unlock)
      .send(body);
  const limits = (on) =>
    t.pg.query(
      "update crm_private.auto_assign_settings set protection=$1 where id",
      [on],
    );
  // An agent leaving, with three company leads: a pending follow-up on the
  // first, a booked site visit on the second, and an answered Interested
  // call (protected pipeline) on the third.
  async function leaving(id, name) {
    await t.pg.query(
      "insert into auth.users(id,email,email_confirmed_at) values($1,$2,now())",
      [id, `${name.split(" ")[0].toLowerCase()}@gmail.com`],
    );
    await t.pg.query(
      "update profiles set active=true,role='agent',name=$2 where id=$1",
      [id, name],
    );
    const ids = await leads(3, { agent: id });
    await t.pg.query(
      "insert into followups(lead_id,agent_id,due_at) values($1,$2,now()+interval '1 day')",
      [ids[0], id],
    );
    await replica(() =>
      t.pg.query(
        "insert into visits(lead_id,property_id,agent_id,scheduled_at,status) values($1,gen_random_uuid(),$2,now()+interval '3 days','scheduled')",
        [ids[1], id],
      ),
    );
    // An answered call saved as Interested: a protected pipeline lead (095).
    await replica(() =>
      t.pg.query(
        "insert into calls(lead_id,agent_id,status,started_at,ended_at,duration_seconds,outcome,created_at,answered,method,outcome_submitted_at) values($1,$2,'completed',now()-interval '1 hour',now()-interval '59 minutes',60,'Interested',now()-interval '1 hour',true,'manual',now()-interval '1 hour')",
        [ids[2], id],
      ),
    );
    await unlockAccounts();
    return ids;
  }
  const after = async (ids) => ({
    followups: (
      await t.all(
        "select status from followups where lead_id=any($1) order by status",
        [ids],
      )
    ).map((r) => r.status),
    visits: (
      await t.all(
        "select status from visits where lead_id=any($1) order by status",
        [ids],
      )
    ).map((r) => r.status),
    audit: (
      await t.all(
        "select metadata from audit_log where action='offboard_agent' and entity_id=$1",
        [ids.agent],
      )
    ).map((r) => r.metadata),
  });
  const active = async (id) =>
    (await t.one("select active from profiles where id=$1", [id])).active;
  const bilal = "10000000-0000-4000-8000-000000000006",
    karim = "10000000-0000-4000-8000-000000000007",
    nadia = "10000000-0000-4000-8000-000000000008",
    faisal = "10000000-0000-4000-8000-000000000009";

  it("offboarding through Accounts: with the limits off, as before; on, shared only among agents who can receive, and nothing moves when they lack room", async () => {
    // Off: the least busy active agents in turn, Omar too (no record yet).
    await limits(false);
    const off = await leaving(bilal, "Bilal Agent");
    off.agent = bilal;
    const r1 = (await offboard(bilal, { mode: "equal" }).expect(200)).body;
    expect(r1).toMatchObject({
      leads: 3,
      followups: 1,
      visits: 1,
      mode: "equal",
      active: false,
    });
    expect(await owners(off)).toEqual({ [ali]: 1, [sara]: 1, [omar]: 1 });
    const offAfter = await after(off);
    expect(offAfter.audit).toEqual([
      {
        leads: 3,
        followups: 1,
        visits: 1,
        reminders: 0,
        mode: "equal",
        target: null,
        // Update 104: leads left in their team with no agent.
        team_pool: 0,
      },
    ]);
    // On: Ali and Sara can receive (one lead each already); Omar and Zara
    // have no record yet, and Bilal is disabled now.
    await limits(true);
    await activeAgents(ali, sara);
    const on = await leaving(karim, "Karim Agent");
    on.agent = karim;
    let r = await offboard(karim, { mode: "single", target: omar }).expect(409);
    expect(r.body.error).toBe(
      "Choose another agent: Omar Agent cannot receive leads now (no lead work to judge yet; no saved call outcome or check-in today or on their previous working day). An administrator can activate them in Auto Assign Settings, Receiving eligibility.",
    );
    // Ali and Sara each received one of Bilal's leads today. A day's limit
    // of 1: no one who can receive has room.
    await t.pg.query(
      "update crm_private.auto_assign_settings set daily_cap=1 where id",
    );
    r = await offboard(karim, { mode: "equal" }).expect(409);
    expect(r.body.error).toBe(
      "Choose Keep with admin or one agent: no other agent can receive leads now (receiving limits).",
    );
    // A limit of 2: room for 2 of the 3 leads. Nothing moves, Karim stays
    // active.
    await t.pg.query(
      "update crm_private.auto_assign_settings set daily_cap=2 where id",
    );
    r = await offboard(karim, { mode: "equal" }).expect(409);
    expect(r.body.error).toBe(
      "Choose Keep with admin or one agent: the agents who can receive have no room for all of these leads now (receiving limits).",
    );
    expect(await owners(on)).toEqual({ [karim]: 3 });
    expect(await active(karim)).toBe(true);
    expect((await after(on)).audit).toEqual([]);
    // With room: least busy first, among Ali and Sara only.
    await t.pg.query(
      "update crm_private.auto_assign_settings set daily_cap=50 where id",
    );
    const r2 = (await offboard(karim, { mode: "equal" }).expect(200)).body;
    expect(r2).toEqual({ ...r1, id: karim });
    expect(await owners(on)).toEqual({ [ali]: 2, [sara]: 1 });
    expect(await active(karim)).toBe(false);
    // Follow-ups, visits and the audit entry as with the limits off.
    expect(await after(on)).toEqual(offAfter);
    // History: one assignment row per lead moved, never for a refusal.
    expect(
      await t.one(
        "select count(*)::int n from assignments where lead_id=any($1) and agent_id is distinct from $2",
        [on, karim],
      ),
    ).toEqual({ n: 3 });
  }, 120000);

  it("offboarding a Do Not Contact lead: refused the same with the limits off and on (rules from before 100); a team's lead goes to its team (104); Keep with admin works", async () => {
    await activeAgents(ali, sara);
    // Nadia: three company leads, one of them Do Not Contact.
    const ids = await leaving(nadia, "Nadia Agent");
    await api("post", `/leads/${ids[0]}/do-not-contact`, nadia)
      .send({ reason: "Customer asked us to stop calling" })
      .expect(201);
    // Faisal: one lead of Sara's team, given to him by Sara.
    await t.pg.query(
      "insert into auth.users(id,email,email_confirmed_at) values($1,'faisal@gmail.com',now())",
      [faisal],
    );
    await t.pg.query(
      "update profiles set active=true,role='agent',name='Faisal Agent' where id=$1",
      [faisal],
    );
    const team = (
      await api("post", "/teams")
        .send({ name: "Sara's team", lead_id: sara })
        .expect(201)
    ).body.id;
    await api("post", `/teams/${team}/members`)
      .send({ agent_id: faisal })
      .expect(200);
    const [teamLead] = await leads(1);
    await api("post", "/teams/allocate")
      .send({ lead_ids: [teamLead], team_id: team })
      .expect(200);
    await withoutLimits(() =>
      api("post", "/my-team/assign", sara)
        .send({ lead_ids: [teamLead], agent_id: faisal })
        .expect(200),
    );
    const tried = { [nadia]: [] };
    for (const on of [false, true]) {
      await limits(on);
      const r = await offboard(nadia, { mode: "equal" });
      tried[nadia].push([r.status, r.body.error]);
      expect(await active(nadia)).toBe(true);
      expect(await owners(ids)).toEqual({ [nadia]: 3 });
    }
    // As before update 100 (the Do Not Contact guard of 096; the Accounts
    // page shows its general message, reported separately), the limits off
    // and on alike.
    const before100 = [400, "Check the account fields and try again."];
    expect(tried).toEqual({ [nadia]: [before100, before100] });
    // Update 104 (owner, 2026-12-12): a team's lead no longer stops the
    // offboarding (098 refused it). Shared equally, the limits on, it goes
    // to Sara, the other member of its team, who can receive.
    const shared = (await offboard(faisal, { mode: "equal" }).expect(200)).body;
    expect(shared).toMatchObject({ leads: 1, team_pool: 0, active: false });
    expect(await owners([teamLead])).toEqual({ [sara]: 1 });
    // Keep with admin, the limits on: every lead leaves them.
    const kept = (await offboard(nadia, { mode: "admin" }).expect(200)).body;
    expect(kept).toMatchObject({ leads: 3, mode: "admin", active: false });
    expect((await owners(ids))[nadia]).toBeUndefined();
  }, 120000);

  it("Assign to agents in parts of 500: a later part the limits refuse is listed lead by lead with the agent and why; the counts are exact", async () => {
    await activeAgents(ali);
    await t.pg.query(
      "update crm_private.auto_assign_settings set uncalled_cap=2000,open_cap=5000,daily_cap=500 where id",
    );
    const many = await leads(600);
    const preview = (
      await api("post", "/leads/distribute/preview")
        .send({ lead_ids: many, agent_ids: [ali] })
        .expect(200)
    ).body;
    expect(preview.receiving.refused).toMatchObject([
      { agent_id: ali, count: 600, room: 500 },
    ]);
    // Carried out anyway (the page keeps Assign off): the first part
    // moves, the second is refused by the database.
    const done = (
      await api("post", "/leads/distribute")
        .send({ lead_ids: many, agent_ids: [ali], token: preview.token })
        .expect(200)
    ).body;
    expect(done).toMatchObject({
      applied: true,
      partial: true,
      assigned: 500,
      failed: 100,
    });
    const failed = done.results.filter((r) => r.result === "failed");
    expect(failed).toHaveLength(100);
    expect(new Set(failed.map((r) => r.reason))).toEqual(
      new Set([
        "Choose another agent: Ali Agent cannot receive leads now (500 leads received today (limit 500)). Not assigned: check it and assign it again.",
      ]),
    );
    expect(await owners(many)).toEqual({ [ali]: 500, none: 100 });
  }, 180000);

  it("a Team Lead or an agent can neither see nor change the limits, the exceptions or Auto Assignment; switching the limits keeps the saved ones; Auto Shuffle's mode is untouched", async () => {
    await activeAgents(ali);
    await api("post", "/teams")
      .send({ name: "Ali's team", lead_id: ali })
      .expect(201);
    const [lead] = await leads(1);
    for (const who of [ali, zara]) {
      await api("get", "/leads/auto-assign", who).expect(403);
      await api("put", "/leads/auto-assign", who)
        .send({
          version: 0,
          state: "on",
          batch_size: 10,
          scope: "new",
          agents: shares([[ali, 100]]),
          capacity: { protection: false },
        })
        .expect(403);
      await api("get", "/leads/receiving", who).expect(403);
      await api("post", "/leads/receiving/exceptions", who)
        .send({
          agent_id: who,
          kind: "activate",
          purpose: "assign",
          days: 3,
          reason: "Let me receive",
        })
        .expect(403);
      await api("post", "/leads/distribute/preview", who)
        .send({ lead_ids: [lead], agent_ids: [ali] })
        .expect(403);
    }
    // Nor by calling the database directly as themselves.
    await expect(
      t.pg.query(
        "select auto_assign_save($1,0,'on',10,'new',$2::jsonb,'t','{\"protection\":false}'::jsonb)",
        [ali, JSON.stringify(shares([[ali, 100]]))],
      ),
    ).rejects.toThrow();
    // The switch and the limits (the dialog sends all four together).
    const agents = shares([[ali, 100]]);
    await save({ agents }, { uncalled_cap: 120, open_cap: 250, daily_cap: 40 });
    const limitsNow = async () => {
      const { capacity } = await status();
      return {
        protection: capacity.protection,
        uncalled_cap: capacity.uncalled_cap,
        open_cap: capacity.open_cap,
        daily_cap: capacity.daily_cap,
      };
    };
    const kept = { uncalled_cap: 120, open_cap: 250, daily_cap: 40 };
    expect(await limitsNow()).toEqual({ protection: true, ...kept });
    let s = await status();
    await api("put", "/leads/auto-assign")
      .send({
        version: s.version,
        state: "on",
        batch_size: 10,
        scope: "backlog",
        agents,
        capacity: { protection: false, ...kept },
      })
      .expect(200);
    expect(await limitsNow()).toEqual({ protection: false, ...kept });
    s = await status();
    await api("put", "/leads/auto-assign")
      .send({
        version: s.version,
        state: "on",
        batch_size: 10,
        scope: "backlog",
        agents,
        capacity: { protection: true, ...kept },
      })
      .expect(200);
    expect(await limitsNow()).toEqual({ protection: true, ...kept });
    // A save without limits (the previous app) keeps them as they are.
    await save({ agents });
    expect(await limitsNow()).toEqual({ protection: true, ...kept });
    s = await status();
    expect(s.state).toBe("on");
    expect(s.rules.map((r) => [r.agent_id, Number(r.percent)])).toEqual([
      [ali, 100],
    ]);
    expect(
      await t.one("select mode from crm_private.shuffle_settings where id"),
    ).toEqual({ mode: "shadow" });
  }, 120000);
});
