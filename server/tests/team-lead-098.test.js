import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import {
  activateReceivers,
  resetPeople,
  startCrmDatabase,
} from "./crm-fixture.js";
// Update 098: sales teams and Team Leads. Synthetic data only. Team A: Ali
// (Team Lead) and Omar; Team B: Sara (Team Lead) and Zain; Noor in no team.
const id = (n) => `98000000-0000-4000-8000-00000000000${n}`;
const [admin, ali, sara, omar, zain, noor] = [1, 2, 3, 4, 5, 6].map(id);
let t, A, B;
let phone = 0;
const app = () => createApp(trustedMfaFixture(t.db));
const api = (method, path, user = admin) =>
  request(app())
    [method]("/api" + path)
    .set({ Authorization: "Bearer " + user });
async function lead(name, agent) {
  const { id: lead } = await t.one(
    "select (create_lead(jsonb_build_object('name',$1::text),$2,$3,'fixture')).id",
    [name, "+92310" + String(phone++).padStart(7, "0"), admin],
  );
  if (agent)
    await t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [
      [lead],
      admin,
      agent,
    ]);
  return lead;
}
const allocate = async (ids, team) =>
  (
    await api("post", "/teams/allocate")
      .send({ lead_ids: ids, team_id: team })
      .expect(200)
  ).body;
const owner = async (lead) =>
  t.one("select assigned_agent,team_id from leads where id=$1", [lead]);
const assign = (ids, agent, user = ali) =>
  api("post", "/my-team/assign", user).send({ lead_ids: ids, agent_id: agent });

beforeAll(async () => {
  t = await startCrmDatabase();
}, 240000);
afterAll(async () => {
  await t?.pg.close();
});
beforeEach(async () => {
  await resetPeople(t.pg, [admin, ali, sara]);
  for (const [who, name] of [
    [omar, "Omar Agent"],
    [zain, "Zain Agent"],
    [noor, "Noor Agent"],
  ]) {
    await t.pg.query(
      "insert into auth.users(id,email,email_confirmed_at) values($1,$2,now())",
      [who, name.split(" ")[0].toLowerCase() + "@gmail.com"],
    );
    await t.pg.query(
      "update profiles set active=true,role='agent',name=$2 where id=$1",
      [who, name],
    );
  }
  A = (
    await api("post", "/teams")
      .send({ name: "Team A", lead_id: ali })
      .expect(201)
  ).body.id;
  B = (
    await api("post", "/teams")
      .send({ name: "Team B", lead_id: sara })
      .expect(201)
  ).body.id;
  await api("post", `/teams/${A}/members`).send({ agent_id: omar }).expect(200);
  await api("post", `/teams/${B}/members`).send({ agent_id: zain }).expect(200);
});

describe("Teams and Team Leads (098)", () => {
  it("lets administrators manage teams, and nobody else", async () => {
    const o = (await api("get", "/teams").expect(200)).body;
    const a = o.teams.find((x) => x.id === A);
    expect(a.lead.id).toBe(ali);
    expect(a.members.map((m) => m.agent_id).sort()).toEqual([ali, omar].sort());
    expect(o.agents.find((x) => x.id === noor).team_id).toBeNull();
    // Team Lead and members keep their agent login; only the Team Lead has a team.
    expect((await api("get", "/me", ali).expect(200)).body.team).toMatchObject({
      id: A,
      name: "Team A",
      lead: true,
    });
    expect((await api("get", "/me", omar).expect(200)).body.team).toBeNull();
    expect((await api("get", "/me", noor).expect(200)).body.team).toBeNull();
    for (const [m, p] of [
      ["get", "/teams"],
      ["post", "/teams"],
      ["post", "/teams/allocate"],
      ["patch", `/teams/${A}`],
      ["put", `/teams/${A}/lead`],
    ])
      await api(m, p, ali).send({}).expect(403);
    await api("post", "/teams").send({ name: "team a" }).expect(409);
    // A Team Lead leads one team; an agent is in one team at a time.
    await api("put", `/teams/${B}/lead`).send({ agent_id: ali }).expect(409);
    await api("post", `/teams/${B}/members`)
      .send({ agent_id: omar })
      .expect(409);
    // Members who do not lead, and agents in no team, have no My Team.
    await api("get", "/my-team", omar).expect(403);
    await api("get", "/my-team", noor).expect(403);
    await api("get", "/my-team", admin).expect(403);
    const mine = (await api("get", "/my-team", ali).expect(200)).body;
    expect(mine.team.name).toBe("Team A");
    expect(mine.members.map((m) => m.name)).toEqual([
      "Ali Agent",
      "Omar Agent",
    ]);
    expect(JSON.stringify(mine)).not.toMatch(/@gmail|\+92/);
    // Two administrators adding the same agent: one team wins.
    const both = await Promise.all([
      api("post", `/teams/${A}/members`).send({ agent_id: noor }),
      api("post", `/teams/${B}/members`).send({ agent_id: noor }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(
      (
        await t.one(
          "select count(*)::int n from team_members where agent_id=$1 and left_at is null",
          [noor],
        )
      ).n,
    ).toBe(1);
  }, 60000);

  it("allocates leads without moving them, and never gives a team's lead to another team", async () => {
    const pool = await lead("Pool lead");
    const omars = await lead("Omar's lead", omar);
    const zains = await lead("Zain's lead", zain);
    const loose = await lead("Company pool lead");
    const r = await allocate([pool, omars, zains], A);
    expect([r.allocated, r.kept]).toEqual([2, 1]);
    expect(r.results.find((x) => x.id === zains).reason).toBe(
      "With an agent who is not in this team",
    );
    expect(await owner(omars)).toEqual({ assigned_agent: omar, team_id: A });
    expect((await owner(zains)).team_id).toBeNull();
    // Whoever assigns, a team's lead goes only to a current member.
    const bad = (
      await t.one("select admin_assign_leads($1,$2,$3,'t') r", [
        [pool],
        admin,
        zain,
      ])
    ).r;
    expect(bad.failed).toBe(1);
    expect((await owner(pool)).assigned_agent).toBeNull();
    // Automatic assignment (091) never takes a team's lead.
    const auto = (await t.all("select id from auto_assign_pool(null)")).map(
      (x) => x.id,
    );
    expect(auto).toContain(loose);
    expect(auto).not.toContain(pool);
    expect(
      (await api("get", `/leads/all?team=${A}`).expect(200)).body.count,
    ).toBe(2);
    expect(
      (await api("get", "/leads/all?team=none").expect(200)).body.count,
    ).toBe(2);
  }, 60000);

  it("lets a Team Lead see and assign only their own team's leads", async () => {
    const [p1, p2, won, kept, dnc] = await Promise.all(
      ["P1", "P2", "Won", "Protected", "DNC"].map((n) => lead(n, omar)),
    );
    const other = await lead("Team B lead", zain);
    const own = await lead("Ali personal lead", ali);
    await allocate([p1, p2, won, kept, dnc], A);
    await allocate([other], B);
    await t.pg.query("update leads set status='won' where id=$1", [won]);
    await t.pg.query(
      "insert into crm_private.lead_protections(lead_id,agent_id,assigned_at,category) select id,assigned_agent,assigned_at,'interested' from leads where id=$1",
      [kept],
    );
    await t.pg.query(
      "insert into crm_private.contact_blocks(lead_id,phone,reason,created_by) select lead_id,phone,'Asked not to call',$2 from crm_private.lead_phones where lead_id=$1",
      [dnc, admin],
    );
    // The list is the team's, whatever team is asked for.
    for (const q of ["", `?team=${B}`, "?team=none"]) {
      const list = (await api("get", "/my-team/leads" + q, ali).expect(200))
        .body;
      expect(list.data.map((x) => x.id).sort()).toEqual(
        [p1, p2, won, kept, dnc].sort(),
      );
    }
    expect(
      (await api("get", "/my-team/leads?ids=true", ali).expect(200)).body.count,
    ).toBe(5);
    await api("get", "/my-team/leads", omar).expect(403);
    await api("get", "/leads/all", ali).expect(403);
    // Assign within the team.
    const r = (
      await assign([p1, p2, won, kept, dnc, other, own], ali).expect(200)
    ).body;
    expect([r.assigned, r.failed]).toEqual([2, 5]);
    const why = Object.fromEntries(r.results.map((x) => [x.id, x.reason]));
    expect(why[won]).toMatch(/Won or Lost/);
    expect(why[kept]).toMatch(/Protected/);
    expect(why[dnc]).toMatch(/Do Not Contact/);
    expect(why[other]).toBe("Not one of your team's leads");
    expect(why[own]).toBe("Not one of your team's leads");
    expect(r.results.find((x) => x.id === other).lead_no).toBeNull();
    expect(await owner(p1)).toEqual({ assigned_agent: ali, team_id: A });
    const audit = await t.one(
      "select actor_id from assignments where lead_id=$1 order by created_at desc limit 1",
      [p1],
    );
    expect(audit.actor_id).toBe(ali);
    expect(
      (
        await t.one(
          "select count(*)::int n from audit_log where action='team.lead_assigned' and actor_id=$1",
          [ali],
        )
      ).n,
    ).toBe(2);
    // Never to someone outside the team, never by a member or another Team Lead.
    await assign([p1], zain).expect(400);
    await assign([p1], noor).expect(400);
    await assign([p1], omar, omar).expect(403);
    const sarasTry = (await assign([p1], zain, sara).expect(200)).body;
    expect(sarasTry.failed).toBe(1);
    expect((await owner(p1)).assigned_agent).toBe(ali);
    // The earlier agent can no longer log a call on a lead moved away from them.
    const late = await api("post", `/leads/${p1}/calls/manual`, omar).send({
      answered: true,
      started_at: new Date(Date.now() - 60000).toISOString(),
      duration_seconds: 30,
      outcome: "Interested",
    });
    expect([403, 404]).toContain(late.status);
    // History of the team's leads only.
    await api("get", `/my-team/leads/${p2}/history`, ali).expect(200);
    await api("get", `/my-team/leads/${other}/history`, ali).expect(403);
  }, 60000);

  it("shows full numbers of the team's leads only, and not after leadership ends", async () => {
    const mine = await lead("Team A lead", omar);
    const theirs = await lead("Team B lead", zain);
    const dnc = await lead("Team A DNC", omar);
    await allocate([mine, dnc], A);
    await allocate([theirs], B);
    await t.pg.query(
      "insert into crm_private.contact_blocks(lead_id,phone,reason,created_by) select lead_id,phone,'Asked not to call',$2 from crm_private.lead_phones where lead_id=$1",
      [dnc, admin],
    );
    const shown = await api("get", `/leads/${mine}/phone`, ali).expect(200);
    expect(shown.body.phone).toMatch(/^\+92310/);
    expect(shown.headers["cache-control"]).toBe("no-store");
    expect(
      (
        await t.one(
          "select count(*)::int n from audit_log where action='lead.phone_revealed' and actor_id=$1 and entity_id=$2",
          [ali, mine],
        )
      ).n,
    ).toBe(1);
    await api("get", `/leads/${theirs}/phone`, ali).expect(404);
    await api("get", `/leads/${dnc}/phone`, ali).expect(409);
    await api("get", `/leads/${mine}/phone`, zain).expect(404);
    // A replaced Team Lead loses it at once; so does a disabled one.
    await api("put", `/teams/${A}/lead`).send({ agent_id: omar }).expect(200);
    await api("get", `/leads/${mine}/phone`, ali).expect(404);
    await api("get", "/my-team", ali).expect(403);
    await api("get", "/my-team", omar).expect(200);
    await t.pg.query("update profiles set active=false where id=$1", [omar]);
    expect((await t.one("select team_led_by($1) t", [omar])).t).toBeNull();
    // A team with no Team Lead still works for administrators.
    await api("put", `/teams/${A}/lead`).send({ agent_id: null }).expect(200);
    expect(
      (await api("get", "/teams").expect(200)).body.teams.find(
        (x) => x.id === A,
      ).lead,
    ).toBeNull();
  }, 60000);

  it("keeps an agent's old team's leads in that team when they move", async () => {
    const stays = await lead("Stays in A", omar);
    const busy = await lead("Being worked", omar);
    const outside = await lead("Not in a team", omar);
    await allocate([stays, busy], A);
    await t.pg.query(
      "insert into followups(lead_id,agent_id,due_at,status) values($1,$2,now()+interval '2 days','pending')",
      [busy, omar],
    );
    const move = (body) =>
      api("post", `/teams/members/${omar}/move`).send({
        to_team_id: B,
        ...body,
      });
    let p = (await move({}).expect(200)).body;
    expect([p.release, p.protected_count, p.other_leads]).toEqual([1, 1, 1]);
    await move({ apply: true, token: p.token }).expect(409);
    // An administrator gives the busy lead to another member first.
    await t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [
      [busy],
      admin,
      ali,
    ]);
    p = (await move({}).expect(200)).body;
    // Something changes after the preview: the move stops.
    const late = await lead("Late lead", omar);
    await allocate([late], A);
    await move({ apply: true, token: p.token }).expect(409);
    p = (await move({}).expect(200)).body;
    expect(p.release).toBe(2);
    await move({ apply: true, token: p.token }).expect(200);
    expect(await owner(stays)).toEqual({ assigned_agent: null, team_id: A });
    expect(await owner(late)).toEqual({ assigned_agent: null, team_id: A });
    expect(await owner(outside)).toEqual({
      assigned_agent: omar,
      team_id: null,
    });
    // Calls and assignment history stay; Omar has no access to Team A now.
    expect(
      (
        await t.one(
          "select count(*)::int n from assignments where lead_id=$1",
          [stays],
        )
      ).n,
    ).toBe(2);
    await assign([stays], omar).expect(400);
    const hist = (await api("get", "/teams").expect(200)).body.teams.find(
      (x) => x.id === A,
    ).history;
    expect(hist[0]).toMatchObject({ name: "Omar Agent", moved_to: "Team B" });
    expect(
      (await api("get", "/my-team", sara).expect(200)).body.members.map(
        (m) => m.name,
      ),
    ).toContain("Omar Agent");
  }, 60000);

  it("shows the team's performance, KPIs and attendance read-only", async () => {
    const from = new Date(Date.now() - 7 * 86400000).toISOString();
    const to = new Date(Date.now() + 86400000).toISOString();
    const perf = (
      await api(
        "get",
        `/my-team/performance?from=${from}&to=${to}`,
        ali,
      ).expect(200)
    ).body;
    expect(perf.agents.map((a) => a.agent_id).sort()).toEqual(
      [ali, omar].sort(),
    );
    const all = (
      await api("get", `/reports/team?from=${from}&to=${to}`).expect(200)
    ).body;
    expect(all.agents.length).toBeGreaterThan(2);
    const kpis = (await api("get", "/my-team/kpis", ali).expect(200)).body;
    expect(kpis.members.map((m) => m.name)).toEqual([
      "Ali Agent",
      "Omar Agent",
    ]);
    const day = new Date().toISOString().slice(0, 10);
    const week = new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10);
    const att = (
      await api(
        "get",
        `/my-team/attendance?from=${week}&to=${day}`,
        ali,
      ).expect(200)
    ).body;
    expect(att.employees.map((e) => e.user_id).sort()).toEqual(
      [ali, omar].sort(),
    );
    // Another team's member's KPIs are refused in the database too.
    await expect(
      t.pg.query("select kpi_facts($1,$2::date,$2::date,$3)", [ali, day, zain]),
    ).rejects.toThrow(/own KPIs/);
    // Admin-only reports and every KPI or attendance change stay refused.
    await api("get", `/reports/team?from=${from}&to=${to}`, ali).expect(403);
    await api("post", "/kpis", ali).send({}).expect(403);
    await api("delete", `/kpis/${A}`, ali).expect(403);
    await api("post", `/admin/attendance/corrections/${A}/review`, ali)
      .send({})
      .expect(403);
    await api("post", "/admin/attendance/manage", ali).send({}).expect(403);
    await api("get", `/my-team/performance?from=${from}&to=${to}`, omar).expect(
      403,
    );
    await api("get", `/my-team/attendance?from=${week}&to=${day}`, zain).expect(
      403,
    );
  }, 60000);

  it("Auto Shuffle Shadow proposes a team's lead only within its team", async () => {
    await t.pg.exec(
      "update crm_settings set work_days='{1,2,3,4,5,6,7}';delete from attendance_holidays;" +
        "update crm_private.shuffle_settings set mode='shadow',never_worked_days=3,interested_days=5,missed_followup_days=6," +
        "low_priority_days=2,max_rotations=2,cooldown_hours=48,allow_previous_agents=false,daily_cap=20,workload_cap=300," +
        "receivers='[]',contact_gap_hours=48,max_agents_contacted=3,uncalled_cap=150,agent_daily_shuffle_cap=10,total_daily_shuffle_cap=30 where id",
    );
    // Update 100: these synthetic agents have no call history; activate them
    // so this test still checks team boundaries, not recent work.
    await activateReceivers(t.pg, admin);
    const team = await lead("Team A, never worked", ali);
    const loose = await lead("No team, never worked", ali);
    await allocate([team], A);
    await t.pg.exec("set session_replication_role=replica");
    await t.pg.query(
      "update leads set assigned_at=assigned_at-interval '6 days' where id=any($1)",
      [[team, loose]],
    );
    await t.pg.query(
      "update assignments set created_at=created_at-interval '6 days' where lead_id=any($1)",
      [[team, loose]],
    );
    await t.pg.exec("set session_replication_role=origin");
    const before = await t.all(
      "select id,assigned_agent,team_id from leads order by id",
    );
    let p = (await api("get", "/auto-shuffle/preview").expect(200)).body;
    const to = Object.fromEntries(
      p.would_move.map((x) => [x.lead_id, x.to.id]),
    );
    expect(to[team]).toBe(omar);
    expect(to[loose]).toBeDefined();
    // With no other member able to take it, the team's lead is for review.
    await api("post", `/teams/members/${omar}/move`)
      .send({
        to_team_id: null,
        apply: true,
        token: (
          await api("post", `/teams/members/${omar}/move`)
            .send({ to_team_id: null })
            .expect(200)
        ).body.token,
      })
      .expect(200);
    p = (await api("get", "/auto-shuffle/preview").expect(200)).body;
    expect(p.would_move.map((x) => x.lead_id)).not.toContain(team);
    const review = p.for_review.find((x) => x.lead_id === team);
    expect(review).toMatchObject({ reason: "no_safe_receiver" });
    expect(review.detail).toContain("team_only");
    // The preview changed nothing.
    expect(
      await t.all("select id,assigned_agent,team_id from leads order by id"),
    ).toEqual(before);
  }, 60000);
});
