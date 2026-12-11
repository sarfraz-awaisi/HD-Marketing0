import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { autoShuffleLeads } from "../src/jobs/autoShuffleLeads.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import { activateReceivers, resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 101: Auto Shuffle Live. Run now and the morning job move exactly
// what the dry run plans, within its limits, through the normal handover;
// every run and move is listed; Undo within 48 hours; administrators'
// decisions on the review list. Synthetic data only; Pakistan days.
const admin = "10100000-0000-4000-8000-000000000001",
  ali = "10100000-0000-4000-8000-000000000002",
  sara = "10100000-0000-4000-8000-000000000003",
  omar = "10100000-0000-4000-8000-000000000004";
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
  if (agent) await t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [[id], admin, agent]);
  return id;
}
// As the lead's agent, through the API; with a follow-up when given.
async function call(id, outcome, agent = ali, followUp) {
  const res = await api("post", `/leads/${id}/calls/manual`, agent).send({
    answered: !unanswered.includes(outcome),
    started_at: new Date(Date.now() - 5 * 60000).toISOString(),
    duration_seconds: unanswered.includes(outcome) ? 0 : 95,
    outcome,
    ...(followUp && { follow_up_at: followUp }),
  });
  expect(res.status).toBe(201);
  if (followUp && !res.body.followup)
    await api("post", "/followups", agent)
      .send({ lead_id: id, due_at: followUp, status: "pending", notes: "Call outcome" })
      .expect(201);
}
// Moves a lead's whole history back in time (triggers off).
async function age(id, days) {
  const s = `make_interval(days=>${Number(days)})`;
  await t.pg.exec("set session_replication_role=replica");
  try {
    for (const q of [
      `update leads set assigned_at=assigned_at-${s},created_at=created_at-${s} where id=$1`,
      `update assignments set created_at=created_at-${s} where lead_id=$1`,
      `update calls set started_at=started_at-${s},ended_at=ended_at-${s},created_at=created_at-${s},outcome_submitted_at=outcome_submitted_at-${s} where lead_id=$1`,
      `update followups set created_at=created_at-${s},due_at=due_at-${s} where lead_id=$1`,
      `update crm_private.followup_changes set old_due_at=old_due_at-${s},new_due_at=new_due_at-${s},created_at=created_at-${s} where lead_id=$1`,
      `update crm_private.lead_protections set assigned_at=assigned_at-${s},created_at=created_at-${s} where lead_id=$1`,
    ])
      await t.pg.query(q, [id]);
  } finally {
    await t.pg.exec("set session_replication_role=origin");
  }
}
// Never worked for 5 working days: the dry run plans a move.
async function stale(name) {
  const id = await lead(name);
  await age(id, 5);
  return id;
}
const preview = async () => (await api("get", "/auto-shuffle/preview?page_size=200").expect(200)).body;
const owner = async (id) => (await t.one("select assigned_agent a from leads where id=$1", [id])).a;
const live = (extra = "") =>
  t.pg.query(`update crm_private.shuffle_settings set mode='live',updated_by=$1${extra} where id`, [admin]);
const PK = 5 * 3600000;
// Today (Pakistan) at hh:mm Pakistan time, as an ISO string.
const pkTime = (hh, mm = 0) => {
  const d = new Date(Date.now() + PK).toISOString().slice(0, 10);
  return new Date(Date.parse(`${d}T00:00:00Z`) + (hh * 60 + mm) * 60000 - PK).toISOString();
};

beforeAll(async () => {
  t = await startCrmDatabase();
}, 240000);
afterAll(async () => {
  await t?.pg.close();
});
beforeEach(async () => {
  // Wipes people and, by cascade, their leads, assignments and runs.
  await resetPeople(t.pg, [admin, ali, sara]);
  await t.pg.query(
    "insert into auth.users(id,email,email_confirmed_at) values($1,'omar101@gmail.com',now()) on conflict do nothing",
    [omar],
  );
  await t.pg.query("update profiles set active=true,role='agent',name='Omar Agent' where id=$1", [omar]);
  await t.pg.exec(
    "delete from crm_private.shuffle_moves where true;delete from crm_private.shuffle_runs where true;" +
      "delete from crm_private.shuffle_keeps where true;" +
      "insert into crm_private.auto_assign_settings(id) values(true) on conflict do nothing;" +
      "update crm_private.auto_assign_settings set protection=false where id;" +
      "update crm_settings set work_days='{1,2,3,4,5,6,7}',work_end='23:59',first_call_grace_minutes=1 where id;delete from attendance_holidays where true;" +
      "delete from employee_shifts where true;" +
      "update crm_private.shuffle_settings set mode='shadow',never_worked_days=3,interested_days=5,missed_followup_days=6," +
      "low_priority_days=2,low_priority_outcomes=array['Busy','Number off','No answer'],max_rotations=2,cooldown_hours=48," +
      "allow_previous_agents=false,daily_cap=20,workload_cap=300,receivers='[]',contact_gap_hours=48,run_at='10:00'," +
      "max_agents_contacted=3,uncalled_cap=150,agent_daily_shuffle_cap=10,total_daily_shuffle_cap=30,protected_inactive_days=15," +
      // Update 103: every day a run day.
      "run_days='{1,2,3,4,5,6,7}' where id",
  );
  await activateReceivers(t.pg, admin);
});

describe("Live settings (101)", () => {
  it("switches to Live only with the word LIVE, and saves the run time", async () => {
    const s = (await api("get", "/auto-shuffle/settings").expect(200)).body;
    expect(s.mode).toBe("shadow");
    expect(s.run_at).toBe("10:00:00");
    const refused = await api("put", "/auto-shuffle/settings").send({ mode: "live" }).expect(400);
    expect(refused.body.error).toMatch(/^Choose Live by typing LIVE/);
    await api("put", "/auto-shuffle/settings").send({ mode: "live", confirm: "live" }).expect(400);
    expect((await t.one("select mode from crm_private.shuffle_settings")).mode).toBe("shadow");
    const saved = (
      await api("put", "/auto-shuffle/settings").send({ mode: "live", confirm: "LIVE", run_at: "09:30" }).expect(200)
    ).body;
    expect(saved).toMatchObject({ mode: "live", run_at: "09:30:00" });
    // Already Live: saving again needs no word.
    await api("put", "/auto-shuffle/settings").send({ mode: "live", daily_cap: 25 }).expect(200);
    const late = await api("put", "/auto-shuffle/settings").send({ run_at: "20:00" }).expect(400);
    expect(late.body.error).toBe("Choose a run time between 07:00 and 19:00.");
    await api("put", "/auto-shuffle/settings").send({ run_at: "25:00" }).expect(400);
    const audit = await t.all(
      "select metadata->'before'->>'mode' b,metadata->'after'->>'mode' a from audit_log where action='auto_shuffle.settings_saved' and actor_id=$1 order by id",
      [admin],
    );
    expect(audit.some((x) => x.b === "shadow" && x.a === "live")).toBe(true);
  });
});

describe("Run now (101)", () => {
  it("moves exactly what the dry run plans, through the normal handover, and lists it", async () => {
    const ids = [await stale("Customer One"), await stale("Customer Two"), await stale("Customer Three")];
    const plan = await preview();
    expect(plan.totals.would_move).toBe(3);
    const planned = Object.fromEntries(plan.would_move.map((m) => [m.lead_id, m.to.id]));
    // Not while Shadow.
    const shadow = await api("post", "/auto-shuffle/run").expect(400);
    expect(shadow.body.error).toBe("Choose Live mode first: Run now moves leads only while Auto Shuffle is Live.");
    expect(await t.one("select count(*)::int n from crm_private.shuffle_runs")).toEqual({ n: 0 });
    await live();
    const run = (await api("post", "/auto-shuffle/run").expect(200)).body;
    expect(run).toMatchObject({ status: "moved", planned: 3, moved: 3, skipped: 0 });
    for (const id of ids) expect(await owner(id)).toBe(planned[id]);
    // Marked auto_shuffle (the rotation and daily limits count it), as the
    // administrator, with the earlier agent told it was Auto Shuffle.
    const last = await t.all(
      "select distinct on (lead_id) lead_id,agent_id,actor_id,reason from assignments where lead_id=any($1) order by lead_id,created_at desc,id desc",
      [ids],
    );
    expect(last.every((a) => a.reason === "auto_shuffle" && a.actor_id === admin)).toBe(true);
    const told = await t.one(
      "select item_count,body from notifications where user_id=$1 and type='lead_moved_away' order by updated_at desc limit 1",
      [ali],
    );
    expect(told).toEqual({
      item_count: 3,
      body: "Auto Shuffle moved them out of your list (no customer contact within the shuffle rules).",
    });
    expect(
      await t.one("select count(*)::int n from notifications where type='lead_assigned' and user_id=any($1)", [[sara, omar]]),
    ).toEqual({ n: expect.any(Number) });
    // Listed with every move.
    const list = (await api("get", "/auto-shuffle/runs").expect(200)).body;
    expect(list).toMatchObject({ mode: "live", run_at: "10:00", total: 1, worker_runs_job: false });
    expect(list.runs[0]).toMatchObject({
      id: run.runs[0],
      trigger: "manual",
      status: "moved",
      planned: 3,
      moved: 3,
      can_undo: true,
    });
    const detail = (await api("get", `/auto-shuffle/runs/${run.runs[0]}`).expect(200)).body;
    expect(detail.moves.map((m) => [m.lead_id, m.to.id, m.status, m.rule]).sort()).toEqual(
      ids.map((id) => [id, planned[id], "moved", "never_worked"]).sort(),
    );
    // Moved today and in cooldown: nothing more to move.
    const after = await preview();
    expect(after.totals).toMatchObject({ would_move: 0, shuffled_today: 3 });
    const again = (await api("post", "/auto-shuffle/run").expect(200)).body;
    expect(again).toMatchObject({ status: "nothing", moved: 0 });
    expect(
      await t.one("select count(*)::int n from audit_log where action='auto_shuffle.run' and actor_id=$1", [admin]),
    ).toEqual({ n: 2 });
  });

  it("keeps to the day's limit across runs", async () => {
    for (const n of [1, 2, 3]) await stale("Limit customer " + n);
    await live(",total_daily_shuffle_cap=2");
    expect((await api("post", "/auto-shuffle/run").expect(200)).body).toMatchObject({ moved: 2 });
    expect((await api("post", "/auto-shuffle/run").expect(200)).body).toMatchObject({ status: "nothing", moved: 0 });
    expect((await preview()).exclusion_counts).toMatchObject({ daily_limit: 1 });
  });

  it("skips a move the receiving limits refuse, with why, and the lead stays", async () => {
    const id = await stale("Refused customer");
    await live();
    // Limits on, and both receivers held from receiving (assignments only).
    await t.pg.query("update crm_private.auto_assign_settings set protection=true where id");
    await t.pg.query(
      "insert into crm_private.receiver_exceptions(agent_id,kind,purpose,reason,expires_at,created_by) select unnest($1::uuid[]),'hold','assign','Synthetic hold',now()+interval '2 days',$2",
      [[sara, omar], admin],
    );
    const run = (await api("post", "/auto-shuffle/run").expect(200)).body;
    expect(run).toMatchObject({ status: "skipped", planned: 1, moved: 0, skipped: 1 });
    expect(await owner(id)).toBe(ali);
    const detail = (await api("get", `/auto-shuffle/runs/${run.runs[0]}`).expect(200)).body;
    expect(detail.moves[0]).toMatchObject({ status: "skipped" });
    expect(detail.moves[0].note).toMatch(/^Choose another agent: (Sara|Omar) Agent cannot receive leads now/);
    expect(detail.can_undo).toBe(false);
  });

  it("ends the protection of a protected lead past its protected days", async () => {
    const id = await lead("Protected customer");
    await call(id, "Interested", ali, new Date(Date.now() + 86400000).toISOString());
    await api("post", `/leads/${id}/protect`, ali).send({}).expect(200);
    await age(id, 20);
    const plan = await preview();
    const move = plan.would_move.find((m) => m.lead_id === id);
    expect(move).toMatchObject({ rule: "protected_inactive" });
    await live();
    expect((await api("post", "/auto-shuffle/run").expect(200)).body).toMatchObject({ moved: 1 });
    expect(await owner(id)).toBe(move.to.id);
    expect(
      await t.one("select end_reason from crm_private.lead_protections where lead_id=$1", [id]),
    ).toEqual({ end_reason: "owner_changed" });
  });
});

describe("The morning job (101)", () => {
  it("runs once each run day from the run time, as the administrator who saved", async () => {
    const id = await stale("Morning customer");
    expect(await autoShuffleLeads(t.db, { now: pkTime(10, 5) })).toMatchObject({ status: "off" });
    await live();
    expect(await autoShuffleLeads(t.db, { now: pkTime(9, 59) })).toMatchObject({ status: "not_due" });
    const today = new Date(Date.now() + PK).getUTCDay() || 7;
    const others = [1, 2, 3, 4, 5, 6, 7].filter((d) => d !== today);
    // Update 103: the Auto Shuffle run days decide, not the CRM's work days.
    await t.pg.query("update crm_private.shuffle_settings set run_days=$1 where id", [others]);
    expect(await autoShuffleLeads(t.db, { now: pkTime(10, 5) })).toMatchObject({ status: "not_run_day" });
    await t.pg.query("update crm_private.shuffle_settings set run_days='{1,2,3,4,5,6,7}' where id");
    await t.pg.query("update crm_settings set work_days=$1 where id", [others]);
    // A run day the CRM is closed: it runs.
    expect(await autoShuffleLeads(t.db, { now: pkTime(10, 5) })).toMatchObject({ status: "moved", moved: 1 });
    expect(await owner(id)).not.toBe(ali);
    expect(await autoShuffleLeads(t.db, { now: pkTime(10, 6) })).toMatchObject({ status: "done_today" });
    const runs = await t.all("select trigger,actor_id,part,status from crm_private.shuffle_runs");
    expect(runs).toEqual([{ trigger: "schedule", actor_id: admin, part: 1, status: "moved" }]);
  });

  it("records one failed run a day when the saving administrator can no longer make changes", async () => {
    await stale("Waiting customer");
    await live();
    await t.pg.query("update crm_private.shuffle_settings set updated_by=$1 where id", [ali]);
    await expect(autoShuffleLeads(t.db, { now: pkTime(10, 5) })).rejects.toThrow("Auto Shuffle run failed");
    expect(await autoShuffleLeads(t.db, { now: pkTime(10, 6) })).toMatchObject({ status: "done_today" });
    const runs = await t.all("select status,reason from crm_private.shuffle_runs");
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("failed");
    expect(runs[0].reason).toMatch(/^The administrator who saved the Auto Shuffle settings can no longer make changes/);
    expect(await t.one("select count(*)::int n from assignments where reason='auto_shuffle'")).toEqual({ n: 0 });
  });
});

describe("Undo (101)", () => {
  it("moves untouched leads back, keeps worked ones with why, and only once", async () => {
    const a = await stale("Undo one"),
      b = await stale("Undo two");
    await live();
    const run = (await api("post", "/auto-shuffle/run").expect(200)).body.runs[0];
    const bOwner = await owner(b);
    await call(b, "Interested", bOwner);
    const undo = (await api("post", `/auto-shuffle/runs/${run}/undo`).expect(200)).body;
    expect(undo).toMatchObject({ undone: 1, kept: 1 });
    expect(await owner(a)).toBe(ali);
    expect(await owner(b)).toBe(bOwner);
    const back = await t.one(
      "select reason,actor_id from assignments where lead_id=$1 order by created_at desc,id desc limit 1",
      [a],
    );
    expect(back).toEqual({ reason: "shuffle_undo", actor_id: admin });
    const moves = Object.fromEntries(undo.run.moves.map((m) => [m.lead_id, m]));
    expect(moves[a]).toMatchObject({ status: "undone", note: null });
    expect(moves[b].status).toBe("moved");
    expect(moves[b].note).toMatch(/^Not undone: a call was recorded on it after the move \((Sara|Omar) Agent is working it\)\.$/);
    expect(undo.run).toMatchObject({ undo_summary: { undone: 1, kept: 1 }, can_undo: false });
    const twice = await api("post", `/auto-shuffle/runs/${run}/undo`).expect(409);
    expect(twice.body.error).toBe("This run was already undone.");
  });

  it("is possible for 48 hours only", async () => {
    await stale("Old run customer");
    await live();
    const run = (await api("post", "/auto-shuffle/run").expect(200)).body.runs[0];
    await t.pg.query("update crm_private.shuffle_runs set created_at=now()-interval '49 hours' where id=$1", [run]);
    const late = await api("post", `/auto-shuffle/runs/${run}/undo`).expect(409);
    expect(late.body.error).toBe("A run can be undone within 48 hours only. Move these leads from All leads instead.");
    await api("post", "/auto-shuffle/runs/not-a-uuid/undo").expect(400);
    await api("post", `/auto-shuffle/runs/${ali}/undo`).expect(404);
    // Administrators only.
    await api("post", `/auto-shuffle/runs/${run}/undo`, ali).expect(403);
    await api("post", "/auto-shuffle/run", ali).expect(403);
  });
});

describe("Review list decisions (101)", () => {
  it("closes as Lost, keeps with the agent for some days, or moves, each audited", async () => {
    const x = await lead("Review one"),
      y = await lead("Review two"),
      z = await lead("Review three");
    await call(x, "Not interested");
    await call(y, "Wrong number");
    await call(z, "Not interested");
    for (const id of [x, y, z]) await age(id, 3);
    const review = new Set((await preview()).for_review.map((r) => r.lead_id));
    expect([x, y, z].every((id) => review.has(id))).toBe(true);

    const closed = (
      await api("post", "/auto-shuffle/review")
        .send({
          action: "close_lost",
          lead_ids: [x, y],
          expected: { [x]: ali, [y]: ali },
          lost_reason: "not_interested",
          note: "Checked by admin",
        })
        .expect(200)
    ).body;
    expect(closed).toMatchObject({ done: 2, skipped: 0, failed: 0, not_done: [] });
    expect(closed.done_leads.map((d) => d.lead_id).sort()).toEqual([x, y].sort());
    expect(await t.one("select status,lost_reason,lost_note from leads where id=$1", [x])).toEqual({
      status: "lost",
      lost_reason: "not_interested",
      lost_note: "Checked by admin",
    });
    expect(
      await t.one("select count(*)::int n from audit_log where action='auto_shuffle.review_close_lost' and actor_id=$1", [admin]),
    ).toEqual({ n: 2 });
    const twice = (
      await api("post", "/auto-shuffle/review")
        .send({ action: "close_lost", lead_ids: [x], expected: { [x]: ali }, lost_reason: "other" })
        .expect(200)
    ).body;
    expect(twice.done).toBe(0);
    expect(twice.not_done).toEqual([
      { lead_id: x, lead_no: expect.any(Number), reason: "Already closed as Lost.", kind: "skipped" },
    ]);

    await api("post", "/auto-shuffle/review")
      .send({ action: "keep", lead_ids: [z], expected: { [z]: ali }, days: 7, reason: "Hi" })
      .expect(400);
    const kept = (
      await api("post", "/auto-shuffle/review")
        .send({ action: "keep", lead_ids: [z], expected: { [z]: ali }, days: 7, reason: "Customer is travelling" })
        .expect(200)
    ).body;
    expect(kept.done).toBe(1);
    const p = await preview();
    expect(p.for_review.some((r) => [x, y, z].includes(r.lead_id))).toBe(false);
    expect(p.excluded.find((e) => e.lead_id === z)).toMatchObject({ reason: "kept", detail: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    expect(p.exclusion_counts).toMatchObject({ kept: 1 });

    // Move needs a reason.
    await api("post", "/auto-shuffle/review")
      .send({ action: "move", lead_ids: [z], expected: { [z]: ali }, agent_id: omar })
      .expect(400);
    const moved = (
      await api("post", "/auto-shuffle/review")
        .send({ action: "move", lead_ids: [z], expected: { [z]: ali }, agent_id: omar, reason: "Ali is overloaded" })
        .expect(200)
    ).body;
    expect(moved.done).toBe(1);
    expect(await owner(z)).toBe(omar);
    expect(
      await t.one("select reason from assignments where lead_id=$1 order by created_at desc,id desc limit 1", [z]),
    ).toEqual({ reason: "shuffle_review" });
    // A keep is for the agent it was given with.
    expect((await preview()).excluded.find((e) => e.lead_id === z)?.reason).not.toBe("kept");
    const same = (
      await api("post", "/auto-shuffle/review")
        .send({ action: "move", lead_ids: [z], expected: { [z]: omar }, agent_id: omar, reason: "Ali is overloaded" })
        .expect(200)
    ).body;
    expect(same.not_done[0].reason).toBe("Already with this agent.");

    await api("post", "/auto-shuffle/review").send({ action: "delete", lead_ids: [z], expected: { [z]: omar } }).expect(400);
    await api("post", "/auto-shuffle/review")
      .send({ action: "move", lead_ids: [z], expected: { [z]: omar }, agent_id: admin, reason: "Not an agent" })
      .expect(400);
    // Every chosen lead needs the agent the administrator saw with it.
    await api("post", "/auto-shuffle/review")
      .send({ action: "close_lost", lead_ids: [y, z], expected: { [z]: omar }, lost_reason: "other" })
      .expect(400);
    await api("post", "/auto-shuffle/review", ali)
      .send({ action: "close_lost", lead_ids: [y], expected: { [y]: ali }, lost_reason: "other" })
      .expect(403);
  });
});

// ---------------------------------------------------------------------------
// Safety review (2026-12-08): commitments, the plan decided again on the
// locked lead, the kill switch, Undo after work, review guards, the run's
// window and failures. A test hook runs SQL between the plan and the lock
// (after the run's row is written) or after a move, as another session
// would; real concurrent sessions are checked against local Postgres too.
// ---------------------------------------------------------------------------
async function hook(table, sql) {
  await t.pg.exec(
    `create or replace function public.t101_hook() returns trigger language plpgsql as $f$ begin ${sql}; return null; end $f$;` +
      `drop trigger if exists t101_hook on crm_private.${table};` +
      `create trigger t101_hook after insert on crm_private.${table} for each row execute function public.t101_hook();`,
  );
}
afterEach(async () => {
  await t.pg.exec(
    "drop trigger if exists t101_hook on crm_private.shuffle_runs;drop trigger if exists t101_hook on crm_private.shuffle_moves;" +
      "drop function if exists public.t101_hook();",
  );
});
async function insertReplica(sql, args) {
  await t.pg.exec("set session_replication_role=replica"); // no property fixture needed
  try {
    await t.pg.query(sql, args);
  } finally {
    await t.pg.exec("set session_replication_role=origin");
  }
}
const followups = (id) =>
  // Oldest first; in one transaction, the replaced follow-up before its replacement.
  t.all(
    "select id,status,agent_id,due_at,notes,completed_at from followups where lead_id=$1 order by created_at,status='pending',id",
    [id],
  );
const runNow = async () => (await api("post", "/auto-shuffle/run").expect(200)).body;
const moves = async (run) =>
  Object.fromEntries((await api("get", `/auto-shuffle/runs/${run}`).expect(200)).body.moves.map((m) => [m.lead_id, m]));
const tomorrow = () => new Date(Date.now() + 86400000).toISOString();
// A customer-backed follow-up (an answered call, then the follow-up), then
// everything moved back so the follow-up is overdue and the lead qualifies
// as a missed follow-up.
async function missedFollowUp(name) {
  const id = await lead(name);
  await call(id, "Interested", ali, tomorrow());
  await age(id, 9);
  return id;
}

describe("Safety: the plan is decided again at the move (101)", () => {
  it("leaves a lead whose agent called and booked a callback after the plan", async () => {
    const id = await stale("Race customer"),
      other = await stale("Race other");
    await live();
    await hook(
      "shuffle_runs",
      `perform public.crm_mutate('calls',null,jsonb_build_object('lead_id','${id}','status','completed','outcome','Interested','duration_seconds',90),'${ali}','race');` +
        `perform public.crm_mutate('followups',null,jsonb_build_object('lead_id','${id}','due_at',(now()+interval '1 day')::text,'notes','Customer asked for a call tomorrow'),'${ali}','race')`,
    );
    const run = await runNow();
    expect(run).toMatchObject({ planned: 2, moved: 1, skipped: 1 });
    expect(await owner(id)).toBe(ali);
    expect(await owner(other)).not.toBe(ali);
    expect((await followups(id)).map((f) => [f.status, f.agent_id])).toEqual([["pending", ali]]);
    const m = await moves(run.runs[0]);
    expect(m[id]).toMatchObject({ status: "skipped" });
    expect(m[id].note).toMatch(/^Its situation changed before the move/);
    expect(await t.one("select count(*)::int n from assignments where lead_id=$1 and reason='auto_shuffle'", [id])).toEqual({ n: 0 });
  });

  it("hands over a follow-up booked during the run instead of losing it", async () => {
    const id = await stale("Booked during the run");
    await live();
    // No answered call: not a customer commitment, so the lead still moves.
    await hook(
      "shuffle_runs",
      `perform public.crm_mutate('followups',null,jsonb_build_object('lead_id','${id}','due_at',(now()+interval '2 days')::text,'notes','Try again'),'${ali}','race')`,
    );
    const run = await runNow();
    expect(run).toMatchObject({ moved: 1 });
    const to = await owner(id);
    const f = await followups(id);
    expect(f.map((x) => [x.status, x.agent_id])).toEqual([
      ["cancelled", ali],
      ["pending", to],
    ]);
    expect(f[0].completed_at).toBeNull();
    // Kept at the booked time, for the new agent.
    expect(new Date(f[1].due_at).getTime()).toBe(new Date(f[0].due_at).getTime());
    expect(f[1].notes).toMatch(/^Moved to you by Auto Shuffle\. A follow-up was booked for .+ before the move/);
  });

  it("stops the moves still to come when Auto Shuffle is switched off during a run", async () => {
    const ids = [];
    for (const n of [1, 2, 3]) ids.push(await stale("Switch customer " + n));
    await live();
    await hook("shuffle_moves", "update crm_private.shuffle_settings set mode='off' where id");
    const run = await runNow();
    expect(run).toMatchObject({ planned: 3, moved: 1, skipped: 2 });
    const m = Object.values(await moves(run.runs[0]));
    expect(m.filter((x) => x.status === "skipped").map((x) => x.note)).toEqual([
      "Auto Shuffle was switched off during this run: the lead stays with its agent.",
      "Auto Shuffle was switched off during this run: the lead stays with its agent.",
    ]);
    expect(await t.one("select more,reason from crm_private.shuffle_runs")).toEqual({
      more: false,
      reason: "Stopped: Auto Shuffle was switched off during the run.",
    });
    expect((await Promise.all(ids.map(owner))).filter((a) => a === ali)).toHaveLength(2);
    // Off and Shadow move nothing.
    expect(await autoShuffleLeads(t.db, { now: pkTime(10, 5) })).toMatchObject({ status: "off" });
    await t.pg.query("update crm_private.shuffle_settings set mode='shadow' where id");
    expect(await autoShuffleLeads(t.db, { now: pkTime(10, 5) })).toMatchObject({ status: "off" });
    await api("post", "/auto-shuffle/run").expect(400);
  });
});

describe("Safety: commitments (101)", () => {
  it("turns an overdue follow-up into one recovery follow-up for the new agent, with history", async () => {
    const id = await missedFollowUp("Missed callback");
    const [old] = await followups(id);
    expect((await preview()).would_move.find((m) => m.lead_id === id)).toMatchObject({ rule: "missed_followup" });
    await live();
    const run = await runNow();
    expect(run).toMatchObject({ moved: 1 });
    const to = await owner(id);
    const f = await followups(id);
    expect(f).toHaveLength(2);
    // Cancelled, not completed, and kept in history.
    expect(f[0]).toMatchObject({ id: old.id, status: "cancelled", completed_at: null });
    expect(
      await t.one("select count(*)::int n from audit_log where action='followup.reassignment_cancelled' and entity_id=$1", [old.id]),
    ).toEqual({ n: 1 });
    // One pending follow-up: the new agent's, by their first-call deadline.
    const due = (await t.one("select call_due_at from leads where id=$1", [id])).call_due_at;
    expect(f[1]).toMatchObject({ status: "pending", agent_id: to });
    expect(new Date(f[1].due_at).getTime()).toBe(new Date(due).getTime());
    expect(f[1].notes).toMatch(/^Moved to you by Auto Shuffle\. A follow-up on this lead \(due .+\) was not done before the move: call the customer and save the outcome\.$/);
    const handover = await t.one("select actor_id,metadata from audit_log where action='followup.handover' and entity_id=$1", [f[1].id]);
    expect(handover.actor_id).toBe(admin);
    expect(handover.metadata).toMatchObject({ lead_id: id, agent_id: to, previous_agent_id: ali, replaces: [old.id], missed: true, reason: "auto_shuffle" });
    expect((await moves(run.runs[0]))[id].followup).toMatchObject({ cancelled: 1, followup_id: f[1].id, missed: true });
    // One notification for the new agent: the lead itself.
    expect(await t.all("select type,item_count from notifications where user_id=$1", [to])).toEqual([
      { type: "lead_assigned", item_count: 1 },
    ]);
  });

  it("treats an internal postponement as overdue (095) and hands it over by the first-call deadline", async () => {
    const id = await missedFollowUp("Postponed callback");
    const [old] = await followups(id);
    await t.one(
      "select followup_change($1,$2,jsonb_build_object('due_at',(now()+interval '3 days')::text),'internal','Busy week','t') v",
      [ali, old.id],
    );
    expect((await preview()).would_move.find((m) => m.lead_id === id)).toMatchObject({ rule: "missed_followup" });
    await live();
    expect(await runNow()).toMatchObject({ moved: 1 });
    const f = await followups(id);
    const due = (await t.one("select call_due_at from leads where id=$1", [id])).call_due_at;
    expect(f.filter((x) => x.status === "pending")).toHaveLength(1);
    expect(new Date(f[1].due_at).getTime()).toBe(new Date(due).getTime());
  });

  it("never moves a genuine callback, a booked visit or an open deal; sends an unresolved visit for review", async () => {
    const callback = await lead("Genuine callback");
    await call(callback, "Interested", ali, new Date(Date.now() + 12 * 86400000).toISOString());
    await age(callback, 9); // the callback is still 3 days ahead
    const visit = await stale("Booked visit");
    await insertReplica(
      "insert into visits(lead_id,property_id,agent_id,scheduled_at,status) values($1,gen_random_uuid(),$2,now()+interval '2 days','scheduled')",
      [visit, ali],
    );
    const past = await stale("Visit never resolved");
    await insertReplica(
      "insert into visits(lead_id,property_id,agent_id,scheduled_at,status) values($1,gen_random_uuid(),$2,now()-interval '1 day','scheduled')",
      [past, ali],
    );
    const deal = await stale("Open deal");
    await insertReplica(
      "insert into deals(lead_id,property_id,agent_id,stage,expected_value) values($1,gen_random_uuid(),$2,'negotiation',5000000)",
      [deal, ali],
    );
    const plain = await stale("Plain customer");
    const p = await preview();
    expect(p.would_move.map((m) => m.lead_id)).toEqual([plain]);
    expect(p.for_review.find((r) => r.lead_id === past)).toMatchObject({ reason: "visit_unresolved" });
    await live();
    expect(await runNow()).toMatchObject({ planned: 1, moved: 1 });
    for (const id of [callback, visit, past, deal]) expect(await owner(id)).toBe(ali);
    expect((await followups(callback)).map((f) => f.status)).toEqual(["pending"]);
    expect(await t.one("select count(*)::int n from visits where status='scheduled' and lead_id=any($1)", [[visit, past]])).toEqual({ n: 2 });
    // The move itself refuses them too, whatever a plan said.
    for (const [id, text] of [
      [visit, /site visit marked scheduled/],
      [past, /site visit marked scheduled/],
      [deal, /open deal/],
    ])
      await expect(t.one("select shuffle_handover($1,$2,$3,'t','auto_shuffle') v", [id, admin, omar])).rejects.toThrow(text);
    await expect(t.one("select shuffle_handover($1,$2,$3,'t','other') v", [plain, admin, ali])).rejects.toThrow("Unknown handover.");
    // Not callable by the server's role: only through the run, Undo or review.
    expect(
      await t.one(
        "select has_function_privilege('service_role','public.shuffle_handover(uuid,uuid,uuid,text,text)','execute') s,has_function_privilege('authenticated','public.shuffle_handover(uuid,uuid,uuid,text,text)','execute') a",
      ),
    ).toEqual({ s: false, a: false });
  });

  it("hands over a protected lead's overdue follow-up when its protection ends", async () => {
    const id = await lead("Protected follow-up");
    await call(id, "Interested", ali, tomorrow());
    await api("post", `/leads/${id}/protect`, ali).send({}).expect(200);
    await age(id, 20);
    await live();
    expect(await runNow()).toMatchObject({ moved: 1 });
    const f = await followups(id);
    expect(f.map((x) => x.status)).toEqual(["cancelled", "pending"]);
    expect(f[1].agent_id).toBe(await owner(id));
    expect(await t.one("select end_reason from crm_private.lead_protections where lead_id=$1", [id])).toEqual({
      end_reason: "owner_changed",
    });
  });
});

describe("Safety: Undo (101)", () => {
  it("brings the lead and its one follow-up back, with accurate notifications", async () => {
    const id = await missedFollowUp("Undo callback");
    await live();
    const run = (await runNow()).runs[0];
    const to = await owner(id);
    const undo = (await api("post", `/auto-shuffle/runs/${run}/undo`).expect(200)).body;
    expect(undo).toMatchObject({ undone: 1, kept: 0 });
    expect(await owner(id)).toBe(ali);
    const f = await followups(id);
    expect(f.map((x) => [x.status, x.agent_id])).toEqual([
      ["cancelled", ali],
      ["cancelled", to],
      ["pending", ali],
    ]);
    // Still the missed follow-up (its first due), by the earlier agent's new first-call deadline.
    expect(f[2].notes).toMatch(
      /^Back with you: an administrator undid an Auto Shuffle move\. A follow-up on this lead \(due .+\) was not done before the move: call the customer and save the outcome\.$/,
    );
    expect(f[2].notes.match(/\(due (.+?)\)/)[1]).toBe(f[1].notes.match(/\(due (.+?)\)/)[1]);
    const due = (await t.one("select call_due_at from leads where id=$1", [id])).call_due_at;
    expect(new Date(f[2].due_at).getTime()).toBe(new Date(due).getTime());
    expect(undo.run.moves[0].followup.undo).toMatchObject({ cancelled: 1, followup_id: f[2].id });
    expect(
      await t.one("select title from notifications where user_id=$1 and type='lead_assigned' order by updated_at desc limit 1", [ali]),
    ).toEqual({ title: expect.stringMatching(/^Lead back with you: HD-\d{6}$/) });
    expect(
      await t.one("select body from notifications where user_id=$1 and type='lead_moved_away' order by updated_at desc limit 1", [to]),
    ).toEqual({ body: "An administrator undid an Auto Shuffle move: Undo callback went back to its earlier agent." });
    expect(await t.one("select count(*)::int n from audit_log where action='auto_shuffle.move_undone' and entity_id=$1", [id])).toEqual({
      n: 1,
    });
    // Undo and a new run cannot loop or pass the limits: cooldown, and the
    // day's moves still count.
    expect(await runNow()).toMatchObject({ status: "nothing", moved: 0 });
    expect((await preview()).totals.shuffled_today).toBe(1);
  });

  it("keeps every lead with newer work or an unsafe way back, each with why", async () => {
    const ids = {};
    for (const k of ["followup", "note", "dnc", "leave"]) ids[k] = await missedFollowUp("Undo " + k);
    await live();
    const run = (await runNow()).runs[0];
    const to = Object.fromEntries(await Promise.all(Object.entries(ids).map(async ([k, id]) => [k, await owner(id)])));
    const recovery = (await followups(ids.followup))[1].id;
    await t.one("select crm_mutate('followups',$1,jsonb_build_object('due_at',(now()+interval '2 days')::text),$2,'t') v", [
      recovery,
      to.followup,
    ]);
    await t.one("select crm_mutate('notes',null,jsonb_build_object('lead_id',$1::text,'body','Spoke to the family'),$2,'t') v", [
      ids.note,
      to.note,
    ]);
    await api("post", `/leads/${ids.dnc}/do-not-contact`, to.dnc).send({ reason: "Asked us to stop calling" }).expect(201);
    await t.pg.query(
      "insert into attendance_leave_requests(user_id,leave_type,start_date,end_date,reason,status,reviewer_id,reviewed_at) values($1,'casual',(now() at time zone 'Asia/Karachi')::date,(now() at time zone 'Asia/Karachi')::date,'Family event','approved',$2,now())",
      [ali, admin],
    );
    const undo = (await api("post", `/auto-shuffle/runs/${run}/undo`).expect(200)).body;
    expect(undo).toMatchObject({ undone: 0, kept: 4 });
    const notes = Object.fromEntries(undo.run.moves.map((m) => [m.lead_id, m.note]));
    expect(notes[ids.followup]).toBe("Not undone: a follow-up was booked, changed or done on it after the move.");
    expect(notes[ids.note]).toBe("Not undone: a note was added to it after the move.");
    expect(notes[ids.dnc]).toMatch(/^Not undone: /);
    expect(notes[ids.leave]).toBe("Not undone: the earlier agent is on approved leave today.");
    for (const [k, id] of Object.entries(ids)) expect(await owner(id)).toBe(to[k]);
    expect(await t.one("select count(*)::int n from assignments where reason='shuffle_undo'")).toEqual({ n: 0 });
  });
});

describe("Safety: review decisions (101)", () => {
  it("never closes a deal, a visit, a callback or a protected lead, and checks the agent seen", async () => {
    const deal = await lead("Review deal"),
      visit = await lead("Review visit"),
      callback = await lead("Review callback"),
      prot = await lead("Review protected"),
      dnc = await lead("Review do not contact"),
      plain = await lead("Review plain"),
      changed = await lead("Review changed");
    await insertReplica(
      "insert into deals(lead_id,property_id,agent_id,stage,expected_value) values($1,gen_random_uuid(),$2,'discussion',5000000)",
      [deal, ali],
    );
    await insertReplica(
      "insert into visits(lead_id,property_id,agent_id,scheduled_at,status) values($1,gen_random_uuid(),$2,now()+interval '2 days','scheduled')",
      [visit, ali],
    );
    await call(callback, "Not interested", ali, tomorrow());
    await call(prot, "Interested", ali, tomorrow());
    await api("post", `/leads/${prot}/protect`, ali).send({}).expect(200);
    await age(prot, 3); // its follow-up is overdue; the protection is not
    await call(dnc, "Not interested");
    await api("post", `/leads/${dnc}/do-not-contact`, ali).send({ reason: "Asked us to stop calling" }).expect(201);
    await call(plain, "Not interested");
    const all = [deal, visit, callback, prot, dnc, plain, changed];
    const expected = Object.fromEntries(all.map((id) => [id, ali]));
    expected[changed] = sara; // the agent seen is not the agent now
    const r = (
      await api("post", "/auto-shuffle/review")
        .send({ action: "close_lost", lead_ids: all, expected, lost_reason: "not_interested" })
        .expect(200)
    ).body;
    expect(r).toMatchObject({ done: 2, skipped: 5, failed: 0 });
    expect(r.done_leads.map((d) => d.lead_id).sort()).toEqual([dnc, plain].sort());
    const why = Object.fromEntries(r.not_done.map((x) => [x.lead_id, x.reason]));
    expect(why[deal]).toBe("It has an open deal: close or update the deal first.");
    expect(why[visit]).toMatch(/^It has a site visit marked scheduled for .+: complete or cancel the visit first\.$/);
    expect(why[callback]).toMatch(/^It has a follow-up booked for .+: the customer may be expecting a call\.$/);
    expect(why[prot]).toBe("It is a protected lead: end its protection first.");
    expect(why[changed]).toBe("Its agent changed since you chose it: reload the review list.");
    for (const id of [deal, visit, callback, prot, changed]) expect((await t.one("select status from leads where id=$1", [id])).status).not.toBe("lost");
    // Do Not Contact stays when the lead is closed.
    expect(await t.one("select lead_contact_blocked($1) b", [dnc])).toEqual({ b: true });
    expect(
      await t.one("select count(*)::int n from audit_log where action='auto_shuffle.review_close_lost'"),
    ).toEqual({ n: 2 });
  });

  it("moves with a reason, handing the follow-up over, and refuses Do Not Contact and visits", async () => {
    const missed = await missedFollowUp("Review missed"),
      blocked = await lead("Review blocked"),
      visit = await lead("Review visiting");
    await api("post", `/leads/${blocked}/do-not-contact`, ali).send({ reason: "Asked us to stop calling" }).expect(201);
    await insertReplica(
      "insert into visits(lead_id,property_id,agent_id,scheduled_at,status) values($1,gen_random_uuid(),$2,now()+interval '2 days','scheduled')",
      [visit, ali],
    );
    const all = [missed, blocked, visit];
    const r = (
      await api("post", "/auto-shuffle/review")
        .send({
          action: "move",
          lead_ids: all,
          expected: Object.fromEntries(all.map((id) => [id, ali])),
          agent_id: omar,
          reason: "Ali is overloaded this week",
        })
        .expect(200)
    ).body;
    expect(r).toMatchObject({ done: 1, skipped: 2 });
    expect(await owner(missed)).toBe(omar);
    expect(await owner(blocked)).toBe(ali);
    expect(await owner(visit)).toBe(ali);
    const f = await followups(missed);
    expect(f.map((x) => [x.status, x.agent_id])).toEqual([
      ["cancelled", ali],
      ["pending", omar],
    ]);
    expect(f[1].notes).toMatch(/^Moved to you by an administrator \(Auto Shuffle review list\)\. /);
    expect(
      (await t.one("select metadata from audit_log where action='auto_shuffle.review_move' and entity_id=$1", [missed])).metadata,
    ).toMatchObject({ note: "Ali is overloaded this week", to_agent: omar, followup: { cancelled: 1 } });
  });
});

describe("Safety: the run's window and failures (101)", () => {
  it("records a missed day when the run did not start in its window, with no catch-up", async () => {
    const id = await stale("Late customer");
    await live();
    expect(await autoShuffleLeads(t.db, { now: pkTime(12, 30) })).toMatchObject({ status: "missed" });
    expect(await autoShuffleLeads(t.db, { now: pkTime(12, 31) })).toMatchObject({ status: "done_today" });
    expect(await autoShuffleLeads(t.db, { now: pkTime(15, 0) })).toMatchObject({ status: "done_today" });
    const runs = await t.all("select status,more,reason from crm_private.shuffle_runs");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: "missed", more: false });
    expect(runs[0].reason).toMatch(/^Today's scheduled run did not start between 10:00 and 12:00/);
    expect(await owner(id)).toBe(ali);
    const list = (await api("get", "/auto-shuffle/runs").expect(200)).body;
    expect(list).toMatchObject({ run_at: "10:00", run_until: "12:00", run_now_until: "23:58" });
  });

  it("starts only while a lead given now gets today's first-call deadline", async () => {
    await stale("Short day customer");
    await live();
    await t.pg.query("update crm_settings set work_end='11:00',first_call_grace_minutes=30 where id");
    expect(await autoShuffleLeads(t.db, { now: pkTime(10, 45) })).toMatchObject({ status: "missed" });
    // The run time must leave room for the first calls.
    const late = await api("put", "/auto-shuffle/settings").send({ run_at: "10:30" }).expect(400);
    expect(late.body.error).toBe(
      "Choose a run time before 10:30: leads moved later could not get their first call before the CRM closes.",
    );
    await api("put", "/auto-shuffle/settings").send({ run_at: "10:00" }).expect(200);
  });

  it("lets Run now work on the run days until the first-call cutoff only", async () => {
    await stale("Run now customer");
    await live();
    await t.pg.query("update crm_settings set work_end='18:00',first_call_grace_minutes=120 where id");
    await expect(t.one("select shuffle_run($1,'manual','t',$2) v", [admin, pkTime(16, 30)])).rejects.toThrow(
      "Run now works until 16:00 on run days, so that the receiving agents can make the first calls before the CRM closes. Try again on the next run day.",
    );
    // Update 103: a CRM holiday or day off no longer stops it on a run day.
    await t.pg.query("insert into attendance_holidays(holiday_date,name) values((now() at time zone 'Asia/Karachi')::date,'Test holiday')");
    await t.pg.query(
      "update crm_settings set work_days=array(select d from generate_series(1,7) d where d<>extract(isodow from now() at time zone 'Asia/Karachi')::int) where id",
    );
    // A day not chosen: through the API the administrator reads why (not a
    // generic error), and nothing is recorded.
    await t.pg.query(
      "update crm_private.shuffle_settings set run_days=array(select d from generate_series(1,7) d where d<>extract(isodow from now() at time zone 'Asia/Karachi')::int)::smallint[] where id",
    );
    const notChosen = await api("post", "/auto-shuffle/run").expect(409);
    expect(notChosen.body.error).toMatch(
      /^Run now works on the Auto Shuffle run days only, and today \([A-Z][a-z]+day\) is not one: choose it under Run days first\.$/,
    );
    expect(await t.one("select count(*)::int n from crm_private.shuffle_runs")).toEqual({ n: 0 });
    await t.pg.query("update crm_private.shuffle_settings set run_days='{1,2,3,4,5,6,7}' where id");
    // 3 PM on a run day that is a CRM holiday and day off: in time.
    expect((await t.one("select shuffle_run($1,'manual','t',$2) v", [admin, pkTime(15, 0)])).v).toMatchObject({ moved: 1 });
    expect(await t.one("select count(*)::int n from crm_private.shuffle_runs")).toEqual({ n: 1 });
  });

  it("records a failed run, tries again at most three times a day, then stops", async () => {
    await stale("Failure customer");
    await live();
    const broken = {
      rpc: (name, args) =>
        name === "shuffle_run"
          ? Promise.resolve({ data: null, error: { code: "XX000", message: "Simulated database failure" } })
          : t.db.rpc(name, args),
    };
    for (const n of [1, 2, 3]) await expect(autoShuffleLeads(broken, { now: pkTime(10, 5 + n) })).rejects.toThrow();
    const runs = await t.all("select part,status,more,reason from crm_private.shuffle_runs order by part");
    expect(runs.map((r) => [r.part, r.status, r.more])).toEqual([
      [1, "failed", true],
      [2, "failed", true],
      [3, "failed", false],
    ]);
    expect(runs[0].reason).toMatch(/^The scheduled run stopped with an error and moved nothing: .+ It is tried again in a minute\.$/);
    expect(runs[2].reason).toMatch(/It is not tried again today/);
    expect(await autoShuffleLeads(t.db, { now: pkTime(10, 10) })).toMatchObject({ status: "done_today" });
    expect(await t.one("select count(*)::int n from audit_log where action='auto_shuffle.run_failed'")).toEqual({ n: 3 });
    expect(await t.one("select count(*)::int n from assignments where reason='auto_shuffle'")).toEqual({ n: 0 });
    const list = (await api("get", "/auto-shuffle/runs").expect(200)).body;
    expect(list.runs[0]).toMatchObject({ status: "failed", can_undo: false });
  });

  // Update 103 (owner, 2026-12-12): a receiver's own shift no longer holds
  // the lead back; on a run day every ticked receiver can get leads.
  it("gives leads to a receiver whose own shift ends before a first call (update 103)", async () => {
    const id = await stale("Evening customer");
    await t.pg.query("update crm_settings set first_call_grace_minutes=600 where id");
    await t.pg.query(
      "insert into employee_shifts(user_id,effective_from,follows_company,label,shift_start,shift_end,work_days,grace_minutes,created_by,reason)" +
        " values($1,current_date-30,false,'Early shift','00:00','09:00','{1,2,3,4,5,6,7}',15,$2,'Shift ending test')",
      [sara, admin],
    );
    await t.pg.exec(`update crm_private.shuffle_settings set receivers='[{"agent_id":"${sara}"}]' where id`);
    const p = await preview();
    expect(p.distribution.find((d) => d.agent_id === sara)).toMatchObject({ shift_ending: true, day_off: false });
    expect(p.would_move.find((m) => m.lead_id === id).to.id).toBe(sara);
    expect(p.excluded.some((e) => e.lead_id === id)).toBe(false);
    expect(p.for_review.some((r) => r.lead_id === id)).toBe(false);
  });
});

describe("Safety: Calls completed after an Undo (101)", () => {
  it("does not count a lead moved back the same day for the agent who lost it", async () => {
    const id = await stale("KPI customer");
    await live();
    const run = (await runNow()).runs[0];
    const to = await owner(id);
    await api("post", `/auto-shuffle/runs/${run}/undo`).expect(200);
    const kpi = async (agent) =>
      (
        await t.one(
          "select kpi_measures((now() at time zone 'Asia/Karachi')::date,(now() at time zone 'Asia/Karachi')::date,$1,now()) k",
          [agent],
        )
      ).k;
    const theirs = (await kpi(to)).find((r) => r.call_activity)?.call_activity;
    expect(theirs?.assigned ?? 0).toBe(0);
    // The earlier agent has it again today (the KPI's own rule, unchanged).
    expect((await kpi(ali)).find((r) => r.call_activity)?.call_activity).toEqual({ assigned: 1, completed: 0 });
  });
});
