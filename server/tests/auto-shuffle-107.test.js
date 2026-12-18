import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import { activateReceivers, resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 107: Auto Shuffle without the limits that held leads back (owner,
// 2026-12-18). Moves per lead, cooldown, contact gap, agents per customer,
// open leads and uncalled leads never stop a lead; only the daily limits and
// "Allow moving a lead back" stay. Synthetic data only.
const admin = "10700000-0000-4000-8000-000000000001",
  ali = "10700000-0000-4000-8000-000000000002",
  sara = "10700000-0000-4000-8000-000000000003";
const dir = new URL("../../supabase/migrations/", import.meta.url);
const sql = () => readFile(new URL("107_auto_shuffle_no_holding_limits.sql", dir), "utf8");
const off = {
  max_rotations: 32767,
  cooldown_hours: 0,
  contact_gap_hours: 0,
  max_agents_contacted: 32767,
  workload_cap: 100000,
  uncalled_cap: 100000,
};
const limits = () =>
  t.one(
    "select max_rotations,cooldown_hours,contact_gap_hours,max_agents_contacted,workload_cap,uncalled_cap from crm_private.shuffle_settings where id",
  );
const audits = () =>
  t.all(
    "select metadata->'before' before from audit_log where action='auto_shuffle.settings_saved' and metadata->>'update'='107' order by id",
  );
let t,
  phone = 0,
  afterMigrations,
  auditsAfterMigrations;
const app = () => createApp(trustedMfaFixture(t.db));
const api = (method, path, user = admin) =>
  request(app())
    [method]("/api" + path)
    .set({ Authorization: "Bearer " + user });
const save = (body) => api("put", "/auto-shuffle/settings").send(body);
const preview = async () => (await api("get", "/auto-shuffle/preview?page_size=50").expect(200)).body;
async function lead(name, agent, days = 0) {
  const { id } = await t.one(
    "select (create_lead(jsonb_build_object('name',$1::text),$2,$3,'fixture')).id",
    [name, "+92312" + String(phone++).padStart(7, "0"), admin],
  );
  await t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [[id], admin, agent]);
  if (days) {
    const s = `make_interval(days=>${days})`;
    await t.pg.exec("set session_replication_role=replica");
    try {
      await t.pg.query(`update leads set assigned_at=assigned_at-${s},created_at=created_at-${s} where id=$1`, [id]);
      await t.pg.query(`update assignments set created_at=created_at-${s} where lead_id=$1`, [id]);
    } finally {
      await t.pg.exec("set session_replication_role=origin");
    }
  }
  return id;
}
// The limits as they were in production before 107, made strict enough to
// hold this test's lead back, and saved by an administrator.
const strict = () =>
  t.pg.query(
    "update crm_private.shuffle_settings set max_rotations=2,cooldown_hours=720,contact_gap_hours=48," +
      "max_agents_contacted=3,workload_cap=1,uncalled_cap=1,updated_by=$1 where id",
    [admin],
  );

beforeAll(async () => {
  t = await startCrmDatabase();
  afterMigrations = await limits();
  auditsAfterMigrations = await audits();
}, 240000);
afterAll(async () => {
  await t?.pg.close();
});
beforeEach(async () => {
  await resetPeople(t.pg, [admin, ali, sara]);
  await t.pg.exec(
    "delete from crm_private.shuffle_moves where true;delete from crm_private.shuffle_runs where true;" +
      "delete from crm_private.shuffle_keeps where true;delete from audit_log where metadata->>'update'='107';" +
      "update crm_settings set work_days='{1,2,3,4,5,6,7}',work_end='23:59',first_call_grace_minutes=1 where id;delete from attendance_holidays where true;" +
      "delete from employee_shifts where true;" +
      "update crm_private.shuffle_settings set mode='shadow',never_worked_days=3,interested_days=5,missed_followup_days=6," +
      "low_priority_days=2,low_priority_outcomes=array['Busy','Number off','No answer'],max_rotations=32767,cooldown_hours=0," +
      "allow_previous_agents=false,daily_cap=20,workload_cap=100000,receivers='[]',excluded_agents='[]',run_days='{1,2,3,4,5,6,7}',contact_gap_hours=0,run_at='10:00'," +
      "max_agents_contacted=32767,uncalled_cap=100000,agent_daily_shuffle_cap=10,total_daily_shuffle_cap=30,protected_inactive_days=15 where id",
  );
  await activateReceivers(t.pg, admin);
});

describe("Holding limits off (107)", () => {
  it("leaves every holding limit off on a new database, with nothing to audit", () => {
    expect(afterMigrations).toEqual(off);
    expect(auditsAfterMigrations).toEqual([]);
  });

  it("turns production's limits off, audits what they were, and a second run changes nothing", async () => {
    await strict();
    await t.pg.exec(await sql());
    expect(await limits()).toEqual(off);
    expect(await audits()).toEqual([
      {
        before: {
          max_rotations: 2,
          cooldown_hours: 720,
          contact_gap_hours: 48,
          max_agents_contacted: 3,
          workload_cap: 1,
          uncalled_cap: 1,
        },
      },
    ]);
    await t.pg.exec(await sql());
    expect(await limits()).toEqual(off);
    expect(await audits()).toHaveLength(1);
  });

  it("moves a lead the old limits held back: a receiver with leads not called yet still receives", async () => {
    const id = await lead("Held back customer", ali, 5);
    // Sara already has leads she has not called.
    await lead("Sara's own customer 1", sara);
    await lead("Sara's own customer 2", sara);
    await strict();
    const before = await preview();
    expect(before.totals.would_move).toBe(0);
    await t.pg.exec(await sql());
    const after = await preview();
    expect(after.totals.would_move).toBe(1);
    expect(after.totals.review).not.toHaveProperty("no_safe_receiver");
    expect(after.totals.review).not.toHaveProperty("high_exposure");
    await t.pg.query("update crm_private.shuffle_settings set mode='live' where id");
    expect((await api("post", "/auto-shuffle/run").expect(200)).body).toMatchObject({ moved: 1 });
    expect((await t.one("select assigned_agent a from leads where id=$1", [id])).a).toBe(sara);
  });

  it("still keeps the daily limits", async () => {
    await lead("First customer", ali, 5);
    await lead("Second customer", ali, 5);
    await save({ agent_daily_shuffle_cap: 1, total_daily_shuffle_cap: 1 }).expect(200);
    expect((await preview()).totals.would_move).toBe(1);
  });

  it("ignores the old limits from a page opened before the update, and saves the rest", async () => {
    const body = (
      await save({
        max_rotations: 1,
        cooldown_hours: 48,
        contact_gap_hours: 48,
        max_agents_contacted: 2,
        workload_cap: 5,
        uncalled_cap: 5,
        daily_cap: 21,
      }).expect(200)
    ).body;
    expect(body.daily_cap).toBe(21);
    expect(await limits()).toEqual(off);
    // The other settings are still checked.
    await save({ daily_cap: 501 }).expect(400);
  });
});
