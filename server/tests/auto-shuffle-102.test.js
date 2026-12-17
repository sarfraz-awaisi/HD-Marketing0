import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import { activateReceivers, resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 102: agents excluded from Auto Shuffle. Their leads are not checked,
// moved or reviewed by Auto Shuffle, and they receive no shuffled lead; Undo
// may still give back a lead an earlier run moved away from them. Synthetic
// data only.
const admin = "10200000-0000-4000-8000-000000000001",
  ali = "10200000-0000-4000-8000-000000000002",
  sara = "10200000-0000-4000-8000-000000000003",
  omar = "10200000-0000-4000-8000-000000000004";
let t,
  phone = 0;
const app = () => createApp(trustedMfaFixture(t.db));
const api = (method, path, user = admin) =>
  request(app())
    [method]("/api" + path)
    .set({ Authorization: "Bearer " + user });
async function lead(name, agent = ali) {
  const { id } = await t.one(
    "select (create_lead(jsonb_build_object('name',$1::text),$2,$3,'fixture')).id",
    [name, "+92310" + String(phone++).padStart(7, "0"), admin],
  );
  await t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [[id], admin, agent]);
  return id;
}
// Never worked for 5 working days: the dry run plans a move.
async function stale(name, agent = ali) {
  const id = await lead(name, agent);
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
const preview = async () => (await api("get", "/auto-shuffle/preview?page_size=200").expect(200)).body;
const owner = async (id) => (await t.one("select assigned_agent a from leads where id=$1", [id])).a;
const save = (body) => api("put", "/auto-shuffle/settings").send(body);
const live = () => t.pg.query("update crm_private.shuffle_settings set mode='live',updated_by=$1 where id", [admin]);
const listed = (p) =>
  [...p.would_move, ...p.excluded, ...p.for_review, ...p.protected_leads].map((x) => x.lead_id);

beforeAll(async () => {
  t = await startCrmDatabase();
}, 240000);
afterAll(async () => {
  await t?.pg.close();
});
beforeEach(async () => {
  await resetPeople(t.pg, [admin, ali, sara]);
  await t.pg.query(
    "insert into auth.users(id,email,email_confirmed_at) values($1,'omar102@gmail.com',now()) on conflict do nothing",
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
      "allow_previous_agents=false,daily_cap=20,workload_cap=300,receivers='[]',excluded_agents='[]',contact_gap_hours=48,run_at='10:00'," +
      "max_agents_contacted=3,uncalled_cap=150,agent_daily_shuffle_cap=10,total_daily_shuffle_cap=30,protected_inactive_days=15 where id",
  );
  await activateReceivers(t.pg, admin);
});

describe("Settings (102)", () => {
  it("names an excluded agent disabled later; the old list is refused until the administrator unticks them", async () => {
    await save({ excluded_agents: [{ agent_id: omar }, { agent_id: sara }] }).expect(200);
    await t.pg.query("update profiles set active=false where id=$1", [omar]);
    const got = (await api("get", "/auto-shuffle/settings").expect(200)).body;
    expect(got.agents.some((a) => a.id === omar)).toBe(false);
    expect(got.excluded_inactive).toEqual([{ agent_id: omar, name: "Omar Agent", reason: "Account disabled" }]);
    // What production saw: the page sent the stored list back.
    const stale = await save({ excluded_agents: got.excluded_agents }).expect(400);
    expect(stale.body.error).toBe("Choose active agents to exclude from Auto Shuffle, each once.");
    // Unticked on purpose: saved, the rest kept.
    const fixed = (await save({ excluded_agents: [{ agent_id: sara }] }).expect(200)).body;
    expect(fixed.excluded_agents).toEqual([{ agent_id: sara }]);
    expect(fixed.excluded_inactive).toEqual([]);
  });
  it("saves the excluded agents, active agents once each, never also receiving", async () => {
    expect((await api("get", "/auto-shuffle/settings").expect(200)).body.excluded_agents).toEqual([]);
    const saved = (await save({ excluded_agents: [{ agent_id: omar }] }).expect(200)).body;
    expect(saved.excluded_agents).toEqual([{ agent_id: omar }]);

    const twice = await save({ excluded_agents: [{ agent_id: omar }, { agent_id: omar }] }).expect(400);
    expect(twice.body.error).toBe("Choose active agents to exclude from Auto Shuffle, each once.");
    const notAgent = await save({ excluded_agents: [{ agent_id: admin }] }).expect(400);
    expect(notAgent.body.error).toBe("Choose active agents to exclude from Auto Shuffle, each once.");
    await save({ excluded_agents: [{ agent_id: "x" }] }).expect(400);

    // Never both: against the saved list, and within one save.
    const both = await save({ receivers: [{ agent_id: sara }, { agent_id: omar }] }).expect(400);
    expect(both.body.error).toBe("Choose receiving agents who are not excluded: Omar Agent is ticked in both lists.");
    await save({ receivers: [{ agent_id: sara }], excluded_agents: [{ agent_id: sara }] }).expect(400);
    const ok = (
      await save({ receivers: [{ agent_id: sara }], excluded_agents: [{ agent_id: omar }] }).expect(200)
    ).body;
    expect(ok).toMatchObject({ receivers: [{ agent_id: sara }], excluded_agents: [{ agent_id: omar }] });
    // A save without the list keeps it (an earlier app's save).
    await save({ daily_cap: 21 }).expect(200);
    expect((await t.one("select excluded_agents e from crm_private.shuffle_settings")).e).toEqual([{ agent_id: omar }]);
    // Audited; and the list can be emptied.
    await save({ excluded_agents: [] }).expect(200);
    const audit = await t.all(
      "select metadata->'before'->'excluded_agents' b,metadata->'after'->'excluded_agents' a from audit_log where action='auto_shuffle.settings_saved' order by id",
    );
    expect(audit.at(-1)).toEqual({ b: [{ agent_id: omar }], a: [] });
  });
});

describe("Dry run and Live run (102)", () => {
  it("leaves the agent's leads out of every rule and never gives them a lead", async () => {
    const mine = await stale("Omar's customer", omar),
      other = await stale("Ali's customer", ali);
    // Before: Omar's lead would move.
    expect((await preview()).would_move.map((m) => m.lead_id).sort()).toEqual([mine, other].sort());

    await save({ excluded_agents: [{ agent_id: omar }] }).expect(200);
    const p = await preview();
    expect(listed(p)).not.toContain(mine);
    expect(p.would_move.map((m) => [m.lead_id, m.to.id])).toEqual([[other, sara]]);
    expect(p.totals).toMatchObject({ scanned: 1, would_move: 1, left_alone: 1 });
    // Not a receiver, even with every active agent receiving.
    expect(p.distribution.map((r) => r.agent_id).sort()).toEqual([ali, sara].sort());

    await live();
    const run = (await api("post", "/auto-shuffle/run").expect(200)).body;
    expect(run).toMatchObject({ moved: 1 });
    expect(await owner(mine)).toBe(omar);
    expect(await owner(other)).toBe(sara);
    expect(await t.one("select count(*)::int n from assignments where agent_id=$1 and reason='auto_shuffle'", [omar])).toEqual({
      n: 0,
    });
  });
});

describe("Review and Undo (102)", () => {
  it("refuses review decisions on the agent's leads and moves to them", async () => {
    const mine = await stale("Omar's lead", omar),
      other = await stale("Ali's lead", ali);
    await save({ excluded_agents: [{ agent_id: omar }] }).expect(200);
    const kept = (
      await api("post", "/auto-shuffle/review")
        .send({ action: "keep", lead_ids: [mine], expected: { [mine]: omar }, days: 7, reason: "Stale list" })
        .expect(200)
    ).body;
    expect(kept).toMatchObject({ done: 0, skipped: 1 });
    expect(kept.not_done[0]).toMatchObject({
      lead_id: mine,
      kind: "skipped",
      reason: "Its agent is excluded from Auto Shuffle: change it from All leads instead.",
    });
    const to = await api("post", "/auto-shuffle/review")
      .send({ action: "move", lead_ids: [other], expected: { [other]: ali }, agent_id: omar, reason: "Give to Omar" })
      .expect(400);
    expect(to.body.error).toBe(
      "Choose another agent: this agent is excluded from Auto Shuffle.",
    );
    expect(await owner(mine)).toBe(omar);
    expect(await owner(other)).toBe(ali);
  });

  it("Undo keeps a lead with an agent now excluded, and may give one back to them", async () => {
    const toOmar = await stale("Moved to Omar", ali),
      fromOmar = await stale("Moved from Omar", omar);
    // Before Omar is excluded: one run gives Omar a lead, one takes one.
    // (Omar's own lead has no receiver while Omar is the only one.)
    await save({ receivers: [{ agent_id: omar }] }).expect(200);
    await live();
    const first = (await api("post", "/auto-shuffle/run").expect(200)).body.runs[0];
    expect(await owner(toOmar)).toBe(omar);
    await save({ receivers: [{ agent_id: sara }] }).expect(200);
    const second = (await api("post", "/auto-shuffle/run").expect(200)).body.runs[0];
    expect(await owner(fromOmar)).toBe(sara);

    await save({ receivers: [], excluded_agents: [{ agent_id: omar }] }).expect(200);
    const keep = (await api("post", `/auto-shuffle/runs/${first}/undo`).expect(200)).body;
    expect(keep).toMatchObject({ undone: 0, kept: 1 });
    expect(keep.run.moves[0].note).toBe("Not undone: Omar Agent is excluded from Auto Shuffle: the lead stays with them.");
    expect(await owner(toOmar)).toBe(omar);
    const back = (await api("post", `/auto-shuffle/runs/${second}/undo`).expect(200)).body;
    expect(back).toMatchObject({ undone: 1, kept: 0 });
    expect(await owner(fromOmar)).toBe(omar);
  });
});
