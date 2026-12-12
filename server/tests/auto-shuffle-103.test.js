import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import { activateReceivers, resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 103: Auto Shuffle run days. The chosen days alone decide (the CRM's
// days off and holidays included): the morning run and Run now happen only
// on a chosen day; the dry run works every day; the next automatic run skips
// the days not chosen. Receivers are no longer checked for recent work, their
// own day off or their shift end; approved leave still stops them. Synthetic
// data only; Pakistan days.
const admin = "10300000-0000-4000-8000-000000000001",
  ali = "10300000-0000-4000-8000-000000000002",
  sara = "10300000-0000-4000-8000-000000000003";
let t,
  phone = 0;
const app = () => createApp(trustedMfaFixture(t.db));
const api = (method, path, user = admin) =>
  request(app())
    [method]("/api" + path)
    .set({ Authorization: "Bearer " + user });
const save = (body) => api("put", "/auto-shuffle/settings").send(body);
const live = () => t.pg.query("update crm_private.shuffle_settings set mode='live',updated_by=$1 where id", [admin]);
// Today and tomorrow (Pakistan), as ISO days (1 Monday … 7 Sunday) and dates.
const pk = async () =>
  t.one(
    "select extract(isodow from (now() at time zone 'Asia/Karachi'))::int today,extract(isodow from (now() at time zone 'Asia/Karachi')+interval '1 day')::int tomorrow,to_char((now() at time zone 'Asia/Karachi')+interval '1 day','YYYY-MM-DD') tomorrow_on,trim(to_char(now() at time zone 'Asia/Karachi','FMDay')) name",
  );
const allBut = (d) => [1, 2, 3, 4, 5, 6, 7].filter((x) => x !== d);
const PK = 5 * 3600000;
// Today (Pakistan) at hh:mm Pakistan time, as an ISO string.
const pkTime = (hh, mm = 0) => {
  const d = new Date(Date.now() + PK).toISOString().slice(0, 10);
  return new Date(Date.parse(`${d}T00:00:00Z`) + (hh * 60 + mm) * 60000 - PK).toISOString();
};
const preview = async () => (await api("get", "/auto-shuffle/preview?page_size=50").expect(200)).body;
async function stale(name) {
  const { id } = await t.one(
    "select (create_lead(jsonb_build_object('name',$1::text),$2,$3,'fixture')).id",
    [name, "+92311" + String(phone++).padStart(7, "0"), admin],
  );
  await t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [[id], admin, ali]);
  const s = "make_interval(days=>5)";
  await t.pg.exec("set session_replication_role=replica");
  try {
    await t.pg.query(`update leads set assigned_at=assigned_at-${s},created_at=created_at-${s} where id=$1`, [id]);
    await t.pg.query(`update assignments set created_at=created_at-${s} where lead_id=$1`, [id]);
  } finally {
    await t.pg.exec("set session_replication_role=origin");
  }
  return id;
}

beforeAll(async () => {
  t = await startCrmDatabase();
}, 240000);
afterAll(async () => {
  await t?.pg.close();
});
beforeEach(async () => {
  await resetPeople(t.pg, [admin, ali, sara]);
  await t.pg.exec(
    "delete from crm_private.shuffle_moves where true;delete from crm_private.shuffle_runs where true;" +
      "delete from crm_private.shuffle_keeps where true;" +
      "insert into crm_private.auto_assign_settings(id) values(true) on conflict do nothing;" +
      "update crm_private.auto_assign_settings set protection=false where id;" +
      "update crm_settings set work_days='{1,2,3,4,5,6,7}',work_end='23:59',first_call_grace_minutes=1 where id;delete from attendance_holidays where true;" +
      "delete from employee_shifts where true;" +
      "update crm_private.shuffle_settings set mode='shadow',never_worked_days=3,interested_days=5,missed_followup_days=6," +
      "low_priority_days=2,low_priority_outcomes=array['Busy','Number off','No answer'],max_rotations=2,cooldown_hours=48," +
      "allow_previous_agents=false,daily_cap=20,workload_cap=300,receivers='[]',excluded_agents='[]',run_days='{1,2,3,4,5,6,7}',contact_gap_hours=48,run_at='10:00'," +
      "max_agents_contacted=3,uncalled_cap=150,agent_daily_shuffle_cap=10,total_daily_shuffle_cap=30,protected_inactive_days=15 where id",
  );
  await activateReceivers(t.pg, admin);
});

describe("Run days settings (103)", () => {
  it("saves 1 to 7 days, each once, sorted, and audits them", async () => {
    const s = (await api("get", "/auto-shuffle/settings").expect(200)).body;
    expect(s.run_days).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(s).not.toHaveProperty("crm_work_days");
    expect((await save({ run_days: [5, 1, 3] }).expect(200)).body.run_days).toEqual([1, 3, 5]);
    await save({ run_days: [] }).expect(400);
    await save({ run_days: [1, 1] }).expect(400);
    await save({ run_days: [0] }).expect(400);
    await save({ run_days: [8] }).expect(400);
    // The database refuses too (an older app, or a direct call).
    for (const bad of ["[]", "[1,1]", "[8]", '["1"]', '"1"'])
      await expect(
        t.pg.query(`select shuffle_settings_save($1,'{"run_days":${bad}}'::jsonb,'t')`, [admin]),
      ).rejects.toThrow("Choose 1 to 7 run days for Auto Shuffle, each once.");
    // A save without the days keeps them; audited.
    await save({ daily_cap: 21 }).expect(200);
    expect((await t.one("select run_days from crm_private.shuffle_settings")).run_days).toEqual([1, 3, 5]);
    const audit = await t.all(
      "select metadata->'before'->'run_days' b,metadata->'after'->'run_days' a from audit_log where action='auto_shuffle.settings_saved' order by id",
    );
    expect(audit[0]).toEqual({ b: [1, 2, 3, 4, 5, 6, 7], a: [1, 3, 5] });
  });
});

describe("Runs on the run days only (103)", () => {
  it("Run now is refused on a day not chosen, and works once the day is chosen", async () => {
    const id = await stale("Run day customer");
    const d = await pk();
    await live();
    await save({ run_days: allBut(d.today) }).expect(200);
    const refused = await api("post", "/auto-shuffle/run").expect(409);
    expect(refused.body.error).toBe(
      `Run now works on the Auto Shuffle run days only, and today (${d.name}) is not one: choose it under Run days first.`,
    );
    expect(await t.one("select count(*)::int n from crm_private.shuffle_runs")).toEqual({ n: 0 });
    // The dry run still works.
    expect((await api("get", "/auto-shuffle/preview?page_size=50").expect(200)).body.totals.would_move).toBe(1);
    await save({ run_days: [d.today] }).expect(200);
    expect((await api("post", "/auto-shuffle/run").expect(200)).body).toMatchObject({ moved: 1 });
    expect((await t.one("select assigned_agent a from leads where id=$1", [id])).a).toBe(sara);
  });

  it("the morning run is off on a day not chosen (nothing recorded as missed), and the next run skips it", async () => {
    await stale("Morning customer");
    const d = await pk();
    await live();
    await t.pg.query("update crm_private.shuffle_settings set run_days=$1 where id", [[d.tomorrow]]);
    expect(await t.one("select shuffle_schedule_state(now()) s")).toEqual({ s: "not_run_day" });
    expect(await t.one("select shuffle_run(null,'schedule','job') v")).toEqual({ v: { status: "not_run_day", more: false } });
    expect(await t.one("select count(*)::int n from crm_private.shuffle_runs")).toEqual({ n: 0 });
    const list = (await api("get", "/auto-shuffle/runs").expect(200)).body;
    expect(list).toMatchObject({ today: "not_run_day", next_run_on: d.tomorrow_on });
    // The only run day is a CRM day off and a holiday: it is still planned.
    await t.pg.query("update crm_settings set work_days=$1 where id", [allBut(d.tomorrow)]);
    await t.pg.query("insert into attendance_holidays(holiday_date,name) values($1::date,'Test holiday')", [d.tomorrow_on]);
    expect((await api("get", "/auto-shuffle/runs").expect(200)).body).toMatchObject({
      today: "not_run_day",
      next_run_on: d.tomorrow_on,
    });
  });

  it("runs on a chosen day the CRM is closed or on holiday, morning run and Run now", async () => {
    const first = await stale("Closed day customer");
    const d = await pk();
    await t.pg.query("update crm_settings set work_days=$1 where id", [allBut(d.today)]);
    await t.pg.query("insert into attendance_holidays(holiday_date,name) values((now() at time zone 'Asia/Karachi')::date,'Test holiday')");
    await live();
    expect(await t.one("select shuffle_schedule_state($1) s", [pkTime(10, 5)])).toEqual({ s: "due" });
    expect((await t.one("select shuffle_run(null,'schedule','job',$1) v", [pkTime(10, 5)])).v).toMatchObject({
      status: "moved",
      moved: 1,
    });
    expect((await t.one("select assigned_agent a from leads where id=$1", [first])).a).toBe(sara);
    const second = await stale("Closed day Run now customer");
    expect((await t.one("select shuffle_run($1,'manual','t',$2) v", [admin, pkTime(11, 0)])).v).toMatchObject({ moved: 1 });
    expect((await t.one("select assigned_agent a from leads where id=$1", [second])).a).toBe(sara);
  });
});

describe("Receivers on the run days (103)", () => {
  it("gives leads to a receiver whatever their recent work, own day off or shift end", async () => {
    const id = await stale("Any shift customer");
    const d = await pk();
    // Sara: held for Auto Shuffle (update 100), today and tomorrow off in her
    // own shift, which also ends before any first call.
    await t.pg.query(
      "insert into crm_private.receiver_exceptions(agent_id,kind,purpose,reason,expires_at,created_by) values($1,'hold','shuffle','Hold test',now()+interval '3 days',$2)",
      [sara, admin],
    );
    await t.pg.query(
      "insert into employee_shifts(user_id,effective_from,follows_company,label,shift_start,shift_end,work_days,grace_minutes,created_by,reason)" +
        " values($1,current_date-30,false,'Own days','00:00','00:30',$2,15,$3,'Day off test')",
      [sara, [1, 2, 3, 4, 5, 6, 7].filter((x) => x !== d.today && x !== d.tomorrow), admin],
    );
    await save({ receivers: [{ agent_id: sara }] }).expect(200);
    const p = await preview();
    expect(p.distribution.find((x) => x.agent_id === sara)).toMatchObject({ eligible: false, day_off: true, on_leave: false });
    expect(p.would_move.find((m) => m.lead_id === id).to.id).toBe(sara);
    expect(p.for_review.some((r) => r.lead_id === id)).toBe(false);
    await live();
    expect((await api("post", "/auto-shuffle/run").expect(200)).body).toMatchObject({ moved: 1 });
    expect((await t.one("select assigned_agent a from leads where id=$1", [id])).a).toBe(sara);
  });

  it("still gives nothing to a receiver on approved leave", async () => {
    const id = await stale("Leave customer");
    await t.pg.query(
      "insert into attendance_leave_requests(user_id,leave_type,start_date,end_date,reason,status,reviewer_id,reviewed_at)" +
        " values($1,'casual',(now() at time zone 'Asia/Karachi')::date,(now() at time zone 'Asia/Karachi')::date,'Family event','approved',$2,now())",
      [sara, admin],
    );
    await save({ receivers: [{ agent_id: sara }] }).expect(200);
    const p = await preview();
    expect(p.distribution.find((x) => x.agent_id === sara)).toMatchObject({ on_leave: true });
    expect(p.would_move.some((m) => m.lead_id === id)).toBe(false);
    expect(p.for_review.find((r) => r.lead_id === id)).toMatchObject({ reason: "no_safe_receiver", detail: ["leave"] });
  });
});
