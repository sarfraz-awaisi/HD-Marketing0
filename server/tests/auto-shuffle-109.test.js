import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import {
  activateReceivers,
  resetPeople,
  startCrmDatabase,
} from "./crm-fixture.js";
// Update 109 on a database at 108, as production is before the release: no
// row changes and two functions are edited. Then its rule: a Not interested
// lead goes to agents who have not heard it, until 3 have. Synthetic data.
const id = (n) => "10900000-0000-4000-8000-00000000000" + n;
const admin = id(1),
  ali = id(2),
  sara = id(3),
  omar = id(4),
  hina = id(5),
  zain = id(6);
const sql = () =>
  readFile(
    new URL(
      "../../supabase/migrations/109_auto_shuffle_not_interested.sql",
      import.meta.url,
    ),
    "utf8",
  );
let t,
  before,
  after,
  phone = 0;
const api = (method, path, user = admin) =>
  request(createApp(trustedMfaFixture(t.db)))
    [method]("/api" + path)
    .set({ Authorization: "Bearer " + user });
const snapshot = async () => ({
  rows: (
    await t.one(
      "select jsonb_object_agg(t,n||':'||h) s from (select format('%I.%I',schemaname,tablename) t,(xpath('/row/n/text()',query_to_xml(format('select count(*) n from %I.%I',schemaname,tablename),false,true,'')))[1]::text n,(xpath('/row/h/text()',query_to_xml(format('select md5(coalesce(string_agg(x::text,''|'' order by x::text),'''')) h from %I.%I x',schemaname,tablename),false,true,'')))[1]::text h from pg_tables where schemaname in ('public','auth','crm_private')) s",
    )
  ).s,
  functions: (
    await t.one(
      "select jsonb_object_agg(p.oid::regprocedure::text,md5(pg_get_functiondef(p.oid))) s from pg_proc p where p.pronamespace='public'::regnamespace and p.prokind='f'",
    )
  ).s,
});
async function lead(name, agent = ali) {
  const row = await t.one(
    "select (create_lead(jsonb_build_object('name',$1::text),$2,$3,'fixture')).id",
    [name, "+92314" + String(phone++).padStart(7, "0"), admin],
  );
  await assign(row.id, agent);
  return row.id;
}
const assign = (leadId, agent) =>
  t.pg.query("select assign_lead($1,$2,$3,'t')", [leadId, admin, agent]);
const call = (leadId, outcome, agent) =>
  api("post", `/leads/${leadId}/calls/manual`, agent)
    .send({
      answered: true,
      started_at: new Date(Date.now() - 5 * 60000).toISOString(),
      duration_seconds: 60,
      outcome,
    })
    .expect(201);
// Moves a lead's whole history back in time (triggers off).
async function age(leadId, days) {
  const s = `make_interval(days=>${days})`;
  await t.pg.exec("set session_replication_role=replica");
  try {
    for (const q of [
      `update leads set assigned_at=assigned_at-${s},created_at=created_at-${s} where id=$1`,
      `update assignments set created_at=created_at-${s} where lead_id=$1`,
      `update followups set created_at=created_at-${s} where lead_id=$1`,
      `update calls set started_at=started_at-${s},ended_at=ended_at-${s},created_at=created_at-${s},outcome_submitted_at=outcome_submitted_at-${s} where lead_id=$1`,
    ])
      await t.pg.query(q, [leadId]);
  } finally {
    await t.pg.exec("set session_replication_role=origin");
  }
}
// Each agent in turn has the lead and hears Not interested; the last keeps it.
async function heardBy(name, ...agents) {
  const leadId = await lead(name, agents[0]);
  for (const [n, agent] of agents.entries()) {
    if (n) await assign(leadId, agent);
    await call(leadId, "Not interested", agent);
    await age(leadId, 3);
  }
  return leadId;
}
const preview = async () =>
  (await api("get", "/auto-shuffle/preview?page_size=50").expect(200)).body;
const set = (text) =>
  t.pg.exec(`update crm_private.shuffle_settings set ${text} where id`);
const owner = async (leadId) =>
  (await t.one("select assigned_agent a from leads where id=$1", [leadId])).a;

beforeAll(async () => {
  t = await startCrmDatabase({ before: "109" });
  await resetPeople(t.pg, [admin, ali, sara]);
  await lead("Existing customer");
  before = await snapshot();
  await t.pg.exec(await sql());
  after = await snapshot();
}, 240000);
afterAll(async () => {
  await t?.pg.close();
});
beforeEach(async () => {
  await resetPeople(t.pg, [admin, ali, sara]);
  for (const [agent, name] of [
    [omar, "Omar"],
    [hina, "Hina"],
    [zain, "Zain"],
  ]) {
    await t.pg.query(
      "insert into auth.users(id,email,email_confirmed_at) values($1,$2,now())",
      [agent, name.toLowerCase() + "@gmail.com"],
    );
    await t.pg.query(
      "update profiles set active=true,role='agent',name=$2 where id=$1",
      [agent, name + " Agent"],
    );
  }
  await t.pg.exec(
    "delete from crm_private.shuffle_moves where true;delete from crm_private.shuffle_runs where true;" +
      "delete from crm_private.shuffle_keeps where true;" +
      "update crm_settings set work_days='{1,2,3,4,5,6,7}',work_end='23:59',first_call_grace_minutes=1 where id;delete from attendance_holidays where true",
  );
  await set(
    "mode='shadow',never_worked_days=1,interested_days=5,missed_followup_days=5,low_priority_days=2," +
      "low_priority_outcomes=array['Busy','Number off','No answer'],allow_previous_agents=true,daily_cap=20,receivers='[]'," +
      "excluded_agents='[]',run_days='{1,2,3,4,5,6,7}',run_at='10:00',agent_daily_shuffle_cap=10,total_daily_shuffle_cap=30,protected_inactive_days=15",
  );
  await activateReceivers(t.pg, admin);
});

describe("update 109 on a database at 108", () => {
  it("edits two functions and no row; a second run changes nothing", async () => {
    expect(after.rows).toEqual(before.rows);
    expect(
      Object.keys(after.functions)
        .filter((k) => after.functions[k] !== before.functions[k])
        .sort(),
    ).toEqual([
      "notify_lead_owner()",
      "shuffle_preview(uuid,integer,integer,integer,integer,integer)",
    ]);
    await t.pg.exec(await sql());
    expect((await snapshot()).functions).toEqual(after.functions);
  });
});

describe("Not interested leads (109)", () => {
  it("go to an agent who has not heard it, and stay for review once 3 have", async () => {
    const one = await heardBy("Heard by one", ali),
      two = await heardBy("Heard by two", sara, ali),
      three = await heardBy("Heard by three", omar, sara, ali);
    const p = await preview();
    const moves = Object.fromEntries(p.would_move.map((m) => [m.lead_id, m]));
    expect(Object.keys(moves).sort()).toEqual([one, two].sort());
    expect(moves[one]).toMatchObject({ rule: "not_interested" });
    expect([sara, omar, hina, zain]).toContain(moves[one].to.id);
    expect([omar, hina, zain]).toContain(moves[two].to.id);
    expect(p.for_review).toMatchObject([
      { lead_id: three, reason: "Not interested" },
    ]);
  });

  it("a live lead goes from agent to agent and stops after the third Not interested", async () => {
    await set(`mode='live',updated_by='${admin}'`);
    const leadId = await heardBy("Customer", ali);
    const heard = [ali];
    for (const moved of [1, 1, 0]) {
      expect(
        (await api("post", "/auto-shuffle/run").expect(200)).body,
      ).toMatchObject({ moved });
      const now = await owner(leadId);
      if (!moved) {
        expect(now).toBe(heard.at(-1));
        break;
      }
      expect(heard).not.toContain(now);
      heard.push(now);
      await call(leadId, "Not interested", now);
      await age(leadId, 3);
    }
    expect(heard).toHaveLength(3);
    expect((await preview()).totals.review).toEqual({ "Not interested": 1 });
  });

  it("counts agents, not calls: one agent hearing it twice is one", async () => {
    const leadId = await heardBy("Asked twice", ali);
    await call(leadId, "Not interested", ali);
    await call(leadId, "Not interested", ali);
    await age(leadId, 3);
    expect((await preview()).would_move).toMatchObject([
      { lead_id: leadId, rule: "not_interested" },
    ]);
  });

  it("wait 2 working days, and are planned after every other lead", async () => {
    const today = await lead("Heard today");
    await call(today, "Not interested", ali);
    expect((await preview()).totals.would_move).toBe(0);
    const old = await heardBy("Heard long ago", ali);
    await age(old, 20);
    const never = await lead("Never worked");
    await age(never, 3);
    expect((await preview()).would_move.map((m) => m.lead_id)).toEqual([
      never,
      old,
    ]);
    await set("total_daily_shuffle_cap=1");
    expect((await preview()).would_move.map((m) => m.lead_id)).toEqual([never]);
  });

  it("with no agent left who has not heard it, says so on the review list", async () => {
    const leadId = await heardBy("Heard by both", sara, ali);
    await set(`receivers='[{"agent_id":"${sara}"}]'`);
    expect((await preview()).for_review).toMatchObject([
      {
        lead_id: leadId,
        reason: "no_safe_receiver",
        detail: ["heard_not_interested"],
      },
    ]);
  });

  it("stay for review with a follow-up the customer agreed to, or an open deal", async () => {
    const callback = await lead("Asked for a call");
    await call(callback, "Not interested", ali);
    await api("post", "/followups", ali)
      .send({
        lead_id: callback,
        due_at: new Date(Date.now() + 5 * 86400000).toISOString(),
        status: "pending",
        notes: "Call outcome",
      })
      .expect(201);
    await age(callback, 3);
    const deal = await heardBy("Open deal", ali);
    await t.pg.exec("set session_replication_role=replica");
    await t.pg.query(
      "insert into deals(lead_id,property_id,agent_id,stage,expected_value) values($1,gen_random_uuid(),$2,'discussion',5000000)",
      [deal, ali],
    );
    await t.pg.exec("set session_replication_role=origin");
    const p = await preview();
    expect(p.totals.would_move).toBe(0);
    expect(p.totals.review).toEqual({ "Not interested": 2 });
  });
});
