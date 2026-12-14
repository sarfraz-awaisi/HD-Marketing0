import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import { digest } from "../src/services/accountsSecurity.js";
import { resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 104: Team Lead fixes. Synthetic data only. Team A: Ali (Team Lead),
// Omar and Hina; Team B: Sara (Team Lead) and Zain; Noor in no team.
const id = (n) => `10400000-0000-4000-8000-00000000000${n}`;
const [admin, ali, sara, omar, zain, noor, hina] = [1, 2, 3, 4, 5, 6, 7].map(
  id,
);
let t, A, B;
let phone = 0;
const app = () => createApp(trustedMfaFixture(t.db));
const api = (method, path, user = admin) =>
  request(app())
    [method]("/api" + path)
    .set({ Authorization: "Bearer " + user });
async function lead(name, agent, team) {
  const { id: lead } = await t.one(
    "select (create_lead(jsonb_build_object('name',$1::text),$2,$3,'fixture')).id",
    [name, "+92311" + String(phone++).padStart(7, "0"), admin],
  );
  if (agent)
    await t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [
      [lead],
      admin,
      agent,
    ]);
  if (team)
    await api("post", "/teams/allocate")
      .send({ lead_ids: [lead], team_id: team })
      .expect(200);
  return lead;
}
const owner = async (lead) =>
  t.one("select assigned_agent,team_id from leads where id=$1", [lead]);
const followup = (lead, agent) =>
  t.pg.query(
    "insert into followups(lead_id,agent_id,due_at,status) values($1,$2,now()+interval '2 days','pending')",
    [lead, agent],
  );
const pending = async (lead) =>
  (
    await t.one(
      "select count(*)::int n from followups where lead_id=$1 and status='pending'",
      [lead],
    )
  ).n;
// Accounts (016, 022): an unlocked Accounts session for the administrator.
const unlock = "team-lead-104-accounts-unlock";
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
const preview = (agent) =>
  api("get", `/accounts/${agent}/offboard-preview`).set(
    "X-Accounts-Unlock",
    unlock,
  );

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
    [hina, "Hina Agent"],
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
  await t.pg.query(
    "update crm_private.auto_assign_settings set protection=false where id",
  );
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
  for (const who of [omar, hina])
    await api("post", `/teams/${A}/members`)
      .send({ agent_id: who })
      .expect(200);
  await api("post", `/teams/${B}/members`).send({ agent_id: zain }).expect(200);
  await unlockAccounts();
});

describe("Team Lead fixes (104)", () => {
  it("offboarding, Share equally: a team's leads go to the least busy other members of their team; leads in no team as before", async () => {
    const a1 = await lead("A one", omar, A);
    const a2 = await lead("A two", omar, A);
    const own = await lead("Omar's own", omar);
    // Ali and Hina have one lead each: one team lead each, never Sara,
    // Zain or Noor (no leads at all, but not in Team A).
    await lead("Hina's", hina, A);
    await lead("Ali's own", ali);
    expect((await preview(omar).expect(200)).body).toMatchObject({
      leads: 3,
      team_leads: 2,
    });
    const r = (await offboard(omar, { mode: "equal" }).expect(200)).body;
    expect(r).toMatchObject({ leads: 3, team_pool: 0, active: false });
    const owners = [await owner(a1), await owner(a2)];
    expect(owners.map((o) => o.team_id)).toEqual([A, A]);
    expect(owners.map((o) => o.assigned_agent).sort()).toEqual(
      [ali, hina].sort(),
    );
    const o = await owner(own);
    expect(o.team_id).toBeNull();
    expect([ali, sara, zain, noor, hina]).toContain(o.assigned_agent);
    expect(
      (
        await t.one(
          "select metadata from audit_log where action='offboard_agent' and entity_id=$1",
          [omar],
        )
      ).metadata,
    ).toMatchObject({ leads: 3, team_pool: 0, mode: "equal" });
  }, 60000);

  it("offboarding, Share equally, with no other member who can work it: the lead stays in its team with no agent", async () => {
    const b1 = await lead("B one", zain, B);
    const z1 = await lead("Zain's own", zain);
    await followup(b1, zain);
    // Sara, Team B's only other member, can no longer work.
    await t.pg.query("update profiles set active=false where id=$1", [sara]);
    const r = (await offboard(zain, { mode: "equal" }).expect(200)).body;
    expect(r).toMatchObject({ leads: 2, team_pool: 1 });
    expect(await owner(b1)).toEqual({ assigned_agent: null, team_id: B });
    // Its follow-up goes to the administrator, as with Keep with admin.
    expect(
      await t.one("select agent_id,status from followups where lead_id=$1", [
        b1,
      ]),
    ).toEqual({ agent_id: admin, status: "pending" });
    const z = await owner(z1);
    expect(z.team_id).toBeNull();
    expect([ali, omar, noor, hina]).toContain(z.assigned_agent);
  }, 60000);

  it("offboarding, one agent: a team's lead goes to them only if they are in its team, else it stays in the team (until now the whole offboarding failed)", async () => {
    const a1 = await lead("A one", omar, A);
    const own = await lead("Omar's own", omar);
    const r = (
      await offboard(omar, { mode: "single", target: zain }).expect(200)
    ).body;
    expect(r).toMatchObject({ leads: 2, team_pool: 1, active: false });
    expect(await owner(a1)).toEqual({ assigned_agent: null, team_id: A });
    expect(await owner(own)).toEqual({ assigned_agent: zain, team_id: null });
    // Ali, its Team Lead, can now give it to a member.
    await api("post", "/my-team/assign", ali)
      .send({ lead_ids: [a1], agent_id: hina })
      .expect(200);
    expect(await owner(a1)).toEqual({ assigned_agent: hina, team_id: A });

    // A member of the team as the one agent: they get the team's leads too.
    const h1 = await lead("Hina's A", hina, A);
    const h2 = await lead("Hina's own", hina);
    expect(
      (await offboard(hina, { mode: "single", target: ali }).expect(200)).body,
    ).toMatchObject({ leads: 3, team_pool: 0 });
    for (const x of [a1, h1])
      expect(await owner(x)).toEqual({ assigned_agent: ali, team_id: A });
    expect(await owner(h2)).toEqual({ assigned_agent: ali, team_id: null });
  }, 60000);

  it("Team Lead Assign: never a lead being worked on, and never cancels a follow-up or site visit", async () => {
    const free = await lead("Free", omar, A);
    const fu = await lead("Follow-up", omar, A);
    const visit = await lead("Visit", omar, A);
    const deal = await lead("Deal", omar, A);
    const hot = await lead("Interested", omar, A);
    const pool = await lead("Waiting with a follow-up", null, A);
    const poolFree = await lead("Waiting", null, A);
    await followup(fu, omar);
    await followup(pool, admin);
    const { id: property } = await t.one(
      "insert into properties(title,location,price,type,area,area_unit) values('Fixture','Lahore',100,'House',5,'marla') returning id",
    );
    await t.pg.query(
      "insert into visits(lead_id,property_id,agent_id,scheduled_at,status) values($1,$3,$2,now()+interval '2 days','scheduled')",
      [visit, omar, property],
    );
    await t.pg.query(
      "insert into deals(lead_id,property_id,agent_id,stage,expected_value) values($1,$3,$2,'negotiation',5000000)",
      [deal, omar, property],
    );
    await t.pg.query(
      "insert into calls(lead_id,agent_id,status,started_at,ended_at,duration_seconds,outcome) values($1,$2,'completed',now()-interval '1 hour',now()-interval '58 minutes',120,'Interested')",
      [hot, omar],
    );
    const r = (
      await api("post", "/my-team/assign", ali)
        .send({
          lead_ids: [free, fu, visit, deal, hot, pool, poolFree],
          agent_id: hina,
        })
        .expect(200)
    ).body;
    expect([r.assigned, r.failed]).toEqual([2, 5]);
    const why = Object.fromEntries(r.results.map((x) => [x.id, x.reason]));
    expect(why[fu]).toBe(
      "Being worked on (Open follow-up): an administrator decides",
    );
    expect(why[visit]).toBe(
      "Being worked on (Scheduled site visit): an administrator decides",
    );
    expect(why[deal]).toBe(
      "Being worked on (Open deal): an administrator decides",
    );
    expect(why[hot]).toMatch(/an administrator decides$/);
    expect(why[pool]).toBe("Open follow-up: an administrator decides");
    for (const x of [fu, visit, deal, hot, pool])
      expect(r.results.find((y) => y.id === x).lead_no).toBeGreaterThan(0);
    expect(await owner(free)).toEqual({ assigned_agent: hina, team_id: A });
    expect(await owner(poolFree)).toEqual({ assigned_agent: hina, team_id: A });
    expect(await owner(fu)).toEqual({ assigned_agent: omar, team_id: A });
    expect(await owner(pool)).toEqual({ assigned_agent: null, team_id: A });
    // Nothing cancelled.
    expect(await pending(fu)).toBe(1);
    expect(await pending(pool)).toBe(1);
    expect(
      (await t.one("select status from visits where lead_id=$1", [visit]))
        .status,
    ).toBe("scheduled");
    // An administrator can still move them (and is told what is cancelled).
    await t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [
      [fu],
      admin,
      hina,
    ]);
    expect(await owner(fu)).toEqual({ assigned_agent: hina, team_id: A });
  }, 60000);

  it("a lead restored after its team was deactivated comes back to the company pool; into an active team it stays", async () => {
    const b1 = await lead("B one", zain, B);
    const a1 = await lead("A one", omar, A);
    await t.pg.query("select delete_leads($1,$2,'Duplicate entry','t')", [
      [b1, a1],
      admin,
    ]);
    await api("patch", `/teams/${B}`).send({ active: false }).expect(200);
    const r = (
      await api("post", "/leads/restore")
        .send({ lead_ids: [b1, a1] })
        .expect(200)
    ).body;
    expect(r).toMatchObject({ restored: 2, failed: 0 });
    expect(await owner(b1)).toEqual({ assigned_agent: null, team_id: null });
    expect(await owner(a1)).toEqual({ assigned_agent: null, team_id: A });
    // Back in the pool, any agent can be given it again.
    await t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [
      [b1],
      admin,
      noor,
    ]);
    expect(await owner(b1)).toEqual({ assigned_agent: noor, team_id: null });
  }, 60000);
});
