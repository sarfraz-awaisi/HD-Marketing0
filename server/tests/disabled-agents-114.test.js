import { readFile } from "node:fs/promises";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 114: a disabled agent leaves Auto Shuffle (receiving and excluded
// agents) and Auto Assign (their percentage shared among the others), with
// an Audit history entry; existing settings are cleaned once. All data here
// is synthetic.
vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });
const admin = "11400000-0000-4000-8000-000000000001",
  ali = "11400000-0000-4000-8000-000000000002",
  sara = "11400000-0000-4000-8000-000000000003",
  omar = "11400000-0000-4000-8000-000000000004";
const MIGRATION = new URL(
  "../../supabase/migrations/114_disabled_agents_leave_automation.sql",
  import.meta.url,
);

async function people(pg) {
  await resetPeople(pg, [admin, ali, sara]);
  await pg.query(
    "insert into auth.users(id,email,email_confirmed_at) values($1,'omar@gmail.com',now())",
    [omar],
  );
  await pg.query(
    "update profiles set role='agent',name='Omar Agent',active=true where id=$1",
    [omar],
  );
}
async function settings(
  pg,
  { receivers = [], excluded = [], mode = "live", rules = [] },
) {
  await pg.exec(
    "insert into crm_private.shuffle_settings(id) values(true) on conflict do nothing;insert into crm_private.auto_assign_settings(id) values(true) on conflict do nothing;delete from crm_private.auto_assign_rules where agent_id is not null;",
  );
  await pg.query(
    "update crm_private.shuffle_settings set receivers=$1::jsonb,excluded_agents=$2::jsonb,mode=$3 where id",
    [
      JSON.stringify(receivers.map((agent_id) => ({ agent_id }))),
      JSON.stringify(excluded.map((agent_id) => ({ agent_id }))),
      mode,
    ],
  );
  for (const [i, [agent, percent]] of rules.entries())
    await pg.query(
      "insert into crm_private.auto_assign_rules(agent_id,percent,position,balance) values($1,$2,$3,0)",
      [agent, percent, i + 1],
    );
}
const shuffle = async (pg) =>
  (
    await pg.query(
      "select (select coalesce(array_agg(e->>'agent_id' order by n),'{}') from jsonb_array_elements(receivers) with ordinality x(e,n)) receivers,(select coalesce(array_agg(e->>'agent_id' order by n),'{}') from jsonb_array_elements(excluded_agents) with ordinality x(e,n)) excluded,mode,updated_by from crm_private.shuffle_settings where id",
    )
  ).rows[0];
const rules = async (pg) =>
  (
    await pg.query(
      "select agent_id,percent::float8 percent,position from crm_private.auto_assign_rules order by position",
    )
  ).rows;
const disable = (pg, id) =>
  pg.query("update profiles set active=false where id=$1", [id]);
const audit = async (pg) =>
  (
    await pg.query(
      "select action,actor_id,metadata from audit_log where request_id='update-114' order by id",
    )
  ).rows;

describe("Update 114: disabling an agent takes them off the automations", () => {
  let pg;
  beforeAll(async () => {
    ({ pg } = await startCrmDatabase());
  }, 90000);
  afterAll(async () => {
    await pg?.close();
  });
  beforeEach(async () => {
    await people(pg);
  });

  it("removes a disabled receiver and shares their Auto Assign percentage", async () => {
    await settings(pg, {
      receivers: [ali, sara, omar],
      rules: [
        [ali, 50],
        [sara, 30],
        [omar, 20],
      ],
    });
    const version = (
      await pg.query(
        "select version from crm_private.auto_assign_settings where id",
      )
    ).rows[0].version;
    await disable(pg, omar);
    const s = await shuffle(pg);
    expect(s.receivers).toEqual([ali, sara]);
    expect(s.mode).toBe("live");
    expect(await rules(pg)).toEqual([
      { agent_id: ali, percent: 62.5, position: 1 },
      { agent_id: sara, percent: 37.5, position: 2 },
    ]);
    expect(
      (
        await pg.query(
          "select version from crm_private.auto_assign_settings where id",
        )
      ).rows[0].version,
    ).toBe(version + 1);
    const log = await audit(pg);
    expect(log.map((r) => r.action)).toEqual([
      "auto_shuffle.settings_saved",
      "lead.auto_assign_settings",
    ]);
    expect(
      log.every((r) => r.actor_id === null && r.metadata.account === omar),
    ).toBe(true);
    expect(log[0].metadata.note).toMatch(/^Account disabled: the agent left/);
    expect(log[1].metadata.removed_percent).toBe(20);
  });

  it("keeps the total at exactly 100 when shares do not divide evenly", async () => {
    await settings(pg, {
      rules: [
        [ali, 33.33],
        [sara, 33.33],
        [omar, 33.34],
      ],
    });
    await disable(pg, ali);
    const left = await rules(pg);
    expect(left.map((r) => r.agent_id)).toEqual([sara, omar]);
    expect(left.reduce((n, r) => n + Math.round(r.percent * 100), 0)).toBe(
      10000,
    );
  });

  it("removes a disabled agent from the excluded agents", async () => {
    await settings(pg, { receivers: [ali], excluded: [sara, omar] });
    await disable(pg, sara);
    const s = await shuffle(pg);
    expect(s.receivers).toEqual([ali]);
    expect(s.excluded).toEqual([omar]);
    expect(await rules(pg)).toEqual([]);
    expect((await audit(pg)).map((r) => r.action)).toEqual([
      "auto_shuffle.settings_saved",
    ]);
  });

  it("turns Auto Shuffle Off when the last receiving agent is disabled", async () => {
    await settings(pg, { receivers: [sara], rules: [[sara, 100]] });
    await disable(pg, sara);
    const s = await shuffle(pg);
    expect(s.receivers).toEqual([]);
    expect(s.mode).toBe("off");
    expect(await rules(pg)).toEqual([]);
    const log = await audit(pg);
    expect(log[0].metadata.note).toMatch(/Auto Shuffle was turned Off/);
    expect(log[1].metadata.note).toMatch(/no agent is left/);
  });

  it("also acts on deletion and a role change, and enabling again does not put them back", async () => {
    await settings(pg, { receivers: [ali, sara, omar] });
    await pg.query(
      "update profiles set active=false,deletion_requested_at=now(),deleted_at=now() where id=$1",
      [sara],
    );
    await pg.query("update profiles set role='staff' where id=$1", [omar]);
    expect((await shuffle(pg)).receivers).toEqual([ali]);
    await pg.query("update profiles set active=false where id=$1", [ali]);
    await pg.query("update profiles set active=true where id=$1", [ali]);
    expect((await shuffle(pg)).receivers).toEqual([]);
    expect((await audit(pg)).map((r) => r.metadata.note.split(":")[0])).toEqual(
      ["Account deleted", "Role changed", "Account disabled"],
    );
  });

  it("leaves the settings alone when an agent who is in none of them is disabled", async () => {
    await settings(pg, { receivers: [ali], rules: [[ali, 100]] });
    await disable(pg, sara);
    expect((await shuffle(pg)).receivers).toEqual([ali]);
    expect(await rules(pg)).toEqual([
      { agent_id: ali, percent: 100, position: 1 },
    ]);
    expect(await audit(pg)).toEqual([]);
  });
});

describe("Update 114 on a database as production is before it", () => {
  let pg;
  beforeAll(async () => {
    ({ pg } = await startCrmDatabase({ before: "114_" }));
    await people(pg);
    // Two receivers disabled before the update, as in production.
    await settings(pg, {
      receivers: [ali, sara, omar],
      excluded: [admin],
      rules: [
        [ali, 60],
        [sara, 40],
      ],
    });
    await pg.query(
      "update profiles set active=false where id = any($1::uuid[])",
      [[sara, omar]],
    );
  }, 90000);
  afterAll(async () => {
    await pg?.close();
  });

  it("cleans the saved settings once, and a rerun changes nothing", async () => {
    const sql = await readFile(MIGRATION, "utf8");
    await pg.exec(sql);
    const s = await shuffle(pg);
    expect(s.receivers).toEqual([ali]);
    expect(s.excluded).toEqual([]);
    expect(s.mode).toBe("live");
    expect(await rules(pg)).toEqual([
      { agent_id: ali, percent: 100, position: 1 },
    ]);
    const first = (await audit(pg)).length;
    expect(first).toBe(4);
    await pg.exec(sql);
    expect((await audit(pg)).length).toBe(first);
  });

  it("refuses to run before update 113", async () => {
    const early = await startCrmDatabase({ before: "113_" });
    await expect(
      early.pg.exec(await readFile(MIGRATION, "utf8")),
    ).rejects.toThrow(/Apply CRM updates up to 113 before update 114/);
    await early.pg.close();
  });
});
